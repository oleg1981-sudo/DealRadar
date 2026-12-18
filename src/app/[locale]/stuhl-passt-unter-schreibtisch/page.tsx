import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_noStore as noStore } from 'next/cache';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { queryDeals } from '@/lib/db/deals.repo';
import { getPromotionsForMerchantResult } from '@/lib/db/promotions.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { ChairFitCalculator, type LiveChairOffer } from '@/components/tools/ChairFitCalculator';
import { siteUrl } from '@/lib/utils/site-url';

export const dynamic = 'force-dynamic';

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'chairFit' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/stuhl-passt-unter-schreibtisch` },
  };
}

export default async function ChairFitPage({ params }: Props) {
  noStore();
  headers();
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'chairFit' });
  const base = siteUrl();

  const loadPool = (opts: Parameters<typeof queryDeals>[0]) =>
    supabaseConfigured() ? queryDeals(opts) : queryDeals(opts).catch(() => []);

  const [autofull, colamy, ergo] = await Promise.all([
    loadPool({ country: 'DE', q: 'AutoFull', limit: 25, minPrice: 80 }),
    loadPool({ country: 'DE', q: 'COLAMY', limit: 25, minPrice: 80 }),
    loadPool({ country: 'DE', q: 'Bürostuhl', limit: 20, minPrice: 80 }),
  ]);

  const uniqueDeals = [...new Map([...autofull, ...colamy, ...ergo].map((d) => [d.productId, d])).values()];
  const merchantIds = [...new Set(uniqueDeals.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoPairs = await Promise.all(
    merchantIds.map(async (mid) => {
      const res = await getPromotionsForMerchantResult(mid);
      if (supabaseConfigured() && !res.ok) {
        throw new Error(`[chair-fit] promotions read failed for advertiser ${mid}`);
      }
      return [mid, res.promotions] as const;
    }),
  );
  const promoMap = new Map(promoPairs);

  const liveOffers: LiveChairOffer[] = uniqueDeals.map((deal) => {
    const offer = resolveVerifiedOffer({
      deal,
      promotions: deal.merchantId ? promoMap.get(deal.merchantId) ?? [] : [],
      baseUrl: base,
    });
    return {
      searchKey: deal.productName,
      slug: deal.slug ?? deal.productId,
      title: deal.productName,
      effectivePrice: offer.effectivePrice,
      currency: deal.currency,
      voucherCode: offer.bestVoucher?.code ?? null,
    };
  });

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t('subtitle')}</p>
      </header>

      <ChairFitCalculator locale={params.locale} liveOffers={liveOffers} />
    </div>
  );
}
