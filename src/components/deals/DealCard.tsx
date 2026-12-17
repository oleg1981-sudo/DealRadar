'use client';

import { type ReactNode } from 'react';
import { SmartImage as Image } from '@/components/deals/SmartImage';
import Link from 'next/link';
import { useTranslations, useLocale } from 'next-intl';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { PriceHeatBar } from './PriceHeatBar';
import { PriceAlertButton } from './PriceAlertButton';
import { DealIndexBadge } from './DealIndexBadge';
import { SponsoredBadge } from './SponsoredBadge';
import { formatPrice, formatDiscount } from '@/lib/utils/format';
import { priceWindow, priceSeries } from '@/lib/utils/price-history';
import { displayShopName } from '@/lib/utils/shop';
import { gaItemAttr } from '@/lib/analytics/items';
import { slugify } from '@/lib/utils/slug';
import type { NormalizedDeal } from '@/lib/providers/types';

/**
 * One deal. Clicking the image or title navigates to the SSR deal page; action buttons act directly.
 */
export function DealCard({ deal, priority = false, listName }: { deal: NormalizedDeal; priority?: boolean; listName?: string }) {
  const t = useTranslations('deal');
  const locale = useLocale();
  // Recorded series (batch-fetched in DealGrid) → the card plots the SAME real
  // cardiogram as the detail page; empty falls back to the compare-at range.
  const history = deal.priceHistory ?? [];
  const pw = priceWindow(deal, history);
  const series = priceSeries(deal, history);
  const dealSlug = deal.slug || `${slugify(deal.productName)}-${deal.productId.replace(/[^a-z0-9]/gi, '-')}`;
  const dealPageUrl = `/${locale}/deal/${dealSlug}`;
  const href = `/go/${encodeURIComponent(dealSlug)}?c=card`;
  const basisLabel =
    deal.discountPercent > 0
      ? deal.referencePriceBasis === 'uvp'
        ? t('basisUvp')
        : deal.referencePriceBasis === 'observed_history'
          ? t('basisObservedHistory')
          : deal.referencePriceBasis === 'merchant_previous'
            ? t('basisMerchantPrevious')
            : null
      : null;

  return (
    <Card className="group flex flex-col overflow-hidden">
      {/* The Deal-Index button must be a SIBLING of the image link, not a
          child: a tap on it opens the explainer instead of navigating (and
          button-inside-anchor is invalid HTML). */}
      <div className="relative">
        <Link
          href={dealPageUrl}
          aria-label={deal.productName}
          className="relative block aspect-[4/3] w-full bg-white text-left"
        >
          {deal.imageUrl ? (
            <Image
              src={deal.imageUrl}
              alt={deal.productName}
              fill
              priority={priority}
              sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 25vw"
              className="object-contain p-3"
            />
          ) : (
            <span className="flex h-full items-center justify-center text-zinc-300">—</span>
          )}
          {deal.discountPercent > 0 ? (
            <Badge variant="deal" className="absolute left-2 top-2 text-sm">
              {formatDiscount(deal.discountPercent)}
            </Badge>
          ) : (
            // Not discounted right now (2026-08-02 policy: published, not hidden)
            // — an honest neutral chip, never a "-0%" pseudo-deal.
            <Badge variant="sponsored" className="absolute left-2 top-2 text-sm">
              {t('regularPrice')}
            </Badge>
          )}
        </Link>
        {deal.dealIndex != null && <DealIndexBadge score={deal.dealIndex} />}
      </div>

      <div className="flex flex-1 flex-col gap-1.5 p-4">
        <Link
          href={dealPageUrl}
          className="line-clamp-2 cursor-pointer text-sm font-medium leading-snug transition-colors hover:text-accent"
        >
          {deal.productName}
        </Link>
        <div className="flex items-center gap-2 text-xs text-zinc-500">
          {deal.shopLogoUrl && (
            // eslint-disable-next-line @next/next/no-img-element -- tiny logos, arbitrary hosts
            <img src={deal.shopLogoUrl} alt="" className="h-4 w-4 rounded-sm object-contain" />
          )}
          <span>{displayShopName(deal.shopName)}</span>
        </div>

        <div className="mt-auto flex flex-wrap items-baseline gap-x-2 gap-y-0.5 pt-2">
          <span className="text-lg font-semibold text-zinc-900">
            {formatPrice(deal.salePrice, deal.currency, locale)}
          </span>
          {deal.discountPercent > 0 && (
            <span className="inline-flex items-baseline gap-1 text-zinc-500">
              <s className="text-sm">
                {formatPrice(deal.originalPrice, deal.currency, locale)}
              </s>
              {basisLabel && <span className="text-[11px] leading-tight">({basisLabel})</span>}
            </span>
          )}
        </div>
        {/* Regular-price rows: the last RECORDED deal price as honest context
            ("wait for the next one?") — only when our own history saw one. */}
        {deal.discountPercent <= 0 && deal.lastDealPrice != null && deal.lastDealDay && (
          <p className="text-xs text-zinc-500">
            {t('lastDeal', {
              price: formatPrice(deal.lastDealPrice, deal.currency, locale),
              date: new Date(`${deal.lastDealDay}T00:00:00Z`).toLocaleDateString(locale, { day: 'numeric', month: 'short' }),
            })}
          </p>
        )}

        {/* Same cardiogram as the detail page: recorded `series` renders the
            real curve; without ≥2 varying days PriceHeatBar self-selects range
            mode and the rangeCaptionLabel, so a synthetic line is never
            captioned as measured history [FR-4.4]. */}
        <PriceHeatBar
          window={pw}
          series={series}
          currency={deal.currency}
          locale={locale}
          captionLabel={t('priceHistory')}
          rangeCaptionLabel={t('priceRangeTitle')}
          todayLabel={t('today')}
        />

        <div className="mt-2 flex items-center justify-between gap-2">
          <SponsoredBadge />
        </div>
        <a
          href={href}
          target="_blank"
          rel="noopener nofollow sponsored"
          data-analytics-event="cta_go_to_deal"
          data-analytics-source="card"
          data-analytics-list={listName}
          data-analytics-item={gaItemAttr(deal)}
          className="mt-1 inline-flex h-9 items-center justify-center gap-1.5 rounded-lg bg-accent text-sm font-medium text-white transition-colors hover:bg-accent-hover"
        >
          {t.rich('goToDeal', {
            shop: displayShopName(deal.shopName),
            chip: (chunks: ReactNode) => (
              <span className="rounded-md bg-white px-2 py-1 font-semibold text-accent">{chunks}</span>
            ),
          })}
        </a>
        <p className="mt-1 whitespace-nowrap text-center text-[8.5px] tracking-[-0.02em] leading-tight text-zinc-500">{t('priceNote')}</p>

        <PriceAlertButton
          productId={deal.productId}
          productName={deal.productName}
          price={deal.salePrice}
          currency={deal.currency}
        />
      </div>
    </Card>
  );
}
