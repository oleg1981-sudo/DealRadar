// AWIN feed ingestion — the source of truth for live AWIN deals.
//
// AWIN serves one large combined PRODUCT FEED (gzipped CSV, ~300 MB / ~200k
// rows), not a per-query search API — so it cannot live behind the per-request
// provider path. This script downloads the feed once, keeps only the rows that
// are genuine in-stock discounts, normalises them to the `deals` table shape,
// and (with --upsert) writes them to Supabase. The user-facing app then reads
// those rows from Supabase exactly like any other provider's deals.
//
// Run it on a schedule (GitHub Action / cron). It is dependency-free (Node
// built-ins + Supabase REST) so it needs no `pnpm install` on the runner.
//
//   node scripts/ingest-awin.cjs              # dry-run: download, filter, print a summary + samples
//   node scripts/ingest-awin.cjs --upsert     # also upsert into Supabase (needs SUPABASE_* env)
//   node scripts/ingest-awin.cjs --limit 50   # cap kept rows (faster smoke test)
//   node scripts/ingest-awin.cjs --country AT  # tag rows with a different country (default DE)
//
// Required env (from .env.local or the CI environment):
//   AWIN_FEED_URL              the full datafeed download URL (CONTAINS YOUR API KEY — keep secret)
//   SUPABASE_URL               only needed for --upsert
//   SUPABASE_SERVICE_ROLE_KEY  only needed for --upsert (server-only, bypasses RLS)
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const { feedDescription } = require('./lib/description.cjs');
const { normalizeEnhancedRow } = require('./lib/enhanced-feed.cjs');
const { makeAttrCollector, FillRates } = require('./lib/feed-attrs.cjs');
const { normalizeBrand } = require('./lib/brand-normalize.cjs');
const { repairMojibake } = require('./lib/text-encoding.cjs');
const { classifyCategory, advertiserCategory, nameOverrideCategory, isGiftCardProduct } = require('./lib/awin-category.cjs');
const { isRestrictedProductText } = require('./lib/brand-safety.cjs');
const { HIGH_EV_ALLOWLIST_CAPS, HIGH_EV_LEGACY_ALLOWLIST, matchAndUnlockAllowlistDeals } = require('./lib/promo-match.cjs');
const crypto = require('node:crypto');
const {
  isValidPostgrestPrintableId,
  isValidRawMerchantItemId,
  quotePostgrestInValue,
  buildCollisionSafeDealSlug,
} = require('./lib/product-id.cjs');

// Identifier & URL columns MUST remain untouched by `repairMojibake` so undefined C1 bytes (e.g. U+0081)
// or control characters are rejected by `isValidRawMerchantItemId` instead of silently merging with clean IDs.
const UNTOUCHED_FEED_ID_COLS = new Set([
  'id',
  'aw_product_id',
  'advertiser_id',
  'merchant_id',
  'merchant_product_id',
  'gtin',
  'ean',
  'product_GTIN',
  'mpn',
  'model_number',
  'product_model',
  'aw_deep_link',
  'link',
  'merchant_deep_link',
  'image_link',
  'additional_image_link',
  'aw_image_url',
  'merchant_image_url',
  'large_image',
  'alternate_image',
  'alternate_image_two',
  'alternate_image_three',
  'alternate_image_four',
]);
const { feedAgeDays } = require('./lib/coverage.cjs');

const IS_MAIN = require.main === module;
const HIGH_EV_ZERO_CAP = 500;
const GSMNET_ADVERTISER_ID = '127701';
const GSMNET_ROW_CAP = 500;
const SUB25_MERCHANT_CAP = 250;
const ENHANCED_MERCHANT_ZERO_CAP = 1000;
const STALE_FEED_DAYS = 14;
const PRICE_FREEZE_TTL_MS = 72 * 3600 * 1000;

// ── args & env ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const DO_UPSERT = has('--upsert');
const LIMIT = parseInt(opt('--limit', '0'), 10) || 0; // 0 = no cap
const COUNTRY = opt('--country', 'DE').toUpperCase();
const ALLOWED_CURRENCIES = new Set((opt('--currency', 'EUR')).toUpperCase().split(','));
const BATCH = 200;   // wider rows (feed_attrs jsonb) + more indexes → keep each bulk upsert under the statement timeout (57014)
// Ingest-v2 (audit/2026-07-16): additionally pull every ACTIVE Google-format
// feed via the feed-list endpoint. Google feeds are invisible to the
// category-based AWIN_FEED_URL and carry no sale_price — their rows land
// HIDDEN (discount 0) and the daily live-shop verifier promotes the genuinely
// discounted ones (it already reads Shopify compare-at prices and un-hides).
const ENHANCED = !has('--no-enhanced');
const PUBLISHER_ID = (process.env.AWIN_PUBLISHER_ID || '2951525').trim();
// Feed-list Language values are full names; only same-language feeds join the
// market's catalog (EN/NL feeds are a deliberate non-goal for now).
const ENHANCED_LANGUAGE = opt('--enhanced-language', 'German');
// Same-market extra languages: English feeds are accepted when the advertiser's
// Primary Region matches COUNTRY (DE-market English feeds quick win, 2026-07).
// Defensive default: only exact 'DE'/'Germany' map to COUNTRY; empty/unknown
// regions leave the feed yellow (never over-ingest). Add more languages with
// --extra-languages if a future quick win needs them.
const EXTRA_MARKET_LANGUAGES = new Set(opt('--extra-languages', 'English').split(',').filter(Boolean));
// Per-feed cap for LEGACY per-fid rows (top-N by discount). 0 = uncapped —
// the user's 2026-07-19 call: take everything (Aliva Apotheke alone ships
// 20k+ genuine UVP discounts). The flag stays as the emergency brake if
// capacity (Netlify usage, verifier, price_history) bites.
const LEGACY_FEED_CAP = parseInt(opt('--legacy-cap', '0'), 10) || 0;

