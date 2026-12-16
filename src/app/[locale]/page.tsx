import { Suspense } from 'react';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { setRequestLocale } from 'next-intl/server';
import { HeroBanner } from '@/components/home/HeroBanner';
import { HeroDeals } from '@/components/home/HeroDeals';
import { DealGridSkeleton } from '@/components/deals/DealGridSkeleton';
import { parseLocationCookie, LOCATION_COOKIE } from '@/lib/geo/resolve';
import { resolveActiveCountry } from '@/lib/geo/countries';
import { localizedAlternates } from '@/lib/seo/alternates';

export const dynamic = 'force-dynamic'; // location cookie → per-request render

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  return {
    alternates: localizedAlternates(locale, ''),
  };
}

export default async function HomePage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);

  const cookieStore = await cookies();
  const loc = parseLocationCookie(cookieStore.get(LOCATION_COOKIE)?.value);

  return (
    <>
      <HeroBanner />
      <Suspense fallback={<DealGridSkeleton count={12} />}>
        <HeroDeals country={resolveActiveCountry(loc?.country)} city={loc?.city ?? null} />
      </Suspense>
    </>
  );
}
