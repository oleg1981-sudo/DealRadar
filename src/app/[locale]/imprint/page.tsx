import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getOperatorInfo } from '@/lib/legal/operator';
import { localizedAlternates } from '@/lib/seo/alternates';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params: { locale } }: { params: { locale: string } }): Promise<Metadata> {
  const t = await getTranslations({ locale, namespace: 'imprint' });
  if (!getOperatorInfo()) {
    return { title: t('title'), robots: { index: false, follow: false } };
  }
  return {
    title: t('title'),
    alternates: localizedAlternates(locale, '/imprint'),
  };
}

export default async function ImprintPage({ params: { locale } }: Readonly<{ params: { locale: string } }>) {
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'imprint' });
  const org = getOperatorInfo();

  return (
    <div className="mx-auto max-w-3xl px-4 py-12 text-zinc-800">
      <h1 className="mb-6 text-3xl font-bold">{t('title')}</h1>
      {org ? (
        <div className="space-y-4 text-sm leading-relaxed">
          <p>
            <strong>
              {org.name}
              {org.legalForm ? ` (${org.legalForm})` : ''}
            </strong>
          </p>
          <p>{t('infoLine')}</p>
          <p>
            {org.address.map((line) => (
              <span key={line}>
                {line}
                <br />
              </span>
            ))}
          </p>
          <p>
            <strong>{t('representedByLabel')}:</strong> {org.representative}
          </p>
          <p>
            <strong>{t('contactLabel')}:</strong> {org.email}
          </p>
          {org.phoneOrContact && (
            <p>
              <strong>{t('phoneLabel')}:</strong> {org.phoneOrContact}
            </p>
          )}
          {org.register && (
            <p>
              <strong>{t('registerLabel')}:</strong> {org.register}
            </p>
          )}
          {org.vat && (
            <p>
              <strong>{t('vatLabel')}:</strong> {org.vat}
            </p>
          )}
          {org.mstvResponsible && (
            <p>
              <strong>{t('mstvLabel')}:</strong> {org.mstvResponsible}
            </p>
          )}
        </div>
      ) : (
        <p className="rounded-lg border border-zinc-200 bg-zinc-50 p-4 text-sm text-zinc-600">
          {t('pendingNotice')}
        </p>
      )}
      <hr className="my-6 border-zinc-200" />
      <h2 className="mb-2 text-lg font-semibold">{t('disputeTitle')}</h2>
      <p className="text-sm leading-relaxed">{t('disputeBody')}</p>
    </div>
  );
}
