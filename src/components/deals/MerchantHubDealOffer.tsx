'use client';

import { DealGoButton } from '@/components/deals/DealGoButton';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { resolveMerchantHubCardState, useVoucherExpired } from '@/components/deals/voucher-client';

export interface MerchantHubDealOfferProps {
  formattedEffectivePrice: string;
  formattedBasePrice: string;
  hasVoucherDiscount: boolean;
  voucherHref: string;
  regularHref: string;
  voucherLabel: string;
  regularLabel: string;
  copiedLabel: string;
  voucherCode: string | null;
  voucherEndsAt: string | null;
  analyticsItem: string;
}

/**
 * Synchronizes a merchant voucher-hub product card's displayed effective price, base price,
 * voucher code badge, CTA label, and outbound URL under one shared live expiry clock.
 */
export function MerchantHubDealOffer({
  formattedEffectivePrice,
  formattedBasePrice,
  hasVoucherDiscount,
  voucherHref,
  regularHref,
  voucherLabel,
  regularLabel,
  copiedLabel,
  voucherCode,
  voucherEndsAt,
  analyticsItem,
}: MerchantHubDealOfferProps) {
  const [voucherExpired, setVoucherExpired] = useVoucherExpired(voucherCode ? voucherEndsAt : null);
  const cardState = resolveMerchantHubCardState({
    formattedEffectivePrice,
    formattedBasePrice,
    hasVoucherDiscount,
    voucherCode,
    voucherExpired,
    voucherHref,
    regularHref,
    voucherLabel,
    regularLabel,
    copiedLabel,
    copied: false,
  });

  return (
    <>
      <div className="mt-2 flex items-baseline gap-2">
        <p className="text-lg font-bold text-zinc-900">{cardState.displayPrice}</p>
        {cardState.showStrikeBasePrice && (
          <span className="text-xs text-zinc-500 line-through">{formattedBasePrice}</span>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <SponsoredBadge />
        <DealGoButton
          href={voucherHref}
          regularHref={regularHref}
          label={cardState.cta.activeLabel}
          regularLabel={regularLabel}
          voucherCode={voucherCode}
          voucherEndsAt={voucherEndsAt}
          voucherExpiredOverride={voucherExpired}
          onVoucherExpired={() => setVoucherExpired(true)}
          copiedLabel={copiedLabel}
          analyticsSource="voucher_hub_product"
          analyticsList="voucher_hub"
          analyticsItem={analyticsItem}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent-hover px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-accent-deep"
        />
      </div>
    </>
  );
}
