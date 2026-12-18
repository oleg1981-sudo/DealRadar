/**
 * Deal repository — the only module that talks to the `deals` table.
 *
 * Dev-mode behaviour: when Supabase is not configured, reads fall back to the
 * provider registry directly (mock data), so the app is fully browsable with
 * an empty .env. Writes are skipped with a warning.
 */
import 'server-only';
import { supabase, supabaseConfigured } from './supabase';
import { fetchDealsAcrossProviders } from '../providers/registry';
import { queryTokens } from '../utils/search-tokens';
import { slugify } from '../utils/slug';
import { createHash } from 'node:crypto';
import { isValidStoredDealId } from '../utils/product-id';
import { randomSeed } from '../utils/rng';
import type { CategorySlug, CountryCode, DealQuery, NormalizedDeal } from '../providers/types';
import { ACTIVE_COUNTRIES, isActiveCountry, SITEMAP_ACTIVE_COUNTRIES, SITEMAP_MAX_DEAL_URLS } from '../geo/countries';
import variantFamily from '../../../scripts/lib/variant-family.cjs';

const TABLE = 'deals';

/** PostgREST caps every read at `db-max-rows` (default 1000) WITHOUT erroring, so
 *  any unbounded scan must page below 1000 (900) so a full page is unambiguously below the ceiling. */
const REST_PAGE = 900;

/** Camel ⇄ snake mapping for the deals table.
 *  description_html, gallery and description are deliberately ABSENT
 *  [FR-1.6/EC-22, docs/specs/pdp-full-content]: they are owned by the pipeline
 *  scripts (ingest-awin.cjs keep-richer merge, verify-awin.cjs capture) — a
 *  provider upsert including the keys would clobber enriched content with the
 *  provider's thinner (or null) values. Uniform omission also keeps every row
 *  in the bulk upsert on the same key signature (heterogeneous keys are
 *  rejected by PostgREST with PGRST102). */
function buildDealSlug(productName: string, productId: string): string {
  const namePart = slugify(productName);
  const pidPart = productId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const base = namePart ? `${namePart}-${pidPart}` : pidPart;
  const enhancedMatch = /^awin:[A-Z]{2}:adv\d+:(.+)$/su.exec(productId);
  const simpleMatch = !enhancedMatch ? /^[a-z0-9_-]+:(.+)$/su.exec(productId) : null;
  const rawSuffix = enhancedMatch ? enhancedMatch[1] : (simpleMatch ? simpleMatch[1] : productId);
  const isInjectiveCanonicalSuffix =
    /^(?:awin:[A-Z]{2}:adv\d+|[a-z0-9]+):[a-z0-9]+(?:-[a-z0-9]+)*$/.test(productId) &&
    !/^h[0-9a-f]{8}$/.test(rawSuffix.split('-').pop() || '');
  if (isInjectiveCanonicalSuffix) return base;
  const digest8 = createHash('sha256').update(productId, 'utf8').digest('hex').slice(0, 8);
  return `${base}-h${digest8}`;
}

export function toRow(d: NormalizedDeal) {
  const generatedSlug = d.slug || buildDealSlug(d.productName, d.productId);
  return {
    product_id: d.productId, product_name: d.productName, shop_name: d.shopName,
    shop_url: d.shopUrl, shop_logo_url: d.shopLogoUrl, original_price: d.originalPrice,
    sale_price: d.salePrice, discount_percent: d.discountPercent, currency: d.currency,
    category: d.category, brand: d.brand, image_url: d.imageUrl,
    merchant_url: d.merchantUrl ?? null, country: d.country,
    city: d.city, is_sponsored: d.isSponsored, source: d.source, last_updated: d.lastUpdated,
    slug: generatedSlug, ean_code: d.eanCode ?? null, upc_code: d.upcCode ?? null,
    mpn: d.mpn ?? null, model_number: d.modelNumber ?? null,
    merchant_sku: d.merchantSku ?? null,
    historical_low_price: d.historicalLowPrice ?? null,
    merchant_id: d.merchantId ?? null, affiliate_subid: d.affiliateSubid ?? null,
  };
}

