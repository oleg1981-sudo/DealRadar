import type { NormalizedDeal } from '@/lib/providers/types';

/** Verified voucher a browse card may advertise (already validated server-side for this exact product). */
export interface DealCardVoucher {
  code: string;
  endsAt: string | null;
  effectivePrice: number;
  savingsEur: number;
}

/**
 * Intrinsic box for the browse-card thumbnail. Feed thumbnails are ~200px squares rendered in a
 * card slot of at most ~320px, so a fixed width/height (1x/2x srcset) is the right contract.
 * A `fill` image with viewport-relative `sizes` makes next/image emit every configured width
 * (~10 srcset candidates over ~2 KB feed URLs), which alone added ~20 KB of HTML per card.
 */
export const DEAL_CARD_IMAGE = { width: 320, height: 240 } as const;

/**
 * The only deal data that crosses the server→client boundary for browse cards.
 * Listing queries read whole `deals` rows (merchant HTML descriptions, galleries, feed attributes);
 * serializing those into every card's client props inflated category pages past 2 MB. This explicit
 * field list is the contract: a field a card does not render cannot reach the client payload.
 */
export interface DealCardData {
  productId: string;
  productName: string;
  shopName: string;
  shopLogoUrl: string | null;
  originalPrice: number;
  salePrice: number;
  discountPercent: number;
  currency: string;
  category: NormalizedDeal['category'];
  imageUrl: string | null;
  slug: string | undefined;
  source: string;
  historicalLowPrice: number | null;
  referencePriceBasis: NormalizedDeal['referencePriceBasis'] | null;
  dealIndex: number | null;
  lastDealPrice: number | null;
  lastDealDay: string | null;
  priceHistory: number[] | null;
  voucher: DealCardVoucher | null;
}

export function toDealCardData(deal: NormalizedDeal, voucher: DealCardVoucher | null = null): DealCardData {
  return {
    productId: deal.productId,
    productName: deal.productName,
    shopName: deal.shopName,
    shopLogoUrl: deal.shopLogoUrl ?? null,
    originalPrice: deal.originalPrice,
    salePrice: deal.salePrice,
    discountPercent: deal.discountPercent,
    currency: deal.currency,
    category: deal.category,
    imageUrl: deal.imageUrl ?? null,
    slug: deal.slug,
    source: deal.source,
    historicalLowPrice: deal.historicalLowPrice ?? null,
    referencePriceBasis: deal.referencePriceBasis ?? null,
    dealIndex: deal.dealIndex ?? null,
    lastDealPrice: deal.lastDealPrice ?? null,
    lastDealDay: deal.lastDealDay ?? null,
    priceHistory: deal.priceHistory ?? null,
    voucher,
  };
}
