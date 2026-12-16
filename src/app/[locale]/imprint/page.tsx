import type { Metadata } from 'next';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { localizedAlternates } from '@/lib/seo/alternates';

export const dynamic = 'force-dynamic';

const PLACEHOLDER_COMPANY = 'DealRadar Europe Ltd.';
const PLACEHOLDER_VAT = 'BE 0123.456.789';
let warnedUnconfigured = false;

interface ImprintInfo {
  name: string;
  legalForm: string | null;
  address: string[];
  representative: string;
  email: string;
  phoneOrContact: string | null;
  register: string | null;
  vat: string | null;
  mstvResponsible: string | null;
}

/**
 * Fail closed when operator details are absent or placeholder: never publish
 * fabricated Brussels/VAT identifiers in production.
 */
function getOperatorInfo(): ImprintInfo | null {
  const name = process.env.IMPRINT_COMPANY_NAME?.trim() || '';
  const address = (process.env.IMPRINT_ADDRESS_LINES?.trim() || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  const representative = process.env.IMPRINT_REPRESENTATIVE?.trim() || '';
  const email = process.env.IMPRINT_EMAIL?.trim() || '';
  const vat = process.env.IMPRINT_VAT_ID?.trim() || null;

  const incomplete =
    !name ||
    name === PLACEHOLDER_COMPANY ||
    address.length === 0 ||
    !representative ||
    !email ||
    vat === PLACEHOLDER_VAT;

  if (incomplete) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn('[imprint] IMPRINT_* env vars incomplete or placeholder — serving noindex notice');
    }
    return null;
  }

  return {
    name,
    legalForm: process.env.IMPRINT_LEGAL_FORM?.trim() || null,
    address,
    representative,
    email,
    phoneOrContact: process.env.IMPRINT_PHONE_OR_CONTACT?.trim() || null,
    register: process.env.IMPRINT_REGISTER?.trim() || null,
    vat,
    mstvResponsible: process.env.IMPRINT_MSTV_RESPONSIBLE?.trim() || null,
  };
}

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
