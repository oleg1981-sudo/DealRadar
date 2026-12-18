import { cache } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getJoinedProgrammeKpisResult } from '@/lib/db/programmes.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { isPromotionApplicableToDeal, resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import {
  loadFreshDistinctShops,
  loadFreshHubPromotionSnapshot,
  loadFreshHubPromotions,
  loadFreshMerchantHubDeals,
  loadFullPromotionsForAdvertisers,
  resolveMerchantVoucherHubData,
} from '@/lib/offers/voucher-hub-cache';
import { VoucherBox } from '@/components/deals/VoucherBox';
import { DealGoButton } from '@/components/deals/DealGoButton';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { gaItemAttr } from '@/lib/analytics/items';
import { formatPrice } from '@/lib/utils/format';
import { siteUrl } from '@/lib/utils/site-url';

// Render dynamically at request time while caching all underlying Supabase snapshots in `unstable_cache`
// (`tags: ['promotions']` / `['deals']`, 180s–300s age ceilings) so Next.js's full-page `response-cache`
// never serves stale expired-voucher HTML to the first visitor after an idle window or failed background refresh.
export const dynamic = 'force-dynamic';

const getPromoSnapshotForRequest = cache(() => loadFreshHubPromotionSnapshot(Date.now()));
const getAllPromosForRequest = cache(async () => (await getPromoSnapshotForRequest()).promotions || loadFreshHubPromotions(Date.now()));
const getDistinctShopsForRequest = cache(() => loadFreshDistinctShops(Date.now()));
const getJoinedKpisForRequest = cache(() => getJoinedProgrammeKpisResult());
const getFullMerchantPromosForRequest = cache((key: string) =>
  loadFullPromotionsForAdvertisers(key ? key.split(',').filter(Boolean) : [], Date.now()),
);
const getMerchantDealsForRequest = cache((modeKey: string) => {
  const sep = modeKey.indexOf(':');
  const mode = modeKey.slice(0, sep);
  const val = modeKey.slice(sep + 1);
  return mode === 'aid'
    ? loadFreshMerchantHubDeals({ advertiserId: val }, Date.now())
    : loadFreshMerchantHubDeals({ shop: val }, Date.now());
});

const getResolvedMerchantHubForRequest = cache(async (merchantSlug: string) => {
  const [promoSnapshot, compactPromos, shops, joinedKpisRes] = await Promise.all([
    getPromoSnapshotForRequest(),
    getAllPromosForRequest(),
    getDistinctShopsForRequest(),
    getJoinedKpisForRequest(),
  ]);
  const knownPromoAdvertiserIds = new Set<string>(promoSnapshot.allAdvertiserIds);
  return resolveMerchantVoucherHubData({
    merchantSlug,
    compactPromos,
    shops,
    knownPromoAdvertiserIds: supabaseConfigured() ? knownPromoAdvertiserIds : null,
    joinedProgrammesResult: supabaseConfigured() ? joinedKpisRes : null,
    nowMs: Date.now(),
    horizonMs: 0,
    loadFullPromosFn: (aids) => getFullMerchantPromosForRequest(aids.join(',')),
    loadDealsFn: (opts) =>
      opts.advertiserId
        ? getMerchantDealsForRequest(`aid:${opts.advertiserId}`)
        : getMerchantDealsForRequest(`shop:${opts.shop || ''}`),
  });
});

