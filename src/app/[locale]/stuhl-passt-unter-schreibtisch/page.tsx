import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import { queryDeals } from '@/lib/db/deals.repo';
import { getPromotionsForMerchant } from '@/lib/db/promotions.repo';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { ChairFitCalculator, type LiveChairOffer } from '@/components/tools/ChairFitCalculator';
import { localizedAlternates } from '@/lib/seo/alternates';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 3600;

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return {
    title: 'Passt der Stuhl unter meinen Schreibtisch? Rechner & Preise | DealRadar',
    description:
      'Interaktiver Größen- und Armlehnen-Rechner für ergonomische Bürostühle (AutoFull, COLAMY) gegen deine exakte Schreibtisch-Unterkante.',
    alternates: localizedAlternates(params.locale, '/stuhl-passt-unter-schreibtisch'),
  };
}

export default async function ChairFitPage({ params }: Props) {
  setRequestLocale(params.locale);
  const base = siteUrl();

  const [autofull, colamy, ergo] = await Promise.all([
    queryDeals({ country: 'DE', q: 'AutoFull', limit: 25, minPrice: 80 }).catch(() => []),
    queryDeals({ country: 'DE', q: 'COLAMY', limit: 25, minPrice: 80 }).catch(() => []),
    queryDeals({ country: 'DE', q: 'Bürostuhl', limit: 20, minPrice: 80 }).catch(() => []),
  ]);

  const uniqueDeals = [...new Map([...autofull, ...colamy, ...ergo].map((d) => [d.productId, d])).values()];
  const merchantIds = [...new Set(uniqueDeals.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoPairs = await Promise.all(
    merchantIds.map(async (mid) => [mid, await getPromotionsForMerchant(mid).catch(() => [])] as const),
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
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">Ergonomie-Check · Maße & Live-Preise</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">
          Passt der Stuhl unter meinen Schreibtisch?
        </h1>
        <p className="mt-2 text-sm text-zinc-600">
          Gib deine gemessene Tisch-Unterkante, Körpergröße und Schreibtisch-Tiefe an — wir prüfen sofort Armlehnen-Freiraum und Sitzhöhe gegen geprüfte Shop-Angebote.
        </p>
      </header>

      <ChairFitCalculator locale={params.locale} liveOffers={liveOffers} />
    </div>
  );
}
