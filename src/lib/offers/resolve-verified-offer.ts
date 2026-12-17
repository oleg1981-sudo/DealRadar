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
  activePromotions: MerchantPromotion[];
  revokedPromotions: MerchantPromotion[];
  bestVoucher: AppliedVoucher | null;
  effectivePrice: number;
  effectiveDiscountPercent: number;
  cacheTtlSeconds: number;
  goUrl: (channel?: string) => string;
}

const MULTI_BUY_BUNDLE_RE =
  /\b(?:kaufe\s*[2-9]|buy\s*[2-9]|beim\s+kauf\s+von\s+[2-9]|ab\s+[2-9]\s+(?:produkten|artikeln|st[üu]ck))\b/i;

const GENERIC_TARGET_RE =
  /^(?:alles\b|alle\s+(?:produkte|artikel|neukunden)\b|das\s+gesamte\s+sortiment\b|deine\s+bestellung\b|die\s+erste\s+bestellung\b|1\s+bestellung\b|your\s+(?:entire\s+)?order\b|entire\s+order\b|everything\b|site-?wide\b|all\s+[\w-]+\s+products?\b|all\s+products?\b)/i;

const UNIT_OR_GENERIC_TOKEN_RE = /^(?:\d+(?:hz|ah|kwh|wh|mah|gb|tb|mb|mm|cm|kg|w|v)|lifepo4|3-in-1|2-in-1|202\d)$/i;

// High-signal product-line/generation qualifiers: if a voucher names one
// ("Pro", "Ultra", "Gen 2", "3rd"), a deal in another tier/gen must not inherit it.
const MODEL_QUALIFIER_RE = /^(?:pro|ultra|max|plus|mini|lite|air|se|compact|speed|studio|evo|gen\d+|\d+(?:st|nd|rd|th))$/i;

function canonicalizeModelText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\bgen(?:eration)?[\s.-]*(\d+)\b/g, ' gen$1 ')
    .replace(/\b(\d+)\.\s*gen(?:eration)?\b/g, ' gen$1 ')
    .replace(/-/g, ' ');
}

const TARGET_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'code', 'selected', 'extra', 'off', 'rabatt', 'gutschein',
  'auf', 'fuer', 'für', 'und', 'mit', 'dem', 'der', 'die', 'das', 'den', 'des', 'ein', 'eine',
  'alle', 'allen', 'im', 'in', 'am', 'an', 'von', 'zum', 'zur', 'bei', 'bis', 'nur',
  'get', 'save', 'shop', 'store', 'edition', 'series', 'serie', 'inkl', 'mwst', 'rosa',
]);

