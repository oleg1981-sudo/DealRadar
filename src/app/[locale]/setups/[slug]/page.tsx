import { cache } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_noStore as noStore } from 'next/cache';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { CURATED_SETUPS, resolveSetupItems, type CuratedSetup } from '@/lib/tools/setups';
import { supabaseConfigured } from '@/lib/db/supabase';
import { formatPrice } from '@/lib/utils/format';
import { siteUrl } from '@/lib/utils/site-url';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import { gaItemAttr } from '@/lib/analytics/items';

export const dynamic = 'force-dynamic';

const getSetupItems = cache((setup: CuratedSetup, base: string) => resolveSetupItems(setup, base));

interface Props {
  params: { locale: string; slug: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  noStore();
  headers();
  const setup = CURATED_SETUPS.find((s) => s.slug === params.slug);
  if (!setup) return {};
  const base = siteUrl();
  const [t, items] = await Promise.all([
    getTranslations({ locale: params.locale, namespace: 'setupsHub' }),
    getSetupItems(setup, base),
  ]);
  if (supabaseConfigured() && items.some((i) => i.hadError)) {
    throw new Error(`[setups] slot resolution failed in generateMetadata for ${setup.slug}`);
  }
  const hasAnyActiveDeal = items.some((i) => Boolean(i.deal));
  const title = t(`items.${setup.slug}.title`);
  const summary = t(`items.${setup.slug}.summary`);
  return {
    title: t('detailMetaTitle', { title }),
    description: summary,
    ...(hasAnyActiveDeal ? {} : { robots: { index: false, follow: true } }),
    alternates: { canonical: `${base}/de/setups/${setup.slug}` },
  };
}

export default async function SetupDetailPage({ params }: Props) {
  noStore();
  headers();
  setRequestLocale(params.locale);
  const setup = CURATED_SETUPS.find((s) => s.slug === params.slug);
  if (!setup) notFound();

  const t = await getTranslations({ locale: params.locale, namespace: 'setupsHub' });
  const base = siteUrl();
  const items = await getSetupItems(setup, base);
  if (supabaseConfigured() && items.some((i) => i.hadError)) {
    throw new Error(`[setups] slot resolution failed for ${setup.slug}`);
  }
  const iframeSnippet = `<iframe src="${base}/api/widget/${setup.slug}" width="100%" height="240" loading="lazy" style="border:0;border-radius:12px"></iframe>`;
  const localizedTitle = t(`items.${setup.slug}.title`);

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <nav className="mb-4 text-xs text-zinc-500">
        <Link href={`/${params.locale}/setups`} className="hover:underline">
          {t('breadcrumbAll')}
        </Link>{' '}
        › <span>{localizedTitle}</span>
      </nav>

      <header className="mb-8">
        <span className="text-xs font-semibold uppercase tracking-wider text-accent-hover">
          {t(`items.${setup.slug}.audience`)}
        </span>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{localizedTitle}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t(`items.${setup.slug}.summary`)}</p>
      </header>

      <div className="space-y-4">
        {items.map((item, idx) => (
          <div key={item.role} className="rounded-2xl border border-zinc-200 bg-white p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              {t(`items.${setup.slug}.slot${idx}`)}
            </p>
            {item.deal ? (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <Link
                    href={`/${params.locale}/deal/${item.deal.slug ?? item.deal.productId}`}
                    className="text-base font-bold text-zinc-900 hover:text-accent hover:underline"
                  >
                    {item.deal.productName}
                  </Link>
                  <p className="mt-1 text-xs text-zinc-500">
                    {item.deal.shopName}
                    {item.voucherCode ? ` · ${t('voucherLabel', { code: item.voucherCode })}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <SponsoredBadge />
                  <span className="text-lg font-bold text-zinc-900">
                    {formatPrice(item.effectivePrice ?? item.deal.salePrice, item.deal.currency, params.locale)}
                  </span>
                  {item.goUrl && (
                    <a
                      href={item.goUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow sponsored"
                      data-analytics-event="cta_go_to_deal"
                      data-analytics-source="setup"
                      data-analytics-list="setups"
                      data-analytics-item={gaItemAttr(item.deal)}
                      className="rounded-lg bg-accent-hover px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-deep"
                    >
                      {t('viewDeal')}
                    </a>
                  )}
                </div>
              </div>
            ) : (
              <p className="mt-2 text-sm text-zinc-500">{t('noActiveDeal')}</p>
            )}
          </div>
        ))}
      </div>

      <section className="mt-10 rounded-2xl border border-zinc-200 bg-zinc-50 p-6">
        <h2 className="text-base font-bold text-zinc-900">{t('widgetHeading')}</h2>
        <p className="mt-1 text-xs text-zinc-600">
          {t.rich('widgetDescription', {
            slug: setup.slug,
            code: (chunks) => <code>{chunks}</code>,
          })}
        </p>
        <pre className="mt-3 overflow-x-auto rounded-lg border border-zinc-200 bg-white p-3 text-xs text-zinc-800">
          {iframeSnippet}
        </pre>
      </section>
    </div>
  );
}
