import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getOperatorInfo } from '@/lib/legal/operator';
import { localizedAlternates } from '@/lib/seo/alternates';

// The GDPR Art. 13 controller block reads the operator identity at request time, so this page must
// never be baked into a build-time static artifact that predates the operator configuration.
export const dynamic = 'force-dynamic';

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
  const tImprint = await getTranslations({ locale, namespace: 'imprint' });
  const operator = getOperatorInfo();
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
            {s === 's1' && (
              <div className="mt-3 rounded-lg border border-zinc-200 bg-zinc-50 p-4" data-testid="privacy-controller">
                {operator ? (
                  <>
                    <p className="font-semibold">
                      {operator.name}
                      {operator.legalForm ? ` (${operator.legalForm})` : ''}
                    </p>
                    {operator.address.map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                    <p className="mt-2">
                      <strong>{tImprint('contactLabel')}:</strong> {operator.email}
                    </p>
                  </>
                ) : (
                  <p className="text-zinc-600">{tImprint('pendingNotice')}</p>
                )}
              </div>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
