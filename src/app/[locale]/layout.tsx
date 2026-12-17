import type { Metadata } from 'next';
import { Inter } from 'next/font/google';
import { notFound } from 'next/navigation';
import { NextIntlClientProvider } from 'next-intl';
import { getMessages, getTranslations, setRequestLocale } from 'next-intl/server';
import { routing, type Locale } from '@/i18n/routing';
import { Header } from '@/components/layout/Header';
import { CategoryMenu } from '@/components/layout/CategoryMenu';
import { travelDealEnabled } from '@/lib/features';
import { Footer } from '@/components/layout/Footer';
import { LocationProvider } from '@/components/layout/LocationContext';
import { CookieConsentProvider } from '@/components/consent/CookieConsent';
import { Analytics } from '@/components/analytics/Analytics';
import { GeoConsentPrompt } from '@/components/gdpr/GeoConsentPrompt';
import { initProviders } from '@/lib/providers/registry';
import { siteUrl } from '@/lib/utils/site-url';
import '../globals.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  if (!routing.locales.includes(locale as Locale)) notFound();
  const t = await getTranslations({ locale, namespace: 'site' });
  return {
    metadataBase: new URL(siteUrl()),
    title: { default: t('title'), template: t('titleTemplate') },
    description: t('description'),
    openGraph: {
      siteName: 'DealRadar',
      type: 'website',
      // Square brand mark (828×828) — accepted by OG consumers and AI answer
      // engines; PDPs override with product imagery where available.
      images: [{ url: '/dealradar-logo.png', width: 828, height: 828, alt: t('logoAlt') }],
    },
    twitter: {
      card: 'summary',
      images: ['/dealradar-logo.png'],
    },
  };
}

const PLACEHOLDER_COMPANY = 'DealRadar Europe Ltd.';
const PLACEHOLDER_VAT = 'BE 0123.456.789';

// Brand-entity signal for search/answer engines (GEO/AEO): one Organization
// node with description, domain expertise, and contact point on every page.
function buildOrgJsonLd(): string {
  const base = siteUrl();
  const company = process.env.IMPRINT_COMPANY_NAME?.trim();
  const vat = process.env.IMPRINT_VAT_ID?.trim();
  const isPlaceholder = company === PLACEHOLDER_COMPANY || vat === PLACEHOLDER_VAT;
  const email = !isPlaceholder ? process.env.IMPRINT_EMAIL?.trim() : undefined;
  const addressLines = !isPlaceholder
    ? (process.env.IMPRINT_ADDRESS_LINES?.trim() || '')
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const address = addressLines.join(', ');
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'DealRadar',
    url: base,
    logo: `${base}/dealradar-logo.png`,
    description:
      'Verified DACH hardware deal index, 90-day observed price history tracker, and authorized merchant voucher portal.',
    knowsAbout: [
      'DACH price comparison',
      '90-day observed price history',
      'verified German voucher codes',
      'LiFePO4 solar storage EUR/kWh comparison',
    ],
    contactPoint: {
      '@type': 'ContactPoint',
      contactType: 'customer support',
      url: `${base}/de/imprint`,
      ...(email ? { email } : {}),
    },
    ...(address ? { address: { '@type': 'PostalAddress', streetAddress: address } } : {}),
  }).replace(/</g, '\\u003c');
}

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  if (!routing.locales.includes(locale as Locale)) notFound();
  setRequestLocale(locale);

  // Log mock-provider warnings once per server process, visibly at startup.
  await initProviders();

  const messages = await getMessages();
  const orgJsonLd = buildOrgJsonLd();

  return (
    <html lang={locale} className={inter.variable}>
      <body className="font-sans">
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: orgJsonLd }} />
        <NextIntlClientProvider messages={messages}>
          <LocationProvider>
            <Header />
            <main className="mx-auto min-h-[60vh] max-w-7xl px-4 py-8">
              {/* Flag read on the server so TRAVELDEAL_ENABLED stays a runtime
                  switch — see lib/features.ts for why it is not NEXT_PUBLIC_. */}
              <CategoryMenu showTravelDeal={travelDealEnabled()} />
              {children}
            </main>
            <Footer />
            <GeoConsentPrompt />
            <CookieConsentProvider />
            <Analytics />
          </LocationProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