loadEnvLocal();
const FEED_URL = process.env.AWIN_FEED_URL || '';
// Tolerate a SUPABASE_URL secret that's missing the scheme or has a trailing slash.
function normalizeBaseUrl(u) {
  u = (u || '').trim();
  if (!u) return u;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
const SUPABASE_URL = normalizeBaseUrl(process.env.SUPABASE_URL);
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// ── category mapping (shared pure module in scripts/lib/awin-category.cjs) ──

// Prescription-only (Rx) exclusion — belt-and-suspenders for pharmacy feeds.
// Advertising prescription-only medicines to the public is prohibited in DE
// (HWG §10), so we drop them entirely rather than merely disclaiming. The
// affiliate feed today carries ~0 genuine Rx (a Versandapotheke feed is
// OTC/apothekenpflichtig), so this almost never fires — but it guards against a
// feed change. CONSERVATIVE: only a clear POSITIVE Rx statement excludes; the
// far more common "nicht verschreibungspflichtig" / "apothekenpflichtig" OTC
// disclaimers must NOT (they'd wrongly drop 100+ OTC supplements).
function isPrescriptionOnly(name, description) {
  const hay = `${name || ''} ${description || ''}`.toLowerCase();
  // Negated/OTC markers win — "nicht verschreibungspflichtig", "freiverkäuflich".
  if (/nicht\s+(rezeptpflichtig|(apothekenpflichtig[, ]+)?verschreibungspflichtig)|frei\s*verk[äa]uflich/.test(hay)) return false;
  // Only SELF-REFERENTIAL Rx statements exclude. The generic phrase
  // "verschreibungspflichtige Medikamente" appears in interaction WARNINGS on
  // OTC supplements ("persons taking prescription medicines…"), so it must not
  // match — we require "IST verschreibungspflichtig", "rezeptpflichtig",
  // "nur auf/gegen Rezept", or "verschreibungspflichtigeS Arzneimittel".
  return /\brezeptpflichtig\b|\bist\s+verschreibungspflichtig\b|\bnur\s+(auf|gegen)\s+rezept\b|verschreibungspflichtiges\s+arzneimittel/.test(hay);
}
// ── uncategorised tracker ────────────────────────────────────────────────────
// The `electronics` default has now mis-filed three separate merchants
// (Profichemie 2026-07-19; Zizzz.de 2026-08-20 — a child's pyjama under
// Elektronik), and every time it was found by a human noticing a wrong page,
// never by the pipeline. The default itself is fine; SILENCE is the bug.
//
// So every fall-through is recorded per advertiser and reported at the end of
// the run. A merchant whose rows are MOSTLY defaulted is not "mostly
// electronics" — it is a merchant nobody has mapped, and the run fails.
// Written when a merchant published with no category rules. A LATER workflow
// step fails the job on it, so the ingest step itself can exit 0 and let the
// snapshot/IndexNow steps run. Overridable for tests and local runs.
const UNCATEGORISED_MARKER = process.env.UNCATEGORISED_MARKER || '.uncategorised-merchants';

const fallbackByAdvertiser = new Map(); // advertiser -> { count, buckets: Set, samples: [] }
const mappedByAdvertiser = new Map();   // advertiser -> count of confidently mapped rows

function noteMapped(advertiser) {
  const a = advertiser || '(unknown)';
  mappedByAdvertiser.set(a, (mappedByAdvertiser.get(a) || 0) + 1);
}
function noteFallback(advertiser, productName, categoryName, bucketSlug = 'electronics') {
  const a = advertiser || '(unknown)';
  const e = fallbackByAdvertiser.get(a) || { count: 0, buckets: new Set(), samples: [] };
  e.count += 1;
  e.buckets.add(bucketSlug || 'electronics');
  if (e.samples.length < 3) e.samples.push(`${productName || '?'} [category_name="${categoryName || ''}", fallback="${bucketSlug}"]`);
  fallbackByAdvertiser.set(a, e);
}

function recordRetainedCategoryStats(retainedRows) {
  fallbackByAdvertiser.clear();
  mappedByAdvertiser.clear();
  for (const r of retainedRows || []) {
    const isDef = Boolean(r?.feed_attrs && r.feed_attrs._category_defaulted === 'true');
    if (isDef) {
      const catHint = (r.feed_attrs && (r.feed_attrs.google_product_category || r.feed_attrs.category_name || r.feed_attrs.product_type)) || '';
      noteFallback(r.shop_name, r.product_name, catHint, r.category);
    } else {
      noteMapped(r.shop_name);
    }
  }
}

/**
 * Report fall-throughs over the retained catalogue. Returns true when the run should be considered failed.
 */
function reportUncategorised({ failRatio = 0.5, minRows = 3 } = {}) {
  if (fallbackByAdvertiser.size === 0) {
    console.log('\nuncategorised: none — every retained row matched a category rule');
    return false;
  }
  console.log('\nuncategorised (retained rows that fell through to a fallback category — kept hidden):');
  let failed = false;
  for (const [advertiser, e] of [...fallbackByAdvertiser.entries()].sort((a, b) => b[1].count - a[1].count)) {
    const mapped = mappedByAdvertiser.get(advertiser) || 0;
    const total = mapped + e.count;
    const ratio = total > 0 ? e.count / total : 1;
    const buckets = [...e.buckets].join('/');
    console.log(`  ${String(e.count).padStart(5)}/${total}  (${Math.round(ratio * 100)}%)  ${advertiser} [fallback=${buckets}]`);
    for (const s of e.samples) console.log(`         e.g. ${s}`);
    if (total >= minRows && ratio >= failRatio) {
      failed = true;
      console.log(
        `::error::${advertiser}: ${e.count} of ${total} retained rows have no category rule and were defaulted to "${buckets}". ` +
        'Add an ADVERTISER_CATEGORY or NAME_CATEGORY_OVERRIDES rule before these can publish.',
      );
    }
  }
  return failed;
}

// ── expired MHD + per-merchant caps/slices (shared by feed-list & cid paths) ──
const MHD_ISO_RE = /\b(?:mhd|mindesthaltbarkeitsdatum)(?:[:\- /.\s]+(?:bis|ende))?[:\- /.\s]+(20\d{2})-(\d{1,2})(?:-(\d{1,2}))?\b/ig;
const MHD_FULL_RE = /\b(?:mhd|mindesthaltbarkeitsdatum)(?:[:\- /.\s]+(?:bis|ende))?[:\- /.\s]*(\d{1,2})[./-\s](\d{1,2})[./-\s]((?:20)?\d{2})\b/ig;
const MHD_MONTH_RE = /\b(?:mhd|mindesthaltbarkeitsdatum)(?:[:\- /.\s]+(?:bis|ende))?[:\- /.\s]*(\d{1,2})[- /.\s]+((?:20)?\d{2})\b/ig;

function normalizeTwoDigitYear(rawYear) {
  const y = parseInt(rawYear, 10);
  return rawYear.length === 2 ? 2000 + y : y;
}

function isExpiredMhd(productName, now = new Date()) {
  const text = String(productName || '');
  if (!text) return false;
  const nowDate = now instanceof Date ? now : new Date(now);
  const curYear = nowDate.getUTCFullYear();
  const curMonth = nowDate.getUTCMonth() + 1;
  const curDay = nowDate.getUTCDate();

  MHD_ISO_RE.lastIndex = 0;
  let mi;
  while ((mi = MHD_ISO_RE.exec(text)) !== null) {
    const year = parseInt(mi[1], 10);
    const month = parseInt(mi[2], 10);
    const day = mi[3] ? parseInt(mi[3], 10) : null;
    if (month >= 1 && month <= 12) {
      if (day != null && day >= 1 && day <= 31) {
        if (year < curYear || (year === curYear && month < curMonth) || (year === curYear && month === curMonth && day < curDay)) {
          return true;
        }
      } else if (year < curYear || (year === curYear && month < curMonth)) {
        return true;
      }
    }
  }

  const afterIso = text.replace(MHD_ISO_RE, '');
  MHD_FULL_RE.lastIndex = 0;
  let mf;
  while ((mf = MHD_FULL_RE.exec(afterIso)) !== null) {
    const day = parseInt(mf[1], 10);
    const month = parseInt(mf[2], 10);
    const year = normalizeTwoDigitYear(mf[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      if (
        year < curYear ||
        (year === curYear && month < curMonth) ||
        (year === curYear && month === curMonth && day < curDay)
      ) {
        return true;
      }
    }
  }

  const stripped = afterIso.replace(MHD_FULL_RE, '');
  MHD_MONTH_RE.lastIndex = 0;
  let m;
  while ((m = MHD_MONTH_RE.exec(stripped)) !== null) {
    const month = parseInt(m[1], 10);
    const year = normalizeTwoDigitYear(m[2]);
    if (month >= 1 && month <= 12) {
      if (year < curYear || (year === curYear && month < curMonth)) return true;
    }
  }
  return false;
}

function rowMerchantId(r) {
  if (r && r.merchant_id != null && String(r.merchant_id).trim() !== '') return String(r.merchant_id).trim();
  const m = /^awin:[A-Z]{2}:adv(\d+):/.exec(String(r?.product_id || ''));
  return m ? m[1] : '(unknown)';
}

function canonicalEnhancedGroupKey(r) {
  const attrs = r && typeof r.feed_attrs === 'object' && r.feed_attrs ? r.feed_attrs : null;
  const itemGroupId = attrs && attrs.item_group_id ? String(attrs.item_group_id).trim() : '';
  if (itemGroupId) return `grp:${itemGroupId}::${Number(r.sale_price || 0).toFixed(2)}`;
  const url = String(r?.merchant_url || '').trim();
  const m = url.match(/^(https?:\/\/[^/?#]+\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?products\/[^/?#]+)/i);
  if (m) return `hdl:${m[1].toLowerCase()}::${Number(r.sale_price || 0).toFixed(2)}`;
  return null;
}

function isRowCategoryDefaulted(r) {
  return Boolean(r && r.feed_attrs && r.feed_attrs._category_defaulted === 'true');
}

function capSub25Rows(rows, cap = SUB25_MERCHANT_CAP, { zeroDiscountCap = ENHANCED_MERCHANT_ZERO_CAP, existing = null } = {}) {
  const isExistingProtected = (r) => {
    const e = existing && typeof existing.get === 'function' ? existing.get(r.product_id) : null;
    return Boolean(e && !e.hidden);
  };
  const isDiscountedOrProtected = (r) => Number(r.discount_percent) > 0 || isExistingProtected(r);
  const byAdv = new Map();
  for (const r of rows || []) {
    const mid = rowMerchantId(r);
    if (!byAdv.has(mid)) byAdv.set(mid, []);
    byAdv.get(mid).push(r);
  }
  const out = [];
  for (const list of byAdv.values()) {
    // 1. Collapse identical-price size/color variant duplicates while preserving already-live/published rows
    const orderedForGroup = [...list].sort((a, b) =>
      (Number(isExistingProtected(b)) - Number(isExistingProtected(a))) ||
      (Number(b.discount_percent || 0) - Number(a.discount_percent || 0)) ||
      String(a.product_id).localeCompare(String(b.product_id)));
    const seenGroups = new Set();
    const deduped = [];
    for (const r of orderedForGroup) {
      const prot = isExistingProtected(r);
      const gk = canonicalEnhancedGroupKey(r);
      if (gk) {
        if (!prot && seenGroups.has(gk)) continue;
        seenGroups.add(gk);
      }
      deduped.push(r);
    }

    // 2. Cap < €25 new rows per merchant without dropping already-live/published DB rows
    const ge25 = [];
    const protectedLt25 = [];
    const candidateLt25 = [];
    for (const r of deduped) {
      if (Number(r.sale_price) < 25) {
        if (isExistingProtected(r)) protectedLt25.push(r);
        else candidateLt25.push(r);
      } else {
        ge25.push(r);
      }
    }
    candidateLt25.sort((a, b) =>
      (Number(b.discount_percent) - Number(a.discount_percent)) ||
      (Number(b.sale_price) - Number(a.sale_price)) ||
      String(a.product_id).localeCompare(String(b.product_id)));
    const remainingSub25Cap = Math.max(0, cap - protectedLt25.length);
    const afterSub25 = [...ge25, ...protectedLt25, ...candidateLt25.slice(0, remainingSub25Cap)];

    // 3. Keep all discounted/protected rows; bound unproven 0%-discount hidden candidates to prevent variant bloat
    if (!zeroDiscountCap || zeroDiscountCap <= 0) {
      out.push(...afterSub25);
      continue;
    }
    const disc = [];
    const zero = [];
    for (const r of afterSub25) {
      if (isDiscountedOrProtected(r)) disc.push(r);
      else zero.push(r);
    }
    zero.sort((a, b) =>
      ((!isRowCategoryDefaulted(b) ? 1 : 0) - (!isRowCategoryDefaulted(a) ? 1 : 0)) ||
      ((Number(b.sale_price) >= 25 ? 1 : 0) - (Number(a.sale_price) >= 25 ? 1 : 0)) ||
      (Number(b.sale_price) - Number(a.sale_price)) ||
      String(a.product_id).localeCompare(String(b.product_id)));
    out.push(...disc, ...zero.slice(0, zeroDiscountCap));
  }
  return out;
}

function applyMerchantCapsAndSlices(rows, { legacyFeedCap = 0 } = {}) {
  const byAdv = new Map();
  for (const r of rows || []) {
    const mid = rowMerchantId(r);
    if (!byAdv.has(mid)) byAdv.set(mid, []);
    byAdv.get(mid).push(r);
  }

  const out = [];
  for (const [mid, list] of byAdv.entries()) {
    const ge25Disc = [];
    const lt25Disc = [];
    const zeroDisc = [];

    for (const r of list) {
      if (Number(r.discount_percent) > 0) {
        if (Number(r.sale_price) < 25) lt25Disc.push(r);
        else ge25Disc.push(r);
      } else {
        zeroDisc.push(r);
      }
    }

    lt25Disc.sort((a, b) =>
      (Number(b.discount_percent) - Number(a.discount_percent)) ||
      (Number(b.sale_price) - Number(a.sale_price)) ||
      String(a.product_id).localeCompare(String(b.product_id)));
    let discounted = [...ge25Disc, ...lt25Disc.slice(0, SUB25_MERCHANT_CAP)];

    if (mid === GSMNET_ADVERTISER_ID) {
      discounted.sort((a, b) =>
        ((Number(b.sale_price) >= 25 ? 1 : 0) - (Number(a.sale_price) >= 25 ? 1 : 0)) ||
        (Number(b.discount_percent) - Number(a.discount_percent)) ||
        (Number(b.sale_price) - Number(a.sale_price)) ||
        String(a.product_id).localeCompare(String(b.product_id)));
      discounted = discounted.slice(0, GSMNET_ROW_CAP);
    }

    let allowlistedZero = [];
    const capCfg = HIGH_EV_ALLOWLIST_CAPS[mid];
    if (capCfg) {
      allowlistedZero = zeroDisc
        .filter((r) => Number(r.sale_price) >= capCfg.minPrice)
        .sort((a, b) =>
          (Number(b.sale_price) - Number(a.sale_price)) ||
          String(a.product_id).localeCompare(String(b.product_id)))
        .slice(0, capCfg.cap);
    }

    out.push(...discounted, ...allowlistedZero);
  }

  if (legacyFeedCap && out.length > legacyFeedCap) {
    return [...out]
      .sort((a, b) =>
        (Number(b.discount_percent) - Number(a.discount_percent)) ||
        (Number(b.sale_price) - Number(a.sale_price)))
      .slice(0, legacyFeedCap);
  }
  return out;
}

function shouldHideNewDeal(deal, staleFeedAdvIds = new Set()) {
  if (!deal) return false;
  if (isRowCategoryDefaulted(deal)) return true;
  if (Number(deal.discount_percent) <= 0) return true;
  const staleSet = staleFeedAdvIds instanceof Set
    ? staleFeedAdvIds
    : new Set((staleFeedAdvIds || []).map(String));
  const mid = rowMerchantId(deal);
  return Boolean(mid && staleSet.has(mid));
}

function extractStaleFeeds(selectedFeeds, now = new Date(), staleDays = STALE_FEED_DAYS) {
  const staleFeeds = [];
  for (const f of selectedFeeds || []) {
    const ageDays = feedAgeDays(f['Last Imported'], now);
    if (ageDays !== null && ageDays > staleDays) {
      staleFeeds.push({
        feedId: String(f['Feed ID'] || ''),
        advertiserId: String(f['Advertiser ID'] || ''),
        advertiserName: String(f['Advertiser Name'] || ''),
        format: String(f['Datafeed Format'] || ''),
        lastImported: String(f['Last Imported'] || ''),
        ageDays,
      });
    }
  }
  return staleFeeds;
}

// ── normalise one CSV row → a `deals` table row (snake_case), or null to skip ──
const num = (v) => { v = (v || '').trim(); if (!v) return null; const f = parseFloat(v); return Number.isFinite(f) ? f : null; };
function normalizeRow(
  g,
  collectAttrs,
  { allowZeroDiscount = false, minZeroDiscountPrice = 80, now = new Date(), onInvalidProductId = null } = {},
) {
  if (g('in_stock').trim() !== '1') return null;            // only buyable items
  const productName = g('product_name').trim();
  if (isExpiredMhd(productName, now)) return null;           // drop expired MHD offers
  if (isGiftCardProduct(productName)) return null;
  if (isRestrictedProductText(productName)) return null;    // brand-safety restricted item (CBD, nicotine, adult)
  if (isPrescriptionOnly(productName, g('description'))) return null; // Rx not advertisable
  const currency = (g('currency') || 'EUR').trim().toUpperCase();
  if (!ALLOWED_CURRENCIES.has(currency)) return null;       // keep the market's currency only

  const sale = num(g('search_price'));
  const rrp = num(g('rrp_price'));
  const oldPrice = num(g('product_price_old'));
  // A "deal" needs a genuine higher original price. AWIN's `saving`/
  // `savings_percent` columns are empty in this feed, so derive it ourselves.
  const rawOriginal = (rrp !== null && rrp > sale) ? rrp : ((oldPrice !== null && oldPrice > sale) ? oldPrice : null);
  const rawBasis = (rrp !== null && rrp > sale)
    ? 'uvp'
    : ((oldPrice !== null && oldPrice > sale) ? 'merchant_previous' : null);
  if (sale === null || sale <= 0) return null;
  const allowZero = allowZeroDiscount && rawOriginal === null && sale >= minZeroDiscountPrice;
  const original = allowZero ? sale : rawOriginal;
  if (original === null) return null;
  const discountPercent = allowZero ? 0 : Math.round(((original - sale) / original) * 100);
  if (!allowZero && discountPercent <= 0) return null;

  const rawAwId = String(g('aw_product_id') ?? '');
  const deepLink = g('aw_deep_link').trim();
  if (!isValidRawMerchantItemId(rawAwId)) {
    if (rawAwId && typeof onInvalidProductId === 'function') {
      onInvalidProductId(rawAwId);
    }
    return null;
  }
  if (!deepLink) return null;
  const awId = rawAwId;

  // Real gallery: the card image (productserve proxy) + any merchant images the
  // feed ships. Deduped, http(s) only.
  const gallery = [...new Set([
    g('aw_image_url'), g('large_image'), g('alternate_image'),
    g('alternate_image_two'), g('alternate_image_three'), g('alternate_image_four'),
  ].map((u) => (u || '').trim()).filter((u) => /^https?:\/\//.test(u)))];
  // Paragraph-preserving, word-boundary-capped (the old `\s+→' '` + slice(0,1500)
  // flattened every paragraph and cut 423/836 catalog descriptions mid-word).
  // product_short_description is the fallback when the feed's main column is empty.
  const description = feedDescription(g('description')) ?? feedDescription(g('product_short_description'));

  const catRes = classifyCategory({
    categoryName: g('category_name').trim(),
    merchantCategory: g('merchant_category').trim(),
    advertiserName: g('merchant_name').trim(),
    productName,
  });
  const baseAttrs = collectAttrs ? collectAttrs(g) : null;
  const feedAttrs = catRes.defaulted
    ? { ...(baseAttrs || {}), _category_defaulted: 'true' }
    : baseAttrs;

  const productId = `awin:${awId}`;
  return {
    product_id: productId,
    slug: buildCollisionSafeDealSlug(productName, productId),
    product_name: productName,
    shop_name: g('merchant_name').trim(),
    shop_url: deepLink,                                      // monetised AWIN tracking link
    shop_logo_url: null,
    original_price: original,
    sale_price: sale,
    discount_percent: discountPercent,
    reference_price_basis: allowZero ? null : rawBasis,
    currency,
    category: catRes.slug,
    brand: normalizeBrand(g('brand_name').trim()) || null, // census-seeded alias → canonical (FR-4.3)
    image_url: g('aw_image_url').trim() || g('merchant_image_url').trim() || null, // productserve proxy first
    gallery: gallery.length ? gallery : null,
    description,
    merchant_url: g('merchant_deep_link').trim() || null, // direct shop URL for the live verifier
    // Identifier columns — populated only when the Create-a-Feed URL requests
    // these columns (g() returns '' for absent ones). They feed the PDP spec
    // block and Product JSON-LD gtin/mpn.
    ean_code: g('ean').trim() || g('product_GTIN').trim() || null,
    mpn: g('mpn').trim() || null,
    model_number: g('model_number').trim() || g('product_model').trim() || null,
    merchant_sku: g('merchant_product_id').trim() || null,
    merchant_id: g('merchant_id').trim() || null,
    // [FR-2.1] every other non-empty feed column, generically collected.
    feed_attrs: feedAttrs,
    country: COUNTRY,
    city: null,
    is_sponsored: true,
    source: 'awin',
    last_updated: new Date().toISOString(),
  };
}

// ── streaming RFC-4180 CSV parser (quotes, embedded commas/quotes/newlines) ────
// Calls onHeader(fields[]) once, then onRow(fields[]) per record. State persists
// across chunk boundaries so it is safe on an arbitrarily chunked stream.
function makeCsvParser(onHeader, onRow) {
  let field = '', row = [], inQuotes = false, headerDone = false, quoteEnd = false;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (!headerDone) { onHeader(row); headerDone = true; } else onRow(row); row = []; };
  return {
    push(chunk) {
      const s = chunk; // string
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (inQuotes) {
          if (quoteEnd) {                  // we saw a '"' inside quotes; decide now
            if (c === '"') { field += '"'; quoteEnd = false; }   // escaped quote ""
            else { inQuotes = false; quoteEnd = false; i--; }    // it was the closing quote; reprocess c
          } else if (c === '"') { quoteEnd = true; }
          else field += c;
        } else {
          if (c === '"') inQuotes = true;
          else if (c === ',') endField();
          else if (c === '\n') endRow();
          else if (c === '\r') { /* ignore */ }
          else field += c;
        }
      }
    },
    end() { if (field.length || row.length) endRow(); },
  };
}

// ── download (follows 30x redirects) → gunzip → parser ─────────────────────────
// `stats.bytes` accumulates the COMPRESSED bytes actually received over the
// wire (before gunzip) — that IS the network egress the cost guardrail cares
// about (NFR-COST-2), distinct from the larger decompressed CSV the parser
// sees. It threads through redirect recursion so a 30x hop's (tiny) body
// doesn't get double-counted against the real payload. Resolves with the
// final byte count so the caller can persist it for scripts/check-budgets.mjs.
function ingest(url, onHeader, onRow, redirects = 0, stats = { bytes: 0 }) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    https.get(url, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume(); // drain
        const next = new URL(res.headers.location, url).toString();
        return resolve(ingest(next, onHeader, onRow, redirects + 1, stats));
      }
      if (code !== 200) { res.resume(); return reject(new Error(`HTTP ${code} downloading feed`)); }

      res.on('data', (chunk) => { stats.bytes += chunk.length; });

      const parser = makeCsvParser(onHeader, onRow);
      const gunzip = zlib.createGunzip();
      gunzip.setEncoding('utf8');
      gunzip.on('data', (chunk) => parser.push(chunk));
      gunzip.on('end', () => { parser.end(); resolve(stats.bytes); });
      gunzip.on('error', reject);
      res.on('error', reject);
      res.pipe(gunzip);
    }).on('error', reject);
  });
}

// ── enhanced (Google-format) feeds: feed-list-driven acquisition ───────────────
// The feed-list endpoint (same api key as AWIN_FEED_URL) enumerates every feed
// with a format flag and a per-feed .csv.gz URL — the ONLY route that reaches
// Google-format advertisers without freezing an advertiser list (they are not
// selectable in category-based Create-a-Feed). Schema verified empirically
// 2026-07-16: 62 columns, BOM+UTF-8, identical across all active feeds.

/** Plain-text GET with redirects (the feed list itself is uncompressed CSV). */
function fetchText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    https.get(url, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchText(new URL(res.headers.location, url).toString(), redirects + 1));
      }
      if (code !== 200) { res.resume(); return reject(new Error(`HTTP ${code} downloading ${url.split('/').pop()}`)); }
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve(out));
      res.on('error', reject);
    }).on('error', reject);
  });
}

