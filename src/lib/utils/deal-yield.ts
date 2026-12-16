import type { NormalizedDeal } from '@/lib/providers/types';

export function isJunkOffer(deal: Pick<NormalizedDeal, 'salePrice' | 'discountPercent' | 'lastVerified' | 'referencePriceBasis'>): boolean {
  if (!Number.isFinite(deal.salePrice) || deal.salePrice < 2) return true;
  if (deal.discountPercent > 85 && !deal.lastVerified && !deal.referencePriceBasis) return true;
  return false;
}

export function computeExpectedYieldScore(
  deal: Pick<NormalizedDeal, 'salePrice' | 'discountPercent' | 'lastVerified' | 'referencePriceBasis'>,
  commissionPct = 8,
): number {
  if (isJunkOffer(deal)) return 0;
  const exVat = deal.salePrice / 1.19;
  const rate = Math.max(0.5, commissionPct) / 100;
  let weight = 0.65;
  if (deal.discountPercent > 0 && deal.discountPercent <= 80) weight = 1.0;
  else if (deal.discountPercent > 80) weight = 0.4;
  if (deal.salePrice < 15) weight *= 0.15;
  return Number((exVat * rate * weight).toFixed(4));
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