function extractExplicitSkuTokens(text: string, code: string | null): string[] {
  const codeUpper = (code || '').trim().toUpperCase();
  const matches = text.match(/\b[A-Z0-9]{5,}\b/gi) || [];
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

export function isPromotionApplicableToDeal(deal: NormalizedDeal, promo: MerchantPromotion): boolean {
  const title = (promo.title || '').trim();
  const description = (promo.description || '').trim();
  const combined = `${title} ${description}`;

  // Multi-buy / bundle promotions do not reduce a single item's unit price.
  if (MULTI_BUY_BUNDLE_RE.test(combined)) return false;

  const dealHaystack = `${deal.productName} ${deal.slug || ''} ${deal.mpn || ''} ${deal.modelNumber || ''}`.toLowerCase();
  const dealCompact = dealHaystack.replace(/[^a-z0-9]+/g, '');

  // 1. Explicit hardware SKU/model code in promo title/description must exist on this deal.
  const skus = extractExplicitSkuTokens(combined, promo.code);
  if (skus.length > 0) {
    return skus.some((sku) => dealCompact.includes(sku.toLowerCase()));
  }

  // Guard non-SKU-matched fixed vouchers against implausibly large deductions on low-price items without explicit minSpend.
  if (
    promo.discountType === 'fixed' &&
    promo.discountValue != null &&
    promo.minSpend == null &&
    deal.salePrice > 0 &&
    promo.discountValue >= deal.salePrice * 0.65
  ) {
    return false;
  }

  // 2. Check product/category target clauses ("auf ...", "für ...", "on ...").
  const targetMatch = title.match(/\b(?:auf|f[üu]r|on)\s+(.+)$/i);
  if (!targetMatch) return true;

  const rawTarget = targetMatch[1]
    .replace(/\b(?:mit\s+dem\s+code|with\s+(?:the\s+)?code).*$/i, '')
    .replace(/[!.:;]+$/, '')
    .trim();
  if (!rawTarget || GENERIC_TARGET_RE.test(rawTarget)) return true;

  const brandWords = new Set(
    `${deal.brand || ''} ${deal.shopName || ''}`
      .toLowerCase()
      .split(/[^a-z0-9äöüß]+/)
      .filter((w) => w.length >= 2),
  );
  const canonDealHaystack = canonicalizeModelText(dealHaystack);
  const tokens = canonicalizeModelText(rawTarget)
    .split(/[^a-z0-9äöüß]+/)
    .filter((t) => t.length >= 2 && !TARGET_STOP_WORDS.has(t) && !brandWords.has(t));

  if (tokens.length === 0) return true;

  // Product-line & generation qualifiers (Pro/Ultra/Max/Gen2/3rd) must all match as whole tokens.
  const qualifierTokens = tokens.filter((t) => MODEL_QUALIFIER_RE.test(t));
  if (qualifierTokens.length > 0 && !qualifierTokens.every((q) => new RegExp(`\\b${q}\\b`).test(canonDealHaystack))) {
    return false;
  }

  // Numeric model numbers (e.g. "2400", "24", "16") must match the deal.
  const numericTokens = tokens.filter((t) => /^\d{2,4}$/.test(t));
  if (numericTokens.length > 0 && !numericTokens.every((n) => new RegExp(`\\b${n}\\b`).test(canonDealHaystack))) {
    return false;
  }

  // Capacity/spec tokens (e.g. "200ah", "3214ah") must match at least one spec token if present.
  const specTokens = tokens.filter((t) => /^\d+(?:ah|kwh|wh|gb|tb|hz)$/i.test(t));
  if (specTokens.length > 0 && !specTokens.some((s) => dealCompact.includes(s))) {
    return false;
  }

  const matched = tokens.filter((t) => canonDealHaystack.includes(t));
  const needed = Math.max(1, Math.ceil(tokens.length * 0.6));
  return matched.length >= needed;
}

function computeVoucherSavings(salePrice: number, promo: MerchantPromotion): number {
  if (!promo.code || !promo.discountValue || promo.discountValue <= 0) return 0;
  if (promo.minSpend != null && salePrice < promo.minSpend) return 0;
  if (promo.discountType === 'percentage') {
    const pct = Math.min(90, Math.max(0, promo.discountValue));
    return Number((salePrice * (pct / 100)).toFixed(2));
  }
  if (promo.discountType === 'fixed') {
    return Number(Math.max(0, Math.min(salePrice - 0.01, promo.discountValue)).toFixed(2));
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

  const revokedCodes = new Set<string>();
  const revokedPromotions: MerchantPromotion[] = [];
  for (const p of promotions) {
    if (p.status === 'revoked') {
      revokedPromotions.push(p);
      if (p.code) revokedCodes.add(p.code.trim().toUpperCase());
    }
  }

  const activePromotions: MerchantPromotion[] = [];
  let minRemainingSeconds = 3600;
  for (const p of promotions) {
    if (p.status !== 'active') continue;
    if (p.code && revokedCodes.has(p.code.trim().toUpperCase())) continue;
    if (p.startsAt && Number.isFinite(Date.parse(p.startsAt)) && Date.parse(p.startsAt) > nowMs) continue;
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt))) {
      const diffSec = Math.floor((Date.parse(p.endsAt) - nowMs) / 1000);
      if (diffSec <= 0) continue;
      if (diffSec < minRemainingSeconds) minRemainingSeconds = diffSec;
    }
    activePromotions.push(p);
  }

  let bestVoucher: AppliedVoucher | null = null;
  for (const p of activePromotions) {
    if (!p.code) continue;
    if (!isPromotionApplicableToDeal(deal, p)) continue;
    const savingsEur = computeVoucherSavings(deal.salePrice, p);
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

  let referenceBasis: ReferencePriceBasis | null = null;
  if (deal.discountPercent > 0 && deal.originalPrice > deal.salePrice) {
    if (
      deal.referencePriceBasis === 'uvp' ||
      deal.referencePriceBasis === 'merchant_previous' ||
      deal.referencePriceBasis === 'observed_history'
    ) {
      referenceBasis = deal.referencePriceBasis;
    } else {
      referenceBasis = observedDays >= 21 ? 'observed_history' : 'merchant_previous';
    }
  }

  const effectivePrice = bestVoucher ? bestVoucher.discountedPrice : deal.salePrice;
  const baseline = deal.originalPrice > effectivePrice ? deal.originalPrice : deal.salePrice;
  const effectiveDiscountPercent =
    baseline > effectivePrice ? Math.round(((baseline - effectivePrice) / baseline) * 100) : 0;

  // Under German PAngV / price-evidence hygiene, only claim an observed 90-day low with >= 21 distinct days.
  const isVerifiedHistoricalLow =
    observedDays >= 21 && deal.historicalLowPrice != null && deal.salePrice <= deal.historicalLowPrice;

  const checkedAt = deal.lastVerified || deal.lastUpdated;
  const slug = deal.slug || deal.productId;
  const cleanBase = baseUrl.replace(/\/+$/, '');

  return {
    referenceBasis,
    observedDays,
    isVerifiedHistoricalLow,
    checkedAt,
    activePromotions,
    revokedPromotions,
    bestVoucher,
    effectivePrice,
    effectiveDiscountPercent,
    cacheTtlSeconds: Math.max(60, Math.min(3600, minRemainingSeconds)),
    goUrl: (channel = 'web') => `${cleanBase}/go/${encodeURIComponent(slug)}?c=${encodeURIComponent(channel)}`,
  };
}
