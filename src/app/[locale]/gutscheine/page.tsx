import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { loadFreshHubPromotions } from '@/lib/offers/voucher-hub-cache';
import { buildVoucherHubDirectory } from '@/lib/offers/voucher-hub-directory';
import { siteUrl } from '@/lib/utils/site-url';

export const dynamic = 'force-dynamic';

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/gutscheine` },
  };
}

export default async function VouchersDirectoryPage({ params }: Props) {
  headers();
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  const nowMs = Date.now();
  const promos = await loadFreshHubPromotions(nowMs);
  const merchants = buildVoucherHubDirectory(promos, nowMs, (id) => t('merchantFallback', { id }));

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t('subtitle')}</p>
      </header>

      {merchants.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-8 text-center text-sm text-zinc-600">
          {t.rich('emptyState', {
            link: (chunks) => (
              <Link href={`/${params.locale}/setups`} className="font-semibold text-accent underline">
                {chunks}
              </Link>
            ),
          })}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {merchants.map((m) => (
            <Link
              key={m.slug}
              href={`/${params.locale}/gutscheine/${m.slug}`}
              className="rounded-2xl border border-zinc-200 bg-white p-5 transition hover:border-accent"
            >
              <div className="flex items-start justify-between gap-2">
                <h2 className="min-w-0 text-lg font-bold text-zinc-900">{m.name}</h2>
                <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                  {t('activeCount', { count: m.activeCount })}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-sm text-zinc-600">{m.bestTitle}</p>
              {m.revokedCount > 0 && (
                <p className="mt-2 text-xs text-zinc-500">{t('revokedCount', { count: m.revokedCount })}</p>
              )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
