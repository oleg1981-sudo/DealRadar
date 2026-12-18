// Live-shop price/stock verifier — keeps deals honest BETWEEN feed pulls.
//
// AWIN's feed lags the merchant's live store (it can show a price/stock that's
// already wrong). This job checks the REAL shop for each deal and corrects it:
//   - out of stock                  -> HIDE the deal (kept in DB so the next feed
//   - no live discount any more      -> HIDE the deal   ingest can't resurrect it;
//   - product page gone (404)        -> HIDE the deal   un-hidden automatically if
//                                                       it comes back)
//   - price / compare-at changed     -> update price + recompute discount
//   - checked & unchanged (visible)  -> touch last_updated (liveness heartbeat the
//                                       ingest's stale-hide relies on)
//
// CONTENT CAPTURE [FR-1.1/FR-1.2, docs/specs/pdp-full-content]: the same fetch
// that verifies the price carries the merchant's full gallery + rich description
// — they are captured for EVERY fetched row (hidden included) in the same PATCH.
//
// WRITE CLASSES [M2 amendment 2026-07-19, docs/specs/url-structure/2026-07-08_v2/
// amendment-2026-07-19_write-classes.md]:
//   liveness  (price/stock/visibility changes, verified-alive VISIBLE rows)
//             -> bumps last_updated (+ last_verified)
//   content   (gallery/description_html/attrs on rows that stay hidden)
//             -> last_verified ONLY — a content save is NOT proof of life and
//                must never resurrect an expired deal or feed stale-hide.
// Hidden rows that stay hidden get last_verified only (sweep watermark), never
// a last_updated bump.
//
// AWIN merchants are Shopify, which exposes product data at `…/products/<handle>`:
//   .js   → live price + compare_at + AVAILABILITY + images (cents)  ← preferred
//   .json → live price + compare_at + images only (no stock)         ← fallback
// Some stores aggressively rate-limit/bot-block these. The verifier is therefore
// BEST-EFFORT and respectful: per-host pacing, a single gentle retry, and it
// ABANDONS a host that keeps blocking. Per-host outcomes are persisted to
// public.fetch_outcomes [FR-1.3] — the harness's block-list evidence.
//
// Dependency-free (Node built-ins + Supabase REST). Reads deals from Supabase.
// Run on a daily cron (see .github/workflows/verify-awin.yml).
//
//   node scripts/verify-awin.cjs                 # dry-run: report what would change
//   node scripts/verify-awin.cjs --apply         # write updates + removals
//   node scripts/verify-awin.cjs --limit 50      # check only N (smoke test)
//   node scripts/verify-awin.cjs --max-minutes 110  # soft wall-clock budget
//
// Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
'use strict';

const fs = require('fs');
const path = require('path');
const { reduceMerchantHtml } = require('./lib/description.cjs');
const { extractPageContent, jsonLdBlocks } = require('./lib/extractors/page-content.cjs');
const { HIGH_EV_LEGACY_ALLOWLIST, matchAndUnlockAllowlistDeals } = require('./lib/promo-match.cjs');
const {
  encodePostgrestEqValue,
  isValidPostgrestPrintableId,
  quotePostgrestInValue,
  parsePostgrestAffectedResult,
} = require('./lib/product-id.cjs');
const { isSafePublicIp, isSafePublicUrl, safeFetch } = require('./lib/safe-fetch.cjs');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const APPLY = has('--apply');
const LIMIT = parseInt(opt('--limit', '0'), 10) || 0;
const DELAY_MS = parseInt(opt('--delay', '1000'), 10) || 1000;  // pacing per host
const ABANDON_AFTER = 5;                                        // consecutive blocks on a host -> skip the rest
// Soft wall-clock budget: the fetchable sweep (~10k /products/ rows; several
// multi-thousand-page hosts) can never reliably finish exhaustively in one run — stop CLEANLY at the budget
// instead of getting timeout-cancelled (patches flush incrementally; the
// stalest-first order below rotates coverage across runs).
const MAX_MINUTES = parseInt(opt('--max-minutes', '120'), 10) || 0;
const T_START = Date.now();
const overBudget = () => MAX_MINUTES && (Date.now() - T_START) > MAX_MINUTES * 60000;
const DEADLINE = parseInt(opt('--deadline', '0'), 10) || 0;     // Unix epoch timestamp (ms) to stop
// Capture provenance [EC-1]: which verify run last wrote content for a row.
const RUN_ID = `verify-${new Date().toISOString().replace(/[:.]/g, '-')}`;

// Incremental write queue globals
let pendingPatches = [];
let pendingTouches = [];        // liveness heartbeat (visible verified-alive rows)
let pendingVerifiedOnly = [];   // content-class watermark (hidden rows that stay hidden)
let writePromise = Promise.resolve();
// Patch accounting [FR-3.4/EC-11]: attempted vs committed, one retry each.
let patchesAttempted = 0, patchesCommitted = 0, touchFailures = 0;
// A real browser UA (not a bot string) — same as a price-checking browser would send.
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
  'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
};

if (require.main === module) loadEnvLocal();
// Tolerate a SUPABASE_URL secret that's missing the scheme or has a trailing slash.
function normalizeBaseUrl(u) {
  u = (u || '').trim();
  if (!u) return u;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
const IS_MAIN = require.main === module;
const BASE = normalizeBaseUrl(process.env.SUPABASE_URL);
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if ((!BASE || !KEY) && IS_MAIN) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.'); process.exit(1); }
const SUPA = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round2 = (n) => Math.round(n * 100) / 100;
const hostOf = (u) => { try { return new URL(u).host; } catch { return '?'; } };

const FETCH_TIMEOUT_MS = 15000;

// ── Shopify live lookup ────────────────────────────────────────────────────────
/** GET a URL with per-hop SSRF + DNS checks, one gentle retry on 429. Returns {status, url, json} or {status, url, error}. */
async function fetchUrl(url, attempt = 0) {
  const { res, url: finalUrl, error } = await safeFetch(url, { headers: HEADERS, timeoutMs: FETCH_TIMEOUT_MS });
  if (!res) return { status: 0, error: error || 'fetch-failed' };
  if (res.status === 429 && attempt < 1) {
    const ra = parseInt(res.headers.get('retry-after') || '', 10);
    await sleep(Number.isFinite(ra) ? Math.min(ra * 1000, 5000) : 2000);
    return fetchUrl(url, attempt + 1);
  }
  if (!res.ok) return { status: res.status, url: finalUrl, error: `http-${res.status}` };
  try { return { status: res.status, url: finalUrl, json: await res.json() }; } catch { return { status: res.status, url: finalUrl, error: 'bad-json' }; }
}

/** GET a merchant page as text (one gentle 429 retry) — used ONLY for rows
 *  whose product JSON ships no description [FR-1.4/Q-3] or non-Shopify HTML targets. */
async function fetchPageHtml(url, attempt = 0) {
  const { res, error } = await safeFetch(url, { headers: HEADERS, timeoutMs: FETCH_TIMEOUT_MS });
  if (!res || error) return { html: null, status: 0 };
  if (res.status === 429 && attempt < 1) { await sleep(2000); return fetchPageHtml(url, attempt + 1); }
  if (!res.ok) return { html: null, status: res.status };
  try { return { html: await res.text(), status: res.status }; } catch { return { html: null, status: res.status }; }
}

/** Convert Shopify price fields: `.js` endpoints report integer minor units (cents), `.json` endpoints report major-unit decimal strings. */
function parseShopifyPrice(val, inCents = true) {
  let n;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return null;
    if (inCents && !Number.isInteger(val)) return null;
    n = val;
  } else if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return null;
    if (inCents) {
      if (!/^\d+$/.test(s)) return null;
    } else if (!/^\d+(?:\.\d{1,4})?$/.test(s)) {
      return null;
    }
    n = Number(s);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n <= 0) return null;
  return inCents ? n / 100 : n;
}

/**
 * Pick the variant:
 * 1) strictly by `?variant=<id>` when specified in the deal URL;
 * 2) else by unambiguous `deal.merchant_sku` match against variant ID or `v.sku` (returning `null` on contradictory identity when Shopify populates variant SKUs that do not match);
 * 3) else price-closest valid variant (breaking ties conservatively toward explicit `available === false`).
 */
