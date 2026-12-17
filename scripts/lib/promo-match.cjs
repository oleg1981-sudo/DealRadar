// Pure promotion-applicability matching & allowlist unlock/re-hide engine.
// Mirrors src/lib/offers/resolve-verified-offer.ts so zero-discount allowlist
// rows only un-hide when VoucherBox will actually render a valid voucher, and
// stale-feed merchants remain hidden until live-verified within 48h.
//
// Dependency-free (Node built-ins + fetch).
'use strict';

const HIGH_EV_ALLOWLIST_CAPS = {
  '19810': { cap: 500, minPrice: 80 },   // SharkNinja DE
  '44051': { cap: 500, minPrice: 80 },   // XPPen DE
  '125816': { cap: 500, minPrice: 80 },  // Imou DE
  '128051': { cap: 500, minPrice: 80 },  // Hollyland DE
  '14179': { cap: 200, minPrice: 80 },   // Hawesko DE
  '7605': { cap: 200, minPrice: 80 },    // Reifen.com
};

const HIGH_EV_LEGACY_ALLOWLIST = new Set(Object.keys(HIGH_EV_ALLOWLIST_CAPS));
const STALE_VERIFY_WINDOW_MS = 48 * 3600 * 1000;

const MULTI_BUY_BUNDLE_RE =
  /\b(?:kaufe\s*[2-9]|buy\s*[2-9]|beim\s+kauf\s+von\s+[2-9]|ab\s+[2-9]\s+(?:produkten|artikeln|st[üu]ck))\b/i;

const NEW_CUSTOMER_ONLY_RE =
  /\b(?:nur\s+f[üu]r\s+neukunden|neukunden(?:gutschein|rabatt)?\b|alle\s+neukunden\b|(?:f[üu]r\s+)?die\s+erste\s+bestellung\b|1\.\s*bestellung\b|new\s+customers?\s+only\b|first\s+order\b|welcome\s+order\b|willkommensgutschein\b)/i;

const GENERIC_TARGET_RE =
  /^(?:alles\b|alle\s+(?:produkte|artikel)\b|das\s+gesamte\s+sortiment\b|deine\s+bestellung\b|your\s+(?:entire\s+)?order\b|entire\s+order\b|everything\b|site-?wide\b|all\s+[\w-]+\s+products?\b|all\s+products?\b)/i;

const BOILERPLATE_EXCLUSION_RE =
  /^(?:andere[nr]?\s+(?:aktionen|rabatte|gutscheine|codes)|mit\s+anderen\s+(?:aktionen|rabatten|gutscheinen)|kombinierbar|geschenkgutscheine|gutscheinkarten|gift\s+cards?|versand(?:kosten)?|shipping)\b/i;

const UNIT_OR_GENERIC_TOKEN_RE = /^(?:\d+(?:hz|ah|kwh|wh|mah|gb|tb|mb|mm|cm|kg|w|v)|lifepo4|3-in-1|2-in-1|202\d)$/i;

const MODEL_QUALIFIER_RE = /^(?:pro|ultra|max|plus|mini|lite|air|se|compact|speed|studio|evo|gen\d+|\d+(?:st|nd|rd|th))$/i;

function canonicalizeModelText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\bgen(?:eration)?[\s.-]*(\d+)\b/g, ' gen$1 ')
    .replace(/\b(\d+)(?:\.|st|nd|rd|th)\s*gen(?:eration)?\b/g, ' gen$1 ')
    .replace(/-/g, ' ');
}