interface Props {
  params: { locale: string; merchant: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const [t, resolved] = await Promise.all([
    getTranslations({ locale: params.locale, namespace: 'vouchersHub' }),
    getResolvedMerchantHubForRequest(params.merchant),
  ]);
  if (resolved.notFound) return {};
  const shouldIndex = resolved.activePromos.length > 0 || resolved.revokedPromos.length > 0;
  return {
    title: t('merchantMetaTitle', { merchant: resolved.merchantName }),
    description: t('merchantMetaDescription', { merchant: resolved.merchantName }),
    robots: shouldIndex ? { index: true, follow: true } : { index: false, follow: true },
    alternates: { canonical: `${siteUrl()}/de/gutscheine/${params.merchant}` },
  };
}

export default async function MerchantVoucherHubPage({ params }: Props) {
  headers();
  setRequestLocale(params.locale);
  const [t, resolved] = await Promise.all([
    getTranslations({ locale: params.locale, namespace: 'vouchersHub' }),
    getResolvedMerchantHubForRequest(params.merchant),
  ]);
  if (resolved.notFound) {
    notFound();
  }
  const base = siteUrl();
  const { merchantName, activePromos, revokedPromos, pricingPool, dealsByAdvertiser, scopedDeals } = resolved;
  const renderNow = new Date();

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <nav className="mb-4 text-xs text-zinc-500">
        <Link href={`/${params.locale}/gutscheine`} className="hover:underline">
          {t('breadcrumbAll')}
        </Link>{' '}
        › <span>{merchantName}</span>
      </nav>

      <header className="mb-8">
        <h1 className="text-3xl font-bold tracking-tight text-zinc-900">
          {t('merchantTitle', { merchant: merchantName })}
        </h1>
        <p className="mt-2 text-sm text-zinc-600">{t('merchantSubtitle')}</p>
      </header>

      <section className="space-y-4">
        {activePromos.length === 0 ? (
          <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-5 text-sm text-zinc-600">
            {t.rich('noActivePromo', {
              merchant: merchantName,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </div>
        ) : (
          activePromos.map((promo) => {
            const candidatePool =
              promo.advertiserId && dealsByAdvertiser.has(promo.advertiserId)
                ? dealsByAdvertiser.get(promo.advertiserId)!
                : scopedDeals;
            let matchedDeal = null;
            let matchedOffer = null;
            for (const d of candidatePool) {
              if (promo.advertiserId && d.merchantId && promo.advertiserId !== d.merchantId) continue;
              const candidateOffer = resolveVerifiedOffer({ deal: d, promotions: [promo], baseUrl: base, now: renderNow });
              if (candidateOffer.bestVoucher) {
                matchedDeal = d;
                matchedOffer = candidateOffer;
                break;
              }
            }
            const promoGoHref = `${base}/go/promo/${encodeURIComponent(promo.promotionId)}?c=voucher`;
            if (promo.code) {
              const hasMatchedOffer = Boolean(matchedDeal && matchedOffer?.bestVoucher);
              return (
                <VoucherBox
                  key={promo.promotionId}
                  code={promo.code}
                  title={promo.title}
                  effectivePrice={hasMatchedOffer ? matchedOffer!.effectivePrice : null}
                  savingsEur={hasMatchedOffer ? matchedOffer!.bestVoucher!.savingsEur : null}
                  currency={matchedDeal?.currency ?? promo.currency ?? 'EUR'}
                  locale={params.locale}
                  goHref={hasMatchedOffer ? matchedOffer!.goUrl('voucher') : promoGoHref}
                  shopName={merchantName}
                  endsAt={promo.endsAt}
                  terms={promo.terms}
                  analyticsItem={matchedDeal ? gaItemAttr(matchedDeal) : undefined}
                  analyticsList="voucher_hub"
                  labels={{
                    heading: t('voucherHeading'),
                    effectivePrice: t('voucherEffectivePrice'),
                    copyAndGo: t('voucherCopyAndGo'),
                    copied: t('voucherCopied'),
                    validUntil: t('voucherValidUntil'),
                  }}
                />
              );
            }
            const fallbackDeal =
              candidatePool.find(
                (d) =>
                  !d.hidden &&
                  (!promo.advertiserId || !d.merchantId || promo.advertiserId === d.merchantId) &&
                  (promo.minSpend == null || d.salePrice >= promo.minSpend) &&
                  isPromotionApplicableToDeal(d, promo),
              ) ?? null;
            const fallbackGoHref = fallbackDeal
              ? `${base}/go/${encodeURIComponent(fallbackDeal.slug ?? fallbackDeal.productId)}?c=voucher`
              : promoGoHref;
            return (
              <div key={promo.promotionId} className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold text-zinc-900">{promo.title}</p>
                  <SponsoredBadge />
                </div>
                {promo.terms && <p className="mt-1 text-xs text-zinc-600">{promo.terms}</p>}
                <div className="mt-3">
                  <a
                    href={fallbackGoHref}
                    target="_blank"
                    rel="noopener noreferrer nofollow sponsored"
                    data-analytics-event="cta_go_to_deal"
                    data-analytics-source="voucher"
                    data-analytics-list="voucher_hub"
                    data-analytics-item={fallbackDeal ? gaItemAttr(fallbackDeal) : undefined}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-amber-800"
                  >
                    {t('viewDeal')}
                  </a>
                </div>
              </div>
            );
          })
        )}

        {revokedPromos.length > 0 && (
          <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-xs text-zinc-700">
            <p className="font-semibold text-zinc-900">{t('revokedHeading')}</p>
            <ul className="mt-2 list-disc pl-4 space-y-1">
              {revokedPromos.map((r) => {
                const distinctTitle =
                  r.title && r.title.trim().toUpperCase() !== (r.code || '').trim().toUpperCase() ? r.title : null;
                return (
                  <li key={r.promotionId}>
                    <code className="font-mono font-semibold">{r.code || r.promotionId}</code>
                    {distinctTitle ? ` — ${distinctTitle}` : ''} ({t('revokedTag')})
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>

      {scopedDeals.length > 0 && (
        <section className="mt-10">
          <h2 className="mb-4 text-xl font-bold text-zinc-900">
            {t('topProductsHeading', { merchant: merchantName })}
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {scopedDeals.map((d) => {
              const dealPromos = d.merchantId
                ? pricingPool.filter((p) => !p.advertiserId || p.advertiserId === d.merchantId)
                : pricingPool;
              const offer = resolveVerifiedOffer({ deal: d, promotions: dealPromos, baseUrl: base, now: renderNow });
              return (
                <div key={d.productId} className="flex flex-col justify-between rounded-xl border border-zinc-200 bg-white p-4">
                  <div>
                    <Link
                      href={`/${params.locale}/deal/${d.slug ?? d.productId}`}
                      className="font-medium text-zinc-900 hover:text-accent hover:underline"
                    >
                      {d.productName}
                    </Link>
                    <p className="mt-2 text-lg font-bold text-zinc-900">
                      {formatPrice(offer.effectivePrice, d.currency, params.locale)}
                    </p>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <SponsoredBadge />
                    <DealGoButton
                      href={offer.goUrl('voucher')}
                      regularHref={offer.goUrl('voucher')}
                      label={offer.bestVoucher ? t('voucherCopyAndGo') : t('viewDeal')}
                      voucherCode={offer.bestVoucher?.code ?? null}
                      voucherEndsAt={offer.bestVoucher?.endsAt ?? null}
                      copiedLabel={t('voucherCopied')}
                      analyticsSource="voucher_hub_product"
                      analyticsList="voucher_hub"
                      analyticsItem={gaItemAttr(d)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent-hover px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-accent-deep"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
