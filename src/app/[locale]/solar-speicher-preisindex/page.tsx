import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_noStore as noStore } from 'next/cache';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { queryDeals } from '@/lib/db/deals.repo';
import { getPromotionsForMerchantResult, type MerchantPromotion } from '@/lib/db/promotions.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { buildSolarIndexRows } from '@/lib/tools/solar-index';
import { formatPrice } from '@/lib/utils/format';
import { siteUrl } from '@/lib/utils/site-url';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';

export const dynamic = 'force-dynamic';

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'solarIndex' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/solar-speicher-preisindex` },
  };
}

export default async function SolarIndexPage({ params }: Props) {
  noStore();
  headers();
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'solarIndex' });
  const base = siteUrl();

  const loadPool = (opts: Parameters<typeof queryDeals>[0]) =>
    supabaseConfigured() ? queryDeals(opts) : queryDeals(opts).catch(() => []);

  const [lifepoPool, renogyPool, solarPool, balkonPool] = await Promise.all([
    loadPool({ country: 'DE', q: 'LiFePO4', limit: 60, includeLowTicket: true }),
    loadPool({ country: 'DE', brand: 'Renogy', limit: 60, includeLowTicket: true }),
    loadPool({ country: 'DE', q: 'Solar Speicher', limit: 40, includeLowTicket: true }),
    loadPool({ country: 'DE', q: 'Balkonspeicher', limit: 40, includeLowTicket: true }),
  ]);

  const byId = new Map<string, (typeof lifepoPool)[number]>();
  for (const d of [...lifepoPool, ...renogyPool, ...solarPool, ...balkonPool]) {
    if (!byId.has(d.productId)) byId.set(d.productId, d);
  }
  const combined = [...byId.values()];
  const merchantIds = [...new Set(combined.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoEntries = await Promise.all(
    merchantIds.map(async (mid) => {
      const res = await getPromotionsForMerchantResult(mid);
      if (supabaseConfigured() && !res.ok) {
        throw new Error(`[solar-index] promotions read failed for advertiser ${mid}`);
      }
      return [mid, res.promotions] as const;
    }),
  );
  const promoMap = new Map<string, MerchantPromotion[]>(promoEntries.map(([k, v]) => [k, [...v]]));
  const rows = buildSolarIndexRows(combined, promoMap, base);

  const jsonLd = {
    '@context': 'https://schema.org/',
    '@type': 'ItemList',
    name: t('title'),
    numberOfItems: rows.length,
    itemListElement: rows.slice(0, 20).map((row, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: `${row.deal.productName} (${row.eurPerKwh.toFixed(2)} EUR/kWh)`,
      url: `${base}/${params.locale}/deal/${row.deal.slug ?? row.deal.productId}`,
    })),
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-10">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 max-w-3xl text-sm text-zinc-600">{t('subtitle')}</p>
        <div className="mt-4 flex flex-wrap items-center gap-3 text-xs">
          <SponsoredBadge />
          <Link href={`/${params.locale}/gutscheine/renogy-de`} className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            {t('renogyVouchersLink')}
          </Link>
          <Link href={`/${params.locale}/setups/renogy-camper-lifepo4`} className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            {t('camperSetupLink')}
          </Link>
        </div>
      </header>

      {rows.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-8 text-center text-sm text-zinc-600">
          {t.rich('emptyState', {
            link: (chunks) => (
              <Link href={`/${params.locale}/gutscheine`} className="font-semibold text-accent underline">
                {chunks}
              </Link>
            ),
          })}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-zinc-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-200 bg-zinc-50 text-xs uppercase text-zinc-500">
              <tr>
                <th className="px-4 py-3">{t('colModel')}</th>
                <th className="px-4 py-3">{t('colCapacity')}</th>
                <th className="px-4 py-3">{t('colEffectivePrice')}</th>
                <th className="px-4 py-3">{t('colEurPerKwh')}</th>
                <th className="px-4 py-3">{t('colShop')}</th>
                <th className="px-4 py-3 text-right">{t('colAction')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {rows.map((r) => (
                <tr key={r.deal.productId} className="hover:bg-zinc-50/70">
                  <td className="px-4 py-3">
                    <Link
                      href={`/${params.locale}/deal/${r.deal.slug ?? r.deal.productId}`}
                      className="font-medium text-zinc-900 hover:text-accent hover:underline"
                    >
                      {r.deal.productName}
                    </Link>
                    {r.voucherCode && (
                      <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-900">
                        {t('codePrefix', { code: r.voucherCode })}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-zinc-600">
                    {r.capacityKwh.toFixed(2)} kWh ({r.capacityWh} Wh)
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap font-semibold text-zinc-900">
                    {formatPrice(r.effectivePrice, r.deal.currency, params.locale)}
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap font-bold text-emerald-700">
                    {r.eurPerKwh.toFixed(2)} €/kWh
                  </td>
                  <td className="px-4 py-3 whitespace-nowrap text-zinc-600">{r.deal.shopName}</td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <a
                      href={r.goUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow sponsored"
                      className="inline-flex rounded-lg bg-accent-hover px-3 py-1.5 text-xs font-semibold text-white hover:bg-accent-deep"
                    >
                      {t('viewDeal')}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
