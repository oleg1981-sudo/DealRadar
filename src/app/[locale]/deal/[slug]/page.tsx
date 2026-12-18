import { cache } from 'react';
import { headers } from 'next/headers';
import { unstable_cache } from 'next/cache';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getDealBySlug, getRelatedDealPool } from '@/lib/db/deals.repo';
import { enrichDealCards } from '@/lib/db/deal-index.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { loadFreshMerchantPromotionsForPdp } from '@/lib/offers/voucher-hub-cache';
import type { CategorySlug, CountryCode, NormalizedDeal } from '@/lib/providers/types';
import { formatPrice, formatDiscount } from '@/lib/utils/format';
import { priceWindow, priceSeries } from '@/lib/utils/price-history';
import { findLastDeal } from '@/lib/utils/deal-index';
import { hasIndexableContent } from '@/lib/utils/indexable';
import { queryPriceHistory } from '@/lib/db/price-history.repo';
import { SmartImage as Image } from '@/components/deals/SmartImage';
import { PriceAlertButton } from '@/components/deals/PriceAlertButton';
import { isEmailDeliveryConfigured } from '@/lib/email/config';
import { PriceHeatBar } from '@/components/deals/PriceHeatBar';
import { DealGallery } from '@/components/deals/DealGallery';
import { DealDescription } from '@/components/deals/DealDescription';
import { DealAttributes } from '@/components/deals/DealAttributes';
import { RelatedDeals } from '@/components/deals/RelatedDeals';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { VoucherBox } from '@/components/deals/VoucherBox';
import { DealGoButton } from '@/components/deals/DealGoButton';
import { WebMcpBridge } from '@/components/deals/WebMcpBridge';
import { productGallery } from '@/lib/utils/product-details';
import { sanitizeDescriptionHtml } from '@/lib/utils/description-render';
import { renderableAttrs } from '@/lib/utils/renderable-attrs';
import { Badge } from '@/components/ui/badge';
import { siteUrl } from '@/lib/utils/site-url';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { clampSchemaText, SCHEMA_NAME_MAX, SCHEMA_DESCRIPTION_MAX } from '@/lib/seo/schema-text';
import { gaItem, gaItemAttr } from '@/lib/analytics/items';
import { TrackViewItem } from '@/components/analytics/TrackView';
import { matchSubCategory } from '@/lib/categories';
import { categoryTerm } from '@/lib/categories-i18n';
import { HealthDisclaimer } from '@/components/legal/HealthDisclaimer';

// ISR, not force-dynamic (2026-08-08 incident): deal pages are ~99% of the
// crawlable surface (~31k deals × 13 locales). force-dynamic made EVERY crawl a
// serverless function + live Supabase query with Cache-Control:no-store, so an
// uncached crawl storm saturated Netlify compute (Aug 6 credits) and then the
// Postgres instance (Aug 8 outage: trivial queries took ~48s). Serving each
// page from the CDN and revalidating hourly collapses that to one render per
// URL per hour. The old fear (prices stale "until the next deploy") was the
// default static behavior; an explicit revalidate refreshes prices/gallery/
// hidden-state within the window — the verify job only moves them ~daily, so
// ≤1h staleness is invisible. Background revalidation keeps them current.
// Render HTML at request time while keeping every expensive database read (`getDealCached`, `getHistory`,
// `getRelatedPoolCached`, `loadFreshMerchantPromotionsForPdp`) in Next's tagged `Data Cache` (`unstable_cache`).
// This eliminates live-DB crawl storms (0 Supabase queries on cache hits) while preventing Next's static
// `response-cache` or shared HTML caches from retaining expired voucher codes or revoked effective prices.
export const dynamic = 'force-dynamic';

interface Props {
  readonly params: { readonly locale: string; readonly slug: string };
}

const BASE_URL = siteUrl();