function fromRow(r: Record<string, unknown>): NormalizedDeal {
  const productId = r.product_id as string;
  const productName = r.product_name as string;
  const slug = (r.slug as string) || `${slugify(productName)}-${productId.replace(/[^a-z0-9]/gi, '-')}`;
  // has_usable_image is false when the image checker found this exact URL dead
  // (scripts/check-deal-images.cjs). Rendering it would show the image proxy's
  // grey "No image available" bitmap, so the page falls back to its own empty state.
  const deadImage = r.has_usable_image === false ? ((r.image_url as string) ?? null) : null;
  const gallery = (r.gallery as string[]) ?? null;
  return {
    productId, productName,
    shopName: r.shop_name as string, shopUrl: r.shop_url as string,
    shopLogoUrl: (r.shop_logo_url as string) ?? null,
    originalPrice: Number(r.original_price), salePrice: Number(r.sale_price),
    discountPercent: Number(r.discount_percent), currency: r.currency as string,
    category: r.category as CategorySlug, brand: (r.brand as string) ?? null,
    imageUrl: deadImage ? null : ((r.image_url as string) ?? null),
    gallery: deadImage && gallery ? gallery.filter((u) => u !== deadImage) : gallery,
    description: (r.description as string) ?? null,
    descriptionHtml: (r.description_html as string) ?? null,
    feedAttrs: (r.feed_attrs as Record<string, string>) ?? null,
    ratingValue: r.rating_value == null ? null : Number(r.rating_value),
    ratingCount: r.rating_count == null ? null : Number(r.rating_count),
    ratingSource: (r.rating_source as string) ?? null,
    merchantUrl: (r.merchant_url as string) ?? null,
    country: r.country as CountryCode,
    city: (r.city as string) ?? null, isSponsored: Boolean(r.is_sponsored),
    source: r.source as string, lastUpdated: r.last_updated as string,
    slug, eanCode: (r.ean_code as string) ?? null, upcCode: (r.upc_code as string) ?? null,
    mpn: (r.mpn as string) ?? null, modelNumber: (r.model_number as string) ?? null,
    merchantSku: (r.merchant_sku as string) ?? null,
    historicalLowPrice: r.historical_low_price == null ? null : Number(r.historical_low_price),
    merchantId: (r.merchant_id as string) ?? null, affiliateSubid: (r.affiliate_subid as string) ?? null,
    lastVerified: (r.last_verified as string) ?? null,
    lastVerifyOutcome: (r.last_verify_outcome as string) ?? null,
    referencePriceBasis: (r.reference_price_basis as NormalizedDeal['referencePriceBasis']) ?? null,
    hidden: Boolean(r.hidden),
  };
}

export async function upsertDeals(deals: NormalizedDeal[]): Promise<number> {
  if (!supabaseConfigured()) {
    console.warn('[deals.repo] Supabase not configured — skipping persist of', deals.length, 'deals');
    return 0;
  }
  if (deals.length === 0) return 0;
  const { error } = await supabase().from(TABLE).upsert(deals.map(toRow), { onConflict: 'product_id' });
  if (error) throw new Error(`[deals.repo] upsert failed: ${error.message}`);
  return deals.length;
}

export interface DealFilters extends DealQuery {
  brand?: string;
  /** Exact shop_name — the store filter. */
  shop?: string;
  /** Exact merchant_id (AWIN advertiser ID). */
  merchantId?: string;
  minPrice?: number;
  maxPrice?: number;
  sort?: 'discount' | 'price-asc' | 'price-desc' | 'newest' | 'random';
  /** Stable shuffle seed for sort:'random' — pagination links carry it so
   *  pages 2…n continue the SAME shuffle instead of re-rolling per request. */
  seed?: number;
  /** Homepage only: also exclude deals flagged `homepage_hidden` (e.g. a merchant
   *  page whose displayed price changes after JS runs). Category/search pages
   *  leave this unset so those deals stay findable there. */
  excludeHomepageHidden?: boolean;
  /** Browse-grid hygiene: unset excludes <2 EUR & unverified >85% discount junk. */
  includeLowTicket?: boolean;
  /** OR-any match: a product matches if its name contains ANY of these terms.
   *  Used for a mega-menu DEPARTMENT click ("show everything under Fix It
   *  Yourself") — the union of its leaf terms, which no single `q` can express.
   *  Terms come from the trusted category tree, but are sanitized anyway. */
  anyTerms?: string[];
  /** Exact-identifier lookups only: also return non-primary size variants.
   *  Listings leave this unset so each product family appears once. */
  includeVariants?: boolean;
}

export interface PagedDeals {
  deals: NormalizedDeal[];
  /** Rows matching the filters, ignoring limit/offset (-1 when not counted). */
  total: number;
}

export async function queryDeals(filters: DealFilters): Promise<NormalizedDeal[]> {
  return (await runQuery(filters, false)).deals;
}

