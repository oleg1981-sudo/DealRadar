import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

export type ReferencePriceBasis = 'uvp' | 'merchant_previous' | 'observed_history';

export interface PricePoint {
  day: string;
  salePrice: number;
}

export interface AppliedVoucher {
  promotionId: string;
  code: string;
  title: string;
  discountType: string | null;
  discountValue: number | null;
  minSpend: number | null;
  endsAt: string | null;
  terms: string | null;
  attributable: boolean;
  savingsEur: number;
  discountedPrice: number;
}

export interface VerifiedOfferSummary {
  referenceBasis: ReferencePriceBasis | null;
  observedDays: number;
  isVerifiedHistoricalLow: boolean;
  checkedAt: string;
  verifiedAt: string | null;
  isLiveVerified: boolean;
  activePromotions: MerchantPromotion[];
  revokedPromotions: MerchantPromotion[];
  bestVoucher: AppliedVoucher | null;
  effectivePrice: number;
  effectiveDiscountPercent: number;
  cacheTtlSeconds: number;
  nextTransitionSeconds: number | null;
  goUrl: (channel?: string) => string;
}

const LIVE_VERIFY_FRESH_MS = 7 * 24 * 3600 * 1000;

export const MULTI_BUY_BUNDLE_RE =
  /\b(?:kaufe\s*[2-9]|buy\s*[2-9]|beim\s+kauf\s+von\s+[2-9]|ab\s+[2-9]\s+(?:produkten|artikeln|st(?:[üu]|ue)ck)|[2-9]\s+f[üu]r\s+[1-8]\b|[2-9]\s+for\s+[1-8]\b)\b/i;

// Conditional new-customer / first-order / newsletter-signup codes cannot honestly reduce headline
// effective prices for all visitors or unlock 0%-discount allowlist listings.
export const NEW_CUSTOMER_ONLY_RE =
  /\b(?:neukund(?:en|in|innen|\*innen|[a-zäöüß]*)|erstkund\w*|erstbestell\w*|(?:f[üu]r\s+|bei\s+)?(?:die|ihre[nr]?|deine[nr]?)\s+erste[nr]?\s+(?:bestellung|einkauf)\b|1\.\s*(?:bestellung|einkauf)\b|new\s+customers?\b|first[-\s]+(?:order|purchase)\b|first[-\s]+time\s+(?:buyers?|customers?|shoppers?)\b|welcome[-\s]+(?:order|offer|code|discount|voucher|gutschein\w*|rabatt\w*|bonus\w*)\b|willkommens[-\s]*(?:rabatt|gutschein|bonus|code|aktion)\w*|begr(?:[üu]|ue)(?:ß|ss)ungs[-\s]*(?:rabatt|gutschein|bonus|code|aktion)\w*|newsletter[-\s]*(?:anmeldung|registrierung|abo\w*|gutschein\w*|rabatt\w*|bonus\w*|code\w*)|(?:bei\s+)?(?:anmeldung|registrierung|eintragung)\s+(?:zum|f[üu]r\s+den|beim)\s+newsletter\b|zum\s+newsletter\s+anmeld\w*|sign[-\s]*up\s+(?:for|to)\s+(?:our\s+|the\s+)?newsletter\b|newsletter\s+sign[-\s]*up\b)/i;

export const FOREIGN_CURRENCY_MARKER_RE =
  /(?:£|\$|(?<![A-Za-zÄÖÜäöüß])(?:GBP|CHF|USD|PLN)(?![A-Za-zÄÖÜäöüß]))/i;
export const EUR_CURRENCY_MARKER_RE =
  /(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))/i;
