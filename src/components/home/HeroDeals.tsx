import { getTranslations, getLocale } from 'next-intl/server';
import { Link } from '@/i18n/routing';
import { DealGrid } from '@/components/deals/DealGrid';
import { queryDeals } from '@/lib/db/deals.repo';
import { countryName } from '@/lib/geo/countries';
import { computeExpectedYieldScore, diversifyByMerchant, isJunkOffer } from '@/lib/utils/deal-yield';
import type { CountryCode, NormalizedDeal } from '@/lib/providers/types';

const HERO_COUNT = 12;
const HERO_POOL = 500;

/** Hero: top deals in the user's country, mixed across stores (server-rendered). */
export async function HeroDeals({ country, city }: { country: CountryCode; city: string | null }) {
  const t = await getTranslations('home');
  const locale = await getLocale();
  const [highTicketPool, discountPool] = await Promise.all([
    queryDeals({ country, city: city ?? undefined, limit: 250, minPrice: 40, sort: 'price-desc', excludeHomepageHidden: true }),
    queryDeals({ country, city: city ?? undefined, limit: Math.min(250, HERO_POOL), sort: 'discount', excludeHomepageHidden: true }),
  ]);
  const deduped = new Map<string, NormalizedDeal>();
  for (const d of [...highTicketPool, ...discountPool]) {
    if (!isJunkOffer(d) && !deduped.has(d.productId)) deduped.set(d.productId, d);
  }
  const ranked = [...deduped.values()].sort(
    (a, b) => computeExpectedYieldScore(b) - computeExpectedYieldScore(a) || b.discountPercent - a.discountPercent,
  );
  const deals = diversifyByMerchant(ranked, { maxPerMerchant: 2, topSlots: HERO_COUNT }).slice(0, HERO_COUNT);

  return (
    <section aria-labelledby="hero-heading">
      <div className="mb-6 flex items-baseline justify-between">
        <h1 id="hero-heading" className="text-2xl font-semibold tracking-tight">
          {t('topDeals', { country: countryName(country, locale) })}
        </h1>
      </div>
      {deals.length > 0 ? (
        <>
          <DealGrid deals={deals} listName="home_hero" />
          {/* The hero is a curated random sample — this is the bridge to the
              full, paginated, filterable catalogue (search with no query). */}
          <div className="mt-8 text-center">
            <Link
              href="/search"
              className="inline-flex h-11 items-center justify-center rounded-lg border border-accent px-8 text-sm font-medium text-accent transition-colors hover:bg-accent-soft"
            >
              {t('viewAllDeals')}
            </Link>
          </div>
        </>
      ) : (
        <p className="rounded-lg border border-dashed border-zinc-200 p-10 text-center text-zinc-500">
          {t('noDeals')}
        </p>
      )}
    </section>
  );
}
