import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getAllActiveAndRevokedPromotions, type MerchantPromotion } from '@/lib/db/promotions.repo';
import { queryDeals } from '@/lib/db/deals.repo';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { VoucherBox } from '@/components/deals/VoucherBox';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { slugify } from '@/lib/utils/slug';
import { formatPrice } from '@/lib/utils/format';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 1800;

interface Props {
  params: { locale: string; merchant: string };
}

function matchMerchantPromos(promos: MerchantPromotion[], merchantSlug: string) {
  return promos.filter((p) => {
    const candidate = slugify(p.advertiserName || p.advertiserId);
    return candidate === merchantSlug || slugify(p.advertiserId) === merchantSlug;
  });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  const allPromos = await getAllActiveAndRevokedPromotions();
  const matched = matchMerchantPromos(allPromos, params.merchant);
  const nowMs = Date.now();
  const active = matched.filter((p) => p.status === 'active' && (!p.endsAt || Date.parse(p.endsAt) > nowMs));
  const revoked = matched.filter((p) => p.status === 'revoked');
  const shouldIndex = active.length > 0 || revoked.length > 0;

  const merchantLabel = matched[0]?.advertiserName || params.merchant.replace(/-/g, ' ');
  return {
    title: t('merchantMetaTitle', { merchant: merchantLabel }),
    description: t('merchantMetaDescription', { merchant: merchantLabel }),
    robots: shouldIndex ? { index: true, follow: true } : { index: false, follow: true },
    alternates: { canonical: `${siteUrl()}/de/gutscheine/${params.merchant}` },
  };
}

export default async function MerchantVoucherHubPage({ params }: Props) {
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  const base = siteUrl();
  const allPromos = await getAllActiveAndRevokedPromotions();
  const matched = matchMerchantPromos(allPromos, params.merchant);
  const merchantName = matched[0]?.advertiserName || params.merchant.replace(/-/g, ' ');
  const advertiserId = matched[0]?.advertiserId;

  const nowMs = Date.now();
  const activePromos = matched.filter((p) => p.status === 'active' && (!p.endsAt || Date.parse(p.endsAt) > nowMs));
  const revokedPromos = matched.filter((p) => p.status === 'revoked');

  const deals = await queryDeals({
    country: 'DE',
    shop: matched[0]?.advertiserName || undefined,
    q: matched[0]?.advertiserName ? undefined : params.merchant.split('-')[0],
    limit: 16,
    minPrice: 20,
    sort: 'discount',
  }).catch(() => []);

  const scopedDeals = advertiserId
    ? deals.filter((d) => !d.merchantId || d.merchantId === advertiserId)
    : deals;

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
            const targetDeal = scopedDeals[0];
            const offer = targetDeal ? resolveVerifiedOffer({ deal: targetDeal, promotions: [promo], baseUrl: base }) : null;
            if (promo.code && offer?.bestVoucher) {
              return (
                <VoucherBox
                  key={promo.promotionId}
                  code={promo.code}
                  title={promo.title}
                  effectivePrice={offer.effectivePrice}
                  savingsEur={offer.bestVoucher.savingsEur}
                  currency="EUR"
                  locale={params.locale}
                  goHref={offer.goUrl('voucher')}
                  shopName={merchantName}
                  endsAt={promo.endsAt}
                  terms={promo.terms}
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
            return (
              <div key={promo.promotionId} className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-sm">
                <p className="font-semibold text-zinc-900">{promo.title}</p>
                {promo.code && (
                  <p className="mt-1">
                    {t('codeLabel')}{' '}
                    <code className="rounded bg-white px-2 py-0.5 font-mono font-bold">{promo.code}</code>
                  </p>
                )}
                {promo.terms && <p className="mt-1 text-xs text-zinc-600">{promo.terms}</p>}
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
              const offer = resolveVerifiedOffer({ deal: d, promotions: matched, baseUrl: base });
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
