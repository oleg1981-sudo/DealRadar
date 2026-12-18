import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getAllActiveAndRevokedPromotions, type MerchantPromotion } from '@/lib/db/promotions.repo';
import { distinctShops, queryDeals } from '@/lib/db/deals.repo';
import { isPromotionApplicableToDeal, resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { partitionMerchantVoucherPromotions } from '@/lib/offers/voucher-hub';
import { VoucherBox } from '@/components/deals/VoucherBox';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { gaItemAttr } from '@/lib/analytics/items';
import { slugify } from '@/lib/utils/slug';
import { formatPrice } from '@/lib/utils/format';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 1800;

interface Props {
  params: { locale: string; merchant: string };
}

function matchMerchantPromos(promos: MerchantPromotion[], merchantSlug: string) {
  const direct = promos.filter((p) => {
    const candidate = slugify(p.advertiserName || p.advertiserId);
    return candidate === merchantSlug || slugify(p.advertiserId) === merchantSlug;
  });
  const advIds = new Set(direct.map((p) => p.advertiserId).filter(Boolean));
  if (advIds.size === 0) return direct;
  return promos.filter((p) => advIds.has(p.advertiserId));
}

function splitMerchantPromos(matched: MerchantPromotion[], nowMs: number) {
  const { active, revoked } = partitionMerchantVoucherPromotions(matched, nowMs);
  return { active, revoked };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const [t, allPromos, shops] = await Promise.all([
    getTranslations({ locale: params.locale, namespace: 'vouchersHub' }),
    getAllActiveAndRevokedPromotions(),
    distinctShops('DE').catch(() => [] as string[]),
  ]);
  const matched = matchMerchantPromos(allPromos, params.merchant);
  const matchedShopName = shops.find((s) => slugify(s) === params.merchant) ?? null;
  const advertiserId = matched[0]?.advertiserId || (/^\d+$/.test(params.merchant) ? params.merchant : undefined);
  let fallbackShopName: string | null = null;
  if (matched.length === 0 && !matchedShopName && advertiserId) {
    const probeDeals = await queryDeals({ country: 'DE', merchantId: advertiserId, limit: 1, sort: 'discount' }).catch(
      () => [],
    );
    const hit = probeDeals.find((d) => !d.merchantId || d.merchantId === advertiserId);
    fallbackShopName = hit?.shopName ?? null;
  }
  if (matched.length === 0 && !matchedShopName && !fallbackShopName) return {};
  const { active, revoked } = splitMerchantPromos(matched, Date.now());
  const shouldIndex = active.length > 0 || revoked.length > 0;

  const namedPromo = matched.find((p) => p.advertiserName);
  const merchantLabel =
    namedPromo?.advertiserName || matchedShopName || fallbackShopName || params.merchant.replace(/-/g, ' ');
  return {
    title: t('merchantMetaTitle', { merchant: merchantLabel }),
    description: t('merchantMetaDescription', { merchant: merchantLabel }),
    robots: shouldIndex ? { index: true, follow: true } : { index: false, follow: true },
    alternates: { canonical: `${siteUrl()}/de/gutscheine/${params.merchant}` },
  };
}

export default async function MerchantVoucherHubPage({ params }: Props) {
  setRequestLocale(params.locale);
  const [t, allPromos, shops] = await Promise.all([
    getTranslations({ locale: params.locale, namespace: 'vouchersHub' }),
    getAllActiveAndRevokedPromotions(),
    distinctShops('DE').catch(() => [] as string[]),
  ]);
  const base = siteUrl();
  const matched = matchMerchantPromos(allPromos, params.merchant);
  const matchedShopName = shops.find((s) => slugify(s) === params.merchant) ?? null;
  const namedPromo = matched.find((p) => p.advertiserName);
  const matchedAdvIds = [...new Set(matched.map((p) => p.advertiserId).filter(Boolean))];
  const advertiserIds =
    matchedAdvIds.length > 0
      ? matchedAdvIds
      : /^\d+$/.test(params.merchant)
        ? [params.merchant]
        : [];

  if (matched.length === 0 && !matchedShopName && advertiserIds.length === 0) {
    notFound();
  }

  let scopedDeals = [] as Awaited<ReturnType<typeof queryDeals>>;
  if (advertiserIds.length > 0) {
    const dealLists = await Promise.all(
      advertiserIds.slice(0, 4).map(async (aid) => {
        const list = await queryDeals({
          country: 'DE',
          merchantId: aid,
          limit: 24,
          sort: 'discount',
        }).catch(() => []);
        return list.filter((d) => d.merchantId === aid);
      }),
    );
    const seenDealIds = new Set<string>();
    for (const list of dealLists) {
      for (const d of list) {
        if (!seenDealIds.has(d.productId)) {
          seenDealIds.add(d.productId);
          scopedDeals.push(d);
        }
      }
    }
    scopedDeals = scopedDeals.slice(0, 24);
  } else {
    scopedDeals = await queryDeals({
      country: 'DE',
      shop: namedPromo?.advertiserName || matchedShopName || undefined,
      limit: 24,
      sort: 'discount',
    }).catch(() => []);
  }

  if (matched.length === 0 && scopedDeals.length === 0) {
    notFound();
  }

  const merchantName =
    namedPromo?.advertiserName || matchedShopName || scopedDeals[0]?.shopName || params.merchant.replace(/-/g, ' ');
  const { active: activePromos, revoked: revokedPromos } = splitMerchantPromos(matched, Date.now());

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
            let matchedDeal = null;
            let matchedOffer = null;
            for (const d of scopedDeals) {
              if (promo.advertiserId && d.merchantId && promo.advertiserId !== d.merchantId) continue;
              const candidateOffer = resolveVerifiedOffer({ deal: d, promotions: [promo], baseUrl: base });
              if (candidateOffer.bestVoucher) {
                matchedDeal = d;
                matchedOffer = candidateOffer;
                break;
              }
            }
            if (promo.code && matchedDeal && matchedOffer?.bestVoucher) {
              return (
                <VoucherBox
                  key={promo.promotionId}
                  code={promo.code}
                  title={promo.title}
                  effectivePrice={matchedOffer.effectivePrice}
                  savingsEur={matchedOffer.bestVoucher.savingsEur}
                  currency={matchedDeal.currency}
                  locale={params.locale}
                  goHref={matchedOffer.goUrl('voucher')}
                  shopName={merchantName}
                  endsAt={promo.endsAt}
                  terms={promo.terms}
                  analyticsItem={gaItemAttr(matchedDeal)}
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
            const fallbackDeal = !promo.code
              ? (scopedDeals.find(
                  (d) =>
                    !d.hidden &&
                    (!promo.advertiserId || !d.merchantId || promo.advertiserId === d.merchantId) &&
                    (promo.minSpend == null || d.salePrice >= promo.minSpend) &&
                    isPromotionApplicableToDeal(d, promo),
                ) ?? null)
              : null;
            const fallbackGoHref = fallbackDeal
              ? `${base}/go/${encodeURIComponent(fallbackDeal.slug ?? fallbackDeal.productId)}?c=voucher`
              : null;
            return (
              <div key={promo.promotionId} className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold text-zinc-900">{promo.title}</p>
                  {fallbackGoHref && <SponsoredBadge />}
                </div>
                {promo.code && (
                  <p className="mt-1">
                    {t('codeLabel')}{' '}
                    <code className="rounded bg-white px-2 py-0.5 font-mono font-bold">{promo.code}</code>
                  </p>
                )}
                {promo.terms && <p className="mt-1 text-xs text-zinc-600">{promo.terms}</p>}
                {fallbackDeal && fallbackGoHref && (
                  <div className="mt-3">
                    <a
                      href={fallbackGoHref}
                      target="_blank"
                      rel="noopener noreferrer nofollow sponsored"
                      data-analytics-event="cta_go_to_deal"
                      data-analytics-source="voucher"
                      data-analytics-list="voucher_hub"
                      data-analytics-item={gaItemAttr(fallbackDeal)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-amber-800"
                    >
                      {t('viewDeal')}
                    </a>
                  </div>
                )}
              </div>
            );
          })
        )}

        {revokedPromos.length > 0 && (
          <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-xs text-zinc-700">
            <p className="font-semibold text-zinc-900">{t('revokedHeading')}</p>
            <ul className="mt-2 list-disc pl-4 space-y-1">
              {revokedPromos.map((r) => (
                <li key={r.promotionId}>
                  <code className="font-mono font-semibold">{r.code || r.promotionId}</code> — {r.title} ({t('revokedTag')})
                </li>
              ))}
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
                ? matched.filter((p) => !p.advertiserId || p.advertiserId === d.merchantId)
                : matched;
              const offer = resolveVerifiedOffer({ deal: d, promotions: dealPromos, baseUrl: base });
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
                  <div className="mt-3 flex items-center gap-2">
                    <SponsoredBadge />
                    <a
                      href={offer.goUrl('voucher')}
                      target="_blank"
                      rel="noopener noreferrer nofollow sponsored"
                      data-analytics-event="cta_go_to_deal"
                      data-analytics-source="voucher_hub_product"
                      data-analytics-list="voucher_hub"
                      data-analytics-item={gaItemAttr(d)}
                      className="rounded-lg bg-accent-hover px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-deep"
                    >
                      {t('viewDeal')}
                    </a>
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