function pickVariant(variants, deal, variantId, inCents = true) {
  if (!variants || !variants.length) return null;
  if (variantId) {
    return variants.find((v) => String(v?.id) === String(variantId)) || null;
  }
  const rawDealSku = deal?.merchant_sku != null ? String(deal.merchant_sku).trim() : '';
  if (rawDealSku) {
    const byId = variants.filter((v) => v?.id != null && String(v.id).trim() === rawDealSku);
    const variantsWithSku = variants.filter((v) => typeof v?.sku === 'string' && v.sku.trim() !== '');
    if (variantsWithSku.length > 0) {
      const dealSkuUpper = rawDealSku.toUpperCase();
      const skuMatches = variantsWithSku.filter((v) => v.sku.trim().toUpperCase() === dealSkuUpper);
      if (skuMatches.length >= 1) {
        // Reject contradictory identity whenever `merchant_sku` also collides with a different variant's numeric ID.
        if (byId.some((idVar) => !skuMatches.includes(idVar))) {
          return null;
        }
      }
      if (skuMatches.length > 1) {
        const hasUnavailable = skuMatches.some((v) => v?.available === false);
        const hasNonUnavailable = skuMatches.some((v) => v?.available !== false);
        // Ambiguous duplicate-SKU variants with conflicting availability cannot be safely certified without an explicit variant ID.
        if (hasUnavailable && hasNonUnavailable) {
          return null;
        }
        const pricedSku = skuMatches.filter((v) => parseShopifyPrice(v?.price, inCents) != null);
        const pool = pricedSku.length > 0 ? pricedSku : skuMatches;
        let best = pool[0];
        let bestDiff = Infinity;
        for (const v of pool) {
          const vPrice = parseShopifyPrice(v?.price, inCents);
          const diff = vPrice != null ? Math.abs(vPrice - Number(deal?.sale_price || 0)) : Infinity;
          if (diff < bestDiff || (diff === bestDiff && v?.available === false)) {
            bestDiff = diff;
            best = v;
          }
        }
        return best;
      }
      if (skuMatches.length === 1) {
        return skuMatches[0];
      }
      if (byId.length === 1) return byId[0];
      // Shopify populated explicit variant SKUs, none matching `deal.merchant_sku` or `variant.id`: do not certify a sibling SKU by price proximity.
      return null;
    }
    if (byId.length === 1) return byId[0];
  }
  if (variants.length === 1) return variants[0];
  const priced = variants.filter((v) => parseShopifyPrice(v?.price, inCents) != null);
  if (!priced.length) return variants[0];
  if (priced.length === 1) return priced[0];
  let best = priced[0], bestDiff = Infinity;
  for (const v of priced) {
    const vPrice = parseShopifyPrice(v.price, inCents);
    const diff = Math.abs(vPrice - Number(deal?.sale_price || 0));
    if (diff < bestDiff || (diff === bestDiff && v?.available === false)) {
      bestDiff = diff;
      best = v;
    }
  }
  return best;
}

/** Normalize a Shopify images array (strings or {src}) to https URLs. */
function normalizeImages(images) {
  return (images || [])
    .map((i) => (typeof i === 'string' ? i : i?.src || ''))
    .map((i) => (i.startsWith('//') ? `https:${i}` : i))
    .filter((i) => /^https:\/\//.test(i));
}

function toState(obj, v, hasStock, inCents = true) {
  // Never inherit product-level `obj.available`: on multi-variant Shopify payloads, `obj.available === true`
  // only means *some* sibling variant is in stock, not the selected variant `v`.
  const explicitAvail = typeof v?.available === 'boolean' ? v.available : null;
  const price = parseShopifyPrice(v?.price, inCents);
  const validPrice = price != null && Number.isFinite(price) && price > 0 ? price : null;
  // Preserve authoritative variant-level unavailability (`available === false`) BEFORE requiring a numeric price
  // so sold-out `.json`/`.js` variants with `price: null` hide as `out-of-stock` instead of returning `no-price`.
  if (validPrice == null) {
    if (explicitAvail === false) {
      return {
        ok: true,
        available: false,
        price: null,
        compareAt: null,
        descriptionHtml: typeof obj?.body_html === 'string' ? obj.body_html : typeof obj?.description === 'string' ? obj.description : null,
        images: normalizeImages(obj?.images),
      };
    }
    return { error: 'no-price' };
  }
  return {
    ok: true,
    // Preserve explicit variant-level `available === false` even on `.json` fallback payloads so an explicitly
    // unavailable variant is never normalized to `null` and certified `ok-live`.
    available: hasStock ? explicitAvail : (explicitAvail === false ? false : null),
    price: validPrice,
    compareAt: parseShopifyPrice(v?.compare_at_price, inCents),
    // The merchant's full rendered product description — the same rich HTML the
    // merchant PDP shows (`description` on the .js payload, `body_html` on .json).
    // Fetched here anyway for the price check; capturing it costs nothing extra.
    descriptionHtml:
      (typeof obj.description === 'string' && obj.description.trim() && obj.description) ||
      (typeof obj.body_html === 'string' && obj.body_html.trim() && obj.body_html) || null,
    // The merchant's full gallery [FR-1.1] — previously discarded, then re-fetched
    // by enrich-galleries.cjs; now captured in the same pass.
    images: normalizeImages(obj.images),
  };
}

const isShopifyProductUrl = (u) => /\/products\/[^/?#]+/.test(u || '');

function unwrapTrackerUrl(u) {
  try {
    const url = new URL(u);
    for (const key of ['redirect', 'url', 'dest', 'destination', 'deeplink', 'ued', 'r']) {
      let v = url.searchParams.get(key);
      if (!v) continue;
      for (let i = 0; i < 2 && !/^https?:\/\//i.test(v); i++) v = decodeURIComponent(v);
      if (/^https?:\/\//i.test(v)) return v;
    }
  } catch { /* malformed URL — probe as-is */ }
  return u;
}

function parsePriceNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  let s = String(raw || '').replace(/[^\d.,]/g, '').trim();
  if (!s) return null;
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(s)) s = s.replace(/,/g, '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseAvailabilityMarker(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/OutOfStock|SoldOut|Discontinued|\bout[\s_-]*of[\s_-]*stock\b|\bsold[\s_-]*out\b|\bnicht\s+(?:auf\s+lager|verf[üu]gbar|lieferbar)\b|\bausverkauft\b/i.test(s)) return false;
  if (/InStock|LimitedAvailability|OnlineOnly|PreOrder|\bin[\s_-]*stock\b|\bauf\s+lager\b|\bsofort\s+lieferbar\b/i.test(s)) return true;
  return null;
}

function readMetaAttribute(html, key, attrName = 'content') {
  const tags = String(html || '').match(/<(?:meta|link)\b[^>]*>/gi) || [];
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRe = new RegExp(`(?:property|name|itemprop)=["']${escaped}["']`, 'i');
  const valRe = new RegExp(`${attrName}=["']([^"']+)["']`, 'i');
  for (const tag of tags) {
    if (!keyRe.test(tag)) continue;
    const m = valRe.exec(tag);
    if (m) return m[1].trim();
  }
  return null;
}

function normalizeJsonLdType(t) {
  if (typeof t !== 'string') return '';
  return t.trim().replace(/^https?:\/\/(?:www\.)?schema\.org\//i, '');
}

function readSchemaCondition(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) return val.map(readSchemaCondition).filter(Boolean).join(' ');
  if (typeof val === 'object') {
    return String(val['@id'] ?? val.id ?? val.url ?? val.name ?? val.value ?? '').trim();
  }
  return String(val).trim();
}

const NON_NEW_CONDITION_RE = /(?:UsedCondition|RefurbishedCondition|DamagedCondition|B-?Ware|Gebraucht)/i;
const EXPLICIT_NEW_CONDITION_RE = /(?:(?:^|\/)NewCondition\b|\bNeuware\b)/i;

function collectJsonLdOffers(node, out = [], inherited = {}) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdOffers(item, out, inherited);
    return out;
  }
  const nodeCondition = readSchemaCondition(node.itemCondition);
  const nextInherited = {
    sku: node.sku ?? inherited.sku ?? null,
    mpn: node.mpn ?? inherited.mpn ?? null,
    priceCurrency: node.priceCurrency ?? inherited.priceCurrency ?? null,
    itemCondition:
      inherited.itemCondition && NON_NEW_CONDITION_RE.test(inherited.itemCondition)
        ? inherited.itemCondition
        : (nodeCondition || inherited.itemCondition || null),
  };
  const rawTypes = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  const types = rawTypes.map(normalizeJsonLdType).filter(Boolean);
  if (types.includes('Offer') || types.includes('AggregateOffer')) {
    if (Array.isArray(node.offers)) {
      collectJsonLdOffers(node.offers, out, nextInherited);
    } else {
      out.push({ node, inherited: nextInherited, isAggregate: types.includes('AggregateOffer') });
    }
    return out;
  }
  if (types.includes('Product') || types.includes('ProductGroup')) {
    if (node.offers) collectJsonLdOffers(node.offers, out, nextInherited);
    if (Array.isArray(node.hasVariant)) {
      for (const v of node.hasVariant) {
        if (v && typeof v === 'object') {
          const varCondition = readSchemaCondition(v.itemCondition);
          const varInherited = {
            sku: v.sku ?? nextInherited.sku,
            mpn: v.mpn ?? nextInherited.mpn,
            priceCurrency: v.priceCurrency ?? nextInherited.priceCurrency,
            itemCondition:
              nextInherited.itemCondition && NON_NEW_CONDITION_RE.test(nextInherited.itemCondition)
                ? nextInherited.itemCondition
                : (varCondition || nextInherited.itemCondition || null),
          };
          if (v.offers) collectJsonLdOffers(v.offers, out, varInherited);
        }
      }
    }
  }
  return out;
}

function isPlausibleLivePrice(price, targetPrice) {
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) return true;
  return Math.abs(price - targetPrice) <= targetPrice * 0.35;
}