// unstable_cache so the Supabase reads join Next's data cache — otherwise the
// raw supabase-js fetches keep the route dynamic (ƒ) and every crawl re-runs a
// function + live query (the Aug 6/8 incident). Cached per-arg, revalidated
// hourly, so Netlify serves the page from its CDN. React cache() then dedupes
// the deal lookup across generateMetadata + render within one request.
const getDealCached = unstable_cache((slug: string) => getDealBySlug(slug), ['deal-by-slug'], {
  revalidate: 900,
  tags: ['deals'],
});
const getDeal = cache((slug: string) => getDealCached(slug));
const getHistory = unstable_cache(
  (productId: string, currency?: string) => queryPriceHistory(productId, 90, currency),
  ['deal-price-history'],
  { revalidate: 900, tags: ['deals'] },
);
const getRelatedPoolCached = unstable_cache(
  async (country: CountryCode, category: CategorySlug, brand: string) =>
    enrichDealCards(await getRelatedDealPool(country, category, brand || null, 9)),
  ['deal-related-pool'],
  { revalidate: 900, tags: ['deals'] },
);
const getMerchantPromotionsForPdpRequest = cache((merchantId: string) =>
  loadFreshMerchantPromotionsForPdp(merchantId, Date.now()),
);

/** [FR-SEO-2] JSON-LD `availability` must derive from deal state, never a
 *  constant: hidden (gone/sold-out per the daily live-shop verifier) reports
 *  OutOfStock so search engines don't index a live-InStock impression for an
 *  offer that no longer exists. A future `expired` state (url-slug rework,
 *  not yet landed) slots in here alongside `hidden` without touching the
 *  JSON-LD construction below. */
function offerAvailability(deal: NormalizedDeal): string {
  if (deal.hidden) return 'https://schema.org/OutOfStock';
  return 'https://schema.org/InStock';
}

export async function generateMetadata({ params }: Props) {
  setRequestLocale(params.locale);
  const deal = await getDeal(params.slug);
  // Throw 404 during metadata resolution (before the streaming shell flushes) so
  // an unknown slug returns a real HTTP 404, not a 200 with a not-found body
  // (the loading.tsx Suspense boundary would otherwise commit 200 first).
  if (!deal) notFound();
  // No hardcoded English: title/description are proper nouns + locale-formatted numbers.
  const sale = formatPrice(deal.salePrice, deal.currency, params.locale);
  const was = formatPrice(deal.originalPrice, deal.currency, params.locale);
  return {
    // 0% (regular-price policy, 2026-08-02): no "-0%" in the title, and the
    // description shows only the live price (no fake "was" reference).
    title: deal.discountPercent > 0
      ? `${deal.productName} · ${formatDiscount(deal.discountPercent)}`
      : deal.productName,
    description: deal.discountPercent > 0
      ? `${deal.productName} — ${sale} (${was}) · ${deal.shopName}`
      : `${deal.productName} — ${sale} · ${deal.shopName}`,
    // [Q-1/EC-24, docs/specs/pdp-full-content] hidden (unproven/delisted) deals
    // stay reachable (200, M2 forbids unexpected 404s) but are not indexable.
    //
    // ALSO noindex a page with NO product copy at all (2026-09-09). 7,840
    // visible pages have neither `description` nor `description_html` — there is
    // literally nothing on them to index, and at ~20% of the catalogue they are
    // evidence of low quality across the whole domain, which is part of why
    // Google is refusing the rest (28,055 "Discovered - currently not indexed").
    // Deliberately narrow: `description_html` alone still counts as content (281
    // pages have only that), and pages with a short-but-real description are
    // left indexable. Self-healing — the moment either field is populated the
    // page becomes indexable again, no backfill needed.
    ...(deal.hidden || !hasIndexableContent(deal) ? { robots: { index: false, follow: true } } : {}),
    // Canonical = the copy in the deal's own content language, from EVERY locale
    // (2026-10-08). The 13 locale copies share one German title, description and
    // product text; only the menus differ, so to Google they are duplicates, and
    // hreflang — which declares them translations — was the wrong signal. Search
    // Console showed Google indexing random copies (fi/ro/it of German products)
    // and rejecting the rest. One canonical consolidates them; every locale still
    // renders for visitors. No hreflang here any more: hreflang must point at
    // self-canonical pages, and these deliberately are not.
    //
    // A noindex page (hidden / no copy) is noindex in every locale, so its
    // canonical target is noindex too — the two signals agree.
    alternates: {
      canonical: dealCanonicalUrl(BASE_URL, params.slug, deal.country),
      types: {
        'text/markdown': `${dealCanonicalUrl(BASE_URL, params.slug, deal.country)}/md`,
      },
    },
  };
}

