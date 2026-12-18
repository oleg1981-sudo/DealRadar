import 'server-only';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { DealCardVoucher } from '@/lib/deals/card-data';
import { loadFreshMerchantPromotionsForPdp } from '@/lib/offers/voucher-hub-cache';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { extractAdvertiserId } from '@/lib/utils/deal-yield';
import { siteUrl } from '@/lib/utils/site-url';

/**
 * Resolves the best verified voucher for each browse card with the same promotion source and offer
 * engine as the product page, so a code shown on a card is exactly the code the PDP would show.
 * Decorative and fail-closed: a merchant whose promotions cannot be read simply shows no voucher.
 */
export async function resolveCardVouchers(
  deals: readonly NormalizedDeal[],
  now: Date = new Date(),
  loadPromotions: (advertiserId: string, nowMs: number) => Promise<MerchantPromotion[]> = loadFreshMerchantPromotionsForPdp,
): Promise<Map<string, DealCardVoucher>> {
  const out = new Map<string, DealCardVoucher>();
  const advertiserOf = (d: NormalizedDeal) => (d.merchantId || extractAdvertiserId(d) || '').trim();
  const advertiserIds = [...new Set(deals.filter((d) => !d.hidden).map(advertiserOf).filter(Boolean))];
  if (advertiserIds.length === 0) return out;

  const promosByAdvertiser = new Map<string, MerchantPromotion[]>();
  await Promise.all(
    advertiserIds.map(async (aid) => {
      try {
        promosByAdvertiser.set(aid, await loadPromotions(aid, now.getTime()));
      } catch (err) {
        console.warn(`[card-vouchers] promotions unavailable for ${aid}:`, err instanceof Error ? err.message : String(err));
      }
    }),
  );

  const baseUrl = siteUrl();
  for (const deal of deals) {
    if (deal.hidden) continue;
    const promos = promosByAdvertiser.get(advertiserOf(deal));
    if (!promos || promos.length === 0) continue;
    const offer = resolveVerifiedOffer({ deal, promotions: promos, baseUrl, now });
    const v = offer.bestVoucher;
    if (!v || !v.code || !(v.savingsEur > 0)) continue;
    out.set(deal.productId, {
      code: v.code,
      endsAt: v.endsAt,
      effectivePrice: offer.effectivePrice,
      savingsEur: v.savingsEur,
    });
  }
  return out;
}