/**
 * Like queryDeals, but also returns the total match count and clamps the offset
 * onto the last page (?page=999 shows the final page instead of a PostgREST
 * out-of-range error). The browse pages use this for numbered pagination.
 */
export async function queryDealsPaged(filters: DealFilters): Promise<PagedDeals> {
  return runQuery(filters, true);
}

// Builder deliberately untyped: supabase-js generics add noise without safety here.
// eslint-disable-next-line
function applyDealFilters(q: any, filters: DealFilters): any {
  q = q.in('country', ACTIVE_COUNTRIES).eq('country', filters.country).eq('hidden', false);
  // A shopper judges a card by its photo: rows without a usable image never list.
  q = q.eq('has_usable_image', true);
  // One card per size-variant family (deals.variant_primary, kept current by DB triggers).
  if (!filters.includeVariants) q = q.eq('variant_primary', true);
  if (filters.excludeHomepageHidden) q = q.eq('homepage_hidden', false);
  // City scoping: prefer city matches but never exclude country-wide deals
  // (city IS NULL). The value comes from a user-controlled cookie / query param
  // and is interpolated into a PostgREST or= filter, so it MUST be sanitized —
  // unquoted specials (, . ( ) ") would alter the filter or 400 the whole query.
  const city = sanitizeCity(filters.city);
  if (city) q = q.or(`city.eq."${city}",city.is.null`);
  if (filters.category) q = q.eq('category', filters.category);
  if (filters.brand) q = q.eq('brand', filters.brand);
  // Exact match on the stored name, so no sanitising is needed the way the
  // interpolated city/token filters require — .eq() is parameterised.
  if (filters.shop) q = q.eq('shop_name', filters.shop);
  if (filters.merchantId) q = q.eq('merchant_id', filters.merchantId);
  // Token-AND match: each term must appear in the product name or brand, so
  // menu terms like "OLED TVs" match "LG 4K OLED TV 55\"". Tokens are stripped
  // to letters/digits only by queryTokens (no PostgREST specials, no LIKE
  // wildcards), so they're safe to interpolate into ilike.
  for (const tok of filters.q ? queryTokens(filters.q) : []) {
    q = q.or(`product_name.ilike.%${tok}%,brand.ilike.%${tok}%`);
  }
  // OR-any (department "show all"): match products whose name contains any one
  // of the terms. Sanitized to letters/digits/space/hyphen so the values are
  // safe to interpolate (strips PostgREST specials , ( ) " and LIKE wildcards).
  if (filters.anyTerms?.length) {
    const parts = filters.anyTerms
      .map((t) => t.replace(/[^\p{L}\p{N} -]/gu, '').trim())
      .filter(Boolean)
      .map((t) => `product_name.ilike.%${t}%`);
    if (parts.length) q = q.or(parts.join(','));
  }
  if (filters.minDiscountPercent) q = q.gte('discount_percent', filters.minDiscountPercent);
  if (filters.minPrice !== undefined) q = q.gte('sale_price', filters.minPrice);
  if (filters.maxPrice !== undefined) q = q.lte('sale_price', filters.maxPrice);
  if (!filters.q && filters.minPrice === undefined && !filters.includeLowTicket) {
    q = q.gte('sale_price', 2);
  }
  if (!filters.q && !filters.includeLowTicket) {
    q = q.lte('discount_percent', 85);
  }
  return q;
}

// sort:'random' loads the whole (filtered) result set to shuffle it — cap it.
// Fine at the current catalogue size; revisit if a single filter set can exceed it.
const RANDOM_POOL_MAX = 1000;

