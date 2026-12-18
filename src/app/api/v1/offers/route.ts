import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDealBySlug, queryDeals } from '@/lib/db/deals.repo';
import { lookupDealsByGtin } from '@/lib/db/gtin';
import { queryPriceHistory, queryPriceHistoryBatch, type PricePoint } from '@/lib/db/price-history.repo';
import * as programmesRepo from '@/lib/db/programmes.repo';
import * as promotionsRepo from '@/lib/db/promotions.repo';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { rateLimitPublicApi } from '@/lib/cache/redis';
import { isActiveCountry } from '@/lib/geo/countries';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode, type NormalizedDeal } from '@/lib/providers/types';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { computeExpectedYieldScore, extractAdvertiserId, isJunkOffer } from '@/lib/utils/deal-yield';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const DISCLOSURE =
  'DealRadar may earn a commission when you buy through outbound links (/go/<slug>), at no extra cost to you.';

const STANDARD_API_HEADERS = {
  'API-Version': '1.0.0',
  'RateLimit-Limit': '60',
  'RateLimit-Policy': '60;w=60',
  Link: '<https://dealradar.me/openapi.json>; rel="service-desc"',
};

function problemJson(
  status: number,
  code: string,
  title: string,
  detail: string,
  resolution: string,
  extraHeaders?: Record<string, string>,
) {
  return new NextResponse(
    JSON.stringify({
      type: `https://dealradar.me/de/developers#${code}`,
      title,
      status,
      code,
      detail,
      resolution,
    }),
    {
      status,
      headers: {
        ...STANDARD_API_HEADERS,
        'Content-Type': 'application/problem+json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'CDN-Cache-Control': 'no-store',
        ...extraHeaders,
      },
    },
  );
}