function isPlausibleSkuMatchedPrice(price, targetPrice) {
  if (!Number.isFinite(targetPrice) || targetPrice <= 0) return true;
  // Wide 0.25x..4.0x band allows genuine ±50% merchant price changes on an exact SKU while rejecting
  // 1000x unit/separator parsing glitches (e.g. "1.299" parsed as €1.30 on a €1,299 product).
  return price >= targetPrice * 0.25 && price <= targetPrice * 4.0;
}

function normIdentifier(val) {
  return String(val || '').trim().toLowerCase();
}

function evaluateOfferIdentity(dealSku, dealMpn, dealModel, offerSku, offerMpn) {
  const hasDealIds = Boolean(dealSku || dealMpn || dealModel);
  const hasOfferIds = Boolean(offerSku || offerMpn);
  if (!hasDealIds || !hasOfferIds) {
    return { matched: false, conflict: false };
  }

  let matched = false;
  let conflict = false;

  if (dealSku && offerSku) {
    if (dealSku === offerSku) matched = true;
    else conflict = true;
  }
  if (dealMpn && offerMpn) {
    if (dealMpn === offerMpn) matched = true;
    else conflict = true;
  } else if (!dealMpn && dealModel && offerMpn) {
    if (dealModel === offerMpn) matched = true;
    else conflict = true;
  }

  // Fallback cross-field check ONLY when the corresponding field is absent on one side (never overriding an explicit conflict).
  if (!conflict && !matched) {
    if (dealSku && !offerSku && !dealMpn && offerMpn) {
      if (dealSku === offerMpn) matched = true;
      else conflict = true;
    } else if (!dealSku && offerSku && (dealMpn || dealModel) && !offerMpn) {
      if (offerSku === dealMpn || offerSku === dealModel) matched = true;
      else conflict = true;
    } else {
      conflict = true;
    }
  }

  return { matched: !conflict && matched, conflict };
}

function extractHtmlOfferState(html, deal = {}) {
  const expectedCurrency = deal.currency ? String(deal.currency).trim().toUpperCase() : null;
  const targetPrice = Number(deal.sale_price);
  const dealSku = normIdentifier(deal.merchant_sku);
  const dealMpn = normIdentifier(deal.mpn);
  const dealModel = normIdentifier(deal.model_number);
  const candidates = [];
  const unpricedUnavailableCandidates = [];
  const unpricedAvailableCandidates = [];
  let nonConflictingOfferCount = 0;
  let sawJsonLdOffers = false;
  let sawNonNewSkuOffer = false;

  for (const block of jsonLdBlocks(html)) {
    for (const entry of collectJsonLdOffers(block)) {
      sawJsonLdOffers = true;
      const offer = entry.node;
      // Skip multi-price AggregateOffer ranges (e.g. lowPrice €19 accessory .. highPrice €400 main product).
      if (entry.isAggregate && offer.lowPrice != null && offer.highPrice != null) {
        const lp = parsePriceNumber(offer.lowPrice);
        const hp = parsePriceNumber(offer.highPrice);
        if (lp != null && hp != null && Math.round(lp * 100) !== Math.round(hp * 100)) continue;
      }

      const available = parseAvailabilityMarker(offer.availability);
      const offerSku = normIdentifier(offer.sku ?? entry.inherited.sku);
      const offerMpn = normIdentifier(offer.mpn ?? entry.inherited.mpn);
      const identity = evaluateOfferIdentity(dealSku, dealMpn, dealModel, offerSku, offerMpn);
      if (identity.conflict) {
        continue;
      }
      const skuMatch = identity.matched;

      // Reject explicitly non-new itemCondition offers (whether on Product, ProductGroup, Variant, or Offer,
      // and whether expressed as a string URL or JSON-LD `@id` object) so second-hand/refurbished/damaged
      // listings never certify a new-condition affiliate feed price.
      const offerCondition = readSchemaCondition(offer.itemCondition);
      const inheritedCondition = readSchemaCondition(entry.inherited.itemCondition);
      if (NON_NEW_CONDITION_RE.test(offerCondition) || NON_NEW_CONDITION_RE.test(inheritedCondition)) {
        if (skuMatch) sawNonNewSkuOffer = true;
        continue;
      }
      const explicitNewCondition =
        EXPLICIT_NEW_CONDITION_RE.test(offerCondition) || EXPLICIT_NEW_CONDITION_RE.test(inheritedCondition);

      const specs = Array.isArray(offer.priceSpecification)
        ? offer.priceSpecification
        : offer.priceSpecification ? [offer.priceSpecification] : [];

      const saleSpec = specs.find((sp) => !/ListPrice|StrikethroughPrice|SRP|MSRP/i.test(String(sp?.priceType || ''))) || null;
      let price = null;
      let priceNodeCurrency = offer.priceCurrency ?? entry.inherited.priceCurrency ?? null;
      if (offer.price != null) {
        price = parsePriceNumber(offer.price);
      } else if (!entry.isAggregate && offer.lowPrice != null) {
        price = parsePriceNumber(offer.lowPrice);
      } else if (entry.isAggregate && offer.lowPrice != null) {
        price = parsePriceNumber(offer.lowPrice);
      } else if (saleSpec && saleSpec.price != null) {
        price = parsePriceNumber(saleSpec.price);
        priceNodeCurrency = saleSpec.priceCurrency ?? priceNodeCurrency;
      }

      if (price == null) {
        if (
          available === false &&
          (!expectedCurrency || !priceNodeCurrency || String(priceNodeCurrency).trim().toUpperCase() === expectedCurrency)
        ) {
          nonConflictingOfferCount++;
          unpricedUnavailableCandidates.push({
            price: null,
            compareAt: null,
            referenceBasis: null,
            available: false,
            skuMatch,
          });
        } else {
          nonConflictingOfferCount++;
          if (skuMatch) {
            unpricedAvailableCandidates.push({
              price: null,
              compareAt: null,
              referenceBasis: null,
              available: available !== false,
              skuMatch: true,
            });
          }
        }
        continue;
      }
      if (expectedCurrency && (!priceNodeCurrency || String(priceNodeCurrency).trim().toUpperCase() !== expectedCurrency)) {
        continue;
      }
      nonConflictingOfferCount++;

      let compareAt = null;
      let referenceBasis = 'merchant_previous';
      for (const sp of specs) {
        const pt = String(sp?.priceType || '');
        if (/ListPrice|StrikethroughPrice|SRP|MSRP/i.test(pt)) {
          const spCur = sp?.priceCurrency
            ? String(sp.priceCurrency).trim().toUpperCase()
            : (priceNodeCurrency ? String(priceNodeCurrency).trim().toUpperCase() : null);
          if (expectedCurrency && (!spCur || spCur !== expectedCurrency)) continue;
          const listVal = parsePriceNumber(sp?.price);
          // Guard against >85% bogus compare-at ratios (e.g. ListPrice 800 vs price 80).
          if (listVal && listVal > price && listVal <= price * 6.67) {
            compareAt = listVal;
            referenceBasis = /SRP|MSRP/i.test(pt) ? 'uvp' : 'merchant_previous';
          }
        }
      }
      candidates.push({ price, compareAt, referenceBasis, available, skuMatch, explicitNewCondition });
    }
  }

  let chosen = null;
  const unpricedSkuUnavailable = unpricedUnavailableCandidates.filter((c) => c.skuMatch);
  const pricedSkuOffers = candidates.filter((c) => c.skuMatch);
  const allSkuOffers = [...pricedSkuOffers, ...unpricedSkuUnavailable, ...unpricedAvailableCandidates];
  const hasConflictingSkuAvailability =
    allSkuOffers.some((c) => c.available === false) && allSkuOffers.some((c) => c.available !== false);
  const skuPriceCents = pricedSkuOffers
    .map((c) => Math.round(c.price * 100))
    .filter((cents) => Number.isFinite(cents));
  const hasConflictingSkuPrices =
    skuPriceCents.length > 1 && Math.max(...skuPriceCents) !== Math.min(...skuPriceCents);
  // If a matching SKU shipped a Used/Refurbished/Damaged offer alongside an unlabelled offer (not explicitly NewCondition),
  // refuse to certify the ambiguous unlabelled offer.
  const hasAmbiguousConditionOnSku =
    sawNonNewSkuOffer && pricedSkuOffers.some((c) => !c.explicitNewCondition);
  const hasAnySkuCandidate = allSkuOffers.length > 0 || sawNonNewSkuOffer;
  if (hasConflictingSkuAvailability || hasConflictingSkuPrices || hasAmbiguousConditionOnSku) {
    // Conflicting duplicate-SKU availability, prices, or condition evidence: refuse to certify live.
    chosen = null;
  } else if (candidates.length > 0) {
    const skuMatched = candidates.filter((c) => c.skuMatch && isPlausibleSkuMatchedPrice(c.price, targetPrice));
    if (skuMatched.length === 0 && unpricedSkuUnavailable.length > 0) {
      chosen = unpricedSkuUnavailable[0];
    } else {
      const pool = skuMatched.length > 0
        ? skuMatched
        : hasAnySkuCandidate
          ? []
          : candidates.filter((c) => isPlausibleLivePrice(c.price, targetPrice));
      if (pool.length > 0) {
        pool.sort((a, b) => {
          if (!a.skuMatch && Number.isFinite(targetPrice) && targetPrice > 0) {
            const diffDelta = Math.abs(a.price - targetPrice) - Math.abs(b.price - targetPrice);
            if (Math.abs(diffDelta) > 0.01) return diffDelta;
          }
          const stockDiff = (b.available !== false ? 1 : 0) - (a.available !== false ? 1 : 0);
          if (stockDiff !== 0) return stockDiff;
          if (Number.isFinite(targetPrice) && targetPrice > 0) {
            return Math.abs(a.price - targetPrice) - Math.abs(b.price - targetPrice);
          }
          return a.price - b.price;
        });
        chosen = pool[0];
      }
    }
  } else if (unpricedSkuUnavailable.length > 0) {
    chosen = unpricedSkuUnavailable[0];
  } else if (
    unpricedUnavailableCandidates.length > 0 &&
    unpricedUnavailableCandidates.length === nonConflictingOfferCount
  ) {
    chosen = unpricedUnavailableCandidates[0];
  } else if (!sawJsonLdOffers) {
    // Only fall back to identity-free <meta> tags when the page shipped NO JSON-LD Offer blocks at all;
    // never let page-level <meta> override a rejected JSON-LD SKU/MPN/currency/range conflict.
    const metaCurrency =
      readMetaAttribute(html, 'product:price:currency') ||
      readMetaAttribute(html, 'og:price:currency') ||
      readMetaAttribute(html, 'priceCurrency');
    if (!expectedCurrency || (metaCurrency && metaCurrency.trim().toUpperCase() === expectedCurrency)) {
      const rawMetaPrice =
        readMetaAttribute(html, 'product:price:amount') ||
        readMetaAttribute(html, 'og:price:amount') ||
        readMetaAttribute(html, 'price');
      const price = parsePriceNumber(rawMetaPrice);
      if (price != null && isPlausibleLivePrice(price, targetPrice)) {
        const rawAvail =
          readMetaAttribute(html, 'product:availability') ||
          readMetaAttribute(html, 'og:availability') ||
          readMetaAttribute(html, 'availability', 'href') ||
          readMetaAttribute(html, 'availability', 'content');
        chosen = { price, compareAt: null, referenceBasis: null, available: parseAvailabilityMarker(rawAvail) };
      }
    }
  }

  if (!chosen) return { error: 'no-price' };
  const pc = extractPageContent(html);
  return {
    ok: true,
    available: chosen.available,
    price: chosen.price,
    compareAt: chosen.compareAt,
    referenceBasis: chosen.compareAt ? (chosen.referenceBasis || 'merchant_previous') : null,
    descriptionHtml: pc.descriptionHtml,
    rating: pc.rating,
    images: [],
  };
}

