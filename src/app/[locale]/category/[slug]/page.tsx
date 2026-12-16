import { cache } from 'react';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { DealGrid } from '@/components/deals/DealGrid';
import { FilterBar } from '@/components/search/FilterBar';
import { Pagination } from '@/components/search/Pagination';
import { HealthDisclaimer } from '@/components/legal/HealthDisclaimer';
import { queryDealsPaged, distinctBrands, distinctShops, type DealFilters } from '@/lib/db/deals.repo';
import { randomSeed } from '@/lib/utils/rng';
import { parseLocationCookie, LOCATION_COOKIE } from '@/lib/geo/resolve';
import { resolveActiveCountry } from '@/lib/geo/countries';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode } from '@/lib/providers/types';
import { localizedAlternates } from '@/lib/seo/alternates';
import { siteUrl } from '@/lib/utils/site-url';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 48;

const getDefaultCategoryPage = cache(
  (country: CountryCode, city: string, category: CategorySlug, page: number) =>
    queryDealsPaged({
      country,
      city: city || undefined,
      category,
      sort: 'discount',
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    }),
);

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const FACET_PARAMS = ['brand', 'shop', 'minDiscount', 'minPrice', 'maxPrice', 'sort', 'seed'] as const;

export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<SP>;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  if (!CATEGORY_SLUGS.includes(slug as CategorySlug)) notFound();
  const category = slug as CategorySlug;
  const sp = await searchParams;
  const t = await getTranslations({ locale, namespace: 'categories' });
  const label = t(category);

  const hasFacets = FACET_PARAMS.some((k) => Boolean(one(sp[k])));
  const requestedPage = Math.max(1, Math.floor(toNum(one(sp.page)) ?? 1));
  const base = siteUrl();

  if (hasFacets) {
    return {
      title: label,
      description: t('categoryDescription', { category: label }),
      robots: { index: false, follow: true },
      alternates: { canonical: `${base}/${locale}/category/${category}` },
    };
  }

  let page = requestedPage;
  let outOfRange = false;
  if (requestedPage > 1) {
    const cookieStore = await cookies();
    const loc = parseLocationCookie(cookieStore.get(LOCATION_COOKIE)?.value);
    const country = resolveActiveCountry(loc?.country);
    const { total } = await getDefaultCategoryPage(country, loc?.city ?? '', category, requestedPage);
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (requestedPage > totalPages) {
      page = totalPages;
      outOfRange = true;
    }
  }

  // Google Search Central pagination guidance: paginated pages remain indexable
  // with self-referencing canonicals so crawlers discover deeper products.
  const pageQuery = page > 1 ? `?page=${page}` : '';
  const pageSuffix = page > 1 ? ` — ${page}` : '';

  return {
    title: `${label}${pageSuffix}`,
    description: `${t('categoryDescription', { category: label })}${pageSuffix}`,
    ...(outOfRange ? { robots: { index: false, follow: true } } : {}),
    alternates: localizedAlternates(locale, `/category/${category}`, pageQuery),
  };
}

export default async function CategoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; slug: string }>;
  searchParams: Promise<SP>;
}) {
  const { locale, slug } = await params;
  setRequestLocale(locale);
  if (!CATEGORY_SLUGS.includes(slug as CategorySlug)) notFound();
  const category = slug as CategorySlug;
  const sp = await searchParams;

  const t = await getTranslations('categories');
  const tSearch = await getTranslations('search');
  const tDeal = await getTranslations('deal');
  const cookieStore = await cookies();
  const loc = parseLocationCookie(cookieStore.get(LOCATION_COOKIE)?.value);
  const country = resolveActiveCountry(loc?.country);

  const requestedPage = Math.max(1, Math.floor(toNum(one(sp.page)) ?? 1));
  const sort = (one(sp.sort) as DealFilters['sort']) ?? 'discount';
  // sort:'random': pin a seed so pagination continues ONE shuffle; a fresh
  // visit (no seed in the URL) rolls a new one — different deals every entry.
  const seed = sort === 'random' ? Math.floor(toNum(one(sp.seed)) ?? randomSeed()) : undefined;

  // Category is fixed by the route; brand/shop/price/discount/sort/page come
  // from the URL so the FilterBar and Pagination drive the results consistently.
  const filters: DealFilters = {
    country,
    city: loc?.city ?? undefined,
    category,
    brand: one(sp.brand) || undefined,
    shop: one(sp.shop) || undefined,
    minDiscountPercent: toNum(one(sp.minDiscount)),
    minPrice: toNum(one(sp.minPrice)),
    maxPrice: toNum(one(sp.maxPrice)),
    sort,
    seed,
    limit: PAGE_SIZE,
    offset: (requestedPage - 1) * PAGE_SIZE,
  };

  const hasFacets = FACET_PARAMS.some((k) => Boolean(one(sp[k])));
  const dealsPromise = hasFacets
    ? queryDealsPaged(filters)
    : getDefaultCategoryPage(country, loc?.city ?? '', category, requestedPage);

  const [{ deals, total }, brands, shops] = await Promise.all([
    dealsPromise,
    distinctBrands(country, category),
    distinctShops(country, category),
  ]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages); // repo clamps the data the same way

  // Query params each pagination link must preserve (including store filter).
  const linkParams: Record<string, string> = {};
  for (const k of ['brand', 'shop', 'sort', 'minDiscount', 'minPrice', 'maxPrice'] as const) {
    const v = one(sp[k]);
    if (v) linkParams[k] = v;
  }
  if (seed !== undefined) linkParams.seed = String(seed); // keep this shuffle across pages

  const base = siteUrl();
  const breadcrumbJsonLdHtml = JSON.stringify({
    '@context': 'https://schema.org/',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: tDeal('breadcrumbHome'), item: `${base}/${locale}` },
      { '@type': 'ListItem', position: 2, name: t(category), item: `${base}/${locale}/category/${category}` },
    ],
  }).replace(/</g, '\\u003c');

  return (
    <div>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: breadcrumbJsonLdHtml }} />
      {category === 'health' && <HealthDisclaimer />}
      <FilterBar brands={brands} shops={shops} />
      <section aria-live="polite">
        <h1 className="mb-6 text-xl font-semibold tracking-tight">
          {t(category)}
          <span className="ml-2 text-sm font-normal text-zinc-400">({total})</span>
        </h1>
        {deals.length > 0 ? (
          <DealGrid deals={deals} listName={`category_${category}`} />
        ) : (
          <p className="rounded-lg border border-dashed border-zinc-200 p-10 text-center text-zinc-500">
            {tSearch('noResults')}
          </p>
        )}
        <Pagination
          basePath={`/category/${category}`}
          params={linkParams}
          page={page}
          totalPages={totalPages}
          prevLabel={tSearch('prevPage')}
          nextLabel={tSearch('nextPage')}
        />
      </section>
    </div>
  );
}

function toNum(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