async function runQuery(filters: DealFilters, withTotal: boolean): Promise<PagedDeals> {
  const limit = filters.limit ?? 24;
  if (!isActiveCountry(filters.country)) {
    return { deals: [], total: withTotal ? 0 : -1 };
  }

  if (!supabaseConfigured()) {
    // Mock-data dev path: country-scoped, filtered in memory.
    let deals = await fetchDealsAcrossProviders({ ...filters, limit: 500 });
    if (filters.brand) deals = deals.filter((d) => d.brand === filters.brand);
    // Must mirror applyDealFilters: this branch is the whole app in dev, so a
    // filter implemented only against Supabase silently does nothing locally.
    if (filters.shop) deals = deals.filter((d) => d.shopName === filters.shop);
    if (filters.minPrice !== undefined) deals = deals.filter((d) => d.salePrice >= filters.minPrice!);
    if (filters.maxPrice !== undefined) deals = deals.filter((d) => d.salePrice <= filters.maxPrice!);
    deals = deals.filter((d) => Boolean(d.imageUrl));
    if (!filters.includeVariants) deals = collapseVariantFamilies(deals);
    if (!filters.q && !filters.includeLowTicket) {
      deals = deals.filter(
        (d) => (filters.minPrice !== undefined || d.salePrice >= 2) && d.discountPercent <= 85,
      );
    }
    const sorted = filters.sort === 'random'
      ? seededShuffle(deals, filters.seed ?? newSeed())
      : sortDeals(deals, filters.sort);
    const offset = clampOffset(filters.offset ?? 0, sorted.length, limit, withTotal);
    return { deals: sorted.slice(offset, offset + limit), total: withTotal ? sorted.length : -1 };
  }

  // Random order can't be expressed as a PostgREST `order`, and page N of a
  // fresh per-request shuffle would repeat/skip items. So: fetch the whole
  // filtered set once, shuffle it DETERMINISTICALLY from the seed (the pages
  // carry it in their links), then slice the requested page.
  if (filters.sort === 'random') {
    const { data, error } = await applyDealFilters(supabase().from(TABLE).select('*'), filters)
      .range(0, RANDOM_POOL_MAX - 1);
    if (error) throw new Error(`[deals.repo] query failed: ${error.message}`);
    const rows = (data ?? []) as Record<string, unknown>[];
    const all = seededShuffle(rows.map(fromRow), filters.seed ?? newSeed());
    const offset = clampOffset(filters.offset ?? 0, all.length, limit, withTotal);
    return { deals: all.slice(offset, offset + limit), total: withTotal ? all.length : -1 };
  }

  let total = -1;
  let offset = filters.offset ?? 0;
  if (withTotal) {
    const { count, error } = await applyDealFilters(
      supabase().from(TABLE).select('product_id', { count: 'exact', head: true }),
      filters,
    );
    if (error) throw new Error(`[deals.repo] count failed: ${error.message}`);
    total = count ?? 0;
    offset = clampOffset(offset, total, limit, true);
  }

  let q = applyDealFilters(supabase().from(TABLE).select('*'), filters);
  switch (filters.sort) {
    case 'price-asc': q = q.order('sale_price', { ascending: true }); break;
    case 'price-desc': q = q.order('sale_price', { ascending: false }); break;
    case 'newest': q = q.order('last_updated', { ascending: false }); break;
    default: q = q.order('discount_percent', { ascending: false });
  }
  q = q.range(offset, offset + limit - 1);

  const { data, error } = await q;
  if (error) throw new Error(`[deals.repo] query failed: ${error.message}`);
  return { deals: (data ?? []).map(fromRow), total };
}

const newSeed = () => randomSeed();

/**
 * In-memory mirror of deals.variant_primary for the mock-data path: keeps the
 * same winner the database picks (deepest discount, then lowest price, then
 * product_id) for each (market, shop, family), preserving input order.
 */
export function collapseVariantFamilies(deals: NormalizedDeal[]): NormalizedDeal[] {
  const best = new Map<string, NormalizedDeal>();
  const familyOf = (d: NormalizedDeal) =>
    `${d.country}|${d.shopName}|${variantFamily.variantFamilyKey(d.productName, d.productId)}`;
  for (const d of deals) {
    const key = familyOf(d);
    const cur = best.get(key);
    if (
      !cur ||
      d.discountPercent > cur.discountPercent ||
      (d.discountPercent === cur.discountPercent &&
        (d.salePrice < cur.salePrice || (d.salePrice === cur.salePrice && d.productId < cur.productId)))
    ) {
      best.set(key, d);
    }
  }
  return deals.filter((d) => best.get(familyOf(d)) === d);
}

/** Deterministic PRNG (mulberry32) — same seed, same shuffle, every request. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: T[], seed: number): T[] {
  const rnd = mulberry32(seed);
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Clamp the offset onto the start of the last page. */
function clampOffset(offset: number, total: number, limit: number, withTotal: boolean): number {
  const safe = Math.max(0, offset);
  if (!withTotal || total <= 0) return safe;
  const lastPageStart = Math.floor((total - 1) / limit) * limit;
  return Math.min(safe, lastPageStart);
}

/**
 * Fetch specific deals by product id — used by the alert-notification pass to
 * compare current prices against subscribers' targets. Hidden (sold-out/gone)
 * deals are excluded: we never email about a deal we wouldn't show.
 */