export async function GET(req: NextRequest) {
  const { success } = await rateLimitPublicApi(clientIp(req));
  if (!success) {
    return problemJson(
      429,
      'rate_limit_exceeded',
      'Too Many Requests',
      'You have exceeded the per-minute request quota for /api/v1/offers.',
      'Wait for the Retry-After window (60 seconds) before retrying.',
      { 'Retry-After': '60' },
    );
  }

  const sp = req.nextUrl.searchParams;
  const rawMarket = (sp.get('market') ?? 'DE').trim().toUpperCase();
  if (!isActiveCountry(rawMarket)) {
    return problemJson(
      400,
      'unsupported_market',
      'Unsupported Market',
      `Market "${rawMarket}" is not active on DealRadar.`,
      'Pass market=DE (currently the only active market).',
    );
  }
  const market = rawMarket as CountryCode;

  const slug = sp.get('slug')?.trim() || '';
  const gtin = sp.get('gtin')?.trim() || '';
  const q = sp.get('q')?.trim() || '';
  const merchant = sp.get('merchant')?.trim() || '';
  const category = sp.get('category')?.trim() || '';
  if (slug.length > 200 || gtin.length > 32 || q.length > 200 || merchant.length > 200) {
    return problemJson(
      400,
      'invalid_parameter',
      'Parameter Too Long',
      'One or more query parameters exceed the 200-character limit.',
      'Shorten slug, gtin, q, or merchant to at most 200 characters.',
    );
  }
  if (category && !CATEGORY_SLUGS.includes(category as CategorySlug)) {
    return problemJson(
      400,
      'unknown_category',
      'Unknown Category',
      `Category "${category}" is not a valid DealRadar category slug.`,
      `Use one of: ${CATEGORY_SLUGS.join(', ')}.`,
    );
  }

  const rawLimit = Number.parseInt(sp.get('limit') ?? '10', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(25, Math.max(1, rawLimit)) : 10;

  let deals: NormalizedDeal[] = [];
  let promoMap = new Map<string, MerchantPromotion[]>();
  let histories: PricePoint[][] = [];
  let slice: NormalizedDeal[] = [];
  let secondaryReadFailed = false;

  try {
    if (slug) {
      const one = await getDealBySlug(slug, market);
      if (one) deals = [one];
    } else if (gtin) {
      const byGtin = await lookupDealsByGtin(gtin, market);
      deals = byGtin.filter((d) => !d.hidden);
    } else {
      const candidateLimit = 80;
      const loadKpisForOffers = async () => {
        let hasResultFn = false;
        try {
          hasResultFn = typeof programmesRepo.getJoinedProgrammeKpisResult === 'function';
        } catch {
          hasResultFn = false;
        }
        if (hasResultFn) {
          try {
            const res = await programmesRepo.getJoinedProgrammeKpisResult();
            if (supabaseConfigured() && !res.ok) secondaryReadFailed = true;
            return res.kpis;
          } catch {
            if (supabaseConfigured()) secondaryReadFailed = true;
            return new Map();
          }
        }
        try {
          return await programmesRepo.getJoinedProgrammeKpis();
        } catch {
          if (supabaseConfigured()) secondaryReadFailed = true;
          return new Map();
        }
      };
      const [discountPool, highTicketPool, kpis] = await Promise.all([
        queryDeals({
          country: market,
          q: q || undefined,
          shop: merchant || undefined,
          category: (category as CategorySlug) || undefined,
          limit: candidateLimit,
          sort: 'discount',
        }),
        queryDeals({
          country: market,
          q: q || undefined,
          shop: merchant || undefined,
          category: (category as CategorySlug) || undefined,
          limit: candidateLimit,
          sort: 'price-desc',
        }),
        loadKpisForOffers(),
      ]);
      const deduped = new Map<string, NormalizedDeal>();
      for (const d of [...discountPool, ...highTicketPool]) {
        if (!d.hidden && !isJunkOffer(d) && !deduped.has(d.productId)) {
          deduped.set(d.productId, d);
        }
      }
      deals = [...deduped.values()].sort(
        (a, b) =>
          computeExpectedYieldScore(b, kpis.get(extractAdvertiserId(b) ?? '') ?? null) -
          computeExpectedYieldScore(a, kpis.get(extractAdvertiserId(a) ?? '') ?? null),
      );
    }

    slice = deals.slice(0, limit);
    const merchantIds = [...new Set(slice.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
    const currencyByProduct = new Map(slice.map((d) => [d.productId, d.currency]));
    const loadMerchantPromos = async (mid: string): Promise<MerchantPromotion[]> => {
      let hasResultFn = false;
      try {
        hasResultFn = typeof promotionsRepo.getPromotionsForMerchantResult === 'function';
      } catch {
        hasResultFn = false;
      }
      if (hasResultFn) {
        try {
          const res = await promotionsRepo.getPromotionsForMerchantResult(mid);
          if (!res.ok) secondaryReadFailed = true;
          return res.promotions;
        } catch {
          secondaryReadFailed = true;
          return [];
        }
      }
      try {
        return await promotionsRepo.getPromotionsForMerchant(mid);
      } catch {
        secondaryReadFailed = true;
        return [];
      }
    };
    const [promoEntries, batchHistory] = await Promise.all([
      Promise.all(
        merchantIds.map(async (mid) => [mid, await loadMerchantPromos(mid)] as const),
      ),
      slice.length > 1 && typeof queryPriceHistoryBatch === 'function'
        ? queryPriceHistoryBatch(
            slice.map((d) => d.productId),
            90,
            currencyByProduct,
          ).catch(() => {
            secondaryReadFailed = true;
            return null;
          })
        : Promise.resolve(null),
    ]);
    promoMap = new Map<string, MerchantPromotion[]>(promoEntries.map(([k, v]) => [k, [...v]]));

    if (batchHistory) {
      histories = slice.map((d) => batchHistory.get(d.productId) ?? []);
    } else {
      histories = await Promise.all(
        slice.map((d) =>
          queryPriceHistory(d.productId, 90, d.currency).catch(() => {
            secondaryReadFailed = true;
            return [];
          }),
        ),
      );
    }
  } catch (err) {
    console.error('[api/v1/offers] lookup failed:', err instanceof Error ? err.message : String(err));
    return problemJson(
      500,
      'internal_error',
      'Internal Server Error',
      'An unexpected error occurred while resolving offers.',
      'Retry the request shortly or check parameters against /openapi.json.',
    );
  }

  const base = siteUrl();
  let minTtl = 3600;
  let minTransition: number | null = null;
  const offers = slice.map((deal, idx) => {
    const promos = deal.merchantId ? promoMap.get(deal.merchantId) ?? [] : [];
    const offer = resolveVerifiedOffer({ deal, history: histories[idx], promotions: promos, baseUrl: base });
    if (offer.cacheTtlSeconds < minTtl) minTtl = offer.cacheTtlSeconds;
    if (
      offer.nextTransitionSeconds !== null &&
      (minTransition === null || offer.nextTransitionSeconds < minTransition)
    ) {
      minTransition = offer.nextTransitionSeconds;
    }
    const canonical = dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country);
    return {
      product_id: deal.productId,
      slug: deal.slug,
      title: deal.productName,
      brand: deal.brand,
      gtin: deal.eanCode || deal.upcCode || null,
      mpn: deal.mpn || deal.modelNumber || null,
      shop_name: deal.shopName,
      market: deal.country,
      currency: deal.currency,
      availability: deal.hidden ? 'out_of_stock' : 'in_stock',
      sale_price: deal.salePrice,
      original_price: deal.discountPercent > 0 ? deal.originalPrice : null,
      discount_percent: deal.discountPercent > 0 ? deal.discountPercent : 0,
      effective_price: offer.effectivePrice,
      effective_discount_percent: offer.effectiveDiscountPercent,
      reference_basis: offer.referenceBasis,
      observed_days: offer.observedDays,
      is_verified_historical_low: offer.isVerifiedHistoricalLow,
      historical_low_price: offer.observedDays >= 21 ? deal.historicalLowPrice ?? null : null,
      checked_at: offer.checkedAt,
      verified_at: offer.verifiedAt,
      voucher:
        !deal.hidden && offer.bestVoucher
          ? {
              code: offer.bestVoucher.code,
              title: offer.bestVoucher.title,
              savings_eur: offer.bestVoucher.savingsEur,
              ends_at: offer.bestVoucher.endsAt,
              attributable: offer.bestVoucher.attributable,
            }
          : null,
      canonical_url: canonical,
      markdown_url: `${canonical}/md`,
      go_url: deal.hidden ? null : offer.goUrl('api'),
      disclosure: DISCLOSURE,
    };
  });

  const payload = {
    market,
    count: offers.length,
    disclosure: DISCLOSURE,
    offers,
  };
  const bodyStr = JSON.stringify(payload);
  const etag = `W/"${crypto.createHash('sha256').update(bodyStr).digest('hex').slice(0, 16)}"`;
  const ifNoneMatch = req.headers.get('if-none-match');
  const effectiveTtl = minTransition !== null ? Math.min(minTtl, minTransition) : minTtl;
  const headers: Record<string, string> = {
    ...STANDARD_API_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    ETag: etag,
  };
  if (secondaryReadFailed || effectiveTtl <= 0) {
    headers['Cache-Control'] = 'private, no-store';
    headers['CDN-Cache-Control'] = 'no-store';
  } else {
    const maxAge = Math.min(300, effectiveTtl);
    const swr = minTransition !== null ? Math.max(0, Math.min(300, minTransition - maxAge)) : Math.min(maxAge, 300);
    headers['Cache-Control'] = `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=${swr}`;
  }

  if (ifNoneMatch === etag) {
    return new NextResponse(null, { status: 304, headers });
  }

  return new NextResponse(bodyStr, { status: 200, headers });
}