/** CSV string → array of header-keyed objects (reuses the streaming parser). */
function parseCsvString(text) {
  let header = null;
  const rows = [];
  const parser = makeCsvParser(
    (h) => { header = h.map((n) => n.replace(/^\uFEFF/, '')); },
    (cols) => { if (header) rows.push(Object.fromEntries(header.map((n, i) => [n, cols[i] ?? '']))); },
  );
  parser.push(text);
  parser.end();
  return rows;
}

// Canonical column set for per-fid LEGACY downloads. The feed list's example
// URLs carry arbitrary per-feed column sets, so we build our own fid URL with
// exactly the columns normalizeRow reads. (Why per-fid at all: feeds without
// AWIN category mapping — empty category_id, blank Vertical — are structurally
// invisible to ANY cid-based Create-a-Feed URL; GSMnet's 34,863 products were
// the proof, audit/2026-07-16 follow-up 2026-07-19.)
const LEGACY_FID_COLUMNS = [
  'aw_deep_link', 'product_name', 'aw_product_id', 'merchant_product_id',
  'merchant_image_url', 'description', 'product_short_description',
  'merchant_category', 'search_price', 'merchant_name', 'merchant_id',
  'category_name', 'aw_image_url', 'currency', 'delivery_cost',
  'merchant_deep_link', 'brand_name', 'rrp_price', 'product_price_old',
  'delivery_time', 'in_stock', 'large_image', 'alternate_image',
  'alternate_image_two', 'alternate_image_three', 'alternate_image_four',
  'ean', 'mpn', 'model_number', 'product_model', 'condition', 'product_GTIN',
].join(',');