export async function dealsByIds(productIds: string[]): Promise<NormalizedDeal[]> {
  const safeIds = [...new Set(productIds.filter((id) => isValidStoredDealId(id)))];
  if (!supabaseConfigured() || safeIds.length === 0) return [];
  const out: NormalizedDeal[] = [];
  for (let i = 0; i < safeIds.length; i += 100) {
    const { data, error } = await supabase()
      .from(TABLE)
      .select('*')
      .in('country', ACTIVE_COUNTRIES)
      .in('product_id', safeIds.slice(i, i + 100))
      .eq('hidden', false);
    if (error) throw new Error(`[deals.repo] dealsByIds failed: ${error.message}`);
    out.push(...(data ?? []).map(fromRow));
  }
  return out;
}

/**
 * How many deals a visitor in `country` can actually browse right now — the
 * hero's "N real deals" counter. HEAD + count only (no rows over the wire).
 * Non-fatal: a counter is decoration, so a failure returns 0 and the caller
 * simply omits the line rather than taking the homepage down.
 */
export async function countDeals(country: CountryCode): Promise<number> {
  if (!isActiveCountry(country)) return 0;
  if (!supabaseConfigured()) {
    return (await fetchDealsAcrossProviders({ country, limit: 500 })).length;
  }
  const { count, error } = await supabase()
    .from(TABLE)
    .select('product_id', { count: 'exact', head: true })
    .in('country', ACTIVE_COUNTRIES)
    .eq('country', country)
    .eq('hidden', false);
  if (error) {
    console.error('[deals.repo] countDeals failed (counter hidden):', error.message);
    return 0;
  }
  return count ?? 0;
}

export async function distinctBrands(country: CountryCode, category?: CategorySlug): Promise<string[]> {
  if (!isActiveCountry(country)) return [];
  if (!supabaseConfigured()) {
    const deals = await fetchDealsAcrossProviders({ country, category, limit: 500 });
    return [...new Set(deals.map((d) => d.brand).filter((b): b is string => Boolean(b)))].sort();
  }
  // Supabase has no DISTINCT in the JS client; use the RPC defined in schema.sql.
  // NON-FATAL + time-boxed: on a huge category (e.g. ~22k pharmacy rows) the
  // DISTINCT scan can exceed the DB statement timeout (~8s) and would otherwise
  // crash OR stall the whole category/search page. The brand filter is a nicety,
  // not core, so we race it against a short timeout and degrade to an empty list.
  // (A `deals(country, category, brand)` index makes this fast — see schema.sql.)
  const rpc = supabase()
    .rpc('distinct_brands', { p_country: country, p_category: category ?? null })
    .then((r) => r); // PostgREST builder resolves {data,error}; it never rejects
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000));
  const result = await Promise.race([rpc, timeout]);
  if (!result) {
    console.warn('[deals.repo] distinct_brands slow — brand filter skipped for this view');
    return [];
  }
  const { data, error } = result;
  if (error) {
    console.error('[deals.repo] distinct_brands failed (brand filter disabled):', error.message);
    return [];
  }
  return ((data ?? []) as { brand: string }[]).map((r) => r.brand);
}

/**
 * Shops carrying deals in this country/category — the store filter's options.
 *
 * Unlike distinctBrands this is NOT time-boxed. A market has ~15 shops against
 * thousands of brands, and `deals_country_shop_idx` makes it an index-only
 * scan, so the 3s bail-out that filter needs would only add a race here. An
 * error still degrades to an empty list rather than taking the page down: the
 * filter is a refinement, not the content.
 */
export interface DistinctShopsReadResult {
  shops: string[];
  ok: boolean;
}

export async function distinctShopsResult(
  country: CountryCode,
  category?: CategorySlug,
): Promise<DistinctShopsReadResult> {
  if (!isActiveCountry(country)) return { shops: [], ok: true };
  if (!supabaseConfigured()) {
    try {
      const deals = await fetchDealsAcrossProviders({ country, category, limit: 500 });
      return {
        shops: [...new Set(deals.map((d) => d.shopName).filter(Boolean))].sort(),
        ok: process.env.NODE_ENV !== 'production',
      };
    } catch {
      return { shops: [], ok: false };
    }
  }
  try {
    const { data, error } = await supabase().rpc('distinct_shops', {
      p_country: country,
      p_category: category ?? null,
    });
    if (error) {
      console.error('[deals.repo] distinct_shops failed:', error.message);
      return { shops: [], ok: false };
    }
    return { shops: ((data ?? []) as { shop_name: string }[]).map((r) => r.shop_name), ok: true };
  } catch (err) {
    console.error('[deals.repo] distinct_shops threw:', err instanceof Error ? err.message : String(err));
    return { shops: [], ok: false };
  }
}

