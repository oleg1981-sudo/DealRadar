import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { localizedAlternates } from '@/lib/seo/alternates';

export async function generateMetadata({ params: { locale } }: { params: { locale: string } }): Promise<Metadata> {
  const t = await getTranslations({ locale, namespace: 'privacy' });
  return {
    title: t('title'),
    alternates: localizedAlternates(locale, '/privacy'),
  };
}

export default async function PrivacyPage({ params: { locale } }: Readonly<{ params: { locale: string } }>) {
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'privacy' });
  const sections = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'] as const;
  return (
    <div className="mx-auto max-w-3xl px-4 py-12 text-zinc-800">
      <h1 className="mb-6 text-3xl font-bold">{t('title')}</h1>
      <div className="space-y-6 text-sm leading-relaxed">
        <p>{t('intro')}</p>
        {sections.map((s) => (
          <section key={s}>
            <h2 className="mb-2 text-xl font-semibold">{t(`${s}Title`)}</h2>
            <p>{t(`${s}Body`)}</p>
          </section>
        ))}
      </div>
    </div>
  );
}
