// Pure promotion-applicability matching & allowlist unlock/re-hide engine.
// Mirrors src/lib/offers/resolve-verified-offer.ts so zero-discount allowlist
// rows only un-hide when VoucherBox will actually render a valid voucher, and
// stale-feed merchants remain hidden until live-verified within 48h.
//
// Dependency-free (Node built-ins + fetch).
'use strict';

const { quotePostgrestInValue, parsePostgrestAffectedResult } = require('./product-id.cjs');
const { isRestrictedProductText } = require('./brand-safety.cjs');
const {
  collapsePromoWhitespace,
  normalizeLocalizedNumericTokens,
  toCents,
  stripNegatedScopePhrases,
  hasNonDeMarketRestriction,
  extractApplicableDeExclusionSubjects,
  extractMinSpendRequirements,
  extractMaxSavingsCapEurFromParts,
  resolveEffectivePromoCommercials,
} = require('./commercial-promo-semantics.cjs');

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
const FEED_SEEN_FRESH_MS = 3 * 24 * 3600 * 1000;
const STALE_METRICS_MAX_AGE_MS = 48 * 3600 * 1000;
// Match PDP `HTML_VOUCHER_CACHE_HORIZON_MS` (900s revalidate + 60s SWR = 960s) so 0%-discount deals
// are never unlocked by an about-to-expire voucher that the PDP itself already suppresses.
const PDP_VOUCHER_CACHE_HORIZON_MS = 960 * 1000;
const MAX_VERIFIABLE_PROMO_TEXT_CHARS = 32000;
const UNVERIFIED_OVERSIZED_TERMS_RE = /\[UNVERIFIED_OVERSIZED_TERMS\]/;

const MULTI_BUY_BUNDLE_RE =
  /\b(?:kaufe\s*[2-9]|buy\s*[2-9]|beim\s+kauf\s+von\s+[2-9]|ab\s+[2-9]\s+(?:produkten|artikeln|st(?:[üu]|ue)ck)|[2-9]\s+f[üu]r\s+[1-8]\b|[2-9]\s+for\s+[1-8]\b)\b/i;

const NEW_CUSTOMER_ONLY_RE =
  /\b(?:neukund(?:en|in|innen|\*innen|[a-zäöüß]*)|erstkund\w*|erstbestell\w*|(?:f[üu]r\s+|bei\s+)?(?:die|ihre[nr]?|deine[nr]?)\s+erste[nr]?\s+(?:bestellung|einkauf)\b|1\.\s*(?:bestellung|einkauf)\b|new\s+customers?\b|first[-\s]+(?:order|purchase)\b|first[-\s]+time\s+(?:buyers?|customers?|shoppers?)\b|welcome[-\s]+(?:order|offer|code|discount|voucher|gutschein\w*|rabatt\w*|bonus\w*)\b|willkommens[-\s]*(?:rabatt|gutschein|bonus|code|aktion)\w*|begr(?:[üu]|ue)(?:ß|ss)ungs[-\s]*(?:rabatt|gutschein|bonus|code|aktion)\w*|newsletter[-\s]*(?:anmeldung|registrierung|abo\w*|gutschein\w*|rabatt\w*|bonus\w*|code\w*)|(?:bei\s+)?(?:anmeldung|registrierung|eintragung)\s+(?:zum|f[üu]r\s+den|beim)\s+newsletter\b|zum\s+newsletter\s+anmeld\w*|sign[-\s]*up\s+(?:for|to)\s+(?:our\s+|the\s+)?newsletter\b|newsletter\s+sign[-\s]*up\b)/i;

const FOREIGN_CURRENCY_MARKER_RE =
  /(?:£|\$|(?<![A-Za-zÄÖÜäöüß])(?:GBP|CHF|USD|PLN)(?![A-Za-zÄÖÜäöüß]))/i;
const EUR_CURRENCY_MARKER_RE =
  /(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))/i;

function hasUnverifiableOversizedTerms(promo) {
  const desc = promo?.description != null ? String(promo.description) : '';
  const terms = promo?.terms != null ? String(promo.terms) : '';
  return (
    promo?._rawOversized === true ||
    UNVERIFIED_OVERSIZED_TERMS_RE.test(desc) ||
    UNVERIFIED_OVERSIZED_TERMS_RE.test(terms) ||
    desc.length > MAX_VERIFIABLE_PROMO_TEXT_CHARS ||
    terms.length > MAX_VERIFIABLE_PROMO_TEXT_CHARS
  );
}