export async function distinctShops(country: CountryCode, category?: CategorySlug): Promise<string[]> {
  return (await distinctShopsResult(country, category)).shops;
}

/**
 * City names for the PostgREST filter: keep letters/digits/space/.-' (covers
 * "St. Gallen", "Frankfurt am Main", "Villingen-Schwenningen"), drop everything
 * else — including the PostgREST-reserved " , ( ) — and cap the length. The
 * kept charset contains nothing that can escape the double-quoted literal.
 */
function sanitizeCity(city: string | undefined): string | undefined {
  if (!city) return undefined;
  const clean = city.replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 80);
  return clean || undefined;
}

function sortDeals(deals: NormalizedDeal[], sort?: DealFilters['sort']): NormalizedDeal[] {
  const copy = [...deals];
  switch (sort) {
    case 'price-asc': return copy.sort((a, b) => a.salePrice - b.salePrice);
    case 'price-desc': return copy.sort((a, b) => b.salePrice - a.salePrice);
    case 'newest': return copy.sort((a, b) => b.lastUpdated.localeCompare(a.lastUpdated));
    default: return copy.sort((a, b) => b.discountPercent - a.discountPercent);
  }
}

export async function getDealBySlug(slug: string, country?: CountryCode): Promise<NormalizedDeal | null> {
  if (!slug) return null;
  if (country && !isActiveCountry(country)) return null;
  if (!supabaseConfigured()) {
    const targetCountry = country || ACTIVE_COUNTRIES[0];
    if (!targetCountry) return null;
    const deals = await fetchDealsAcrossProviders({ country: targetCountry, limit: 500 });
    return deals.find((d) => d.slug === slug || slugify(d.productName) === slug) || null;
  }
  // Deliberately do NOT filter `hidden` here (FR-SEO-1/FR-ING-13): a hidden
  // (sold-out/gone) deal's PDP must still resolve — the page renders an honest
  // OutOfStock state with a disabled CTA instead of a 404. Only a truly unknown
  // slug should fall through to notFound(). Other read paths (sitemap, list/
  // search, alert reconciliation) still exclude hidden=true at the query level.
  let q = supabase().from(TABLE).select('*').eq('slug', slug).in('country', ACTIVE_COUNTRIES);
  if (country) q = q.eq('country', country);
  const { data, error } = await q.maybeSingle();
  if (error) {
    // THROW, don't return null: a DB error (e.g. statement timeout under load)
    // must surface as a 500, never masquerade as "not found". Returning null
    // here 404s a live product — and with deal pages now CDN-cached, that false
    // 404 gets frozen for the cache TTL (2026-08-08 incident). A 500 is not
    // cached by Netlify and retries to a 200 once the DB recovers. Only a
    // genuinely absent row (data == null, no error) is a real, cacheable 404.
    console.error(`[deals.repo] getDealBySlug failed for ${slug}:`, error.message);
    throw new Error(`getDealBySlug(${slug}): ${error.message}`);
  }
  if (!data) return null;
  const deal = fromRow(data);
  return isActiveCountry(deal.country) ? deal : null;
}

export async function getDealByProductId(productId: string): Promise<NormalizedDeal | null> {
  if (!productId) return null;
  if (!supabaseConfigured()) {
    const targetCountry = ACTIVE_COUNTRIES[0];
    if (!targetCountry) return null;
    const deals = await fetchDealsAcrossProviders({ country: targetCountry, limit: 500 });
    return deals.find((d) => d.productId === productId) || null;
  }
  const { data, error } = await supabase()
    .from(TABLE)
    .select('*')
    .eq('product_id', productId)
    .in('country', ACTIVE_COUNTRIES)
    .maybeSingle();
  if (error) {
    console.error(`[deals.repo] getDealByProductId failed for ${productId}:`, error.message);
    throw new Error(`getDealByProductId(${productId}): ${error.message}`);
  }
  if (!data) return null;
  const deal = fromRow(data);
  return isActiveCountry(deal.country) ? deal : null;
}

const CARD_COLUMNS =
  'product_id,product_name,shop_name,shop_url,shop_logo_url,original_price,sale_price,discount_percent,currency,category,brand,image_url,has_usable_image,country,city,is_sponsored,source,last_updated,last_verified,reference_price_basis,slug,historical_low_price,merchant_id,hidden' as const;

function stripToCardDeal(d: NormalizedDeal): NormalizedDeal {
  return { ...d, description: null, descriptionHtml: null, feedAttrs: null, gallery: null };
}