async function liveHtmlState(deal) {
  const targetUrl = unwrapTrackerUrl(deal.merchant_url);
  let u;
  try {
    u = new URL(targetUrl);
  } catch {
    return { error: 'no-product-url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'no-product-url' };

  const pg = await fetchPageHtml(u.toString());
  if (pg.status === 404 || pg.status === 410) return { error: 'gone', httpStatus: pg.status };
  if (pg.status === 403 || pg.status === 429) return { error: 'blocked', blocked: true, httpStatus: pg.status };
  if (!pg.html) return { error: 'unreachable', httpStatus: pg.status || null };

  const state = extractHtmlOfferState(pg.html, deal);
  if (state.error) return { error: state.error, httpStatus: pg.status };
  return state;
}

const NON_SHOPIFY_SWEEP_CAP = 250;

async function fetchNonShopifyTargets({ baseUrl = BASE, supa = SUPA, fetchFn = fetch, limit = NON_SHOPIFY_SWEEP_CAP, nowMs = Date.now() } = {}) {
  const staleFeedAdvIds = new Set();
  let staleMetadataOk = false;
  try {
    const res = await fetchFn(`${baseUrl}/rest/v1/ops_metrics?key=eq.awin_stale_feeds&select=recorded_at,meta`, { headers: supa });
    if (res.ok) {
      const rows = await res.json();
      const row = rows?.[0];
      const meta = row?.meta;
      if (meta && typeof meta === 'object' && (Array.isArray(meta.advertiserIds) || Array.isArray(meta.feeds))) {
        const recMs = row.recorded_at ? Date.parse(row.recorded_at) : (meta.ranAt ? Date.parse(meta.ranAt) : NaN);
        if (Number.isFinite(recMs) && recMs >= nowMs - 48 * 3600 * 1000 && recMs <= nowMs + 300_000) {
          staleMetadataOk = true;
          for (const id of meta?.advertiserIds || []) staleFeedAdvIds.add(String(id));
          for (const f of meta?.feeds || []) {
            if (f?.advertiserId) staleFeedAdvIds.add(String(f.advertiserId));
          }
        }
      }
    }
  } catch { /* best-effort */ }

  const targetIds = [...new Set([...HIGH_EV_LEGACY_ALLOWLIST, ...staleFeedAdvIds])].filter((id) => /^\d+$/.test(id));
  if (targetIds.length === 0) return { rows: [], staleFeedAdvIds, staleMetadataOk };

  const cap = Math.min(NON_SHOPIFY_SWEEP_CAP, limit > 0 ? limit : NON_SHOPIFY_SWEEP_CAP);
  const cols = 'product_id,merchant_id,merchant_sku,mpn,model_number,merchant_url,sale_price,original_price,discount_percent,reference_price_basis,currency,hidden,first_published_at,description_html,rating_source,last_verified,last_verify_outcome,feed_attrs';
  const query = `source=eq.awin&merchant_id=in.(${targetIds.join(',')})&merchant_url=not.is.null&merchant_url=not.like.*%2Fproducts%2F*&select=${cols}&order=last_verified.asc.nullsfirst,product_id.asc`;
  const r = await fetchFn(`${baseUrl}/rest/v1/deals?${query}`, {
    headers: { ...supa, Range: `0-${Math.max(0, cap - 1)}` },
  });
  if (!r.ok) {
    console.warn(`[verify] non-Shopify target read failed: HTTP ${r.status}`);
    return { rows: [], staleFeedAdvIds, staleMetadataOk };
  }
  const batch = await r.json();
  const rows = (Array.isArray(batch) ? batch : [])
    .filter((d) => !isShopifyProductUrl(d.merchant_url))
    .slice(0, cap)
    .map((d) => ({ ...d, _nonShopify: true, probe_url: unwrapTrackerUrl(d.merchant_url) }));
  return { rows, staleFeedAdvIds, staleMetadataOk };
}

/**
 * Live state for a deal — IN THE DEAL'S CURRENCY. Multi-market Shopify stores
 * (e.g. kuishi.com) serve GBP on the base path and EUR under the `/de/` market
 * path; reading the wrong one stores a GBP number as EUR. So we read the
 * localized market path (`<origin>/<cc>/products/<handle>`) first, and only fall
 * back to the base path for a German/EUR domain (`*.de` / `de.*`). We never read
 * a foreign-currency storefront, and we drop a market URL that redirects out of
 * its market (it may have switched currency).
 */
/**
 * Build ordered Shopify storefront market base URLs for a product URL.
 * Supports two-segment regional subfolders (e.g. `/de-de/` for store.imou.com)
 * in addition to `/<cc>/` and `/<cc>-<cc>/`, while preserving non-country
 * fallback isolation (only `.de` / `de.`-style country hosts fall back to `/products/`).
 */
function shopifyMarketCandidates(merchantUrl, country = 'DE') {
  let u;
  try { u = new URL(merchantUrl); } catch { return null; }
  const m = u.pathname.match(/\/products\/([^/?#]+)/);
  if (!m) return null;

  const handle = m[1];
  const variantId = u.searchParams.get('variant');
  const cc = String(country || 'DE').toLowerCase().replace(/[^a-z]/g, '') || 'de';
  const CC = cc.toUpperCase();
  const marketDomain = u.host.endsWith(`.${cc}`) || u.host.startsWith(`${cc}.`);

  const firstSeg = (u.pathname.split('/').filter(Boolean)[0] || '').toLowerCase();
  const candidates = [];
  const seen = new Set();
  const addCandidate = (base, isMarket) => {
    if (seen.has(base)) return;
    seen.add(base);
    candidates.push({ base, isMarket });
  };

  if (firstSeg === cc || new RegExp(`^[a-z]{2}-${cc}$`).test(firstSeg)) {
    addCandidate(`${u.origin}/${firstSeg}/products/${handle}`, true);
  }
  addCandidate(`${u.origin}/${cc}/products/${handle}`, true);
  addCandidate(`${u.origin}/${cc}-${cc}/products/${handle}`, true);
  if (marketDomain) {
    addCandidate(`${u.origin}/products/${handle}`, false);
  }

  return {
    handle,
    variantId,
    cc,
    CC,
    originalBase: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
    marketRegex: new RegExp(`^\\/(?:${cc}|[a-z]{2}-${cc})\\/`, 'i'),
    candidates,
  };
}

async function liveState(deal, fetchUrlImpl = fetchUrl) {
  const spec = shopifyMarketCandidates(deal.merchant_url, deal.country || 'DE');
  if (!spec) return { error: 'no-product-url' };
  const { variantId, CC, originalBase, marketRegex, candidates } = spec;

  const q = `?country=${CC}`;

  let blocked = false, blockedStatus = null, authoritative404 = false, anyTransient = false;
  const note = (r, isAuthoritativePath) => {
    if (r.status === 429 || r.status === 403) { blocked = true; blockedStatus = r.status; }
    else if (r.status === 404) {
      if (isAuthoritativePath) authoritative404 = true;
    } else {
      anyTransient = true; // network error, 5xx, bad JSON — assume temporary
    }
  };
  const inMarket = (url) => { try { return marketRegex.test(new URL(url).pathname); } catch { return false; } };

  for (const { base, isMarket } of candidates) {
    const isAuthoritativePath = !isMarket || base === originalBase;
    // .js — price + stock in minor currency units (cents), in the deal's market currency
    const js = await fetchUrlImpl(`${base}.js${q}`);
    if (js.json && (!isMarket || inMarket(js.url))) {
      const v = pickVariant(js.json.variants, deal, variantId, true);
      if (v) return toState(js.json, v, true, true);
      return { error: 'no-variant' };
    }
    note(js, isAuthoritativePath);
    // .json — price in major currency units (decimal strings); only for the base country-domain path (EUR-safe).
    if (!isMarket) {
      const jn = await fetchUrlImpl(`${base}.json${q}`);
      if (jn.json) {
        const p = jn.json.product || jn.json;
        const v = pickVariant(p.variants, deal, variantId, false);
        if (v) return toState(p, v, false, false);
        return { error: 'no-variant' };
      }
      note(jn, true);
    }
  }
  if (blocked) return { error: 'blocked', blocked: true, httpStatus: blockedStatus };
  if (anyTransient) return { error: 'unreachable' };
  if (authoritative404) return { error: 'gone' };
  return { error: 'unreachable' };
}

/**
 * Desired state from live data. `available === null` means stock is unknown
 * (assume in stock — only .json was reachable). Sold-out → HIDE (keep the row
 * so the ingest can't resurrect it). No-longer-discounted → SHOW at the HONEST
 * regular price (sale = orig = live price, 0%) — policy change 2026-08-02:
 * shoppers can buy now, wait for the next drop, or set a price alert; the UI
 * presents 0% rows as "regular price", never as a fake deal. Otherwise SHOW
 * with the live discounted price.
 */
function decide(deal, live) {
  if (live.available === false) return { hide: true, reason: 'out-of-stock' };
  const rawPrice = Number(live.price);
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error('decide() requires a finite positive live.price');
  }
  const newSale = round2(rawPrice);
  const avail = live.available === undefined ? true : live.available;
  if (!(live.compareAt && live.compareAt > newSale && live.compareAt <= newSale * 6.67)) {
    return { hide: false, available: avail, sale: newSale, orig: newSale, disc: 0, referenceBasis: null, outcome: 'no-discount' };
  }
  const newOrig = round2(live.compareAt);
  const newDisc = Math.round(((newOrig - newSale) / newOrig) * 100);
  if (newDisc <= 0) {
    return { hide: false, available: avail, sale: newSale, orig: newSale, disc: 0, referenceBasis: null, outcome: 'no-discount' };
  }
  return {
    hide: false,
    available: avail,
    sale: newSale,
    orig: newOrig,
    disc: newDisc,
    referenceBasis: live.referenceBasis || 'merchant_previous',
    outcome: 'ok-live',
  };
}

function isZeroDiscountAllowlistRow(deal) {
  if (!deal) return false;
  if (Number(deal.discount_percent || 0) !== 0) return false;
  const mid = deal.merchant_id != null && String(deal.merchant_id).trim() !== ''
    ? String(deal.merchant_id).trim()
    : ((/^awin:[A-Z]{2}:adv(\d+):/i.exec(String(deal.product_id || '')))?.[1] ?? null);
  return Boolean(mid && HIGH_EV_LEGACY_ALLOWLIST.has(mid));
}

function decideVerifyAction(deal, want, contentFields = {}) {
  const isHidden = deal.hidden === true;
  const hasContent = Object.keys(contentFields).length > 0;
  if (want.hide) {
    const outcome = want.reason;
    if (!isHidden) {
      return { type: 'patch', fields: { hidden: true, ...contentFields }, klass: 'liveness', hasContent, outcome, hiddenInc: 1, reason: want.reason };
    }
    if (hasContent) {
      return { type: 'patch', fields: { ...contentFields }, klass: 'content', hasContent, outcome, okInc: 1 };
    }
    if (deal._nonShopify || deal.last_verify_outcome !== outcome) {
      return { type: 'patch', fields: {}, klass: 'content', hasContent: false, outcome, okInc: 1 };
    }
    return { type: 'verified-only', okInc: 1 };
  }

  const isCategoryDefaulted = Boolean(deal?.feed_attrs && deal.feed_attrs._category_defaulted === 'true');
  const prevOutcome = deal?.last_verify_outcome || null;
  const requiresPositiveStockProof =
    isHidden &&
    want.available !== true &&
    (prevOutcome === 'out-of-stock' ||
      prevOutcome === 'gone' ||
      prevOutcome === 'fetch-error' ||
      prevOutcome === 'no-price');

  if (
    (want.outcome === 'no-discount' && isHidden && (!deal.first_published_at || isZeroDiscountAllowlistRow(deal))) ||
    (isHidden && isCategoryDefaulted) ||
    requiresPositiveStockProof
  ) {
    // Never resurrect never-published rows, defaulted-category rows, expired/revoked-voucher 0% allowlist
    // rows, or hidden unavailable/error rows without explicit variant-level `available === true`; track price/content only.
    const nextOutcome = requiresPositiveStockProof
      ? (prevOutcome || 'out-of-stock')
      : (want.outcome || 'ok-live');
    const track = { ...contentFields };
    if (want.sale > 0) {
      if (want.sale !== Number(deal.sale_price)) track.sale_price = want.sale;
      const nextOrig = want.disc > 0 ? want.orig : want.sale;
      const nextDisc = want.disc > 0 ? want.disc : 0;
      const nextBasis = nextDisc > 0 ? (want.referenceBasis || 'merchant_previous') : null;
      if (Number(deal.original_price) !== nextOrig) track.original_price = nextOrig;
      if (Number(deal.discount_percent || 0) !== nextDisc) track.discount_percent = nextDisc;
      if (deal.reference_price_basis !== undefined && deal.reference_price_basis !== nextBasis) {
        track.reference_price_basis = nextBasis;
      }
    }
    if (Object.keys(track).length) {
      return { type: 'patch', fields: track, klass: 'content', hasContent, outcome: nextOutcome, okInc: 1 };
    }
    if (deal._nonShopify || deal.last_verify_outcome !== nextOutcome) {
      return { type: 'patch', fields: {}, klass: 'content', hasContent: false, outcome: nextOutcome, okInc: 1 };
    }
    return { type: 'verified-only', okInc: 1 };
  }

  const fields = { ...contentFields };
  const nextBasis = want.disc > 0 ? (want.referenceBasis || 'merchant_previous') : null;
  const priceChanged = want.sale !== deal.sale_price || want.orig !== deal.original_price || want.disc !== deal.discount_percent;
  const basisChanged = deal.reference_price_basis !== undefined && deal.reference_price_basis !== nextBasis;
  if (priceChanged || basisChanged) {
    fields.sale_price = want.sale;
    fields.original_price = want.orig;
    fields.discount_percent = want.disc;
    fields.reference_price_basis = nextBasis;
  }
  if (isHidden && !isCategoryDefaulted && contentCols) {
    fields.hidden = false;
  }
  const outcome = want.outcome || 'ok-live';
  if (Object.keys(fields).length) {
    return {
      type: 'patch',
      fields,
      klass: 'liveness',
      hasContent,
      outcome,
      priceUpdatedInc: priceChanged ? 1 : 0,
      unhiddenInc: isHidden ? 1 : 0,
    };
  }
  if (deal._nonShopify || deal.last_verify_outcome !== outcome) {
    return { type: 'patch', fields: {}, klass: 'liveness', hasContent: false, outcome };
  }
  return { type: 'touch', okInc: 1 };
}

/** productserve proxy → the original image its `url` param embeds (same logic
 *  as unproxyImage in src/lib/utils/product-details.ts). */
function unproxy(u) {
  if (!/(^|\.)productserve\.com\//i.test(u)) return u;
  try {
    const inner = new URL(u).searchParams.get('url');
    if (!inner) return u;
    const o = /^https?:\/\//i.test(inner) ? inner : 'https://' + inner.replace(/^ssl:/i, '');
    return new URL(o).protocol === 'https:' ? o : u;
  } catch { return u; }
}

const MAX_IMAGES = 6; // matches ingest + enrich-galleries

/** Keep-richer gallery merge [FR-1.1]: existing ∪ live, deduped after
 *  unproxying, capped. Returns null when the merge would not grow the set. */
function mergeGallery(deal, liveImages) {
  if (!liveImages || !liveImages.length) return null;
  const current = (deal.gallery && deal.gallery.length ? deal.gallery : [deal.image_url].filter(Boolean)).map(unproxy);
  const merged = [...new Set([...current, ...liveImages])].slice(0, MAX_IMAGES);
  return merged.length > new Set(current).size ? merged : null;
}

// ── Supabase reads/writes ──────────────────────────────────────────────────────
/** Column availability, detected at read time so a deploy that outruns the
 *  migration degrades gracefully instead of failing the whole run:
 *  - captureHtml   → description_html (2026-07)
 *  - contentCols   → gallery/image_url/last_verified/capture_run_id (Stage 1/2) */
let captureHtml = true;
let contentCols = true;

async function fetchDeals() {
  const out = [];
  const baseCols = 'product_id,merchant_id,merchant_sku,mpn,model_number,merchant_url,sale_price,original_price,discount_percent,currency,hidden,first_published_at';
  const colSets = [
    `${baseCols},description_html,gallery,image_url,country,rating_source,last_verify_outcome,reference_price_basis,feed_attrs`,
    `${baseCols},description_html,feed_attrs`,
    `${baseCols},feed_attrs`,
    baseCols,
  ];
  let setIdx = 0;
  // Only rows the Shopify path can actually verify: redirect-tracker
  // merchant_urls (t23.intelliad.de etc., ~22.9k rows) have no /products/
  // handle — they can never be fetched, and at 1s pacing they would consume
  // the entire budget in pure sleeps. The feed's daily upsert keeps their
  // last_updated fresh, so stale-hide never mistakes them for dead.
  const filter = `source=eq.awin&merchant_url=like.*%2Fproducts%2F*`;
  // Stalest-first [FR-3.2]: interrupted runs rotate coverage instead of
  // starving the tail; unique tiebreaker keeps Range pagination stable.
  let order = '&order=last_verified.asc.nullsfirst,product_id.asc';
  for (let from = 0; ; from += 1000) {
    let r = await fetch(`${BASE}/rest/v1/deals?${filter}&select=${colSets[setIdx]}${order}`,
      { headers: { ...SUPA, Range: `${from}-${from + 999}` } });
    while (!r.ok && r.status === 400 && from === 0 && setIdx < colSets.length - 1) {
      // Unknown select column (or missing last_verified in the order) — degrade.
      // ONLY on 400: a transient 5xx/429 must fail the run loudly, not silently
      // disable a whole write class for the day.
      setIdx++;
      if (setIdx === 1) { contentCols = false; console.error('[verify] Stage-1 columns missing — gallery capture + stalest-first disabled this run (run pnpm db:migrate)'); }
      if (setIdx === 2) { captureHtml = false; console.error('[verify] description_html column missing — content capture disabled this run'); }
      order = setIdx === 0 ? order : '';
      r = await fetch(`${BASE}/rest/v1/deals?${filter}&select=${colSets[setIdx]}${order}`,
        { headers: { ...SUPA, Range: `${from}-${from + 999}` } });
    }
    // Transient (non-400) read failure: bounded retry before failing loudly —
    // a single 5xx/timeout blip must not kill a 100-minute sweep [FR-3.4].
    for (let attempt = 0; !r.ok && r.status !== 400 && attempt < 2; attempt++) {
      await sleep(3000 * (attempt + 1));
      r = await fetch(`${BASE}/rest/v1/deals?${filter}&select=${colSets[setIdx]}${order}`,
        { headers: { ...SUPA, Range: `${from}-${from + 999}` } });
    }
    if (!r.ok) throw new Error(`read deals failed: HTTP ${r.status} ${await r.text()}`);
    const batch = await r.json();
    out.push(...batch);
    if (batch.length < 1000) break;
  }
  return LIMIT ? out.slice(0, LIMIT) : out;
}

/** Build the PATCH body for a write class [M2 amendment]:
 *  liveness → last_updated + last_verified; content → last_verified only.
 *  capture_run_id stamps content-bearing patches (EC-1 provenance). */
function patchBody(fields, klass, hasContent, outcome) {
  const now = new Date().toISOString();
  const body = { ...fields };
  if (klass === 'liveness') body.last_updated = now;
  if (contentCols) {
    body.last_verified = now;
    if (hasContent) body.capture_run_id = RUN_ID;
    if (outcome) body.last_verify_outcome = outcome;
  }
  return body;
}

async function applyPatch(productId, fields, klass, hasContent, outcome, fetchFn = fetch) {
  const encodedId = encodePostgrestEqValue(productId, 'verify-awin');
  const r = await fetchFn(`${BASE}/rest/v1/deals?product_id=eq.${encodedId}&select=product_id`, {
    method: 'PATCH',
    headers: {
      ...SUPA,
      'Content-Type': 'application/json',
      Prefer: 'return=representation,count=exact',
    },
    body: JSON.stringify(patchBody(fields, klass, hasContent, outcome)),
  });
  if (!r.ok) throw new Error(`patch ${productId}: HTTP ${r.status} ${await r.text()}`);
  const affected = await parsePostgrestAffectedResult(r, [productId]);
  if (affected.count < 1) {
    throw new Error(`patch ${productId}: matched 0 rows`);
  }
}

/** Liveness heartbeat: refresh last_updated (+last_verified) on checked-and-
 *  confirmed-alive VISIBLE deals — the signal ingest's stale-hide relies on. */
async function touchBatch(ids, liveness, fetchFn = fetch) {
  const now = new Date().toISOString();
  const safeIds = ids.filter((id) => isValidPostgrestPrintableId(String(id ?? '')));
  const rejected = ids.length - safeIds.length;
  if (rejected > 0) {
    touchFailures += rejected;
    console.warn(`[verify] touch: rejected ${rejected} invalid product IDs`);
  }
  if (safeIds.length === 0) return;
  const body = liveness
    ? (contentCols ? { last_updated: now, last_verified: now } : { last_updated: now })
    : (contentCols ? { last_verified: now } : null);
  if (!body) return; // content-class watermark impossible pre-migration — skip, never bump last_updated
  for (let i = 0; i < safeIds.length; i += 80) {
    const chunkIds = safeIds.slice(i, i + 80);
    const chunk = chunkIds.map((id) => quotePostgrestInValue(id, 'verify-awin')).join(',');
    const r = await fetchFn(
      `${BASE}/rest/v1/deals?product_id=in.(${encodeURIComponent(chunk)})&select=product_id`,
      {
        method: 'PATCH',
        headers: {
          ...SUPA,
          'Content-Type': 'application/json',
          Prefer: 'return=representation,count=exact',
        },
        body: JSON.stringify(body),
      },
    );
    if (!r.ok) throw new Error(`touch batch: HTTP ${r.status} ${await r.text()}`);
    const affected = await parsePostgrestAffectedResult(r, chunkIds);
    if (affected.count < chunkIds.length) {
      touchFailures += chunkIds.length - affected.count;
      console.warn(`[verify] touch batch matched ${affected.count}/${chunkIds.length} rows`);
    }
  }
}

async function flushPatches(fetchFn = fetch) {
  const batch = pendingPatches;
  pendingPatches = [];
  if (batch.length === 0) return { attempted: patchesAttempted, committed: patchesCommitted, failed: patchesAttempted - patchesCommitted };
  for (const p of batch) {
    patchesAttempted++;
    try {
      await applyPatch(p.id, p.fields, p.klass, p.hasContent, p.outcome, fetchFn);
      patchesCommitted++;
    } catch (e) {
      // One retry [FR-3.4] — transient PostgREST hiccups shouldn't drop a row.
      try {
        await applyPatch(p.id, p.fields, p.klass, p.hasContent, p.outcome, fetchFn);
        patchesCommitted++;
      } catch (e2) {
        console.error(`[verify] Failed to apply patch for ${p.id} (after retry):`, e2.message);
      }
    }
  }
  return { attempted: patchesAttempted, committed: patchesCommitted, failed: patchesAttempted - patchesCommitted };
}

async function flushTouches(fetchFn = fetch) {
  const live = pendingTouches; pendingTouches = [];
  const cont = pendingVerifiedOnly; pendingVerifiedOnly = [];
  if (live.length) {
    try { await touchBatch(live, true, fetchFn); }
    catch (e) { touchFailures += live.length; console.error(`[verify] Failed liveness-touch batch of ${live.length}:`, e.message); }
  }
  if (cont.length) {
    try { await touchBatch(cont, false, fetchFn); }
    catch (e) { touchFailures += cont.length; console.error(`[verify] Failed watermark-touch batch of ${cont.length}:`, e.message); }
  }
}

function queuePatch(id, fields, klass, hasContent, outcome) {
  if (!APPLY) return;
  pendingPatches.push({ id, fields, klass, hasContent, outcome });
  if (pendingPatches.length >= 50) {
    writePromise = writePromise.then(() => flushPatches());
  }
}

function queueTouch(id) {
  if (!APPLY) return;
  pendingTouches.push(id);
  if (pendingTouches.length >= 80) {
    writePromise = writePromise.then(() => flushTouches());
  }
}

/** Watermark-only touch for hidden rows that stay hidden [M2 amendment]:
 *  records "swept + fetched" (last_verified) WITHOUT the liveness bump. */
function queueVerifiedOnly(id) {
  if (!APPLY) return;
  pendingVerifiedOnly.push(id);
  if (pendingVerifiedOnly.length >= 80) {
    writePromise = writePromise.then(() => flushTouches());
  }
}

// ── per-host fetch outcomes [FR-1.3/EC-1] ─────────────────────────────────────
const hostStats = new Map(); // host -> {ok, err, lastStatus}
function noteHost(host, ok, status) {
  const s = hostStats.get(host) || { ok: 0, err: 0, lastStatus: null };
  if (ok) s.ok++; else { s.err++; s.lastStatus = status || s.lastStatus; }
  hostStats.set(host, s);
}

async function persistFetchOutcomes() {
  if (!APPLY || hostStats.size === 0) return;
  const now = new Date().toISOString();
  const rows = [...hostStats.entries()].map(([host, s]) => ({
    host,
    status: s.err === 0 ? 'ok' : (s.lastStatus === 403 ? 'blocked-403' : s.lastStatus === 429 ? 'blocked-429' : s.lastStatus === 404 ? 'gone' : 'unreachable'),
    http_status: s.lastStatus,
    ok_count: s.ok,
    err_count: s.err,
    last_seen: now,
  }));
  try {
    const r = await fetch(`${BASE}/rest/v1/fetch_outcomes?on_conflict=host`, {
      method: 'POST',
      headers: { ...SUPA, 'Content-Type': 'application/json', Prefer: 'return=minimal,resolution=merge-duplicates' },
      body: JSON.stringify(rows),
    });
    if (!r.ok) console.warn(`[verify] fetch_outcomes write failed: HTTP ${r.status}`);
    else console.log(`[verify] fetch outcomes persisted for ${rows.length} hosts`);
  } catch (e) { console.warn('[verify] fetch_outcomes write failed:', e.message); }
}

// ── main ───────────────────────────────────────────────────────────────────────
function groupByHost(items) {
  const m = new Map();
  for (const d of items) { const h = hostOf(d.probe_url || d.merchant_url); if (!m.has(h)) m.set(h, []); m.get(h).push(d); }
  return m;
}

if (IS_MAIN) (async () => {
  const t0 = Date.now();
  const deals = await fetchDeals();
  const nonShopify = await fetchNonShopifyTargets({ limit: LIMIT || NON_SHOPIFY_SWEEP_CAP });
  const staleFeedAdvIds = nonShopify.staleMetadataOk ? nonShopify.staleFeedAdvIds : undefined;
  const allDeals = [...nonShopify.rows, ...deals];
  const byHost = groupByHost(allDeals);
  console.log(`[verify] checking ${allDeals.length} deals (${nonShopify.rows.length} non-Shopify stale/allowlist, ${deals.length} Shopify) across ${byHost.size} shops (apply=${APPLY}, ${DELAY_MS}ms/host, run=${RUN_ID})…`);

  const reasons = {}, errKinds = {};
  let ok = 0, errors = 0, skippedRows = 0, done = 0, hidden = 0, unhidden = 0, priceUpdated = 0, htmlCaptured = 0, galleriesCaptured = 0, pageCaptured = 0;
  const samples = [];
  let stopDueToDeadline = false;

  await Promise.all([...byHost.entries()].map(async ([host, list]) => {
    let consec = 0, i = 0, hostVisibleProbed = 0, hostVisibleGone = 0;
    const deferredGoneHides = [];
    for (; i < list.length; i++) {
      if (DEADLINE && Date.now() > DEADLINE) {
        stopDueToDeadline = true;
      }
      if (stopDueToDeadline) {
        break;
      }

      const deal = list[i];
      const live = deal._nonShopify ? await liveHtmlState(deal) : await liveState(deal);
      done++;
      if (process.stdout.isTTY && done % 25 === 0) process.stdout.write(`\r[verify] ${done}/${allDeals.length}…`);
      const isHidden = deal.hidden === true;
      if (live.error === 'no-product-url') {
        // No network request was made — skip the pacing sleep entirely.
        errors++;
        errKinds[live.error] = (errKinds[live.error] || 0) + 1;
        continue;
      }
      if (!isHidden) hostVisibleProbed++;
      noteHost(host, !live.error || live.error === 'gone', live.httpStatus ?? null);
      if (live.error === 'gone') {
        // Product page removed at the shop (hard 404/410, buffered for per-host mass-404 circuit breaker).
        consec = 0;
        if (!isHidden) {
          hostVisibleGone++;
          deferredGoneHides.push(deal.product_id);
        } else {
          ok++;
          if (deal.last_verify_outcome !== 'gone') {
            queuePatch(deal.product_id, {}, 'content', false, 'gone');
          } else {
            queueVerifiedOnly(deal.product_id);
          }
        }
      } else if (live.error) {
        errors++;
        errKinds[live.error] = (errKinds[live.error] || 0) + 1;
        consec = live.blocked ? consec + 1 : 0;
        // Record the failed outcome alongside the rotation watermark so failed sweeps
        // never renew the 72h ingest price freeze or display a fresh verification badge,
        // while preserving authoritative unavailable outcomes (`out-of-stock` / `gone`) on hidden rows.
        const failedOutcome = live.error === 'no-price' ? 'no-price' : 'fetch-error';
        const preserveUnavailable =
          isHidden && (deal.last_verify_outcome === 'out-of-stock' || deal.last_verify_outcome === 'gone');
        if (contentCols && !preserveUnavailable && deal.last_verify_outcome !== failedOutcome) {
          queuePatch(deal.product_id, {}, 'content', false, failedOutcome);
        } else {
          queueVerifiedOnly(deal.product_id);
        }
      } else {
        consec = 0;
        // Content capture for EVERY fetched row [FR-1.2] — hidden included.
        const contentFields = {};
        let rawDescription = live.descriptionHtml;
        // Renogy-class fallback [FR-1.4/Q-3]: product JSON has no description →
        // one extra paced page fetch; sections/metafields + JSON-LD rating.
        // Skip when a prior page fetch already rated the row but found no
        // extractable description — avoids re-fetching permanently thin pages.
        if (captureHtml && !rawDescription && !deal.description_html && !deal.rating_source && !deal._nonShopify) {
          const pg = await fetchPageHtml(deal.merchant_url);
          if (pg.status === 403 || pg.status === 429) { noteHost(host, false, pg.status); consec++; }
          if (pg.html) {
            const pc = extractPageContent(pg.html);
            if (pc.descriptionHtml) { rawDescription = pc.descriptionHtml; pageCaptured++; }
            if (contentCols && pc.rating && pc.rating.value != null) {
              contentFields.rating_value = pc.rating.value;
              if (pc.rating.count != null) contentFields.rating_count = pc.rating.count;
              contentFields.rating_source = 'merchant-jsonld';
            }
          }
        } else if (contentCols && live.rating && live.rating.value != null && !deal.rating_source) {
          contentFields.rating_value = live.rating.value;
          if (live.rating.count != null) contentFields.rating_count = live.rating.count;
          contentFields.rating_source = 'merchant-jsonld';
        }
        if (captureHtml && rawDescription) {
          const reduced = reduceMerchantHtml(rawDescription);
          if (reduced && reduced !== (deal.description_html || null)) {
            contentFields.description_html = reduced;
          }
        }
        if (contentCols) {
          const merged = mergeGallery(deal, live.images);
          if (merged) contentFields.gallery = merged;
        }
        const hasContent = Object.keys(contentFields).length > 0;
        if (contentFields.description_html) htmlCaptured++;
        if (contentFields.gallery) galleriesCaptured++;

        const want = decide(deal, live);
        const action = decideVerifyAction(deal, want, contentFields);
        if (action.hiddenInc) hidden += action.hiddenInc;
        if (action.reason) reasons[action.reason] = (reasons[action.reason] || 0) + 1;
        if (action.okInc) ok += action.okInc;
        if (action.priceUpdatedInc) {
          priceUpdated += action.priceUpdatedInc;
          if (samples.length < 8) samples.push(`${deal.product_id}: ${deal.sale_price} -> ${want.sale} (-${want.disc}%)`);
        }
        if (action.unhiddenInc) unhidden += action.unhiddenInc;

        if (action.type === 'patch') {
          queuePatch(deal.product_id, action.fields, action.klass, action.hasContent, action.outcome);
        } else if (action.type === 'verified-only') {
          queueVerifiedOnly(deal.product_id);
        } else if (action.type === 'touch') {
          queueTouch(deal.product_id);
        }
      }
      await sleep(DELAY_MS);
      if (consec >= ABANDON_AFTER) { i++; break; } // host is blocking — stop hitting it
      if (overBudget()) { i++; console.log(`[verify] time budget reached — leaving ${host} early`); break; }
    }
    if (deferredGoneHides.length > 0) {
      if (hostVisibleProbed >= 10 && (hostVisibleGone / hostVisibleProbed) > 0.20) {
        console.warn(`[verify] circuit-breaker: ${host} returned ${hostVisibleGone}/${hostVisibleProbed} visible 404/410s (>20%) — suppressing ${deferredGoneHides.length} mass-hide(s)`);
        errKinds['circuit-breaker-404'] = (errKinds['circuit-breaker-404'] || 0) + deferredGoneHides.length;
        for (const pid of deferredGoneHides) {
          // Record inconclusive fetch-error so stale 'ok-live' rows never retain false price freshness.
          queuePatch(pid, {}, 'content', false, 'fetch-error');
        }
      } else {
        for (const pid of deferredGoneHides) {
          queuePatch(pid, { hidden: true }, 'liveness', false, 'gone');
          hidden++;
          reasons.gone = (reasons.gone || 0) + 1;
        }
      }
    }
    const skipped = list.length - i;
    if (skipped > 0) {
      skippedRows += skipped;
      const cause = (stopDueToDeadline || overBudget()) ? 'skipped-budget' : 'skipped-blocked';
      errKinds[cause] = (errKinds[cause] || 0) + skipped;
      if (cause === 'skipped-blocked') console.error(`\n[verify] ${host} is blocking automated checks — skipped ${skipped} (covered by feed + freshness note)`);
    }
  }));
  if (process.stdout.isTTY) process.stdout.write('\n');

  if (stopDueToDeadline) {
    console.warn(`[verify] Deadline reached; aborting checks early`);
  }

  console.log(`\n[verify] checked ${done} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`  unchanged: ${ok}`);
  console.log(`  price updates: ${priceUpdated}`);
  console.log(`  hidden (sold-out / no discount): ${hidden} ${JSON.stringify(reasons)}`);
  console.log(`  un-hidden (back in stock): ${unhidden}`);
  console.log(`  merchant descriptions captured/updated: ${htmlCaptured}${captureHtml ? '' : ' (capture disabled — column missing)'}`);
  console.log(`  galleries captured/topped-up: ${galleriesCaptured}${contentCols ? '' : ' (disabled — column missing)'}`);
  console.log(`  page-content captures: ${pageCaptured}`);
  console.log(`  errors: ${errors}, skipped: ${skippedRows} ${JSON.stringify(errKinds)}`);
  if (samples.length) { console.log('  sample price updates:'); samples.forEach((s) => console.log(`    ${s}`)); }

  if (!APPLY) {
    console.log('\n[verify] dry-run — no writes. Re-run with --apply to commit.');
    return;
  }

  // Flush remaining updates in the queues
  console.log(`[verify] flushing final patches and touches...`);
  await writePromise.then(() => Promise.all([flushPatches(), flushTouches()]));
  await persistFetchOutcomes();
  try {
    const pm = await matchAndUnlockAllowlistDeals({
      supabaseUrl: BASE,
      serviceRoleKey: KEY,
      allowlistIds: HIGH_EV_LEGACY_ALLOWLIST,
      staleFeedAdvIds,
      dryRun: false,
    });
    console.log(`[verify] promo-match: checked=${pm.checked} matched=${pm.matched} unlocked=${pm.unlocked} skippedStale=${pm.skippedStale} rehidden=${pm.rehidden}`);
  } catch (e) {
    console.warn(`[verify] promo-match failed (non-fatal): ${e.message}`);
  }
  // Pinned grammar [EC-11] — committed vs attempted, not just attempted.
  console.log(`[verify] patches committed=${patchesCommitted} attempted=${patchesAttempted}`);
  if (patchesCommitted < patchesAttempted || touchFailures > 0) {
    console.error(
      `\n[verify] FAILED: uncommitted database writes (patches committed=${patchesCommitted}/${patchesAttempted}, touchFailures=${touchFailures})`,
    );
    process.exit(1);
  }
  console.log(`[verify] applied changes and confirmed unchanged.`);

  // High-error exit gate: fetch failures over rows actually fetched (done
  // already includes errored rows — no double count); budget-skips excluded.
  const errorRate = done > 0 ? (errors / done) : 0;
  if (errorRate > 0.80) {
    console.error(`\n[verify] FAILED: error rate too high: ${(errorRate * 100).toFixed(1)}%`);
    process.exit(1);
  }
})().catch((e) => { console.error('\n[verify] FAILED:', e.message); process.exit(1); });

// Pure helpers exported for tests (the main loop is gated on require.main).
module.exports = {
  patchBody,
  mergeGallery,
  normalizeImages,
  decide,
  isZeroDiscountAllowlistRow,
  decideVerifyAction,
  pickVariant,
  parseShopifyPrice,
  toState,
  liveState,
  unproxy,
  unwrapTrackerUrl,
  isShopifyProductUrl,
  shopifyMarketCandidates,
  isSafePublicIp,
  isSafePublicUrl,
  parsePriceNumber,
  parseAvailabilityMarker,
  extractHtmlOfferState,
  fetchNonShopifyTargets,
  _test: {
    applyPatch,
    touchBatch,
    flushPatches,
    flushTouches,
    queuePatch: (id, fields, klass, hasContent, outcome) => {
      pendingPatches.push({ id, fields, klass, hasContent, outcome });
    },
    pending: () => pendingPatches,
    stats: () => ({
      patchesAttempted,
      patchesCommitted,
      uncommittedPatches: patchesAttempted - patchesCommitted,
      touchFailures,
    }),
    resetStats: () => {
      pendingPatches = [];
      pendingTouches = [];
      pendingVerifiedOnly = [];
      patchesAttempted = 0;
      patchesCommitted = 0;
      touchFailures = 0;
    },
  },
};

// ── tiny .env.local loader ─────────────────────────────────────────────────────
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
