import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import type { NormalizedDeal } from '@/lib/providers/types';
import {
  classifyPromotionScope,
  isPromotionApplicableToDeal,
  resolveVerifiedOffer,
  type PromotionScope,
} from '@/lib/offers/resolve-verified-offer';

export interface HubPromotionExample {
  deal: NormalizedDeal;
  effectivePrice: number | null;
  savingsEur: number | null;
}

export interface HubPromotionPresentation {
  scope: PromotionScope;
  /** Outbound affiliate destination for the promotion card CTA. */
  goHref: string;
  /** Present only for product-scoped promotions: the exact product the voucher targets. */
  example: HubPromotionExample | null;
}

export function promotionGoHref(baseUrl: string, promotionId: string, channel = 'voucher'): string {
  return `${baseUrl}/go/promo/${encodeURIComponent(promotionId)}?c=${encodeURIComponent(channel)}`;
}

/**
 * Decides where a merchant voucher-hub promotion card sends the shopper and whether it may quote an
 * example price. Store-wide and selection-scoped promotions always route through `/go/promo/<id>` (the
 * merchant's own promotion landing page, re-validated on click); only a promotion that names an explicit
 * product may deep-link that product and quote its effective price, chosen by the largest verified saving.
 */
export function resolveHubPromotionPresentation(input: {
  promo: MerchantPromotion;
  candidates: readonly NormalizedDeal[];
  baseUrl: string;
  now: Date;
}): HubPromotionPresentation {
  const { promo, candidates, baseUrl, now } = input;
  const scope = classifyPromotionScope(promo);
  const fallback: HubPromotionPresentation = { scope, goHref: promotionGoHref(baseUrl, promo.promotionId), example: null };
  if (scope !== 'product') return fallback;

  const eligible = candidates.filter(
    (d) => !d.hidden && (!promo.advertiserId || !d.merchantId || promo.advertiserId === d.merchantId),
  );

  if (promo.code) {
    let best: { deal: NormalizedDeal; effectivePrice: number; savingsEur: number; goHref: string } | null = null;
    for (const deal of eligible) {
      const offer = resolveVerifiedOffer({ deal, promotions: [promo], baseUrl, now });
      const voucher = offer.bestVoucher;
      if (!voucher || voucher.promotionId !== promo.promotionId) continue;
      if (!best || voucher.savingsEur > best.savingsEur) {
        best = { deal, effectivePrice: offer.effectivePrice, savingsEur: voucher.savingsEur, goHref: offer.goUrl('voucher') };
      }
    }
    if (!best) return fallback;
    return {
      scope,
      goHref: best.goHref,
      example: { deal: best.deal, effectivePrice: best.effectivePrice, savingsEur: best.savingsEur },
    };
  }

  const target = eligible.find(
    (d) => (promo.minSpend == null || d.salePrice >= promo.minSpend) && isPromotionApplicableToDeal(d, promo),
  );
  if (!target) return fallback;
  return {
    scope,
    goHref: `${baseUrl}/go/${encodeURIComponent(target.slug ?? target.productId)}?c=voucher`,
    example: { deal: target, effectivePrice: null, savingsEur: null },
  };
}
