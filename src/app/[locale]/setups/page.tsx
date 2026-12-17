import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { CURATED_SETUPS } from '@/lib/tools/setups';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 3600;

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'setupsHub' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/setups` },
  };
}

export default async function SetupsIndexPage({ params }: Props) {
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'setupsHub' });

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t('subtitle')}</p>
      </header>

      <div className="grid gap-5 sm:grid-cols-2">
        {CURATED_SETUPS.map((s) => (
          <Link
            key={s.slug}
            href={`/${params.locale}/setups/${s.slug}`}
            className="rounded-2xl border border-zinc-200 bg-white p-6 transition hover:border-accent"
          >
            <span className="text-xs font-medium text-zinc-500">{t(`items.${s.slug}.audience`)}</span>
            <h2 className="mt-1 text-lg font-bold text-zinc-900">{t(`items.${s.slug}.title`)}</h2>
            <p className="mt-2 text-sm text-zinc-600">{t(`items.${s.slug}.subtitle`)}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}