const GENERIC_TARGET_RE =
  /^(?:alles\b|alle\s+(?:produkte|artikel)\b|das\s+gesamte\s+sortiment\b|deine\s+bestellung\b|ihre\s+bestellung\b|your\s+(?:entire\s+)?order\b|entire\s+order\b|everything\b|site-?wide\b|all\s+[\w-]+\s+products?\b|all\s+products?\b)/i;

const BOILERPLATE_EXCLUSION_RE =
  /^(?:(?:mit\s+)?andere[nr]?\s+(?:aktionen|rabatt(?:en|aktionen|codes)?|gutschein(?:en|codes)?|codes?)(?:\s+kombinierbar)?|kombinierbar|(?:e-?|wert|geschenk)[-\s]*gutscheine?|gutscheinkarten?|geschenkkarten?|e?-?gift[-\s]*cards?|versand(?:kosten)?|shipping)\s*$/i;

const EXCLUSION_FILLER_WORDS = new Set([
  'produkt', 'produkte', 'produkten', 'artikel', 'artikeln', 'ware', 'waren',
  'modell', 'modelle', 'modellen', 'items', 'item', 'products', 'product',
  'aktion', 'rabatt', 'gutschein', 'ausgeschlossen', 'ausgenommen',
  'zb', 'ua', 'dh', 'ca', 'bzw', 'nr', 'inkl', 'exkl', 'sowie',
]);

const UNIT_OR_GENERIC_TOKEN_RE = /^(?:\d+(?:hz|ah|kwh|wh|mah|gb|tb|mb|mm|cm|kg|w|v)|lifepo4|3-in-1|2-in-1|202\d)$/i;

const MODEL_QUALIFIER_RE = /^(?:pro|ultra|max|plus|mini|lite|air|se|compact|speed|studio|evo|gen\d+|\d+(?:st|nd|rd|th))$/i;

function canonicalizeModelText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\b(\d{1,2})\.(\d{3})(?=\s*(?:wh|mah|ah)\b)/gi, '$1$2')
    .replace(/\bgen(?:eration)?[\s.-]*(\d+)\b/g, ' gen$1 ')
    .replace(/\b(\d+)(?:\.|st|nd|rd|th)\s*gen(?:eration)?\b/g, ' gen$1 ')
    .replace(/-/g, ' ');
}