/**
 * Download + normalize every ACTIVE feed in the market language from the feed
 * list — Google format via the enhanced normalizer (rows land hidden until a
 * discount is proven), legacy Awin format via the standard deal gate (these
 * feeds DO carry discount signal). Returns null (with a log line) when the
 * feed list is unreachable or the api key can't be derived — the combined cid
 * ingest must never fail because of this.
 */
async function runFeedListFeeds(counters, { feedUrl = FEED_URL, fetchTextFn = fetchText, ingestFn = ingest, now = new Date(), existing = null } = {}) {
  const key = (feedUrl.match(/\/apikey\/([0-9a-f]+)/i) || [])[1];
  if (!key) { console.log('[awin] feed-list pass: cannot derive feed api key from AWIN_FEED_URL — skipped'); return null; }
  const listUrl = `https://ui.awin.com/productdata-darwin-download/publisher/${PUBLISHER_ID}/${key}/1/feedList`;
  const feeds = parseCsvString(await fetchTextFn(listUrl));
  const activeLang = feeds.filter((f) =>
    f['Membership Status'] === 'active' &&
    (f['Language'] === ENHANCED_LANGUAGE ||
      (EXTRA_MARKET_LANGUAGES.has(f['Language']) &&
        (f['Primary Region'] || '').toUpperCase() === COUNTRY)));
  // Only Google feeds in the active market/language pool take precedence over legacy feeds,
  // and if a dual-format Google feed yields 0 market-currency rows we fall back to legacy.
  const googleFeeds = activeLang.filter((f) => f['Datafeed Format'] === 'Google' && !!f['URL']);
  const legacyFeeds = activeLang.filter((f) => f['Datafeed Format'] !== 'Google');
  const googleAdvWithRows = new Set();

  // Only successfully ingested per-fid advertisers that kept >=1 row (or scanned a valid legacy feed)
  // exclude the combined cid pass; empty/foreign-currency Google feeds must not suppress EUR cid rows.
  const advertiserIds = new Set();

  const allEnhancedCandidates = [];
  const allLegacyCandidates = [];
  const rows = [];
  const enhancedRows = [];
  const fillRates = counters.fillRates;
  const unmapped = new Map();
  const perFeed = [];
  const legacyScannedById = new Map();
  let totalFeedBytes = 0;
  const ctx = {
    country: COUNTRY,
    allowedCurrencies: ALLOWED_CURRENCIES,
    feedDescription,
    advertiserCategory,
    isPrescriptionOnly,
    fallbackCategory: (title, googleCatPath, productType, advName) =>
      classifyCategory({
        categoryName: googleCatPath || '',
        merchantCategory: productType || '',
        advertiserName: advName || '',
        productName: title || '',
      }),
    onUnmappedCategory: (p) => unmapped.set(p, (unmapped.get(p) || 0) + 1),
  };

  async function processSingleFeed(f) {
    const isGoogle = f['Datafeed Format'] === 'Google';
    const url = isGoogle
      ? f['URL']
      : `https://productdata.awin.com/datafeed/download/apikey/${key}/fid/${f['Feed ID'].replace(/^F/i, '')}/columns/${LEGACY_FID_COLUMNS}/format/csv/delimiter/%2C/compression/gzip/`;
    let idx2 = null;
    let collect2 = null;
    const advId2 = f['Advertiser ID'];
    let scanned2 = 0, kept2 = 0, rejectedInvalidIds2 = 0;
    const feedRows2 = [];
    const feedEnhanced2 = [];
    try {
      const bytes2 = await ingestFn(url,
        (header) => {
          const names = header.map((name) => name.replace(/^\uFEFF/, ''));
          idx2 = Object.fromEntries(names.map((name, i) => [name, i]));
          collect2 = makeAttrCollector(names, isGoogle ? 'google' : 'legacy',
            fillRates ? (col) => fillRates.bump(advId2, col) : null);
        },
        (cols) => {
          scanned2++;
          const g = (k) => {
            const rawVal = idx2[k] !== undefined ? String(cols[idx2[k]] ?? '') : '';
            return UNTOUCHED_FEED_ID_COLS.has(k) ? rawVal : repairMojibake(rawVal);
          };
          if (isGoogle) {
            const row = normalizeEnhancedRow(g, {
              ...ctx,
              collectAttrs: collect2,
              onInvalidProductId: () => {
                rejectedInvalidIds2++;
              },
            });
            if (!row || isExpiredMhd(row.product_name, now)) return;
            kept2++;
            if (fillRates) fillRates.row(advId2);
            feedEnhanced2.push(row);
          } else {
            const mid = g('merchant_id').trim() || f['Advertiser ID'];
            legacyScannedById.set(mid, (legacyScannedById.get(mid) || 0) + 1);
            const capCfg = HIGH_EV_ALLOWLIST_CAPS[String(mid)];
            const row = normalizeRow(g, collect2, {
              allowZeroDiscount: Boolean(capCfg),
              minZeroDiscountPrice: capCfg ? capCfg.minPrice : 80,
              now,
              onInvalidProductId: () => {
                rejectedInvalidIds2++;
              },
            });
            if (!row) return;
            kept2++;
            if (fillRates) fillRates.row(advId2);
            if (!row.merchant_id) row.merchant_id = f['Advertiser ID'];
            feedRows2.push(row);
          }
        });
      totalFeedBytes += Number(bytes2) || 0;
      if (isGoogle) {
        if (kept2 > 0) {
          googleAdvWithRows.add(f['Advertiser ID']);
          advertiserIds.add(f['Advertiser ID']);
        }
        for (const r of feedEnhanced2) allEnhancedCandidates.push({ row: r, feedId: f['Feed ID'] });
      } else {
        if (kept2 > 0 || !googleFeeds.some((gf) => gf['Advertiser ID'] === f['Advertiser ID'])) {
          advertiserIds.add(f['Advertiser ID']);
        }
        for (const r of feedRows2) allLegacyCandidates.push({ row: r, feedId: f['Feed ID'] });
      }
      perFeed.push({ feed: f['Feed ID'], advertiser: f['Advertiser Name'], format: f['Datafeed Format'], scanned: scanned2, kept: kept2, rejectedInvalidIds: rejectedInvalidIds2, taken: 0 });
    } catch (e) {
      perFeed.push({ feed: f['Feed ID'], advertiser: f['Advertiser Name'], format: f['Datafeed Format'], scanned: scanned2, kept: kept2, error: e.message });
    }
  }

  for (const gf of googleFeeds) {
    await processSingleFeed(gf);
  }
  const selectedLegacy = legacyFeeds.filter((lf) => !googleAdvWithRows.has(lf['Advertiser ID']));
  for (const lf of selectedLegacy) {
    await processSingleFeed(lf);
  }

  const selected = [...googleFeeds.filter((gf) => googleAdvWithRows.has(gf['Advertiser ID']) || !selectedLegacy.some((lf) => lf['Advertiser ID'] === gf['Advertiser ID'])), ...selectedLegacy];
  const staleFeeds = extractStaleFeeds(selected, now, STALE_FEED_DAYS);
  const staleFeedAdvIds = new Set(staleFeeds.map((s) => s.advertiserId));

  function dedupeWinningCandidates(candidates) {
    const bestByPid = new Map();
    for (const c of candidates) {
      const pid = c.row.product_id;
      const prev = bestByPid.get(pid);
      if (
        !prev ||
        Number(c.row.discount_percent || 0) > Number(prev.row.discount_percent || 0) ||
        (Number(c.row.discount_percent || 0) === Number(prev.row.discount_percent || 0) &&
          Number(c.row.sale_price || 0) > Number(prev.row.sale_price || 0))
      ) {
        bestByPid.set(pid, c);
      }
    }
    return [...bestByPid.values()];
  }

  // Apply per-merchant caps ONCE across all feeds of the same advertiser while preserving the winning feed candidate.
  const takenByFeed = new Map();
  const bestEnhanced = dedupeWinningCandidates(allEnhancedCandidates);
  const enhancedCandidateByPid = new Map(bestEnhanced.map((c) => [c.row.product_id, c]));
  const cappedEnhanced = capSub25Rows(bestEnhanced.map((c) => c.row), SUB25_MERCHANT_CAP, { existing });
  for (const r of cappedEnhanced) {
    const win = enhancedCandidateByPid.get(r.product_id);
    if (!win) continue;
    enhancedRows.push(win.row);
    takenByFeed.set(win.feedId, (takenByFeed.get(win.feedId) || 0) + 1);
    counters.byCategory.set(win.row.category, (counters.byCategory.get(win.row.category) || 0) + 1);
    counters.byMerchant.set(win.row.shop_name, (counters.byMerchant.get(win.row.shop_name) || 0) + 1);
  }

  const bestLegacy = dedupeWinningCandidates(allLegacyCandidates);
  const legacyCandidateByPid = new Map(bestLegacy.map((c) => [c.row.product_id, c]));
  const cappedLegacy = applyMerchantCapsAndSlices(bestLegacy.map((c) => c.row), { legacyFeedCap: LEGACY_FEED_CAP });
  for (const r of cappedLegacy) {
    const win = legacyCandidateByPid.get(r.product_id);
    if (!win) continue;
    rows.push(win.row);
    takenByFeed.set(win.feedId, (takenByFeed.get(win.feedId) || 0) + 1);
    counters.byCategory.set(win.row.category, (counters.byCategory.get(win.row.category) || 0) + 1);
    counters.byMerchant.set(win.row.shop_name, (counters.byMerchant.get(win.row.shop_name) || 0) + 1);
  }

  for (const pf of perFeed) {
    if (!pf.error) pf.taken = takenByFeed.get(pf.feed) || 0;
  }

  const preCapRows = [...bestEnhanced.map((c) => c.row), ...bestLegacy.map((c) => c.row)];
  return { rows, enhancedRows, preCapRows, advertiserIds, unmapped, perFeed, legacyScannedById, staleFeeds, staleFeedAdvIds, feedBytes: totalFeedBytes };
}