/**
 * Slim card pool in the same market and category (prioritizing brand) shared
 * across PDPs so `unstable_cache` keys stay compact (per market+category+brand
 * instead of per productId) and no descriptionHtml/feedAttrs bloat RSC props.
 */
export async function getRelatedDealPool(
  country: CountryCode,
  category: CategorySlug,
  brand: string | null,
  limit = 9,
): Promise<NormalizedDeal[]> {
  if (!isActiveCountry(country) || limit <= 0) return [];
  const poolLimit = Math.min(limit * 2, 48);

  if (!supabaseConfigured()) {
    const candidates = (await fetchDealsAcrossProviders({
      country,
      category,
      limit: poolLimit,
    }))
      .filter((d) => !d.hidden && d.salePrice >= 2 && d.discountPercent <= 85 && Boolean(d.imageUrl))
      .map(stripToCardDeal);
    return prioritizeBrand(collapseVariantFamilies(candidates), brand, limit);
  }

  const { data, error } = await supabase()
    .from(TABLE)
    .select(CARD_COLUMNS)
    .in('country', ACTIVE_COUNTRIES)
    .eq('country', country)
    .eq('category', category)
    .eq('hidden', false)
    .eq('has_usable_image', true)
    .eq('variant_primary', true)
    .gte('sale_price', 2)
    .lte('discount_percent', 85)
    .order('discount_percent', { ascending: false })
    .limit(poolLimit);

  if (error) {
    console.error('[deals.repo] getRelatedDealPool failed:', error.message);
    return [];
  }
  return prioritizeBrand((data ?? []).map(fromRow).map(stripToCardDeal), brand, limit);
}

/**
 * Active deals in the same market and category for PDP internal linking
 * and out-of-stock rescue, prioritizing matching brand first.
 */
export async function getRelatedDeals(
  deal: Pick<NormalizedDeal, 'productId' | 'country' | 'category' | 'brand'>,
  limit = 8,
): Promise<NormalizedDeal[]> {
  const pool = await getRelatedDealPool(deal.country, deal.category, deal.brand, limit + 1);
  return pool.filter((d) => d.productId !== deal.productId).slice(0, limit);
}

function prioritizeBrand(deals: NormalizedDeal[], brand: string | null, limit: number): NormalizedDeal[] {
  const seen = new Set<string>();
  const deduped = deals.filter((d) => {
    if (seen.has(d.productId)) return false;
    seen.add(d.productId);
    return true;
  });
  if (!brand) return deduped.slice(0, limit);
  const norm = brand.trim().toLowerCase();
  const sameBrand: NormalizedDeal[] = [];
  const others: NormalizedDeal[] = [];
  for (const d of deduped) {
    if (d.brand && d.brand.trim().toLowerCase() === norm) sameBrand.push(d);
    else others.push(d);
  }
  return [...sameBrand, ...others].slice(0, limit);
}

/**
 * Deals whose row was written/updated since `sinceIso`. Used by the
 * /api/refresh-alerts pass so feed-ingested (AWIN) deals — which never flow
 * through the per-query refresh path — still trigger price-drop alerts.
 */
export async function countRecentlyUpdatedDeals(sinceIso: string): Promise<number> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[deals.repo] Supabase is required in production');
    }
    return 0;
  }
  const { count, error } = await supabase()
    .from(TABLE)
    .select('product_id', { count: 'exact', head: true })
    .in('country', ACTIVE_COUNTRIES)
    .eq('hidden', false)
    .gte('last_updated', sinceIso);
  if (error) {
    throw new Error(`[deals.repo] countRecentlyUpdatedDeals failed: ${error.message}`);
  }
  return count ?? 0;
}

export async function getRecentlyUpdatedDeals(sinceIso: string): Promise<NormalizedDeal[]> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[deals.repo] Supabase is required in production');
    }
    return [];
  }
  const out: NormalizedDeal[] = [];
  // Page explicitly: a busy ingest window can update >1000 deals, which the
  // 1000-row REST cap would silently truncate — dropping alert-eligible drops.
  for (let offset = 0; ; offset += REST_PAGE) {
    const { data, error } = await supabase()
      .from(TABLE)
      .select('*')
      .in('country', ACTIVE_COUNTRIES)
      .eq('hidden', false)
      .gte('last_updated', sinceIso)
      .order('last_updated', { ascending: false })
      .range(offset, offset + REST_PAGE - 1);
    if (error) {
      throw new Error(`[deals.repo] getRecentlyUpdatedDeals failed: ${error.message}`);
    }
    const rows = data ?? [];
    out.push(...rows.map(fromRow));
    if (rows.length < REST_PAGE) break;
  }
  return out;
}

