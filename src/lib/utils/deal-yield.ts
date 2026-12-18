import type { ProgrammeKpis } from '@/lib/db/programmes.repo';
import type { NormalizedDeal } from '@/lib/providers/types';

export const GIFT_CARD_TITLE_RE =
  /(?:^|[^a-z0-9äöüß])(?:(?:(?:e-?|wert|geschenk|aktions|shopping|online|guthaben)[-\s]*(?:gutscheine?|karten?)|prepaid[-\s]*karten?|gutschein[-\s]*karten?|geschenk[-\s]*karten?|e-?gift(?:[-\s]*(?:cards?|karten?|vouchers?|certificates?))?|gift[-\s]*(?:cards?|vouchers?|certificates?)|voucher[-\s]*cards?)(?![-\s]*(?:halter\w*|box\w*|umschl(?:ag|(?:[äa]|ae)ge)|etui\w*|h(?:[üu]|ue)lle\w*|st(?:[äa]|ae)nder\w*|tasche\w*|aufbewahrung\w*))|gutscheine?\s+(?:im\s+wert\s+von\s+)?\d+(?:[.,]\d{1,2})?\s*(?:€|eur\b|euro\b))(?:$|[^a-z0-9äöüß])/i;

export function isJunkOffer(
  deal: Pick<NormalizedDeal, 'salePrice' | 'discountPercent' | 'lastVerified' | 'referencePriceBasis'> & {
    productName?: string | null;
  },
): boolean {
  if (!Number.isFinite(deal.salePrice) || deal.salePrice < 2) return true;
  if (deal.productName && GIFT_CARD_TITLE_RE.test(deal.productName)) return true;
  if (deal.discountPercent > 85 && !deal.lastVerified && !deal.referencePriceBasis) return true;
  return false;
}

export function extractAdvertiserId(
  deal: { merchantId?: string | null; productId?: string | null },
): string | null {
  const merchantId = deal.merchantId?.trim();
  if (merchantId) return merchantId;
  const match = deal.productId?.match(/^awin:[A-Z]{2}:adv(\d+):/i);
  return match ? match[1] : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function computeExpectedYieldScore(
  deal: Pick<NormalizedDeal, 'salePrice' | 'discountPercent' | 'lastVerified' | 'referencePriceBasis'>,
  kpiOrPct: number | ProgrammeKpis | null = 8,
): number {
  if (isJunkOffer(deal)) return 0;
  const exVat = deal.salePrice / 1.19;
  let weight = 0.65;
  if (deal.discountPercent > 0 && deal.discountPercent <= 80) weight = 1.0;
  else if (deal.discountPercent > 80) weight = 0.4;
  if (deal.salePrice < 15) weight *= 0.15;

  if (typeof kpiOrPct === 'number' || kpiOrPct === null) {
    const commissionPct = typeof kpiOrPct === 'number' && Number.isFinite(kpiOrPct) ? kpiOrPct : 8;
    const rate = Math.max(0.5, commissionPct) / 100;
    return Number((exVat * rate * weight).toFixed(4));
  }

  const effectiveRatePct = kpiOrPct.commissionMaxPct ?? kpiOrPct.commissionMinPct ?? 8;
  const approvalFactor = clamp((kpiOrPct.approvalRate ?? 80) / 100, 0.1, 1.0);
  const epcBonus = kpiOrPct.epcEur != null && kpiOrPct.epcEur > 0 ? Math.min(10, kpiOrPct.epcEur * 5) : 0;
  const lowEpcPenalty = kpiOrPct.epcEur != null && kpiOrPct.epcEur < 0.05 ? 0.35 : 1.0;
  return Number(
    (
      (exVat * (Math.max(0.5, effectiveRatePct) / 100) * approvalFactor + epcBonus) *
      weight *
      lowEpcPenalty
    ).toFixed(4),
  );
}

export function diversifyByMerchant<T extends Pick<NormalizedDeal, 'merchantId' | 'shopName'>>(
  deals: T[],
  { maxPerMerchant = 2, topSlots = 12 }: { maxPerMerchant?: number; topSlots?: number } = {},
): T[] {
  const counts = new Map<string, number>();
  const head: T[] = [];
  const overflow: T[] = [];

  for (const deal of deals) {
    const key = (deal.merchantId || deal.shopName || 'unknown').toLowerCase();
    const used = counts.get(key) ?? 0;
    if (head.length < topSlots && used < maxPerMerchant) {
      counts.set(key, used + 1);
      head.push(deal);
    } else {
      overflow.push(deal);
    }
  }
  return [...head, ...overflow];
}

export interface RankDealsByYieldOptions {
  kpiMap?: Map<string, ProgrammeKpis>;
  maxPerMerchant?: number;
  topSlots?: number;
  diversify?: boolean;
  tieBreakByDiscount?: boolean;
}

export function rankDealsByYield<
  T extends Pick<
    NormalizedDeal,
    'salePrice' | 'discountPercent' | 'lastVerified' | 'referencePriceBasis' | 'merchantId' | 'shopName' | 'productId'
  >,
>(deals: T[], options: RankDealsByYieldOptions = {}): T[] {
  const {
    kpiMap,
    maxPerMerchant = 2,
    topSlots = 12,
    diversify = true,
    tieBreakByDiscount = false,
  } = options;

  const scored = deals.map((deal) => {
    const advId = extractAdvertiserId(deal);
    const kpi = advId ? kpiMap?.get(advId) ?? null : null;
    return {
      deal,
      score: computeExpectedYieldScore(deal, kpi),
    };
  });

  scored.sort((a, b) => {
    const diff = b.score - a.score;
    if (diff !== 0) return diff;
    return tieBreakByDiscount ? b.deal.discountPercent - a.deal.discountPercent : 0;
  });

  const sorted = scored.map((entry) => entry.deal);
  return diversify ? diversifyByMerchant(sorted, { maxPerMerchant, topSlots }) : sorted;
}