function hasWholeToken(haystack, tok) {
  const esc = String(tok).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9äöüß])${esc}(?:$|[^a-z0-9äöüß])`, 'i').test(haystack);
}

function hasWholeSpecToken(canonHaystack, spec) {
  const m = /^(\d+)(ah|kwh|wh|gb|tb|hz)$/i.exec(String(spec));
  if (!m) return false;
  return new RegExp(`(?:^|[^a-z0-9äöüß])(?<!\\d[.,])${m[1]}\\s*${m[2]}(?:$|[^a-z0-9äöüß])`, 'i').test(
    canonHaystack,
  );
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
    currency: d?.currency ? String(d.currency).trim().toUpperCase() : 'EUR',
    salePrice: Number(d?.sale_price ?? d?.salePrice ?? 0),
    originalPrice: Number(d?.original_price ?? d?.originalPrice ?? 0),
    discountPercent: Number(d?.discount_percent ?? d?.discountPercent ?? 0),
    hidden: Boolean(d?.hidden),
    description: d?.description ?? null,
    descriptionHtml: d?.description_html ?? d?.descriptionHtml ?? null,
    lastUpdated: d?.last_updated ?? d?.lastUpdated ?? null,
    lastVerified: d?.last_verified ?? d?.lastVerified ?? null,
    lastVerifyOutcome: d?.last_verify_outcome ?? d?.lastVerifyOutcome ?? null,
    feedAttrs: d?.feed_attrs ?? d?.feedAttrs ?? null,
  };
}

function normalizePromo(p) {
  const rawDesc = p?.description != null ? String(p.description) : '';
  const rawTerms = p?.terms != null ? String(p.terms) : '';
  const rawOversized =
    p?._rawOversized === true ||
    rawDesc.length > MAX_VERIFIABLE_PROMO_TEXT_CHARS ||
    rawTerms.length > MAX_VERIFIABLE_PROMO_TEXT_CHARS;
  return {
    promotionId: String(p?.promotion_id ?? p?.promotionId ?? ''),
    advertiserId: String(p?.advertiser_id ?? p?.advertiserId ?? ''),
    code: p?.code ? String(p.code).trim() : null,
    title: String(p?.title ?? '').trim(),
    description: rawDesc.trim(),
    terms: rawTerms.trim(),
    _rawOversized: rawOversized,
    discountType: p?.discount_type ?? p?.discountType ?? null,
    discountValue: (p?.discount_value ?? p?.discountValue) != null ? Number(p.discount_value ?? p.discountValue) : null,
    minSpend: (p?.min_spend ?? p?.minSpend) != null ? Number(p.min_spend ?? p.minSpend) : null,
    currency: p?.currency ? String(p.currency).trim().toUpperCase() : 'EUR',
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

const MONETARY_SKU_MASK_RE =
  /\b(?:(?:ab|bei|bis|ueber|[üu]ber|unter|min|max|mbw)?\d+(?:[.,]\d+)?(?:eur|euro|chf|gbp|usd|pln)|(?:eur|euro|chf|gbp|usd|pln)\d+(?:[.,]\d+)?)\b/gi;

function extractExplicitSkuTokens(text, code) {
  const codeUpper = (code || '').trim().toUpperCase();
  const maskedText = String(text || '').replace(MONETARY_SKU_MASK_RE, ' ');
  const matches = maskedText.match(/\b[A-Z0-9]{5,}\b/gi) || [];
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

const EXCLUSION_CAP_RE = new RegExp(
  '(?:^|[^a-z0-9äöüß])([üu]ber|ueber|ab|over|above|from)(?:\\b|(?=[\\d€]))\\s*(?:' +
    '(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))\\s*(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?(?!\\d|[.,]\\d)|' +
    '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?(?!\\d|[.,]\\d)\\s*(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))' +
    ')',
  'i',
);

function evaluateExclusionClause(deal, canonDealHaystack, rawClause) {
  const clause = normalizeLocalizedNumericTokens(String(rawClause || '').trim());
  if (!clause || BOILERPLATE_EXCLUSION_RE.test(clause)) return false;

  if (/^-\s+\S/.test(clause)) return true;

  const capMatch = clause.match(EXCLUSION_CAP_RE);
  if (capMatch) {
    const op = capMatch[1].toLowerCase();
    const cap = parseCapAmountEur(capMatch[2] || capMatch[3] || '');
    const isInclusive = op === 'ab' || op === 'from';
    if (
      Number.isFinite(cap) &&
      cap > 0 &&
      (isInclusive ? toCents(deal.salePrice) >= toCents(cap) : toCents(deal.salePrice) > toCents(cap))
    ) {
      return true;
    }
  }

  const subClauses = clause.split(/\s+(?:und|oder|sowie|and|or)\s+|(?:,(?!\d)|\/)/i);
  for (const rawSub of subClauses) {
    const sub = rawSub.trim();
    if (!sub || BOILERPLATE_EXCLUSION_RE.test(sub)) continue;

    if (
      /\b(?:reduziert\w*|bereits\s+reduziert\w*|sale(?:-?artikel|-?ware|-?produkte|\s+items?)?|outlet\w*|rabattiert\w*|aktionsware|sonderangebot\w*|discounted|clearance)\b/i.test(sub) &&
      deal.discountPercent > 0
    ) {
      return true;
    }

    const subTokens = canonicalizeModelText(sub)
      .split(/[^a-z0-9äöüß]+/)
      .filter((t) => (t.length >= 2 || /^\d+$/.test(t)) && !TARGET_STOP_WORDS.has(t) && !EXCLUSION_FILLER_WORDS.has(t));
    if (subTokens.length > 0 && subTokens.every((t) => hasWholeToken(canonDealHaystack, t))) {
      return true;
    }
  }
  return false;
}

function hasExclusionConflict(deal, canonDealHaystack, fullPromoText) {
  const subjects = extractApplicableDeExclusionSubjects(fullPromoText);
  for (const subject of subjects) {
    if (evaluateExclusionClause(deal, canonDealHaystack, subject)) return true;
  }
  return false;
}

function matchesTargetPhrase(rawPhrase, deal, canonDealHaystack, dealCompact) {
  const rawTarget = String(rawPhrase || '')
    .replace(/\b(?:mit\s+(?:dem\s+)?(?:code|gutschein\w*)?|with\s+(?:the\s+)?code)\b.*$/i, '')
    .replace(/\b(?:ab|bei)(?:\s+|(?=\d))(?:einem\s+)?\d.*$/i, '')
    .replace(/[!.:;]+$/, '')
    .trim();
  if (!rawTarget || GENERIC_TARGET_RE.test(rawTarget)) return true;

  const brandWords = new Set(
    `${deal.brand} ${deal.shopName}`
      .toLowerCase()
      .split(/[^a-z0-9äöüß]+/)
      .filter((w) => w.length >= 2),
  );
  const preBrandTokens = canonicalizeModelText(rawTarget)
    .split(/[^a-z0-9äöüß]+/)
    .filter((t) => (t.length >= 2 || /^\d+$/.test(t)) && !TARGET_STOP_WORDS.has(t));
  if (preBrandTokens.length === 0) return false;

  const tokens = preBrandTokens.filter((t) => !brandWords.has(t));
  if (tokens.length === 0) return true;

  const specTokens = tokens.filter((t) => /^\d+(?:ah|kwh|wh|gb|tb|hz)$/i.test(t));
  if (specTokens.length > 0 && !specTokens.some((s) => hasWholeSpecToken(canonDealHaystack, s))) {
    return false;
  }
  const specSet = new Set(specTokens);

  const mandatoryTokens = tokens.filter((t) => !specSet.has(t) && (MODEL_QUALIFIER_RE.test(t) || /\d/.test(t)));
  if (mandatoryTokens.length > 0 && !mandatoryTokens.every((q) => hasWholeToken(canonDealHaystack, q))) {
    return false;
  }

  const matched = tokens.filter((t) =>
    specSet.has(t) ? hasWholeSpecToken(canonDealHaystack, t) : hasWholeToken(canonDealHaystack, t),
  );
  const needed = Math.max(1, Math.ceil(tokens.length * 0.6));
  return matched.length >= needed;
}

function isPromotionApplicableToDeal(rawDeal, rawPromo) {
  const deal = normalizeDeal(rawDeal);
  const promo = normalizePromo(rawPromo);
  const title = collapsePromoWhitespace(promo.title);
  const description = collapsePromoWhitespace(promo.description);
  const terms = collapsePromoWhitespace(promo.terms);
  const combined = `${title} ${description}`;
  const fullPromoText = `${title}\n${description}\n${terms}`;

  if (hasUnverifiableOversizedTerms(promo)) return false;
  if (MULTI_BUY_BUNDLE_RE.test(fullPromoText)) return false;
  if (NEW_CUSTOMER_ONLY_RE.test(fullPromoText)) return false;
  if (isRestrictedProductText(title, description) || isRestrictedProductText(deal.productName)) return false;

  const promoCur = String(promo.currency || 'EUR').trim().toUpperCase();
  const dealCur = String(deal.currency || 'EUR').trim().toUpperCase();
  if (promoCur !== dealCur) {
    return false;
  }
  const fullTextForCurrency = [title, description, terms].filter(Boolean).join('\n');
  if (dealCur === 'EUR' && isForeignRestrictedEurPromo(promo, fullTextForCurrency)) {
    return false;
  }

  const commercials = resolveEffectivePromoCommercials(promo);
  if (!commercials.eligible) {
    return false;
  }

  if (commercials.effectiveMinSpendCents != null && toCents(deal.salePrice) < commercials.effectiveMinSpendCents) {
    return false;
  }

  const effectiveDiscountType = commercials.discountType;
  const effectiveDiscountValue = commercials.discountValue;

  if (effectiveDiscountType === 'fixed' && effectiveDiscountValue != null) {
    if (deal.salePrice <= 0 || effectiveDiscountValue >= deal.salePrice) return false;
  }

  const dealHaystack = `${deal.productName} ${deal.slug} ${deal.mpn} ${deal.modelNumber}`.toLowerCase();
  const dealDehyphenated = dealHaystack.replace(/-/g, '');
  const dealCompact = dealHaystack.replace(/[^a-z0-9]+/g, '');
  const canonDealHaystack = canonicalizeModelText(dealHaystack);

  if (hasExclusionConflict(deal, canonDealHaystack, fullPromoText)) return false;

  const skus = extractExplicitSkuTokens(combined, promo.code);
  if (skus.length > 0) {
    if (
      effectiveDiscountType === 'fixed' &&
      effectiveDiscountValue != null &&
      commercials.effectiveMinSpendCents == null &&
      effectiveDiscountValue >= deal.salePrice * 0.85
    ) {
      return false;
    }
    const skuOk = skus.some((sku) => {
      const lower = sku.toLowerCase();
      return hasWholeToken(dealHaystack, lower) || hasWholeToken(dealDehyphenated, lower);
    });
    if (!skuOk) return false;
  } else if (
    effectiveDiscountType === 'fixed' &&
    effectiveDiscountValue != null &&
    commercials.effectiveMinSpendCents == null &&
    deal.salePrice > 0 &&
    effectiveDiscountValue >= deal.salePrice * 0.65
  ) {
    return false;
  }

  // Enforce explicit positive scope restrictions in terms/description ("Nur gültig für Staubsauger", "Gültig nur für Lark M2").
  const cleanedScopeText = stripNegatedScopePhrases(`${description}\n${terms}`);
  const scopeRe =
    /\b(?:nur\s+g[üu]ltig\s+(?:auf|f[üu]r|bei)|g[üu]ltig\s+nur\s+(?:auf|f[üu]r|bei)|gilt\s+nur\s+(?:auf|f[üu]r|bei)|valid\s+only\s+(?:on|for))\s*:?\s*([^\n.;!]{2,200})/gi;
  let sm;
  while ((sm = scopeRe.exec(cleanedScopeText)) !== null) {
    if (!matchesTargetPhrase(sm[1], deal, canonDealHaystack, dealCompact)) return false;
  }

  if (skus.length > 0) return true;

  const cleanedTargetTitle = stripNegatedScopePhrases(title).trim();
  const targetMatch = cleanedTargetTitle.match(/\b(?:auf|f[üu]r|on)\s+(.+)$/i);
  if (!targetMatch) return true;

  return matchesTargetPhrase(targetMatch[1], deal, canonDealHaystack, dealCompact);
}

function parseCapAmountEur(raw) {
  let s = String(raw || '').trim().replace(/,-$/, '');
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(s)) {
    s = s.replace(/,/g, '');
  } else {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

function extractMaxSavingsCapEur(rawPromo) {
  const promo = rawPromo && rawPromo.title !== undefined ? rawPromo : normalizePromo(rawPromo);
  return extractMaxSavingsCapEurFromParts(promo.title, promo.description, promo.terms);
}

function extractInlineMinSpend(rawPromo) {
  const promo = rawPromo && rawPromo.title !== undefined ? rawPromo : normalizePromo(rawPromo);
  return extractMinSpendRequirements(promo.title, promo.description, promo.terms).eurMin;
}

function resolveEffectiveEurMinSpend(rawPromo) {
  const promo = rawPromo && rawPromo.title !== undefined ? rawPromo : normalizePromo(rawPromo);
  return resolveEffectivePromoCommercials(promo).effectiveMinSpend;
}

function extractInlineForeignMinSpend(rawPromo) {
  const promo = rawPromo && rawPromo.title !== undefined ? rawPromo : normalizePromo(rawPromo);
  return extractMinSpendRequirements(promo.title, promo.description, promo.terms).foreignMin;
}

function isForeignRestrictedEurPromo(rawPromo, prejoinedText) {
  const promo = rawPromo && rawPromo.title !== undefined ? rawPromo : normalizePromo(rawPromo);
  const text =
    prejoinedText != null
      ? collapsePromoWhitespace(prejoinedText)
      : [promo.title || '', promo.description || '', promo.terms || ''].filter(Boolean).join('\n');
  if (!text) return false;
  if (hasNonDeMarketRestriction(text)) return true;
  const commercials = resolveEffectivePromoCommercials(promo);
  if (!commercials.eligible && commercials.discountType === null && commercials.maxCapEur == null) {
    // Check if ineligible due to foreign-only discount clause
    if (!EUR_CURRENCY_MARKER_RE.test(text) && FOREIGN_CURRENCY_MARKER_RE.test(text)) return true;
  }
  if (!FOREIGN_CURRENCY_MARKER_RE.test(text)) return false;
  if (!EUR_CURRENCY_MARKER_RE.test(text)) return true;
  const foreignMin = extractInlineForeignMinSpend(promo);
  if (foreignMin != null && extractInlineMinSpend(promo) == null) {
    return true;
  }
  return false;
}

function computeVoucherSavings(salePrice, rawPromo, dealCurrency = 'EUR') {
  const promo = rawPromo && rawPromo.discountType !== undefined ? rawPromo : normalizePromo(rawPromo);
  if (!promo.code || salePrice <= 0) return 0;
  if (hasUnverifiableOversizedTerms(promo)) return 0;
  const promoCur = String(promo.currency || 'EUR').trim().toUpperCase();
  const targetCur = String(dealCurrency || 'EUR').trim().toUpperCase();
  if (promoCur !== targetCur) return 0;
  const fullTextForCurrency = [promo.title || '', promo.description || '', promo.terms || ''].filter(Boolean).join('\n');
  if (targetCur === 'EUR' && isForeignRestrictedEurPromo(promo, fullTextForCurrency)) {
    return 0;
  }
  const commercials = resolveEffectivePromoCommercials(promo);
  if (!commercials.eligible || !commercials.discountValue || commercials.discountValue <= 0) {
    return 0;
  }
  if (commercials.effectiveMinSpendCents != null && toCents(salePrice) < commercials.effectiveMinSpendCents) {
    return 0;
  }
  if (commercials.discountType === 'percentage') {
    if (commercials.discountValue > 70) return 0;
    const rawSavings = salePrice * (commercials.discountValue / 100);
    const maxCap = commercials.maxCapEur;
    const clamped = maxCap != null ? Math.min(rawSavings, maxCap) : rawSavings;
    if (clamped >= salePrice) return 0;
    return Number(clamped.toFixed(2));
  }
  if (commercials.discountType === 'fixed') {
    const maxCap = commercials.maxCapEur;
    const clamped = maxCap != null ? Math.min(commercials.discountValue, maxCap) : commercials.discountValue;
    if (clamped >= salePrice) return 0;
    return Number(clamped.toFixed(2));
  }
  return 0;
}

function filterActivePromotions(promotions, now = new Date(), minRemainingMs = 0) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const horizonMs = Number.isFinite(Number(minRemainingMs)) && Number(minRemainingMs) > 0 ? Number(minRemainingMs) : 0;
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
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt)) && Date.parse(p.endsAt) - nowMs <= horizonMs) continue;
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
  minVoucherHorizonMs = PDP_VOUCHER_CACHE_HORIZON_MS,
  now = new Date(),
} = {}) {
  const allowSet = allowlistIds instanceof Set ? allowlistIds : new Set((allowlistIds || []).map(String));
  const staleSet = staleFeedAdvIds instanceof Set ? staleFeedAdvIds : new Set((staleFeedAdvIds || []).map(String));
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const activeByAdv = filterActivePromotions(promotions, new Date(nowMs), minVoucherHorizonMs);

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
    if (d.discountPercent !== 0 || !Number.isFinite(d.salePrice) || d.salePrice <= 0) continue;
    // Apply the €80 minimum-price floor strictly to NEW unlocks (`d.hidden === true`);
    // already-visible 0%-discount allowlist rows must still be evaluated for removal if their voucher is revoked/expired
    // even when their ordinary price has dropped below €80.
    if (d.hidden && d.salePrice < minPrice) continue;
    checked++;

    const hasDesc = Boolean((d.descriptionHtml && String(d.descriptionHtml).trim()) || (d.description && String(d.description).trim()));
    const activePromos = activeByAdv.get(advId) || [];
    const hasMatch = activePromos.some(
      (p) => Boolean(p.code) && computeVoucherSavings(d.salePrice, p, d.currency) > 0 && isPromotionApplicableToDeal(d, p),
    );

    if (hasMatch) matched++;

    const isUnavailableOutcome =
      d.lastVerifyOutcome === 'out-of-stock' ||
      d.lastVerifyOutcome === 'gone' ||
      d.lastVerifyOutcome === 'fetch-error' ||
      d.lastVerifyOutcome === 'no-price';
    const isDefaultedCategory = Boolean(d.feedAttrs && d.feedAttrs._category_defaulted === 'true');
    const updatedMs = d.lastUpdated ? Date.parse(d.lastUpdated) : NaN;
    const staleUnseenInFeed = Number.isFinite(updatedMs) && updatedMs < (nowMs - FEED_SEEN_FRESH_MS);

    const hasStandaloneDiscount =
      d.discountPercent > 0 ||
      (d.originalPrice > d.salePrice &&
        d.originalPrice > 0 &&
        Math.round(((d.originalPrice - d.salePrice) / d.originalPrice) * 100) >= 1);

    if (d.hidden && hasMatch && hasDesc && !isUnavailableOutcome && !isDefaultedCategory && !staleUnseenInFeed) {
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
    } else if (!d.hidden && (!hasMatch || isUnavailableOutcome || isDefaultedCategory) && !hasStandaloneDiscount) {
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

async function patchVisibilityChunk(baseUrl, headers, chunkIds, hidden, fetchFn = fetch) {
  const chunk = chunkIds.map((id) => quotePostgrestInValue(id, 'promo-match')).join(',');
  const outcomeGuard = hidden
    ? '&discount_percent=eq.0'
    : '&or=(last_verify_outcome.is.null,last_verify_outcome.in.(ok-live,no-discount))';
  // Deliberately omit `last_updated`: `last_updated` is the feed-seen / live-verified heartbeat that
  // ingest's 3-day stale-hide relies on; toggling visibility on a voucher change must not mask dead items.
  const res = await fetchFn(
    `${baseUrl}/rest/v1/deals?product_id=in.(${encodeURIComponent(chunk)})${outcomeGuard}&select=product_id`,
    {
      method: 'PATCH',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        Prefer: 'return=representation,count=exact',
      },
      body: JSON.stringify({ hidden }),
    },
  );
  if (!res.ok) throw new Error(`promo-match PATCH hidden=${hidden} failed: HTTP ${res.status} ${await res.text()}`);
  return parsePostgrestAffectedResult(res, chunkIds);
}

async function patchVisibilityBatch(baseUrl, headers, ids, hidden, _nowIso, fetchFn = fetch, onMutationCommitted = null) {
  const validIds = (ids || []).map((id) => String(id ?? ''));
  let totalCommitted = 0;
  const committedIds = [];
  for (let i = 0; i < validIds.length; i += 80) {
    const chunkIds = validIds.slice(i, i + 80);
    const affected = await patchVisibilityChunk(baseUrl, headers, chunkIds, hidden, fetchFn);
    if (affected.count > 0 && typeof onMutationCommitted === 'function') {
      onMutationCommitted(affected.count);
    }
    totalCommitted += affected.count;
    committedIds.push(...(affected.ids.length > 0 ? affected.ids : chunkIds.slice(0, affected.count)));
  }
  return { count: totalCommitted, ids: committedIds };
}

async function fetchStaleFeedAdvertiserIds(baseUrl, headers, fetchFn = fetch, nowMs = Date.now()) {
  try {
    const res = await fetchFn(`${baseUrl}/rest/v1/ops_metrics?key=eq.awin_stale_feeds&select=recorded_at,meta`, { headers });
    if (!res.ok) return null;
    const rows = await res.json();
    const row = rows?.[0];
    const meta = row?.meta;
    if (!meta || typeof meta !== 'object') return null;
    if (!Array.isArray(meta.advertiserIds) && !Array.isArray(meta.feeds)) return null;
    const recMs = row.recorded_at ? Date.parse(row.recorded_at) : (meta.ranAt ? Date.parse(meta.ranAt) : NaN);
    if (!Number.isFinite(recMs) || recMs < nowMs - STALE_METRICS_MAX_AGE_MS || recMs > nowMs + 300_000) return null;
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
  now,
  nowFn,
  dryRun = false,
  fetchFn = fetch,
  onMutationCommitted = null,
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

  const sampleClock =
    typeof nowFn === 'function'
      ? () => {
          const d = nowFn();
          return d instanceof Date ? d : new Date(d);
        }
      : now !== undefined
        ? () => (now instanceof Date ? now : new Date(now))
        : () => new Date();

  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const rawStale = staleFeedAdvIds != null
    ? (staleFeedAdvIds instanceof Set ? staleFeedAdvIds : new Set((staleFeedAdvIds || []).map(String)))
    : await fetchStaleFeedAdvertiserIds(baseUrl, headers, fetchFn, sampleClock().getTime());
  const staleMetadataUnavailable = rawStale === null;
  const resolvedStale = rawStale || new Set();

  const promotions = await fetchPaged(
    baseUrl,
    headers,
    'merchant_promotions?status=in.(active,revoked)&select=promotion_id,advertiser_id,code,title,description,terms,discount_type,discount_value,min_spend,currency,attributable,starts_at,ends_at,status&order=promotion_id.asc',
    fetchFn,
  );

  const advList = [...allowSet].filter((id) => /^\d+$/.test(id)).join(',');
  const deals = await fetchPaged(
    baseUrl,
    headers,
    `deals?source=eq.awin&merchant_id=in.(${advList})&discount_percent=eq.0&or=(sale_price.gte.80,hidden.eq.false)&select=product_id,product_name,shop_name,brand,slug,mpn,model_number,merchant_id,currency,sale_price,original_price,discount_percent,hidden,description,description_html,last_updated,last_verified,last_verify_outcome,feed_attrs&order=product_id.asc`,
    fetchFn,
  );

  // Sample the decision clock AFTER upstream and PostgREST data retrieval so elapsed I/O never
  // causes a voucher below the 960-second PDP horizon to unlock a 0%-discount deal.
  const decisionNow = sampleClock();
  let result = evaluateAllowlistLifecycle(deals, promotions, {
    allowlistIds: allowSet,
    staleFeedAdvIds: resolvedStale,
    staleMetadataUnavailable,
    now: decisionNow,
  });

  let committedUnlockIds = [...result.unlockIds];
  let committedRehideIds = [...result.rehideIds];

  if (!dryRun) {
    committedUnlockIds = [];
    if (result.unlockIds.length > 0) {
      const dealByPid = new Map(deals.map((d) => [String(d?.product_id ?? d?.productId ?? ''), d]));
      for (let i = 0; i < result.unlockIds.length; i += 80) {
        let chunkCandidateIds = result.unlockIds.slice(i, i + 80);
        // Sample the live clock immediately before EACH individual 80-ID write chunk so slow multi-batch
        // PATCH calls never unlock deals whose voucher crossed below the 960-second horizon during prior chunks.
        const chunkNow = sampleClock();
        if (chunkNow.getTime() > decisionNow.getTime()) {
          const chunkDeals = chunkCandidateIds.map((id) => dealByPid.get(id)).filter(Boolean);
          const rechecked = evaluateAllowlistLifecycle(chunkDeals, promotions, {
            allowlistIds: allowSet,
            staleFeedAdvIds: resolvedStale,
            staleMetadataUnavailable,
            now: chunkNow,
          });
          const stillValidSet = new Set(rechecked.unlockIds);
          chunkCandidateIds = chunkCandidateIds.filter((id) => stillValidSet.has(id));
        }
        if (chunkCandidateIds.length > 0) {
          const affected = await patchVisibilityChunk(baseUrl, headers, chunkCandidateIds, false, fetchFn);
          if (affected.count > 0 && typeof onMutationCommitted === 'function') {
            onMutationCommitted(affected.count);
          }
          const appliedIds = affected.ids.length > 0 ? affected.ids : chunkCandidateIds.slice(0, affected.count);
          committedUnlockIds.push(...appliedIds);
        }
      }
    }
    committedRehideIds = [];
    if (result.rehideIds.length > 0) {
      const rehideRes = await patchVisibilityBatch(
        baseUrl,
        headers,
        result.rehideIds,
        true,
        sampleClock().toISOString(),
        fetchFn,
        onMutationCommitted,
      );
      committedRehideIds = rehideRes.ids;
    }
  }

  return {
    checked: result.checked,
    matched: result.matched,
    unlocked: committedUnlockIds.length,
    skippedStale: result.skippedStale,
    rehidden: committedRehideIds.length,
    dryRun: Boolean(dryRun),
    unlockedIds: committedUnlockIds,
    rehiddenIds: committedRehideIds,
  };
}

module.exports = {
  HIGH_EV_ALLOWLIST_CAPS,
  HIGH_EV_LEGACY_ALLOWLIST,
  STALE_VERIFY_WINDOW_MS,
  PDP_VOUCHER_CACHE_HORIZON_MS,
  extractAdvertiserId,
  extractExplicitSkuTokens,
  extractMaxSavingsCapEur,
  extractInlineMinSpend,
  resolveEffectiveEurMinSpend,
  isPromotionApplicableToDeal,
  computeVoucherSavings,
  filterActivePromotions,
  evaluateAllowlistLifecycle,
  matchAndUnlockAllowlistDeals,
  quotePostgrestInValue,
  patchVisibilityBatch,
};