/**
 * Persist the feed's compressed byte size to a tiny ops_metrics KV table so
 * scripts/check-budgets.mjs can compare it against the 600MB/run AWIN-egress
 * budget (NFR-COST-2) without this script and that one needing to share any
 * other state. Best-effort: a failure here must never fail the ingest run —
 * it only means one cost-guardrail check reports "unmeasured" on its next
 * pass instead of a fresh number.
 */
async function recordFeedBytes(bytes, meta) {
  if (!SUPABASE_URL || !KEY) {
    console.log('[awin] SUPABASE_URL/KEY not set — skipping feed-size metric write (cost-guardrail egress check will see no data)');
    return;
  }
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/ops_metrics?on_conflict=key`, {
      method: 'POST',
      headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ key: 'awin_feed_bytes', value: bytes, recorded_at: new Date().toISOString(), meta }]),
    });
    if (!res.ok) {
      console.warn(`[awin] failed to record feed-size metric: HTTP ${res.status} ${await res.text()}`);
      return;
    }
    console.log(`[awin] recorded feed-size metric: ${(bytes / (1024 * 1024)).toFixed(1)} MB compressed`);
  } catch (e) {
    console.warn('[awin] failed to record feed-size metric:', e.message);
  }
}

// ── Supabase REST (no @supabase/supabase-js needed) ────────────────────────────
function supaHeaders(extra) {
  return { apikey: KEY, Authorization: `Bearer ${KEY}`, ...extra };
}

async function upsertBatch(rows) {
  if (!SUPABASE_URL || !KEY) throw new Error('--upsert needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  // Bounded retry: a statement-timeout (57014 → HTTP 500) or transient 5xx on
  // a bulk write is usually lock contention / a cold cache — retry with
  // backoff before failing the whole ingest.
  const backoff = [2000, 6000, 15000];
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(`${SUPABASE_URL}/rest/v1/deals?on_conflict=product_id`, {
        method: 'POST',
        headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify(rows),
      });
    } catch (e) {
      if (attempt >= backoff.length) throw e;
      await new Promise((r) => setTimeout(r, backoff[attempt]));
      continue;
    }
    if (res.ok) return;
    const body = await res.text();
    const transient = res.status >= 500 || /57014|statement timeout/i.test(body);
    if (!transient || attempt >= backoff.length) throw new Error(`Supabase upsert failed: HTTP ${res.status} ${body}`);
    console.warn(`[awin] upsert ${rows.length} rows HTTP ${res.status} — retry ${attempt + 1}/${backoff.length}`);
    await new Promise((r) => setTimeout(r, backoff[attempt]));
  }
}

/**
 * Existing AWIN deals' verifier/enrichment-owned fields, keyed by product_id.
 * The live-shop verifier owns prices and the gallery enricher tops up sparse
 * galleries, so re-ingesting the (lagging) feed must NOT clobber either — we
 * preserve the stored price for any product we've seen before, and the stored
 * gallery whenever it is RICHER than what the feed ships (the enricher adds
 * merchant images the feed lacks; without this the nightly upsert reverted
 * them until the next ~05:00 enrich pass). description_html needs no
 * preservation: it is never a key in the upsert payload, and PostgREST
 * merge-duplicates only touches payload columns.
 */
async function fetchExistingPrices({ supaUrl = SUPABASE_URL, key = KEY, fetchFn = fetch } = {}) {
  const out = new Map();
  const headers = (extra) => ({ apikey: key, Authorization: `Bearer ${key}`, ...extra });
  for (let from = 0; ; from += 1000) {
    const res = await fetchFn(`${supaUrl}/rest/v1/deals?source=eq.awin&select=product_id,slug,product_name,shop_name,category,currency,sale_price,original_price,discount_percent,reference_price_basis,last_verified,last_verify_outcome,gallery,hidden,first_published_at&order=product_id.asc`,
      { headers: headers({ Range: `${from}-${from + 999}` }) });
    if (!res.ok) throw new Error(`read existing failed: HTTP ${res.status} ${await res.text()}`);
    const rows = await res.json();
    for (const r of rows) {
      out.set(r.product_id, {
        slug: r.slug || null,
        product_name: r.product_name || '',
        shop_name: r.shop_name || '',
        category: r.category || null,
        currency: r.currency || null,
        sale_price: Number(r.sale_price),
        original_price: Number(r.original_price),
        discount_percent: Number(r.discount_percent),
        reference_price_basis: r.reference_price_basis || null,
        last_verified: r.last_verified || null,
        last_verify_outcome: r.last_verify_outcome || null,
        gallery: Array.isArray(r.gallery) ? r.gallery : null,
        hidden: r.hidden === undefined ? Number(r.discount_percent) <= 0 : Boolean(r.hidden),
        first_published_at: r.first_published_at || null,
      });
    }
    if (rows.length < 1000) break;
  }
  return out;
}

function planIngestMerge(retainedAll, existing, { runNow = new Date(), staleAdvIds = new Set() } = {}) {
  const all = retainedAll || [];
  let preserved = 0;
  let galleriesKept = 0;
  let verificationReset = 0;
  const staleDiscountDemoteIds = new Set();
  const resetVerifyIds = new Set();

  const usedSlugs = new Map();
  if (existing && typeof existing.entries === 'function') {
    for (const [pid, e] of existing.entries()) {
      if (e && e.slug) usedSlugs.set(e.slug, pid);
    }
  }

  for (const d of all) {
    const e = existing && typeof existing.get === 'function' ? existing.get(d.product_id) : null;
    if (e && e.slug) {
      d.slug = e.slug;
    } else {
      let candidateSlug = d.slug || buildCollisionSafeDealSlug(d.product_name, d.product_id);
      const owner = usedSlugs.get(candidateSlug);
      if (owner && owner !== d.product_id) {
        const digest12 = crypto.createHash('sha256').update(String(d.product_id), 'utf8').digest('hex').slice(0, 12);
        candidateSlug = `${candidateSlug}-h${digest12}`;
      }
      d.slug = candidateSlug;
      usedSlugs.set(candidateSlug, d.product_id);
    }
    if (!e) continue;
    const verifiedMs = e.last_verified ? Date.parse(e.last_verified) : NaN;
    const outcomeValid = e.last_verify_outcome === 'ok-live' || e.last_verify_outcome === 'no-discount';
    const freshVerified =
      outcomeValid &&
      Number.isFinite(verifiedMs) &&
      verifiedMs >= (runNow.getTime() - PRICE_FREEZE_TTL_MS) &&
      verifiedMs <= (runNow.getTime() + 300_000);
    const sameCurrency =
      !e.currency || !d.currency || String(e.currency).toUpperCase() === String(d.currency).toUpperCase();
    if (freshVerified && sameCurrency && Number.isFinite(e.sale_price)) {
      d.sale_price = e.sale_price;
      d.original_price = e.original_price;
      d.discount_percent = e.discount_percent;
      d.reference_price_basis = e.reference_price_basis ?? null;
      preserved++;
    } else {
      if (Number(d.discount_percent) <= 0 && Number(e.discount_percent) > 0) {
        staleDiscountDemoteIds.add(d.product_id);
      }
      const priceOrCurrencyChanged =
        !sameCurrency ||
        !Number.isFinite(e.sale_price) ||
        Math.abs(Number(d.sale_price) - Number(e.sale_price)) > 0.004 ||
        (Number.isFinite(e.original_price) && Math.abs(Number(d.original_price) - Number(e.original_price)) > 0.004);
      const hadPositiveVerify =
        e.last_verify_outcome === 'ok-live' ||
        e.last_verify_outcome === 'no-discount' ||
        (!e.last_verify_outcome && Boolean(e.last_verified));
      if (priceOrCurrencyChanged && hadPositiveVerify) {
        // Invalidate stale positive price verification without erasing negative availability evidence ('out-of-stock', 'gone').
        resetVerifyIds.add(d.product_id);
        verificationReset++;
      }
    }
    if (e.gallery && e.gallery.length > (d.gallery?.length ?? 0)) {
      d.gallery = e.gallery;
      galleriesKept++;
    }
  }

  const updates = [];
  const updatesResetVerify = [];
  const hiddenNew = [];
  const hiddenResetVerify = [];
  for (const d of all) {
    const existingRow = existing && typeof existing.get === 'function' ? existing.get(d.product_id) : null;
    const hasExisting = Boolean(existingRow);
    const knownUnavailable =
      existingRow &&
      (existingRow.last_verify_outcome === 'out-of-stock' || existingRow.last_verify_outcome === 'gone');
    const mustHide =
      isRowCategoryDefaulted(d) ||
      (!hasExisting && shouldHideNewDeal(d, staleAdvIds)) ||
      staleDiscountDemoteIds.has(d.product_id) ||
      Boolean(knownUnavailable);
    const mustResetVerify = resetVerifyIds.has(d.product_id);
    if (mustHide) {
      if (mustResetVerify) {
        hiddenResetVerify.push({ ...d, hidden: true, last_verified: null, last_verify_outcome: null });
      } else {
        hiddenNew.push({ ...d, hidden: true });
      }
    } else if (mustResetVerify) {
      updatesResetVerify.push({ ...d, last_verified: null, last_verify_outcome: null });
    } else {
      updates.push(d);
    }
  }

  return {
    updates,
    updatesResetVerify,
    hiddenNew,
    hiddenResetVerify,
    preserved,
    galleriesKept,
    verificationReset,
  };
}

// ── main ───────────────────────────────────────────────────────────────────────
if (IS_MAIN) {
  if (!FEED_URL) {
    console.error('AWIN_FEED_URL is not set. Put the AWIN datafeed download URL in .env.local or the environment.');
    process.exit(1);
  }
  main().catch((e) => { console.error('\n[awin] FAILED:', e.message); process.exit(1); });
}

async function main() {
  let idx = null;
  let mainCollect = null;
  const fillRates = new FillRates();
  let scanned = 0, kept = 0, upserted = 0, rejectedCidInvalidIds = 0;
  const byCategory = new Map(), byMerchant = new Map();
  const legacyScannedById = new Map(); // merchant_id → rows seen in the cid feed (pre-gate)
  const samples = [];
  let batch = [];
  const t0 = Date.now();
  const runNow = new Date();

  async function flush() {
    if (!DO_UPSERT || batch.length === 0) { batch = []; return; }
    await upsertBatch(batch);
    upserted += batch.length;
    batch = [];
  }

  console.log(`[awin] downloading feed → filtering (country=${COUNTRY}, currency=${[...ALLOWED_CURRENCIES].join(',')}, upsert=${DO_UPSERT}${LIMIT ? `, limit=${LIMIT}` : ''})…`);

  let capped = false;
  let feedBytes = await ingest(FEED_URL,
    (header) => {
      const names = header.map((name) => name.replace(/^\uFEFF/, ''));
      idx = Object.fromEntries(names.map((name, i) => [name, i]));
      // cid feed = many advertisers in one stream; per-column fill is tracked
      // under the aggregate 'cid' bucket (per-fid feeds report per-advertiser).
      mainCollect = makeAttrCollector(names, 'legacy', (col) => fillRates.bump('cid', col));
    },
    (cols) => {
      if (capped) return;
      scanned++;
      const g = (k) => {
        const rawVal = idx[k] !== undefined ? String(cols[idx[k]] ?? '') : '';
        return UNTOUCHED_FEED_ID_COLS.has(k) ? rawVal : repairMojibake(rawVal);
      };
      // Per-merchant scan counts (BEFORE the deal gate) — the coverage watchdog
      // uses these to tell "scanned but nothing discounted" (fine, v1 drops
      // non-deals) from "absent from the feed entirely" (a genuine gap).
      const scanMid = g('merchant_id').trim();
      if (scanMid) legacyScannedById.set(scanMid, (legacyScannedById.get(scanMid) || 0) + 1);
      const capCfg = HIGH_EV_ALLOWLIST_CAPS[scanMid];
      const deal = normalizeRow(g, mainCollect, {
        allowZeroDiscount: Boolean(capCfg),
        minZeroDiscountPrice: capCfg ? capCfg.minPrice : 80,
        now: runNow,
        onInvalidProductId: () => {
          rejectedCidInvalidIds++;
        },
      });
      if (!deal) return;
      kept++;
      fillRates.row('cid');
      batch.push(deal);
      if (LIMIT && kept >= LIMIT) capped = true;
    },
  );

  let legacyRows = batch; batch = [];

  const existing = DO_UPSERT ? await fetchExistingPrices() : new Map();

  // ── ingest-v2: enhanced (Google-format) feeds — see audit/2026-07-16 ────────
  // Skipped on --limit smoke runs; a failure here never sinks the legacy pass.
  let feedListPass = null;
  if (ENHANCED && !LIMIT) {
    try { feedListPass = await runFeedListFeeds({ byCategory, byMerchant, fillRates }, { now: runNow, existing }); }
    catch (e) { console.error('::error::[awin] feed-list pass FAILED (cid ingest unaffected):', e.message); }
  }
  let excludedLegacy = 0;
  if (feedListPass && feedListPass.advertiserIds.size) {
    // Advertisers consumed per-fid (both formats) are dropped from the cid
    // pass so the two acquisition paths never double-publish one advertiser.
    const before = legacyRows.length;
    legacyRows = legacyRows.filter((r) => !feedListPass.advertiserIds.has(String(r.merchant_id || '')));
    excludedLegacy = before - legacyRows.length;
  }
  const preCapCidRows = [...legacyRows];
  // Apply consistent per-merchant caps & high-EV slices on the cid pass too.
  legacyRows = applyMerchantCapsAndSlices(legacyRows);
  for (const deal of legacyRows) {
    byCategory.set(deal.category, (byCategory.get(deal.category) || 0) + 1);
    byMerchant.set(deal.shop_name, (byMerchant.get(deal.shop_name) || 0) + 1);
    if (samples.length < 8) samples.push({
      name: deal.product_name.slice(0, 42), price: deal.sale_price, was: deal.original_price,
      pct: deal.discount_percent, cur: deal.currency, cat: deal.category, shop: deal.shop_name,
    });
  }
  kept = legacyRows.length;
  if (feedListPass) {
    feedBytes += Number(feedListPass.feedBytes) || 0;
    kept += feedListPass.rows.length + feedListPass.enhancedRows.length;
    for (const f of feedListPass.perFeed) {
      console.log(`[awin] feed ${f.advertiser} (${f.feed}, ${f.format}): scanned ${f.scanned}, kept ${f.kept}${f.error ? ` — ERROR: ${f.error}` : ''}`);
    }
    if (excludedLegacy) console.log(`[awin] feed-list pass: skipped ${excludedLegacy} cid rows from per-fid advertisers`);
    if (feedListPass.unmapped.size) {
      console.log('[awin] enhanced: UNMAPPED google categories (fell back):',
        [...feedListPass.unmapped.entries()].map(([p, n]) => `${p} ×${n}`).join(' | '));
    }
    // Per-fid scan counts join the cid pass's (watchdog evidence for both paths).
    for (const [mid, n] of feedListPass.legacyScannedById) {
      legacyScannedById.set(mid, (legacyScannedById.get(mid) || 0) + n);
    }
  }
  const enhancedRows = feedListPass ? feedListPass.enhancedRows : [];
  const retainedAll = [...new Map(
    [...legacyRows, ...(feedListPass ? feedListPass.rows : []), ...enhancedRows]
      .map((r) => [r.product_id, r]),
  ).values()];
  // Evaluate Rule #1 category fall-through statistics on pre-cap deduped candidates so
  // capSub25Rows (which prioritizes non-defaulted rows up to 1,000) can never mask a >50% defaulted merchant.
  const preCapAll = [...new Map(
    [...preCapCidRows, ...(feedListPass && Array.isArray(feedListPass.preCapRows) ? feedListPass.preCapRows : [])]
      .map((r) => [r.product_id, r]),
  ).values()];
  recordRetainedCategoryStats(preCapAll.length > 0 ? preCapAll : retainedAll);

  // Upsert in batches AFTER parsing (the parser callback is synchronous).
  if (DO_UPSERT) {
    const all = retainedAll;
    const upsertedIds = new Set(all.map((r) => r.product_id));
    const staleAdvIds = feedListPass?.staleFeedAdvIds ?? new Set();
    const mergePlan = planIngestMerge(all, existing, { runNow, staleAdvIds });
    const {
      updates,
      updatesResetVerify,
      hiddenNew,
      hiddenResetVerify,
      preserved,
      galleriesKept,
      verificationReset,
    } = mergePlan;
    const total = updates.length + updatesResetVerify.length + hiddenNew.length + hiddenResetVerify.length;
    for (const group of [hiddenNew, hiddenResetVerify, updates, updatesResetVerify]) {
      for (let i = 0; i < group.length; i += BATCH) {
        batch = group.slice(i, i + BATCH);
        await flush();
        process.stdout.write(`\r[awin] upserted ${upserted}/${total}…`);
      }
    }
    process.stdout.write('\n');
    const totalHiddenUpserts = hiddenNew.length + hiddenResetVerify.length;
    if (totalHiddenUpserts) console.log(`[awin] enhanced: ${totalHiddenUpserts} products upserted HIDDEN (await verifier-proven discounts)`);
    if (verificationReset) console.log(`[awin] invalidated stale verification metadata on ${verificationReset} price-changed deal(s)`);

    // Self-heal stale categories on existing deals outside today's feed slice (both visible and hidden,
    // so verify-awin cannot later un-hide a hidden row under a stale pre-rule category).
    const recatBySlug = new Map();
    for (const [pid, e] of existing.entries()) {
      if (upsertedIds.has(pid)) continue;
      const targetCat = advertiserCategory(e.shop_name) || nameOverrideCategory(e.product_name);
      if (targetCat && targetCat !== e.category) {
        if (!recatBySlug.has(targetCat)) recatBySlug.set(targetCat, []);
        recatBySlug.get(targetCat).push(pid);
      }
    }
    let recatTotal = 0;
    for (const [targetCat, pids] of recatBySlug.entries()) {
      for (let i = 0; i < pids.length; i += 100) {
        const chunk = pids.slice(i, i + 100).filter(isValidPostgrestPrintableId);
        if (chunk.length === 0) continue;
        const inFilter = chunk.map((id) => quotePostgrestInValue(id, 'ingest-awin')).join(',');
        try {
          const rRes = await fetch(
            `${SUPABASE_URL}/rest/v1/deals?product_id=in.(${encodeURIComponent(inFilter)})`,
            {
              method: 'PATCH',
              headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
              body: JSON.stringify({ category: targetCat }),
            },
          );
          if (rRes.ok) {
            recatTotal += chunk.length;
          } else {
            console.warn(`[awin] category self-heal PATCH (${targetCat}) failed: HTTP ${rRes.status}`);
          }
        } catch (err) {
          console.warn(`[awin] category self-heal PATCH (${targetCat}) threw: ${err?.message || err}`);
        }
      }
    }
    if (recatTotal > 0) console.log(`[awin] self-healed stale category on ${recatTotal} existing visible deal(s)`);

    // Persist the run summary for the coverage watchdog (programmes-sync reads
    // it at 04:30 to reconcile "what the ingest actually consumed" against the
    // feed list and the DB). Best-effort like the feed-size metric: a failure
    // here surfaces as a watchdog red ("no ingest summary"), never a run fail.
    // ONLY full runs write it: a manual --limit smoke or --no-enhanced run must
    // not clobber the nightly evidence with a fresh-but-partial snapshot.
    if (LIMIT || !ENHANCED) {
      console.log('[awin] partial run (--limit/--no-enhanced) — ingest summary NOT recorded');
    } else try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/ops_metrics?on_conflict=key`, {
        method: 'POST',
        headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify([{
          key: 'awin_ingest_summary',
          value: kept,
          recorded_at: new Date().toISOString(),
          meta: {
            ranAt: new Date().toISOString(),
            scanned, kept, upserted, excludedLegacy,
            hiddenNew: hiddenNew.length + hiddenResetVerify.length,
            feeds: feedListPass ? feedListPass.perFeed : null,
            enhancedUnmapped: feedListPass ? Object.fromEntries(feedListPass.unmapped) : null,
            legacyScannedById: Object.fromEntries(legacyScannedById),
          },
        }]),
      });
      if (!res.ok) console.warn(`[awin] ingest-summary metric write failed: HTTP ${res.status}`);
      else console.log('[awin] ingest summary recorded for the coverage watchdog');
    } catch (e) {
      console.warn('[awin] ingest-summary metric write failed:', e.message);
    }
    if (!LIMIT && ENHANCED && feedListPass) {
      try {
        const staleRes = await fetch(`${SUPABASE_URL}/rest/v1/ops_metrics?on_conflict=key`, {
          method: 'POST',
          headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
          body: JSON.stringify([{
            key: 'awin_stale_feeds',
            value: feedListPass.staleFeeds.length,
            recorded_at: new Date().toISOString(),
            meta: {
              ranAt: new Date().toISOString(),
              staleThresholdDays: STALE_FEED_DAYS,
              advertiserIds: [...feedListPass.staleFeedAdvIds],
              feeds: feedListPass.staleFeeds,
            },
          }]),
        });
        if (!staleRes.ok) console.warn(`[awin] stale-feeds metric write failed: HTTP ${staleRes.status}`);
        else console.log(`[awin] recorded ${feedListPass.staleFeeds.length} stale feed(s) (> ${STALE_FEED_DAYS}d)`);
      } catch (e) {
        console.warn('[awin] stale-feeds metric write failed:', e.message);
      }
    }
    // [FR-2.1/EC-5] per-advertiser column fill-rates over kept rows.
    for (const line of fillRates.logLines()) console.log(line);
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/ops_metrics?on_conflict=key`, {
        method: 'POST',
        headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify([{ key: 'awin_fill_rates', value: fillRates.byAdv.size, recorded_at: new Date().toISOString(), meta: fillRates.summary() }]),
      });
      if (!res.ok) console.warn(`[awin] fill-rate metric write failed: HTTP ${res.status}`);
    } catch (e) { console.warn('[awin] fill-rate metric write failed:', e.message); }
    console.log(`[awin] preserved verified prices for ${preserved} existing deals; feed price used for ${all.length - preserved} new ones`);
    console.log(`[awin] kept ${galleriesKept} enriched galleries (richer than the feed's)`);

    // Stale-hide: this upsert refreshed last_updated for every deal still in the
    // feed, and the daily verifier touches every deal it can confirm live. So a
    // row untouched for 3+ days has BOTH dropped out of the feed AND been
    // unverifiable — hide it (not delete: it un-hides automatically if the
    // verifier later confirms it live again).
    const cutoff = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const staleRes = await fetch(
      `${SUPABASE_URL}/rest/v1/deals?source=eq.awin&hidden=eq.false&last_updated=lt.${encodeURIComponent(cutoff)}`,
      {
        method: 'PATCH',
        headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal,count=exact' }),
        body: JSON.stringify({ hidden: true }),
      },
    );
    if (!staleRes.ok) throw new Error(`stale-hide failed: HTTP ${staleRes.status} ${await staleRes.text()}`);
    const staleCount = (staleRes.headers.get('content-range') || '').split('/')[1] || '0';
    console.log(`[awin] stale-hide: ${staleCount} deals unseen for 3+ days hidden`);

    // TH-3 enforcement [Q-8, docs/specs/pdp-full-content]: a visible row with
    // NO description data (feed empty AND nothing captured) is an incomplete
    // PDP — completeness invariants gate publication. It un-hides the moment
    // either source supplies a description (feed refresh or verifier capture
    // promoting it back through the normal paths).
    const th3Res = await fetch(
      `${SUPABASE_URL}/rest/v1/deals?hidden=eq.false&description_html=is.null&or=(description.is.null,description.eq.)`,
      {
        method: 'PATCH',
        headers: supaHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal,count=exact' }),
        body: JSON.stringify({ hidden: true }),
      },
    );
    if (!th3Res.ok) console.warn(`[awin] TH-3 enforcement failed: HTTP ${th3Res.status}`);
    else console.log(`[awin] TH-3 enforcement: ${(th3Res.headers.get('content-range') || '').split('/')[1] || '0'} visible no-description deals hidden`);

    try {
      const pm = await matchAndUnlockAllowlistDeals({
        supabaseUrl: SUPABASE_URL,
        serviceRoleKey: KEY,
        allowlistIds: HIGH_EV_LEGACY_ALLOWLIST,
        staleFeedAdvIds: feedListPass ? feedListPass.staleFeedAdvIds : undefined,
        dryRun: false,
      });
      console.log(`[awin] promo-match: checked=${pm.checked} matched=${pm.matched} unlocked=${pm.unlocked} skippedStale=${pm.skippedStale} rehidden=${pm.rehidden}`);
    } catch (e) {
      console.warn(`[awin] promo-match failed (non-fatal): ${e.message}`);
    }
  }

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n[awin] done in ${secs}s — scanned ${scanned}, kept ${kept}${DO_UPSERT ? `, upserted ${upserted}` : ' (dry-run, no writes)'}`);
  console.log(`[awin] feed size: ${(feedBytes / (1024 * 1024)).toFixed(1)} MB compressed (network egress)`);
  console.log('\nby category:');
  [...byCategory.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${String(v).padStart(5)}  ${k}`));
  console.log('\nby merchant:');
  [...byMerchant.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, v]) => console.log(`  ${String(v).padStart(5)}  ${k}`));
  console.log('\nsamples:');
  samples.forEach((s) => console.log(`  -${s.pct}%  ${s.price} ${s.cur} (was ${s.was})  [${s.cat}]  ${s.shop} — ${s.name}`));

  // Category fall-through report. Runs on dry-run too — the whole point is to
  // catch a new merchant BEFORE its rows publish, and a dry run is exactly when
  // you would look. Sets the exit code rather than throwing, so the summary
  // above still prints and the upserted data is not rolled back: the rows are
  // already live, and a red run is what gets someone to add the rule.
  // Do NOT exit non-zero here. Failing this step makes GitHub SKIP every step
  // after it — the homepage-hidden sync, the price_history snapshot and the
  // IndexNow ping all stopped for two days (2026-08-21/22) because of exactly
  // that. A category-mapping problem must never halt the data pipeline.
  //
  // Instead drop a marker; a final workflow step reads it and fails the JOB, so
  // the run still goes red and someone still has to add the rule.
  if (reportUncategorised()) {
    try {
      require('node:fs').writeFileSync(UNCATEGORISED_MARKER, 'see the ::error:: annotations above\n');
      console.error(`\n[awin] category rules missing — wrote ${UNCATEGORISED_MARKER}; the job will be failed after the remaining steps run.`);
    } catch (e) {
      // If even the marker cannot be written, fall back to failing loudly here
      // rather than letting the problem pass unnoticed.
      console.error(`[awin] could not write ${UNCATEGORISED_MARKER}: ${e.message}`);
      process.exitCode = 1;
    }
  }

  // Only record the metric on a real (non-dry-run) pass — dry-run's whole
  // point is "preview without writing", and this is a write (to ops_metrics).
  if (DO_UPSERT) {
    await recordFeedBytes(feedBytes, { scanned, kept, upserted });
  }
}

module.exports = {
  runFeedListFeeds,
  fetchExistingPrices,
  normalizeRow,
  isExpiredMhd,
  applyMerchantCapsAndSlices,
  capSub25Rows,
  shouldHideNewDeal,
  extractStaleFeeds,
  planIngestMerge,
  recordRetainedCategoryStats,
  reportUncategorised,
  HIGH_EV_LEGACY_ALLOWLIST,
  HIGH_EV_ALLOWLIST_CAPS,
  HIGH_EV_ZERO_CAP,
  ENHANCED_MERCHANT_ZERO_CAP,
};

// ── tiny .env.local loader (no dependency) ─────────────────────────────────────
function loadEnvLocal() {
  const p = path.join(process.cwd(), '.env.local');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}