function hasWholeToken(haystack, tok) {
  const esc = String(tok).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9äöüß])${esc}(?:$|[^a-z0-9äöüß])`, 'i').test(haystack);
}

const TARGET_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'code', 'selected', 'extra', 'off', 'rabatt', 'gutschein',
  'auf', 'fuer', 'für', 'und', 'mit', 'dem', 'der', 'die', 'das', 'den', 'des', 'ein', 'eine',
  'alle', 'allen', 'im', 'in', 'am', 'an', 'von', 'zum', 'zur', 'bei', 'bis', 'nur',
  'get', 'save', 'shop', 'store', 'edition', 'series', 'serie', 'inkl', 'mwst', 'rosa',
]);

function normalizeDeal(d) {
  return {
    productId: String(d?.product_id ?? d?.productId ?? ''),
    productName: String(d?.product_name ?? d?.productName ?? ''),
    shopName: String(d?.shop_name ?? d?.shopName ?? ''),
    brand: d?.brand ? String(d.brand) : '',
    slug: String(d?.slug ?? ''),
    mpn: String(d?.mpn ?? ''),
    modelNumber: String(d?.model_number ?? d?.modelNumber ?? ''),
    merchantId: d?.merchant_id != null ? String(d.merchant_id) : (d?.merchantId != null ? String(d.merchantId) : null),
    salePrice: Number(d?.sale_price ?? d?.salePrice ?? 0),
    originalPrice: Number(d?.original_price ?? d?.originalPrice ?? 0),
    discountPercent: Number(d?.discount_percent ?? d?.discountPercent ?? 0),
    hidden: Boolean(d?.hidden),
    description: d?.description ?? null,
    descriptionHtml: d?.description_html ?? d?.descriptionHtml ?? null,
    lastVerified: d?.last_verified ?? d?.lastVerified ?? null,
    lastVerifyOutcome: d?.last_verify_outcome ?? d?.lastVerifyOutcome ?? null,
  };
}

function normalizePromo(p) {
  return {
    promotionId: String(p?.promotion_id ?? p?.promotionId ?? ''),
    advertiserId: String(p?.advertiser_id ?? p?.advertiserId ?? ''),
    code: p?.code ? String(p.code).trim() : null,
    title: String(p?.title ?? '').trim(),
    description: p?.description ? String(p.description).trim() : '',
    terms: p?.terms ? String(p.terms).trim() : '',
    discountType: p?.discount_type ?? p?.discountType ?? null,
    discountValue: (p?.discount_value ?? p?.discountValue) != null ? Number(p.discount_value ?? p.discountValue) : null,
    minSpend: (p?.min_spend ?? p?.minSpend) != null ? Number(p.min_spend ?? p.minSpend) : null,
    attributable: Boolean(p?.attributable),
    startsAt: p?.starts_at ?? p?.startsAt ?? null,
    endsAt: p?.ends_at ?? p?.endsAt ?? null,
    status: String(p?.status ?? 'active'),
  };
}

function extractAdvertiserId(deal) {
  const d = deal || {};
  const mid = d.merchant_id ?? d.merchantId;
  if (mid != null && String(mid).trim() !== '') return String(mid).trim();
  const m = /^awin:[A-Z]{2}:adv(\d+):/.exec(String(d.product_id ?? d.productId ?? ''));
  return m ? m[1] : null;
}

function extractExplicitSkuTokens(text, code) {
  const codeUpper = (code || '').trim().toUpperCase();
  const matches = String(text || '').match(/\b[A-Z0-9]{5,}\b/gi) || [];
  const out = [];
  for (const m of matches) {
    const upper = m.toUpperCase();
    if (upper === codeUpper) continue;
    if (!/[A-Z]/.test(upper) || !/\d/.test(upper)) continue;
    if (UNIT_OR_GENERIC_TOKEN_RE.test(upper)) continue;
    if (/^(?:XMAS|BLACK|BF|CYBER|SPRING|SUMMER|WINTER|AFF|SAVE|SALE|CODE)\d/i.test(upper)) continue;
    const letterCount = (upper.match(/[A-Z]/g) || []).length;
    const digitCount = (upper.match(/\d/g) || []).length;
    if (letterCount >= 2 && digitCount >= 2 && upper.length >= 6) {
      out.push(upper);
    }
  }
  return [...new Set(out)];
}

function hasExclusionConflict(deal, canonDealHaystack, fullPromoText) {
  const re =
    /(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar)\s+(?:auf|f[üu]r)|gilt\s+nicht\s+(?:auf|f[üu]r)|ausgenommen|ausgeschlossen|\bau[ßs]er\b|\bexcept(?:\s+for)?\b|\bexcluding\b|\bnot\s+valid\s+(?:on|for)\b)\s*:?\s*([^\n.;]{2,240})/gi;
  let m;
  while ((m = re.exec(fullPromoText)) !== null) {
    const clause = m[1].trim();
    if (!clause || BOILERPLATE_EXCLUSION_RE.test(clause)) continue;

    if (/^-\s+\S/.test(clause)) return true;

    if (/\b(?:reduzierte|sale|outlet|bereits\s+reduziert)\b/i.test(clause) && deal.discountPercent > 0) {
      return true;
    }

    const capMatch = clause.match(/(?:[üu]ber|ab|over|above)\s*(\d{1,5}(?:[.,]\d{1,2})?(?:,-)?)\s*(?:€|EUR\b)/i);
    if (capMatch) {
      const cap = Number(capMatch[1].replace(/,-$/, '').replace(',', '.'));
      if (Number.isFinite(cap) && cap > 0 && deal.salePrice > cap) return true;
    }

    const exclTokens = canonicalizeModelText(clause)
      .split(/[^a-z0-9äöüß]+/)
      .filter((t) => t.length >= 3 && !TARGET_STOP_WORDS.has(t));
    if (exclTokens.some((t) => hasWholeToken(canonDealHaystack, t))) {
      return true;
    }
  }
  return false;
}

function isPromotionApplicableToDeal(rawDeal, rawPromo) {
  const deal = normalizeDeal(rawDeal);
  const promo = normalizePromo(rawPromo);
  const title = promo.title;
  const description = promo.description;
  const terms = promo.terms;
  const combined = `${title} ${description}`;
  const fullPromoText = `${title}\n${description}\n${terms}`;

  if (MULTI_BUY_BUNDLE_RE.test(fullPromoText)) return false;
  if (NEW_CUSTOMER_ONLY_RE.test(fullPromoText)) return false;

  if (promo.discountType === 'fixed' && promo.discountValue != null) {
    if (deal.salePrice <= 0 || promo.discountValue >= deal.salePrice) return false;
  }

  const dealHaystack = `${deal.productName} ${deal.slug} ${deal.mpn} ${deal.modelNumber}`.toLowerCase();
  const dealDehyphenated = dealHaystack.replace(/-/g, '');
  const dealCompact = dealHaystack.replace(/[^a-z0-9]+/g, '');
  const canonDealHaystack = canonicalizeModelText(dealHaystack);

  if (hasExclusionConflict(deal, canonDealHaystack, fullPromoText)) return false;

  const skus = extractExplicitSkuTokens(combined, promo.code);
  if (skus.length > 0) {
    if (
      promo.discountType === 'fixed' &&
      promo.discountValue != null &&
      promo.minSpend == null &&
      promo.discountValue >= deal.salePrice * 0.85
    ) {
      return false;
    }
    return skus.some((sku) => {
      const lower = sku.toLowerCase();
      return hasWholeToken(dealHaystack, lower) || hasWholeToken(dealDehyphenated, lower);
    });
  }

  if (
    promo.discountType === 'fixed' &&
    promo.discountValue != null &&
    promo.minSpend == null &&
    deal.salePrice > 0 &&
    promo.discountValue >= deal.salePrice * 0.65
  ) {
    return false;
  }

  const targetMatch = title.match(/\b(?:auf|f[üu]r|on)\s+(.+)$/i);
  if (!targetMatch) return true;

  const rawTarget = targetMatch[1]
    .replace(/\b(?:mit\s+dem(?:\s+code)?|with\s+(?:the\s+)?code)\b.*$/i, '')
    .replace(/[!.:;]+$/, '')
    .trim();
  if (!rawTarget || GENERIC_TARGET_RE.test(rawTarget)) return true;

  const brandWords = new Set(
    `${deal.brand} ${deal.shopName}`
      .toLowerCase()
      .split(/[^a-z0-9äöüß]+/)
      .filter((w) => w.length >= 2),
  );
  const tokens = canonicalizeModelText(rawTarget)
    .split(/[^a-z0-9äöüß]+/)
    .filter((t) => t.length >= 2 && !TARGET_STOP_WORDS.has(t) && !brandWords.has(t));

  if (tokens.length === 0) return true;

  const qualifierTokens = tokens.filter((t) => MODEL_QUALIFIER_RE.test(t));
  if (qualifierTokens.length > 0 && !qualifierTokens.every((q) => hasWholeToken(canonDealHaystack, q))) {
    return false;
  }

  const numericTokens = tokens.filter((t) => /^\d{2,4}$/.test(t));
  if (numericTokens.length > 0 && !numericTokens.every((n) => hasWholeToken(canonDealHaystack, n))) {
    return false;
  }

  const specTokens = tokens.filter((t) => /^\d+(?:ah|kwh|wh|gb|tb|hz)$/i.test(t));
  if (specTokens.length > 0 && !specTokens.some((s) => dealCompact.includes(s))) {
    return false;
  }

  const matched = tokens.filter((t) => hasWholeToken(canonDealHaystack, t));
  const needed = Math.max(1, Math.ceil(tokens.length * 0.6));
  return matched.length >= needed;
}

function computeVoucherSavings(salePrice, rawPromo) {
  const promo = rawPromo && rawPromo.discountType !== undefined ? rawPromo : normalizePromo(rawPromo);
  if (!promo.code || !promo.discountValue || promo.discountValue <= 0 || salePrice <= 0) return 0;
  if (promo.minSpend != null && salePrice < promo.minSpend) return 0;
  if (promo.discountType === 'percentage') {
    const pct = Math.min(90, Math.max(0, promo.discountValue));
    return Number((salePrice * (pct / 100)).toFixed(2));
  }
  if (promo.discountType === 'fixed') {
    if (promo.discountValue >= salePrice) return 0;
    return Number(promo.discountValue.toFixed(2));
  }
  return 0;
}

function filterActivePromotions(promotions, now = new Date()) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const revokedByAdv = new Map();
  const normalized = (promotions || []).map(normalizePromo);

  for (const p of normalized) {
    if (p.status !== 'revoked' || !p.code) continue;
    const set = revokedByAdv.get(p.advertiserId) || new Set();
    set.add(p.code.trim().toUpperCase());
    revokedByAdv.set(p.advertiserId, set);
  }

  const activeByAdv = new Map();
  for (const p of normalized) {
    if (p.status !== 'active') continue;
    const revokedCodes = revokedByAdv.get(p.advertiserId);
    if (p.code && revokedCodes && revokedCodes.has(p.code.trim().toUpperCase())) continue;
    if (p.startsAt && Number.isFinite(Date.parse(p.startsAt)) && Date.parse(p.startsAt) > nowMs) continue;
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt)) && Date.parse(p.endsAt) <= nowMs) continue;
    const list = activeByAdv.get(p.advertiserId) || [];
    list.push(p);
    activeByAdv.set(p.advertiserId, list);
  }
  return activeByAdv;
}

function evaluateAllowlistLifecycle(deals, promotions, {
  allowlistIds = HIGH_EV_LEGACY_ALLOWLIST,
  staleFeedAdvIds = new Set(),
  staleMetadataUnavailable = false,
  now = new Date(),
} = {}) {
  const allowSet = allowlistIds instanceof Set ? allowlistIds : new Set((allowlistIds || []).map(String));
  const staleSet = staleFeedAdvIds instanceof Set ? staleFeedAdvIds : new Set((staleFeedAdvIds || []).map(String));
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const activeByAdv = filterActivePromotions(promotions, new Date(nowMs));

  const unlockIds = [];
  const rehideIds = [];
  let checked = 0;
  let matched = 0;
  let skippedStale = 0;

  for (const rawDeal of deals || []) {
    const advId = extractAdvertiserId(rawDeal);
    if (!advId || !allowSet.has(advId)) continue;
    const d = normalizeDeal(rawDeal);
    const minPrice = HIGH_EV_ALLOWLIST_CAPS[advId]?.minPrice ?? 80;
    if (d.discountPercent !== 0 || !Number.isFinite(d.salePrice) || d.salePrice < minPrice) continue;
    checked++;

    const hasDesc = Boolean((d.descriptionHtml && String(d.descriptionHtml).trim()) || (d.description && String(d.description).trim()));
    const activePromos = activeByAdv.get(advId) || [];
    const hasMatch = activePromos.some(
      (p) => Boolean(p.code) && computeVoucherSavings(d.salePrice, p) > 0 && isPromotionApplicableToDeal(d, p),
    );

    if (hasMatch) matched++;

    const isUnavailableOutcome = d.lastVerifyOutcome === 'out-of-stock' || d.lastVerifyOutcome === 'gone';

    if (d.hidden && hasMatch && hasDesc && !isUnavailableOutcome) {
      if (staleMetadataUnavailable || staleSet.has(advId)) {
        const verifiedMs = d.lastVerified ? Date.parse(d.lastVerified) : NaN;
        const freshVerify = Number.isFinite(verifiedMs) && verifiedMs >= (nowMs - STALE_VERIFY_WINDOW_MS);
        const outcomeOk = d.lastVerifyOutcome === 'ok-live' || d.lastVerifyOutcome === 'no-discount';
        if (freshVerify && outcomeOk) {
          unlockIds.push(d.productId);
        } else {
          skippedStale++;
        }
      } else {
        unlockIds.push(d.productId);
      }
    } else if (!d.hidden && (!hasMatch || isUnavailableOutcome) && !(d.originalPrice > d.salePrice)) {
      rehideIds.push(d.productId);
    }
  }

  return { checked, matched, skippedStale, unlockIds, rehideIds };
}

function normalizeBaseUrl(u) {
  u = String(u || '').trim();
  if (!u) return u;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}

async function fetchPaged(baseUrl, headers, pathAndQuery, fetchFn = fetch) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetchFn(`${baseUrl}/rest/v1/${pathAndQuery}`, {
      headers: { ...headers, Range: `${from}-${from + 999}` },
    });
    if (!res.ok) throw new Error(`PostgREST read ${pathAndQuery.split('?')[0]}: HTTP ${res.status} ${await res.text()}`);
    const batch = await res.json();
    out.push(...batch);
    if (batch.length < 1000) break;
  }
  return out;
}

async function patchVisibilityBatch(baseUrl, headers, ids, hidden, nowIso, fetchFn = fetch) {
  const safeIds = ids.filter((id) => /^[\w:.-]+$/.test(id));
  for (let i = 0; i < safeIds.length; i += 80) {
    const chunk = safeIds.slice(i, i + 80).map((id) => `"${id}"`).join(',');
    const res = await fetchFn(`${baseUrl}/rest/v1/deals?product_id=in.(${encodeURIComponent(chunk)})`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ hidden, last_updated: nowIso }),
    });
    if (!res.ok) throw new Error(`promo-match PATCH hidden=${hidden} failed: HTTP ${res.status} ${await res.text()}`);
  }
}

async function fetchStaleFeedAdvertiserIds(baseUrl, headers, fetchFn = fetch) {
  try {
    const res = await fetchFn(`${baseUrl}/rest/v1/ops_metrics?key=eq.awin_stale_feeds&select=meta`, { headers });
    if (!res.ok) return null;
    const rows = await res.json();
    const meta = rows?.[0]?.meta;
    if (!meta) return new Set();
    const ids = new Set();
    for (const id of meta.advertiserIds || []) ids.add(String(id));
    for (const f of meta.feeds || []) {
      if (f?.advertiserId) ids.add(String(f.advertiserId));
    }
    return ids;
  } catch {
    return null;
  }
}

async function matchAndUnlockAllowlistDeals({
  supabaseUrl,
  serviceRoleKey,
  allowlistIds = HIGH_EV_LEGACY_ALLOWLIST,
  staleFeedAdvIds,
  now = new Date(),
  dryRun = false,
  fetchFn = fetch,
} = {}) {
  const baseUrl = normalizeBaseUrl(supabaseUrl);
  const key = String(serviceRoleKey || '').trim();
  if (!baseUrl || !key) {
    return { checked: 0, matched: 0, unlocked: 0, skippedStale: 0, rehidden: 0, dryRun: Boolean(dryRun), unlockedIds: [], rehiddenIds: [], skipped: 'missing-credentials' };
  }

  const allowSet = allowlistIds instanceof Set ? allowlistIds : new Set((allowlistIds || []).map(String));
  if (allowSet.size === 0) {
    return { checked: 0, matched: 0, unlocked: 0, skippedStale: 0, rehidden: 0, dryRun: Boolean(dryRun), unlockedIds: [], rehiddenIds: [] };
  }

  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const rawStale = staleFeedAdvIds != null
    ? (staleFeedAdvIds instanceof Set ? staleFeedAdvIds : new Set((staleFeedAdvIds || []).map(String)))
    : await fetchStaleFeedAdvertiserIds(baseUrl, headers, fetchFn);
  const staleMetadataUnavailable = rawStale === null;
  const resolvedStale = rawStale || new Set();

  const promotions = await fetchPaged(
    baseUrl,
    headers,
    'merchant_promotions?status=in.(active,revoked)&select=promotion_id,advertiser_id,code,title,description,terms,discount_type,discount_value,min_spend,attributable,starts_at,ends_at,status&order=promotion_id.asc',
    fetchFn,
  );

  const advList = [...allowSet].filter((id) => /^\d+$/.test(id)).join(',');
  const deals = await fetchPaged(
    baseUrl,
    headers,
    `deals?source=eq.awin&merchant_id=in.(${advList})&discount_percent=eq.0&sale_price=gte.80&select=product_id,product_name,shop_name,brand,slug,mpn,model_number,merchant_id,sale_price,original_price,discount_percent,hidden,description,description_html,last_verified,last_verify_outcome&order=product_id.asc`,
    fetchFn,
  );

  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const result = evaluateAllowlistLifecycle(deals, promotions, {
    allowlistIds: allowSet,
    staleFeedAdvIds: resolvedStale,
    staleMetadataUnavailable,
    now: nowDate,
  });

  if (!dryRun) {
    if (result.unlockIds.length > 0) {
      await patchVisibilityBatch(baseUrl, headers, result.unlockIds, false, nowIso, fetchFn);
    }
    if (result.rehideIds.length > 0) {
      await patchVisibilityBatch(baseUrl, headers, result.rehideIds, true, nowIso, fetchFn);
    }
  }

  return {
    checked: result.checked,
    matched: result.matched,
    unlocked: result.unlockIds.length,
    skippedStale: result.skippedStale,
    rehidden: result.rehideIds.length,
    dryRun: Boolean(dryRun),
    unlockedIds: result.unlockIds,
    rehiddenIds: result.rehideIds,
  };
}

module.exports = {
  HIGH_EV_ALLOWLIST_CAPS,
  HIGH_EV_LEGACY_ALLOWLIST,
  STALE_VERIFY_WINDOW_MS,
  extractAdvertiserId,
  extractExplicitSkuTokens,
  isPromotionApplicableToDeal,
  computeVoucherSavings,
  filterActivePromotions,
  evaluateAllowlistLifecycle,
  matchAndUnlockAllowlistDeals,
};