/**
 * All persisted deal slugs (every partner, active/legal-cleared countries only)
 * for the sitemap. Slugs are globally unique, so one query covers
 * Awin/Kelkoo/Tradedoubler/Strackr alike.
 * Dev/mock fallback samples the registry for each active country so the sitemap
 * is non-empty locally.
 */
export interface SitemapDeal {
  slug: string;
  /** Decides the canonical locale — see contentLocale(). */
  country: string;
  /** When the page's visible content last changed; NOT the verifier's heartbeat. */
  lastmod: string | null;
}

export interface SitemapDealsResult {
  deals: SitemapDeal[];
  complete: boolean;
}

export async function getAllDealSlugsResult(): Promise<SitemapDealsResult> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      return { deals: [], complete: false };
    }
    const results: SitemapDeal[] = [];
    for (const country of SITEMAP_ACTIVE_COUNTRIES) {
      const deals = await fetchDealsAcrossProviders({ country, limit: 200 });
      results.push(...deals.map((d) => ({ slug: d.slug || slugify(d.productName), country, lastmod: d.lastUpdated })));
    }
    return { deals: results, complete: true };
  }
  // Quality-gated + capped, via the `sitemap_deals` SQL function: it ranks
  // eligible deals by content depth / uniqueness / discount / price history and
  // round-robins across shop+category so no single merchant floods the set
  // (score alone returned 1,987 of 2,000 pages from one pharmacy). Hidden rows
  // and non-legal-cleared countries are excluded inside the function, so the
  // guarantees the old query made still hold.
  //
  // Was: every visible slug, ~32k URLs. Search Console showed 28,055 of them
  // "Discovered - currently not indexed" and indexed pages falling to 2,850 —
  // a small crawl allowance spread across thin pages indexes none of them.
  //
  // Paged via REST_PAGE, because the 1000-row cap above applies to RPC calls
  // too: the first deploy of this asked for 2,000 and silently shipped 1,000.
  // The function's ordering is a total order, so pages neither overlap nor skip.
  const out: SitemapDeal[] = [];
  const seenSlugs = new Set<string>();
  for (let offset = 0; offset < SITEMAP_MAX_DEAL_URLS; offset += REST_PAGE) {
    const pageSize = Math.min(REST_PAGE, SITEMAP_MAX_DEAL_URLS - offset);
    let data: unknown = null;
    let error: { message: string } | null = null;
    try {
      const rpcRes = await supabase().rpc('sitemap_deals', {
        p_limit: pageSize,
        p_countries: SITEMAP_ACTIVE_COUNTRIES,
        p_offset: offset,
      });
      data = rpcRes.data;
      error = rpcRes.error;
    } catch (err) {
      error = { message: err instanceof Error ? err.message : String(err) };
    }
    if (error) {
      console.error('[deals.repo] getAllDealSlugs failed:', error.message);
      return { deals: out, complete: false };
    }
    const rows = (data ?? []) as { slug: string; country: string; lastmod: string | null }[];
    for (const r of rows) {
      if (!r.slug || seenSlugs.has(r.slug)) {
        // An empty or duplicate slug across OFFSET pages indicates concurrent rank shift mid-export;
        // fail closed so sitemaps never silently drop trailing chunks into false 404s.
        console.error(
          `[deals.repo] getAllDealSlugs detected ${!r.slug ? 'missing' : `duplicate (${r.slug})`} slug at offset=${offset}; marking incomplete`,
        );
        return { deals: out, complete: false };
      }
      seenSlugs.add(r.slug);
      out.push({ slug: r.slug, country: r.country, lastmod: r.lastmod ?? null });
    }
    if (rows.length < pageSize) break; // catalogue smaller than the cap
  }
  return { deals: out, complete: true };
}

export async function getAllDealSlugs(): Promise<SitemapDeal[]> {
  return (await getAllDealSlugsResult()).deals;
}

export async function updateHistoricalLows(): Promise<boolean> {
  if (!supabaseConfigured()) {
    return process.env.NODE_ENV !== 'production';
  }
  try {
    const { error } = await supabase().rpc('update_historical_lows_batch');
    if (error) {
      console.error('[deals.repo] updateHistoricalLows error:', error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error('[deals.repo] updateHistoricalLows exception:', e);
    return false;
  }
}

