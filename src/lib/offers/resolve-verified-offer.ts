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