export default async function DealDetailPage({ params }: Props) {
  headers();
  setRequestLocale(params.locale);
  const deal = await getDeal(params.slug);
  if (!deal) notFound();
  const t = await getTranslations('deal');
  const tCat = await getTranslations('categories');

  const advId = deal.merchantId || (deal.productId.match(/^awin:[A-Z]{2}:adv(\d+):/)?.[1] ?? null);
  const [history, relatedPool, rawPromotions] = await Promise.all([
    supabaseConfigured()
      ? getHistory(deal.productId, deal.currency)
      : getHistory(deal.productId, deal.currency).catch(() => []),
    getRelatedPoolCached(deal.country, deal.category, deal.brand ?? '').catch(() => []),
    advId
      ? supabaseConfigured()
        ? getMerchantPromotionsForPdpRequest(advId)
        : getMerchantPromotionsForPdpRequest(advId).catch(() => [])
      : Promise.resolve([]),
  ]);
  const renderNowMs = Date.now();
  const renderNow = new Date(renderNowMs);
  const promotions = rawPromotions.filter((p) => {
    if (p.status !== 'active') return true;
    if (p.startsAt && Number.isFinite(Date.parse(p.startsAt)) && Date.parse(p.startsAt) > renderNowMs) {
      return false;
    }
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt)) && Date.parse(p.endsAt) <= renderNowMs) {
      return false;
    }
    return true;
  });
  const offer = resolveVerifiedOffer({ deal, history, promotions, baseUrl: BASE_URL, now: renderNow });
  const relatedDeals = relatedPool.filter((d) => d.productId !== deal.productId).slice(0, 8);
  const recorded = history.map((p) => p.salePrice);
  // "Last deal" context for regular-price rows — from recorded history only.
  const lastDeal = deal.discountPercent <= 0 ? findLastDeal(history, deal.salePrice) : null;
  const pw = priceWindow(deal, recorded);
  // [FR-4.4] Without recorded rows the series is the synthetic compare-at
  // fallback — the bar then labels itself a price RANGE, never history.
  const series = priceSeries(deal, recorded);
  // JSON-LD names the canonical copy, matching <link rel="canonical">.
  const dealUrl = dealCanonicalUrl(BASE_URL, params.slug, deal.country);

  // [FR-GEO-1 / P-3] Product + single Offer + itemCondition — built per-item from
  // the deal record. A single-seller deal is a plain Offer, not an AggregateOffer
  // (which models multiple sellers and triggers Search Console warnings at offerCount:1).
  const gallery = productGallery(deal);
  // Sanitize the captured description ONCE per request — reused by the
  // description block and the more-images coupling check [FR-4.5].
  const safeDescriptionHtml = deal.descriptionHtml ? sanitizeDescriptionHtml(deal.descriptionHtml) : '';
  const jsonLd = {
    '@context': 'https://schema.org/',
    '@type': 'Product',
    // Capped copies for the validators (MC limits 150/5000); h1/title keep full text.
    name: clampSchemaText(deal.productName, SCHEMA_NAME_MAX),
    // Full-res gallery (un-proxied), not the 200×200 productserve thumbnail.
    image: gallery,
    // [FR-SEO-2 / FR-PDP-7] The real feed description when present — the
    // synthetic name+shop string is only the empty-description fallback.
    description: clampSchemaText(deal.description || `${deal.productName} — ${deal.shopName}`, SCHEMA_DESCRIPTION_MAX),
    ...(deal.brand ? { brand: { '@type': 'Brand', name: deal.brand } } : {}),
    ...(deal.eanCode ? { gtin: deal.eanCode } : {}),
    ...(deal.mpn || deal.modelNumber ? { mpn: deal.mpn || deal.modelNumber } : {}),
    // Google: sku is the merchant-specific ID and must not contain whitespace.
    ...(deal.merchantSku ? { sku: deal.merchantSku.replace(/\s+/g, '') } : {}),
    // [Q-7: remove-heuristic] `model` only from DB identity fields — never
    // derived from the product name.
    ...(deal.modelNumber || deal.mpn ? { model: deal.modelNumber || deal.mpn } : {}),
    // [FR-5.1] Real feed attributes only (FR-PDP-6: nothing fabricated) —
    // the SHARED renderable gate keeps markup identical to the visible attrs
    // block and the /md surface (three-surface parity).
    ...(Object.keys(renderableAttrs(deal.feedAttrs)).length
      ? {
          additionalProperty: Object.entries(renderableAttrs(deal.feedAttrs)).map(([name, value]) => ({
            '@type': 'PropertyValue', name, value,
          })),
        }
      : {}),
    // [Q-5] aggregateRating ONLY with provenance AND a count — Google requires
    // ratingCount/reviewCount inside AggregateRating; the visible block may
    // still show count-less ratings, the markup must not.
    ...(deal.ratingSource && deal.ratingValue != null && deal.ratingCount != null
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: deal.ratingValue,
            ratingCount: deal.ratingCount,
          },
        }
      : {}),
    // priceSpecification/valueAddedTaxIncluded removed 2026-07-15: dropped from
    // Google's product docs entirely (audit pass 2); EU consumer prices are
    // VAT-inclusive by law, so the visible price already carries that meaning.
    offers: {
      '@type': 'Offer',
      price: deal.salePrice.toFixed(2),
      priceCurrency: deal.currency,
      availability: offerAvailability(deal),
      itemCondition: 'https://schema.org/NewCondition',
      url: dealUrl,
      seller: { '@type': 'Organization', name: deal.shopName },
    },
  };

  // [FR-GEO-2 / P-5] AI-scrapable proof fields — visible text, per-item, dynamic.
  const isLowest = offer.isVerifiedHistoricalLow;
  let lowText: string | null = null;
  if (deal.historicalLowPrice != null && offer.observedDays >= 21) {
    lowText = isLowest
      ? t('ninetyDayLow')
      : t('notLowestNote', { price: formatPrice(deal.historicalLowPrice, deal.currency, params.locale) });
  }
  const verifiedTime = new Date(offer.checkedAt).toLocaleString(params.locale, {
    timeZone: 'Europe/Berlin',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  const basisLabel =
    offer.referenceBasis === 'uvp'
      ? t('basisUvp')
      : offer.referenceBasis === 'merchant_previous'
        ? t('basisMerchantPrevious')
        : offer.referenceBasis === 'observed_history'
          ? t('basisObservedHistory')
          : null;

  // Breadcrumb trail: Home › category › subcategory (no product-name crumb) —
  // the visible answer to "which category is this deal in". The subcategory is
  // derived by matching the product name against the category tree's leaf
  // search terms (same mechanism as the category menu), and links to that
  // leaf's search so the crumb lists similar products. Skipped when nothing
  // matches.
  const categoryLabel = tCat(deal.category);
  const sub = matchSubCategory(deal.category, deal.productName);
  const subCrumb = sub
    ? {
        label: categoryTerm(sub.name, params.locale),
        href: `/${params.locale}/search?category=${deal.category}&q=${encodeURIComponent(sub.leaf)}`,
      }
    : null;
  // JSON-LD carries only the first two crumbs: the third points at /search
  // (noindex by design), and structured data shouldn't reference pages Google
  // won't index. The visible nav keeps all three.
  const breadcrumbJsonLd = {
    '@context': 'https://schema.org/',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: t('breadcrumbHome'), item: `${BASE_URL}/${params.locale}` },
      { '@type': 'ListItem', position: 2, name: categoryLabel, item: `${BASE_URL}/${params.locale}/category/${deal.category}` },
    ],
  };

  // Escape `<` so a feed value containing `</script>` (productName/shopName come
  // from third-party affiliate feeds) can't break out of the JSON-LD block — XSS.
  const jsonLdHtml = JSON.stringify(jsonLd).replace(/</g, '\\u003c');
  const breadcrumbJsonLdHtml = JSON.stringify(breadcrumbJsonLd).replace(/</g, '\\u003c');

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      {deal.category === 'health' && <HealthDisclaimer />}
      <TrackViewItem item={gaItem(deal)} currency={deal.currency} />
      <WebMcpBridge
        productId={deal.productId}
        slug={deal.slug ?? params.slug}
        productName={deal.productName}
        shopName={deal.shopName}
        salePrice={deal.salePrice}
        originalPrice={deal.originalPrice}
        effectivePrice={offer.effectivePrice}
        currency={deal.currency}
        referenceBasis={offer.referenceBasis}
        observedDays={offer.observedDays}
        isVerifiedHistoricalLow={offer.isVerifiedHistoricalLow}
        checkedAt={offer.checkedAt}
        verifiedAt={offer.verifiedAt}
        availability={deal.hidden ? 'unavailable' : 'in_stock'}
        voucherCode={!deal.hidden ? (offer.bestVoucher?.code ?? null) : null}
        voucherEndsAt={!deal.hidden ? (offer.bestVoucher?.endsAt ?? null) : null}
        goUrl={!deal.hidden ? offer.goUrl('web') : null}
        regularGoUrl={!deal.hidden ? `${BASE_URL}/go/${encodeURIComponent(deal.slug ?? params.slug)}?c=web` : null}
      />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdHtml }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: breadcrumbJsonLdHtml }} />
      <nav aria-label="Breadcrumb" className="mb-4 text-sm text-zinc-500">
        <ol className="flex flex-wrap items-center gap-1.5">
          <li>
            <Link href={`/${params.locale}`} className="hover:underline">
              {t('breadcrumbHome')}
            </Link>
          </li>
          <li aria-hidden>›</li>
          <li>
            <Link href={`/${params.locale}/category/${deal.category}`} className="hover:underline">
              {categoryLabel}
            </Link>
          </li>
          {subCrumb && (
            <>
              <li aria-hidden>›</li>
              <li>
                <Link href={subCrumb.href} className="hover:underline">
                  {subCrumb.label}
                </Link>
              </li>
            </>
          )}
        </ol>
      </nav>

      <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
        {/* Real multi-image gallery (full-res merchant photos), as the retired modal had. */}
        <DealGallery
          images={gallery}
          alt={deal.productName}
          badge={
            deal.discountPercent > 0 ? (
              <Badge variant="deal" className="absolute left-4 top-4 text-lg">
                {formatDiscount(deal.discountPercent)}
              </Badge>
            ) : (
              // Not discounted right now (2026-08-02 policy) — honest neutral
              // chip instead of a "-0%" pseudo-deal.
              <Badge variant="sponsored" className="absolute left-4 top-4 text-lg">
                {t('regularPrice')}
              </Badge>
            )
          }
        />

        <div className="flex flex-col justify-between">
          <div>
            <div className="mb-2 text-sm font-semibold uppercase tracking-wider text-accent-hover">{deal.shopName}</div>
            <h1 className="mb-4 text-2xl font-bold text-zinc-900 md:text-3xl">{deal.productName}</h1>

            {/* [FR-SEO-1/FR-ING-13] hidden (sold-out/gone per the verifier) still
                renders 200 with the last-known price, but flagged clearly instead
                of the false live-InStock impression a silent render would give. */}
            {deal.hidden && (
              <Badge variant="sponsored" className="mb-4">
                {t('dealUnavailable')}
              </Badge>
            )}

            <div className="mb-4 flex items-baseline gap-3">
              <span className="text-3xl font-extrabold text-zinc-900">
                {formatPrice(deal.salePrice, deal.currency, params.locale)}
              </span>
              {deal.discountPercent > 0 && (
                <span className="text-lg text-zinc-500 line-through">
                  {formatPrice(deal.originalPrice, deal.currency, params.locale)}
                </span>
              )}
              {basisLabel && (
                <span className="text-xs font-medium text-zinc-500">
                  ({basisLabel})
                </span>
              )}
            </div>

            {!deal.hidden && offer.bestVoucher && (
              <VoucherBox
                code={offer.bestVoucher.code}
                title={offer.bestVoucher.title}
                effectivePrice={offer.effectivePrice}
                savingsEur={offer.bestVoucher.savingsEur}
                currency={deal.currency}
                locale={params.locale}
                goHref={offer.goUrl('voucher')}
                shopName={deal.shopName}
                endsAt={offer.bestVoucher.endsAt}
                terms={offer.bestVoucher.terms}
                analyticsItem={gaItemAttr(deal)}
                analyticsList="pdp"
                labels={{
                  heading: t('voucherHeading'),
                  effectivePrice: t('voucherEffectivePrice'),
                  copyAndGo: t('voucherCopyAndGo'),
                  copied: t('voucherCopied'),
                  validUntil: t('voucherValidUntil'),
                }}
              />
            )}
            {!deal.hidden && offer.revokedPromotions.length > 0 && (
              <p className="mb-4 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-600">
                {t('voucherRevokedNote', { code: offer.revokedPromotions[0].code || '—' })}
              </p>
            )}

            {/* Regular-price state (2026-08-02 policy): the offer is live but
                not discounted — say so, point at the alert as the "wait for
                the next drop" tool, and show the last RECORDED deal price as
                honest context when our own history saw one. */}
            {!deal.hidden && deal.discountPercent <= 0 && !offer.bestVoucher && (
              <div className="mb-4 rounded-lg bg-zinc-50 px-3 py-2 text-sm text-zinc-600">
                <p>{t('noDiscountHint')}</p>
                {lastDeal && (
                  <p className="mt-1 font-medium text-zinc-700">
                    {t('lastDeal', {
                      price: formatPrice(lastDeal.price, deal.currency, params.locale),
                      date: new Date(`${lastDeal.day}T00:00:00Z`).toLocaleDateString(params.locale, { day: 'numeric', month: 'short' }),
                    })}
                  </p>
                )}
              </div>
            )}

            {/* Proof fields (visible, not sr-only) */}
            <div className="mb-6 space-y-1 text-sm">
              {lowText && (
                <p className={isLowest ? 'font-semibold text-deal' : 'text-zinc-600'}>{lowText}</p>
              )}
              {offer.isLiveVerified ? (
                <p className="text-zinc-500">{t('verifiedAt', { time: verifiedTime })}</p>
              ) : (
                <p className="text-zinc-500">{t('priceNote')}</p>
              )}
            </div>

            <div className="mb-6">
              <PriceHeatBar
                window={pw}
                series={series}
                currency={deal.currency}
                locale={params.locale}
                captionLabel={t('priceHistoryTitle')}
                rangeCaptionLabel={t('priceRangeTitle')}
                todayLabel={t('today')}
              />
            </div>
          </div>

          <div className="flex flex-col gap-3 pt-4">
            {deal.hidden ? (
              // [FR-SEO-1/FR-ING-13] hidden = gone/sold-out/undiscounted per the
              // daily live-shop verifier: honest 200 state, no outbound affiliate
              // CTA and no new price-alert signups for an offer that no longer
              // exists. JSON-LD `availability` is derived from the same flag via
              // offerAvailability() above [FR-SEO-2] — this block only gates the
              // visible CTA.
              <p
                role="status"
                className="flex h-12 w-full items-center justify-center rounded-lg bg-zinc-100 px-4 text-center text-sm font-medium text-zinc-600"
              >
                {t('dealUnavailable')}
              </p>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <SponsoredBadge />
                </div>
                <DealGoButton
                  href={offer.goUrl('voucher')}
                  regularHref={offer.goUrl('web')}
                  label={offer.bestVoucher ? t('voucherCopyAndGo') : t('goToShop', { shop: deal.shopName })}
                  regularLabel={t('goToShop', { shop: deal.shopName })}
                  voucherCode={offer.bestVoucher?.code ?? null}
                  voucherEndsAt={offer.bestVoucher?.endsAt ?? null}
                  copiedLabel={t('voucherCopied')}
                  analyticsSource="pdp"
                  analyticsList="pdp"
                  analyticsItem={gaItemAttr(deal)}
                  className="flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-accent-hover font-semibold text-white transition hover:bg-accent-deep"
                />
                <PriceAlertButton
                  productId={deal.productId}
                  productName={deal.productName}
                  price={deal.salePrice}
                  currency={deal.currency}
                  available={isEmailDeliveryConfigured()}
                />
              </>
            )}
          </div>
        </div>
      </div>

      {/* Rescue organic traffic landing on expired/unavailable offers immediately */}
      {deal.hidden && (
        <RelatedDeals
          deals={relatedDeals}
          title={t('similarActiveDeals')}
          listName="pdp_unavailable_alternatives"
        />
      )}

      {/* Product details: merchant-captured HTML (sanitized in DealDescription)
          with the plain feed description as fallback. The component owns the
          section — it renders nothing when neither source yields content. */}
      <DealDescription safeHtml={safeDescriptionHtml} text={deal.description} title={t('details')} />

      {/* Real product attributes from the feed [FR-4.1]: attrs + shipping
          tables and the provenance-gated rating block. Renders nothing when
          the feed shipped nothing. */}
      <DealAttributes
        attrs={deal.feedAttrs}
        ratingValue={deal.ratingValue}
        ratingCount={deal.ratingCount}
        ratingSource={deal.ratingSource}
        attrsTitle={t('attrsTitle')}
        shippingTitle={t('shippingTitle')}
        ratingTitle={t('ratingTitle')}
      />

      {/* Real identifiers only — no fabricated spec rows (FR-PDP-6). */}
      {(deal.brand || deal.modelNumber || deal.mpn || deal.eanCode) && (
        <section data-block="specs-id" className="mt-10 border-t border-zinc-100 pt-8">
          <h2 className="mb-4 text-lg font-semibold text-zinc-900">{t('specsTitle')}</h2>
          <dl className="grid max-w-md grid-cols-[auto,1fr] gap-x-8 gap-y-2 text-sm">
            {deal.brand && (
              <>
                <dt className="text-zinc-500">{t('specBrand')}</dt>
                <dd className="text-zinc-900">{deal.brand}</dd>
              </>
            )}
            {(deal.modelNumber || deal.mpn) && (
              <>
                <dt className="text-zinc-500">{t('specModel')}</dt>
                <dd className="text-zinc-900">{deal.modelNumber || deal.mpn}</dd>
              </>
            )}
            {deal.eanCode && (
              <>
                <dt className="text-zinc-500">{t('specEan')}</dt>
                <dd className="text-zinc-900">{deal.eanCode}</dd>
              </>
            )}
          </dl>
        </section>
      )}

      {/* The gallery's non-hero images at real size — the merchant feature
          graphics stored in `gallery` are unreadable as 64px thumbnails.
          Skipped when the captured description already embeds images. */}
      {/* [FR-4.5] The suppression check runs on the SANITIZED output — what
          actually renders — not the raw stored HTML, so a sanitizer change can
          never silently strip inline images while this section stays hidden. */}
      {gallery.length > 1 && !safeDescriptionHtml.includes('<img') && (
        <section data-block="more-images" className="mt-10 border-t border-zinc-100 pt-8">
          <h2 className="mb-4 text-lg font-semibold text-zinc-900">{t('moreImages')}</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {gallery.slice(1, 7).map((src) => (
              <Image
                key={src}
                src={src}
                alt={deal.productName}
                width={800}
                height={800}
                sizes="(max-width: 640px) 90vw, 448px"
                className="h-auto w-full rounded-xl border border-zinc-100 bg-white object-contain"
              />
            ))}
          </div>
        </section>
      )}

      {!deal.hidden && (
        <RelatedDeals
          deals={relatedDeals}
          title={t('relatedDeals', { category: categoryLabel })}
          listName="pdp_related"
        />
      )}
    </div>
  );
}