const DE_MARKET_EXCLUSION_WORD_RE =
  /\b(?:nicht(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|gilt\s+nicht|kein(?:e|en|er)?\s+(?:versand|lieferung|g[üu]ltigkeit|rabatt|gutschein)|ausgenommen|ausgeschlossen|au[ßs]er(?:halb)?(?:\s+von)?|exclud(?:es?|ed|ing)|except(?:\s+(?:for|in))?|not(?:\s+(?:valid|redeemable|applicable|available))?)\b(?:\s*[:,-])?\s*(?:(?:in|f[üu]r|nach|auf|to|for)\s+)?(?:(?:[öo]sterreich|austria|schweiz|switzerland)(?:\s*(?:,|\/|&|\bund\b|\band\b|\boder\b|\bor\b)\s*))*(?:(?:kunden|bestellungen|lieferungen|orders?|customers?)\s+(?:in|aus|nach|from|to)\s+)?(?:deutschland\w*|germany|[\w.-]{1,120}\.de)\b|\b(?:deutschland|germany)\s+(?:ist\s+|wird\s+|bleibt\s+|is\s+)?(?:ausgeschlossen|ausgenommen|excluded)\b/i;
const DE_MARKET_EXCLUSION_CODE_RE =
  /\b(?:[Nn]icht(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|[Gg]ilt\s+nicht|[Aa]usgenommen|[Aa]usgeschlossen|[Aa]u[ßs]er|[Ee]xclud(?:es?|ed|ing)|[Ee]xcept(?:\s+(?:for|in))?|[Nn]ot(?:\s+(?:valid|redeemable|applicable|available))?)\b(?:\s*[:,-])?\s*(?:(?:in|f[üu]r|nach|to|for)\s+)?(?:(?:AT|CH)(?:\s*(?:,|\/|&|\bund\b|\band\b|\boder\b|\bor\b)\s*))*DE\b|\bDE\s+(?:ist\s+|wird\s+|is\s+)?(?:ausgeschlossen|ausgenommen|excluded)\b/;
export const NON_DE_ONLY_MARKET_RE =
  /\b(?:(?:(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|(?:g[üu]ltig|gilt|einl[öo]sbar|anwendbar)\s+(?:nur|exklusiv|ausschlie[ßs]lich))\s+(?:in|f[üu]r|bei)|only\s+(?:valid|redeemable|applicable)?\s*(?:in|for)|(?:valid|redeemable|applicable)\s+only\s+(?:in|for))\s+(?:(?:kunden|bestellungen|lieferungen)\s+(?:in|aus|nach)\s+)?(?:(?:der|die|das)\s+)?(?:schweiz|switzerland|[öo]sterreich|austria|uk|united\s+kingdom|gro[ßs]britannien|polen|poland|usa|united\s+states|\bch\b|\bat\b|\bgb\b)|(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\s+g[üu]ltig)?|(?:g[üu]ltig|gilt)\s+(?:nur|exklusiv|ausschlie[ßs]lich))\s+auf\s+[\w.-]+\.(?:ch|at|co\.uk)\b)(?![^\n.;!]{0,60}\b(?:deutschland|germany|dach))/i;

export function hasNonDeMarketRestriction(text: string): boolean {
  if (!text) return false;
  if (DE_MARKET_EXCLUSION_WORD_RE.test(text) || DE_MARKET_EXCLUSION_CODE_RE.test(text)) return true;
  if (!NON_DE_ONLY_MARKET_RE.test(text)) return false;
  if (/\b(?:und|and|oder|or|&|\/|,)\s*DE\b/.test(text)) return false;
  return true;
}

export const MAX_VERIFIABLE_PROMO_TEXT_CHARS = 32000;
export const UNVERIFIED_OVERSIZED_TERMS_RE = /\[UNVERIFIED_OVERSIZED_TERMS\]/;

export function hasUnverifiableOversizedTerms(
  promo: Pick<MerchantPromotion, 'description' | 'terms'>,
): boolean {
  const desc = promo.description || '';
  const terms = promo.terms || '';
  return (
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

// High-signal product-line/generation qualifiers: if a voucher names one
// ("Pro", "Ultra", "Gen 2", "3rd"), a deal in another tier/gen must not inherit it.
const MODEL_QUALIFIER_RE = /^(?:pro|ultra|max|plus|mini|lite|air|se|compact|speed|studio|evo|gen\d+|\d+(?:st|nd|rd|th))$/i;

function canonicalizeModelText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(\d{1,2})\.(\d{3})(?=\s*(?:wh|mah|ah)\b)/gi, '$1$2')
    .replace(/\bgen(?:eration)?[\s.-]*(\d+)\b/g, ' gen$1 ')
    .replace(/\b(\d+)(?:\.|st|nd|rd|th)\s*gen(?:eration)?\b/g, ' gen$1 ')
    .replace(/-/g, ' ');
}

function hasWholeToken(haystack: string, tok: string): boolean {
  const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9äöüß])${esc}(?:$|[^a-z0-9äöüß])`, 'i').test(haystack);
}

function hasWholeSpecToken(canonHaystack: string, spec: string): boolean {
  const m = /^(\d+)(ah|kwh|wh|gb|tb|hz)$/i.exec(spec);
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

const MONETARY_SKU_MASK_RE =
  /\b(?:(?:ab|bei|bis|ueber|[üu]ber|unter|min|max|mbw)?\d+(?:[.,]\d+)?(?:eur|euro|chf|gbp|usd|pln)|(?:eur|euro|chf|gbp|usd|pln)\d+(?:[.,]\d+)?)\b/gi;

function extractExplicitSkuTokens(text: string, code: string | null): string[] {
  const codeUpper = (code || '').trim().toUpperCase();
  const maskedText = text.replace(MONETARY_SKU_MASK_RE, ' ');
  const matches = maskedText.match(/\b[A-Z0-9]{5,}\b/gi) || [];
  const out: string[] = [];
  for (const m of matches) {
    const upper = m.toUpperCase();
    if (upper === codeUpper) continue;
    if (!/[A-Z]/.test(upper) || !/\d/.test(upper)) continue;
    if (UNIT_OR_GENERIC_TOKEN_RE.test(upper)) continue;
    // Skip seasonal promo codes like XMAS12, BLACK15AF, AFFRMS, etc.
    if (/^(?:XMAS|BLACK|BF|CYBER|SPRING|SUMMER|WINTER|AFF|SAVE|SALE|CODE)\d/i.test(upper)) continue;
    // Typical hardware model/SKU tokens contain >= 2 letters and >= 2 digits (e.g. SV2002EU, BU1626EUGD, WD210EU, HP062EUPK).
    const letterCount = (upper.match(/[A-Z]/g) || []).length;
    const digitCount = (upper.match(/\d/g) || []).length;
    if (letterCount >= 2 && digitCount >= 2 && upper.length >= 6) {
      out.push(upper);
    }
  }
  return [...new Set(out)];
}

const LOCALIZED_NUMBER_TOKEN_RE =
  /(?<!\d[.,]|\d)(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{1,2})(?!(?:\d|[.,]\d))/g;

export function normalizeLocalizedNumericTokens(text: string): string {
  return text.replace(LOCALIZED_NUMBER_TOKEN_RE, (tok) => {
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(tok)) {
      return tok.replace(/\./g, '');
    }
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(tok)) {
      return tok.replace(/,/g, '').replace('.', ',');
    }
    return tok.replace('.', ',');
  });
}

const INLINE_POSITIVE_SPEND_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:g[üu]ltig\b|einl[öo]sbar\b|anwendbar\b|nur\s+(?:g[üu]ltig|ab|bei)\b|erst\s+ab\b|mindest(?:bestell|einkaufs|umsatz|waren)\w*|mbw\b|mov\b|bestellwert\b|warenkorb(?:wert)?\b|einkaufswert\b|warenwert\b|min\.?\s*(?:spend|order|basket|purchase|cart)\b|minimum\s*(?:spend|order|basket|purchase|cart)\b|(?:order|basket|purchase|cart)\s+(?:value|amount|total)\b|(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+)?(?:\d|€|£|\$|(?:EUR|Euro|CHF|GBP|USD|PLN)\b|mindest|bestell|waren|einkaufs|mbw)))/gi;
const INLINE_NEGATIVE_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit|in)\b|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit|in)\b|ausgenommen\b|ausgeschlossen\b|au[ßs]er\b|excludes?\b|except(?:\s+(?:for|in))?\b|excluding\b|not\s+(?:valid\s+)?(?:on|for|in)\b))/gi;
const INLINE_REGIONAL_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\/|\||\s[-–—]\s)\s*(?=(?:(?:in|f[üu]r|for)\s+)?(?:deutschland|germany|[öo]sterreich|austria|schweiz|switzerland|uk|united\s+kingdom|gro[ßs]britannien|polen|poland|frankreich|france)\b)/gi;
const INLINE_REGIONAL_CODE_COLON_SPLIT_RE =
  /(?:,(?!\d)|\/|\||\s[-–—]\s)\s*(?=(?:DE|AT|CH|UK|GB|PL|FR)\s*:)/g;
const INLINE_POSITIVE_TRAILING_COMMA_SPLIT_RE =
  /((?:\b(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+)?(?:[^\n,;]|(?<=\d),(?=\d)){1,80}?(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro|CHF|GBP|USD|PLN)(?![A-Za-zÄÖÜäöüß])|£|\$|mindest\w*|mbw\b|mov\b|bestellwert\b|warenkorb\w*|warenwert\b|einkaufswert\b)|\b(?:mindest\w*|mbw|mov|bestellwert|warenkorb\w*|warenwert|einkaufswert|min(?:imum)?\s*(?:order|spend|basket|purchase|cart)(?:\s+(?:value|amount|total))?)\b(?:[^\n,;]|(?<=\d),(?=\d)){1,60}?\d(?:[^\n,;]|(?<=\d),(?=\d)){0,25}))\s*(?:,(?!\d)|\|)\s*/gi;

function prepareExclusionText(raw: string): string {
  const prepped = raw
    .replace(/\bz\.\s*b\./gi, 'zb')
    .replace(/\bu\.\s*a\./gi, 'ua')
    .replace(/\bd\.\s*h\./gi, 'dh')
    .replace(/\binkl\./gi, 'inkl')
    .replace(/\bexkl\./gi, 'exkl')
    .replace(/\bca\./gi, 'ca')
    .replace(/\bnr\./gi, 'nr')
    .replace(/\bmin\.(?=\s*(?:order|spend|basket|purchase|cart)\b)/gi, 'min');
  return normalizeLocalizedNumericTokens(prepped)
    .replace(INLINE_REGIONAL_CODE_COLON_SPLIT_RE, '\n')
    .replace(INLINE_REGIONAL_CLAUSE_SPLIT_RE, '\n')
    .replace(INLINE_POSITIVE_SPEND_SPLIT_RE, '\n')
    .replace(INLINE_NEGATIVE_CLAUSE_SPLIT_RE, '\n')
    .replace(INLINE_POSITIVE_TRAILING_COMMA_SPLIT_RE, '$1\n')
    .replace(/(?!(?<=\d)\s+[-–—]\s+(?=\d))\s+[-–—]\s+/g, '\n');
}

const EXCLUSION_CAP_RE = new RegExp(
  '(?:^|[^a-z0-9äöüß])([üu]ber|ueber|ab|over|above|from)(?:\\b|(?=[\\d€]))\\s*(?:' +
    '(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))\\s*(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?(?!\\d|[.,]\\d)|' +
    '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?(?!\\d|[.,]\\d)\\s*(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))' +
    ')',
  'i',
);

function evaluateExclusionClause(deal: NormalizedDeal, canonDealHaystack: string, rawClause: string): boolean {
  const clause = normalizeLocalizedNumericTokens(rawClause.trim());
  if (!clause || BOILERPLATE_EXCLUSION_RE.test(clause)) return false;

  if (/^-\s+\S/.test(clause)) return true;

  const capMatch = clause.match(EXCLUSION_CAP_RE);
  if (capMatch) {
    const op = capMatch[1].toLowerCase();
    const cap = parseCapAmountEur(capMatch[2] || capMatch[3] || '');
    const isInclusive = op === 'ab' || op === 'from';
    if (Number.isFinite(cap) && cap > 0 && (isInclusive ? deal.salePrice >= cap : deal.salePrice > cap)) {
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

function hasExclusionConflict(deal: NormalizedDeal, canonDealHaystack: string, fullPromoText: string): boolean {
  const prepared = prepareExclusionText(fullPromoText);
  const prefixRe =
    /(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit)|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit)|ausgenommen|ausgeschlossen|\bau[ßs]er\b|\bexcludes?\b|\bexcept(?:\s+for)?\b|\bexcluding\b|\bnot\s+valid\s+(?:on|for)\b)\s*:?\s*([^\n.;!|]{2,260})/gi;
  let m: RegExpExecArray | null;
  while ((m = prefixRe.exec(prepared)) !== null) {
    if (evaluateExclusionClause(deal, canonDealHaystack, m[1])) return true;
  }

  const postfixRe =
    /(?:^|[\n.;!|])\s*([^\n.;!|:]{2,160}?)\s+\b(?:sind|ist|werden|bleiben|are|is)\b[^\n.;!|]{0,60}?\b(?:ausgeschlossen|ausgenommen|excluded)\b/gi;
  while ((m = postfixRe.exec(prepared)) !== null) {
    if (evaluateExclusionClause(deal, canonDealHaystack, m[1])) return true;
  }

  const noDiscountOnRe =
    /(?:^|[\n.;!|])\s*(?:auf|f[üu]r)\s+([^\n.;!|:]{2,160}?)\s+(?:gibt\s+es\s+keine[nr]?|kein(?:e[nr]?)?)\s+(?:rabatt\w*|nachlass|gutschein\w*|abzug|preisvorteil)/gi;
  while ((m = noDiscountOnRe.exec(prepared)) !== null) {
    if (evaluateExclusionClause(deal, canonDealHaystack, m[1])) return true;
  }

  return false;
}

function matchesTargetPhrase(
  rawPhrase: string,
  deal: NormalizedDeal,
  canonDealHaystack: string,
  dealCompact: string,
): boolean {
  const rawTarget = rawPhrase
    .replace(/\b(?:mit\s+(?:dem\s+)?(?:code|gutschein\w*)?|with\s+(?:the\s+)?code)\b.*$/i, '')
    .replace(/\b(?:ab|bei)(?:\s+|(?=\d))(?:einem\s+)?\d.*$/i, '')
    .replace(/[!.:;]+$/, '')
    .trim();
  if (!rawTarget || GENERIC_TARGET_RE.test(rawTarget)) return true;

  const brandWords = new Set(
    `${deal.brand || ''} ${deal.shopName || ''}`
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

  // Every model qualifier, generation token, or alphanumeric/numeric model number must match as a whole token.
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

export function isPromotionApplicableToDeal(deal: NormalizedDeal, promo: MerchantPromotion): boolean {
  const title = (promo.title || '').trim();
  const description = (promo.description || '').trim();
  const terms = (promo.terms || '').trim();
  const combined = `${title} ${description}`;
  const fullPromoText = `${title}\n${description}\n${terms}`;

  // Multi-buy / bundle promotions, new-customer-only codes, and oversized middle-truncated terms cannot reduce headline prices.
  if (hasUnverifiableOversizedTerms(promo)) return false;
  if (MULTI_BUY_BUNDLE_RE.test(fullPromoText)) return false;
  if (NEW_CUSTOMER_ONLY_RE.test(fullPromoText)) return false;

  const promoCur = (promo.currency || 'EUR').trim().toUpperCase();
  const dealCur = (deal.currency || 'EUR').trim().toUpperCase();
  if (promoCur !== dealCur) {
    return false;
  }
  const fullTextForCurrency = [title, description, terms].filter(Boolean).join('\n');
  if (dealCur === 'EUR' && isForeignRestrictedEurPromo(promo, fullTextForCurrency)) {
    return false;
  }

  const effectiveMinSpend = resolveEffectiveEurMinSpend(promo);
  if (effectiveMinSpend != null && deal.salePrice < effectiveMinSpend) {
    return false;
  }

  // Financial sanity check applies before AND after SKU matching: a fixed discount >= salePrice is never valid.
  if (promo.discountType === 'fixed' && promo.discountValue != null) {
    if (deal.salePrice <= 0 || promo.discountValue >= deal.salePrice) return false;
  }

  const dealHaystack = `${deal.productName} ${deal.slug || ''} ${deal.mpn || ''} ${deal.modelNumber || ''}`.toLowerCase();
  const dealDehyphenated = dealHaystack.replace(/-/g, '');
  const dealCompact = dealHaystack.replace(/[^a-z0-9]+/g, '');
  const canonDealHaystack = canonicalizeModelText(dealHaystack);

  if (hasExclusionConflict(deal, canonDealHaystack, fullPromoText)) return false;

  // 1. Explicit hardware SKU/model code in promo title/description must exist as a bounded token on this deal.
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
    const skuOk = skus.some((sku) => {
      const lower = sku.toLowerCase();
      return hasWholeToken(dealHaystack, lower) || hasWholeToken(dealDehyphenated, lower);
    });
    if (!skuOk) return false;
  } else if (
    promo.discountType === 'fixed' &&
    promo.discountValue != null &&
    promo.minSpend == null &&
    deal.salePrice > 0 &&
    promo.discountValue >= deal.salePrice * 0.65
  ) {
    return false;
  }

  // 2. Enforce explicit positive scope restrictions in terms/description ("Nur gültig für Staubsauger", "Gültig nur für Lark M2").
  const scopeRe =
    /\b(?:nur\s+g[üu]ltig\s+(?:auf|f[üu]r|bei)|g[üu]ltig\s+nur\s+(?:auf|f[üu]r|bei)|gilt\s+nur\s+(?:auf|f[üu]r|bei)|valid\s+only\s+(?:on|for))\s*:?\s*([^\n.;!]{2,200})/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scopeRe.exec(`${description}\n${terms}`)) !== null) {
    if (!matchesTargetPhrase(sm[1], deal, canonDealHaystack, dealCompact)) return false;
  }

  if (skus.length > 0) return true;

  // 3. Check product/category target clauses in title ("auf ...", "für ...", "on ...").
  const targetMatch = title.match(/\b(?:auf|f[üu]r|on)\s+(.+)$/i);
  if (!targetMatch) return true;

  return matchesTargetPhrase(targetMatch[1], deal, canonDealHaystack, dealCompact);
}

function parseCapAmountEur(raw: string): number {
  let s = raw.trim().replace(/,-$/, '');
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

export function extractMaxSavingsCapEur(
  promo: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>,
): number | null {
  const rawHay = `${promo.title || ''} ${promo.description || ''} ${promo.terms || ''}`;
  if (!rawHay.trim()) return null;
  const hay = normalizeLocalizedNumericTokens(rawHay);
  const eurMoney = `(?:${INLINE_CUR_TOKEN}\\s*${INLINE_AMT_TOKEN}${INLINE_NUM_END}|${INLINE_AMT_TOKEN}${INLINE_NUM_END}\\s*${INLINE_CUR_TOKEN})`;
  const patterns = [
    new RegExp(
      `(?:\\b(?:bis\\s+zu\\s+)?(?:maximal|max\\.?)\\s*(?:rabatt|ersparnis)?(?:\\s+(?:von|of))?\\s*:?\\s*|\\b(?:maximaler?\\s+(?:rabatt|nachlass|abzug|ersparnis)|h(?:[öo]|oe)chstrabatt|max(?:imum)?\\s+(?:discount|savings?)|capped\\s+at)(?:\\s+(?:von|of))?\\s*:?\\s*)${eurMoney}`,
      'gi',
    ),
    new RegExp(
      `${eurMoney}\\s*(?:maximal(?:er)?\\s*(?:rabatt|ersparnis|abzug)?|max\\.?\\s*(?:rabatt|ersparnis|discount)|h(?:[öo]|oe)chstrabatt)\\b`,
      'gi',
    ),
  ];
  const caps: number[] = [];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(hay)) !== null) {
      const val = extractFirstNumericGroup(m);
      if (val != null && val > 0) caps.push(val);
    }
  }
  return caps.length > 0 ? Math.min(...caps) : null;
}

const INLINE_SPEND_NOUN =
  '(?:mbw|mov|mindestbestellwert|mindesteinkaufswert|mindestumsatz|mindestwarenwert|bestellwert|warenkorb(?:wert)?|einkaufswert|warenwert|umsatz|min\\.?\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|minimum\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|(?:order|basket|purchase|cart)\\s+(?:value|amount|total))';
const INLINE_AMT_TOKEN =
  '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?';
const INLINE_CUR_TOKEN = '(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))';
const INLINE_FOREIGN_CUR_TOKEN = '(?:£|\\$|(?<![A-Za-zÄÖÜäöüß])(?:GBP|CHF|USD|PLN)(?![A-Za-zÄÖÜäöüß]))';
const INLINE_NUM_END = '(?!\\d|[.,]\\d)';

function classifyClauseMarketScope(clause: string): 'de' | 'foreign' | 'global' {
  const hasDe =
    /\b(?:deutschland\w*|germany|dach)\b/i.test(clause) ||
    /\bDE\b/.test(clause) ||
    /(?<=[A-Za-z0-9])\.de\b/i.test(clause);
  if (hasDe && !DE_MARKET_EXCLUSION_WORD_RE.test(clause) && !DE_MARKET_EXCLUSION_CODE_RE.test(clause)) {
    return 'de';
  }
  const hasForeignCountry =
    /(?:^|[^A-Za-zÄÖÜäöüß0-9])(?:[öo]sterreich\w*|austria\w*|schweiz\w*|switzerland|polen|poland|frankreich|france|italien|italy|spanien|spain|niederlande|netherlands|belgien|belgium|united\s+kingdom|gro[ßs]britannien|usa|united\s+states)\b/i.test(
      clause,
    ) ||
    /\b(?:AT|CH|UK|GB|PL|FR|IT|ES|NL|BE|US)\b/.test(clause) ||
    /(?<=[A-Za-z0-9])\.(?:at|ch|co\.uk|pl|fr)\b/i.test(clause);
  if (hasForeignCountry) return 'foreign';
  return 'global';
}

function cleanPositiveSpendClauses(promo: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>): string {
  const raw = [promo.title || '', promo.description || '', promo.terms || '']
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
  if (!raw) return '';
  return prepareExclusionText(raw)
    .replace(
      /(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit)|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit)|ausgenommen|ausgeschlossen|\bau[ßs]er\b|\bexcludes?\b|\bexcept(?:\s+for)?\b|\bexcluding\b|\bnot\s+valid\s+(?:on|for)\b)\s*:?\s*[^\n.;!|]{2,260}/gi,
      ' ',
    )
    .replace(
      /(?:^|[\n.;!|])\s*[^\n.;!|:]{2,160}?\s+\b(?:sind|ist|werden|bleiben|are|is)\b[^\n.;!|]{0,60}?\b(?:ausgeschlossen|ausgenommen|excluded)\b/gi,
      ' ',
    )
    .replace(
      /(?:^|[\n.;!|])\s*(?:auf|f[üu]r)\s+[^\n.;!|:]{2,160}?\s+(?:gibt\s+es\s+keine[nr]?|kein(?:e[nr]?)?)\s+(?:rabatt\w*|nachlass|gutschein\w*|abzug|preisvorteil)/gi,
      ' ',
    );
}

function extractFirstNumericGroup(m: RegExpMatchArray | null): number | null {
  if (!m) return null;
  for (let i = 1; i < m.length; i++) {
    const g = m[i];
    if (g && /\d/.test(g) && !/^(?:£|\$|€|EUR|Euro|GBP|CHF|USD|PLN)$/i.test(g.trim())) {
      const val = parseCapAmountEur(g);
      if (Number.isFinite(val) && val > 0) return val;
    }
  }
  return null;
}

export function extractInlineMinSpend(
  promo: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>,
): number | null {
  const cleaned = cleanPositiveSpendClauses(promo);
  if (!cleaned) return null;
  const eurMoney = `(?:${INLINE_CUR_TOKEN}\\s*${INLINE_AMT_TOKEN}${INLINE_NUM_END}|${INLINE_AMT_TOKEN}${INLINE_NUM_END}\\s*${INLINE_CUR_TOKEN})`;
  const eurMoneyOptional = `(?:${INLINE_CUR_TOKEN}\\s*${INLINE_AMT_TOKEN}${INLINE_NUM_END}|${INLINE_AMT_TOKEN}${INLINE_NUM_END}(?!\\s*${INLINE_FOREIGN_CUR_TOKEN})\\s*${INLINE_CUR_TOKEN}?)`;
  const patterns = [
    new RegExp(
      `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d€]))(?:einem\\s+)?(?:${INLINE_SPEND_NOUN}(?:\\s+(?:von|of))?\\s*:?\\s*)?${eurMoney}(?:\\s*${INLINE_SPEND_NOUN})?`,
      'gi',
    ),
    new RegExp(
      `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?(?:orders?|purchases?|baskets?|carts?|bestellungen?|eink(?:auf|[äa]ufe)n?)\\s+(?:over|above|from|of|[üu]ber|ab)\\s*:?\\s*${eurMoneyOptional}`,
      'gi',
    ),
    new RegExp(`\\b${INLINE_SPEND_NOUN}\\b(?:\\s*(?:von|ab|of|from|[üu]ber|over|:|=|[-–]))*\\s*${eurMoneyOptional}`, 'gi'),
    new RegExp(`${eurMoney}\\s*[-–]?\\s*\\b${INLINE_SPEND_NOUN}\\b`, 'gi'),
  ];
  const deFloors: number[] = [];
  const globalFloors: number[] = [];
  const foreignEurFloors: number[] = [];
  for (const clause of cleaned.split(/[\n.;!]+/)) {
    if (!clause.trim()) continue;
    const scope = classifyClauseMarketScope(clause);
    for (const re of patterns) {
      for (const m of clause.matchAll(re)) {
        const val = extractFirstNumericGroup(m);
        if (val != null) {
          if (scope === 'de') deFloors.push(val);
          else if (scope === 'foreign') foreignEurFloors.push(val);
          else globalFloors.push(val);
        }
      }
    }
  }
  const applicableDeOrGlobal = [...deFloors, ...globalFloors];
  if (applicableDeOrGlobal.length > 0) return Math.max(...applicableDeOrGlobal);
  if (foreignEurFloors.length > 0) return Math.max(...foreignEurFloors);
  return null;
}

export function resolveEffectiveEurMinSpend(
  promo: Pick<MerchantPromotion, 'minSpend' | 'title' | 'description' | 'terms'>,
): number | null {
  const inlineMin = extractInlineMinSpend(promo);
  const structMin =
    promo.minSpend != null && Number.isFinite(Number(promo.minSpend)) && Number(promo.minSpend) > 0
      ? Number(promo.minSpend)
      : null;
  if (structMin != null && inlineMin != null) return Math.max(structMin, inlineMin);
  return structMin ?? inlineMin;
}

export function extractInlineForeignMinSpend(
  promo: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>,
): number | null {
  const cleaned = cleanPositiveSpendClauses(promo);
  if (!cleaned) return null;
  const foreignMoney = `(?:(${INLINE_FOREIGN_CUR_TOKEN})\\s*${INLINE_AMT_TOKEN}${INLINE_NUM_END}|${INLINE_AMT_TOKEN}${INLINE_NUM_END}\\s*(${INLINE_FOREIGN_CUR_TOKEN}))`;
  const foreignPatterns = [
    new RegExp(
      `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d£$]))(?:einem\\s+)?(?:${INLINE_SPEND_NOUN}(?:\\s+(?:von|of))?\\s*:?\\s*)?${foreignMoney}(?:\\s*${INLINE_SPEND_NOUN})?`,
      'gi',
    ),
    new RegExp(
      `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?(?:orders?|purchases?|baskets?|carts?|bestellungen?|eink(?:auf|[äa]ufe)n?)\\s+(?:over|above|from|of|[üu]ber|ab)\\s*:?\\s*${foreignMoney}`,
      'gi',
    ),
    new RegExp(`\\b${INLINE_SPEND_NOUN}\\b(?:\\s*(?:von|ab|of|from|[üu]ber|over|:|=|[-–]))*\\s*${foreignMoney}`, 'gi'),
    new RegExp(`${foreignMoney}\\s*[-–]?\\s*\\b${INLINE_SPEND_NOUN}\\b`, 'gi'),
  ];
  const foreignVals: number[] = [];
  for (const re of foreignPatterns) {
    for (const m of cleaned.matchAll(re)) {
      const hasForeignToken = m.slice(1).some((g) => g && /^(?:£|\$|GBP|CHF|USD|PLN)$/i.test(g.trim()));
      if (!hasForeignToken) continue;
      const val = extractFirstNumericGroup(m);
      if (val != null) foreignVals.push(val);
    }
  }
  return foreignVals.length > 0 ? Math.max(...foreignVals) : null;
}

export function isForeignRestrictedEurPromo(
  promo: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>,
  prejoinedText?: string,
): boolean {
  const text =
    prejoinedText ?? [promo.title || '', promo.description || '', promo.terms || ''].filter(Boolean).join('\n');
  if (!text) return false;
  if (hasNonDeMarketRestriction(text)) return true;
  const hasForeignMarker = FOREIGN_CURRENCY_MARKER_RE.test(text);
  if (!hasForeignMarker) return false;
  if (!EUR_CURRENCY_MARKER_RE.test(text)) return true;
  // When an EUR marker exists (e.g. "10 € Rabatt") alongside a foreign minimum-spend threshold ("ab150CHF")
  // with NO parallel EUR minimum-spend threshold, the voucher's spend eligibility is foreign-only.
  const foreignMin = extractInlineForeignMinSpend(promo);
  if (foreignMin != null && extractInlineMinSpend(promo) == null) {
    return true;
  }
  return false;
}

export function computeVoucherSavings(salePrice: number, promo: MerchantPromotion, dealCurrency = 'EUR'): number {
  if (!promo.code || !promo.discountValue || promo.discountValue <= 0 || salePrice <= 0) return 0;
  if (hasUnverifiableOversizedTerms(promo)) return 0;
  const promoCur = (promo.currency || 'EUR').trim().toUpperCase();
  const targetCur = (dealCurrency || 'EUR').trim().toUpperCase();
  if (promoCur !== targetCur) return 0;
  const fullTextForCurrency = [promo.title || '', promo.description || '', promo.terms || ''].filter(Boolean).join('\n');
  if (targetCur === 'EUR' && isForeignRestrictedEurPromo(promo, fullTextForCurrency)) {
    return 0;
  }
  const effectiveMinSpend = resolveEffectiveEurMinSpend(promo);
  if (effectiveMinSpend != null && salePrice < effectiveMinSpend) return 0;
  if (promo.discountType === 'percentage') {
    if (promo.discountValue > 70) return 0;
    const rawSavings = salePrice * (promo.discountValue / 100);
    const maxCap = extractMaxSavingsCapEur(promo);
    const clamped = maxCap != null ? Math.min(rawSavings, maxCap) : rawSavings;
    if (clamped >= salePrice) return 0;
    return Number(clamped.toFixed(2));
  }
  if (promo.discountType === 'fixed') {
    if (promo.discountValue >= salePrice) return 0;
    return Number(promo.discountValue.toFixed(2));
  }
  return 0;
}

export function resolveVerifiedOffer(input: {
  deal: NormalizedDeal;
  history?: PricePoint[];
  promotions?: MerchantPromotion[];
  baseUrl: string;
  now?: Date;
}): VerifiedOfferSummary {
  const { deal, history = [], promotions = [], baseUrl, now = new Date() } = input;
  const nowMs = now.getTime();
  const observedDays = new Set(history.map((p) => p.day).filter(Boolean)).size;

  const dealAdvId =
    (deal.merchantId || '').trim() ||
    (/^awin:[A-Z]{2}:adv(\d+):/i.exec(deal.productId || '')?.[1] ?? '');
  const merchantPromos = dealAdvId
    ? promotions.filter((p) => !p.advertiserId || !p.advertiserId.trim() || p.advertiserId.trim() === dealAdvId)
    : promotions;

  const revokedCodes = new Set<string>();
  const revokedByKey = new Map<string, MerchantPromotion>();
  for (const p of merchantPromos) {
    if (p.status === 'revoked') {
      const codeUpper = p.code?.trim().toUpperCase() || '';
      if (codeUpper) {
        revokedCodes.add(codeUpper);
        const dedupeKey = `${p.advertiserId || ''}:${codeUpper}`;
        const prev = revokedByKey.get(dedupeKey);
        const isTombstone =
          p.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(p.title || '');
        const prevIsTombstone =
          prev != null &&
          (prev.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(prev.title || ''));
        if (!prev || (prevIsTombstone && !isTombstone)) {
          const sanitized = isTombstone ? { ...p, title: codeUpper, description: null } : p;
          revokedByKey.set(dedupeKey, sanitized);
        }
      } else {
        revokedByKey.set(`id:${p.promotionId}`, p);
      }
    }
  }
  const revokedPromotions: MerchantPromotion[] = [...revokedByKey.values()];

  const activePromotions: MerchantPromotion[] = [];
  let minRemainingSeconds = 3600;
  let nextTransitionSeconds: number | null = null;
  for (const p of merchantPromos) {
    if (p.status !== 'active') continue;
    if (p.code && revokedCodes.has(p.code.trim().toUpperCase())) continue;
    if (p.startsAt && Number.isFinite(Date.parse(p.startsAt))) {
      const startDiffMs = Date.parse(p.startsAt) - nowMs;
      if (startDiffMs > 0) {
        const startSec = Math.max(0, Math.floor(startDiffMs / 1000));
        if (nextTransitionSeconds === null || startSec < nextTransitionSeconds) {
          nextTransitionSeconds = startSec;
        }
        if (startSec < minRemainingSeconds) minRemainingSeconds = startSec;
        continue;
      }
    }
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt))) {
      const remainingMs = Date.parse(p.endsAt) - nowMs;
      if (remainingMs <= 0) continue;
      const diffSec = Math.max(0, Math.floor(remainingMs / 1000));
      if (diffSec < minRemainingSeconds) minRemainingSeconds = diffSec;
      if (nextTransitionSeconds === null || diffSec < nextTransitionSeconds) {
        nextTransitionSeconds = diffSec;
      }
    }
    activePromotions.push(p);
  }

  let bestVoucher: AppliedVoucher | null = null;
  if (!deal.hidden) {
    for (const p of activePromotions) {
      if (!p.code) continue;
      if (!isPromotionApplicableToDeal(deal, p)) continue;
      const savingsEur = computeVoucherSavings(deal.salePrice, p, deal.currency);
      if (savingsEur <= 0) continue;
      const discountedPrice = Number(Math.max(0.01, deal.salePrice - savingsEur).toFixed(2));
      if (
        !bestVoucher ||
        savingsEur > bestVoucher.savingsEur ||
        (savingsEur === bestVoucher.savingsEur && p.attributable && !bestVoucher.attributable)
      ) {
        bestVoucher = {
          promotionId: p.promotionId,
          code: p.code.trim(),
          title: p.title,
          discountType: p.discountType,
          discountValue: p.discountValue,
          minSpend: p.minSpend,
          endsAt: p.endsAt,
          terms: p.terms,
          attributable: p.attributable,
          savingsEur,
          discountedPrice,
        };
      }
    }
  }

  let referenceBasis: ReferencePriceBasis | null = null;
  if (deal.discountPercent > 0 && deal.originalPrice > deal.salePrice) {
    if (
      deal.referencePriceBasis === 'uvp' ||
      deal.referencePriceBasis === 'merchant_previous' ||
      deal.referencePriceBasis === 'observed_history'
    ) {
      referenceBasis = deal.referencePriceBasis;
    }
  }

  const effectivePrice = deal.hidden || !bestVoucher ? deal.salePrice : bestVoucher.discountedPrice;
  const baseline = !deal.hidden && deal.originalPrice > effectivePrice ? deal.originalPrice : deal.salePrice;
  const effectiveDiscountPercent = deal.hidden
    ? (deal.discountPercent > 0 ? deal.discountPercent : 0)
    : (baseline > effectivePrice ? Math.round(((baseline - effectivePrice) / baseline) * 100) : 0);

  const histPrices = history
    .map((p) => Number(p.salePrice))
    .filter((n) => Number.isFinite(n) && n > 0);
  const minObserved = histPrices.length > 0 ? Math.min(...histPrices) : null;
  const maxObserved = histPrices.length > 0 ? Math.max(...histPrices) : null;

  // Under German PAngV § 11, only claim a verified 90-day historical low when >= 21 distinct days were observed,
  // actual price movement occurred in the window (maxObserved > minObserved), and today's price is at/below the low.
  const isVerifiedHistoricalLow =
    observedDays >= 21 &&
    minObserved != null &&
    maxObserved != null &&
    maxObserved > minObserved &&
    deal.salePrice <= minObserved &&
    (deal.historicalLowPrice == null || deal.salePrice <= deal.historicalLowPrice);

  const outcomeSucceeded =
    deal.lastVerifyOutcome === 'ok-live' || deal.lastVerifyOutcome === 'no-discount';
  const rawVerifiedMs = deal.lastVerified ? Date.parse(deal.lastVerified) : NaN;
  const verifiedAt =
    outcomeSucceeded && deal.lastVerified && Number.isFinite(rawVerifiedMs)
      ? deal.lastVerified
      : null;
  const isLiveVerified = Boolean(
    verifiedAt && rawVerifiedMs >= nowMs - LIVE_VERIFY_FRESH_MS && rawVerifiedMs <= nowMs + 300_000,
  );
  const checkedAt = verifiedAt || deal.lastUpdated;
  const slug = deal.slug || deal.productId;
  const cleanBase = baseUrl.replace(/\/+$/, '');

  return {
    referenceBasis,
    observedDays,
    isVerifiedHistoricalLow,
    checkedAt,
    verifiedAt,
    isLiveVerified,
    activePromotions,
    revokedPromotions,
    bestVoucher,
    effectivePrice,
    effectiveDiscountPercent,
    cacheTtlSeconds: Math.max(0, Math.min(3600, minRemainingSeconds)),
    nextTransitionSeconds,
    goUrl: (channel = 'web') => `${cleanBase}/go/${encodeURIComponent(slug)}?c=${encodeURIComponent(channel)}`,
  };
}
