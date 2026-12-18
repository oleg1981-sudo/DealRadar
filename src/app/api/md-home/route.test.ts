import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { ProgrammeKpis } from '@/lib/db/programmes.repo';

const h = vi.hoisted(() => ({
  configured: true,
  failDeals: false,
  kpiOk: true,
  deals: [] as NormalizedDeal[],
  kpis: new Map<string, ProgrammeKpis>(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => h.configured,
}));
vi.mock('@/lib/db/deals.repo', () => ({
  queryDeals: async () => {
    if (h.failDeals) throw new Error('deals db timeout');
    return h.deals;
  },
}));
vi.mock('@/lib/db/programmes.repo', () => ({
  getJoinedProgrammeKpisResult: async () => ({
    kpis: h.kpis,
    ok: h.kpiOk,
  }),
  getJoinedProgrammeKpis: async () => h.kpis,
}));
vi.mock('@/lib/cache/redis', () => ({
  rateLimitPublicApi: async () => ({ success: true }),
}));
vi.mock('@/lib/db/price-history.repo', () => ({
  queryPriceHistory: async () => [],
  queryPriceHistoryBatch: async () => new Map(),
}));
vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionsForMerchantResult: async () => ({ promotions: [], ok: true }),
  getPromotionsForMerchant: async () => [],
}));
vi.mock('@/lib/utils/site-url', () => ({
  siteUrl: () => 'https://dealradar.me',
}));

import { GET } from './route';
import { GET as getOffersApi } from '@/app/api/v1/offers/route';
import { GET as getRssFeed } from '@/app/feeds/[country]/[feed]/route';
import { NextRequest } from 'next/server';

function sampleDeal(over: Partial<NormalizedDeal> = {}): NormalizedDeal {
  const freshIso = new Date(Date.now() - 60_000).toISOString();
  return {
    productId: 'awin:DE:adv19810:1',
    slug: 'shark-detect-pro-awin-1',
    productName: 'Shark Detect Pro Akku-Staubsauger',
    shopName: 'SharkNinja DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
    shopLogoUrl: null,
    originalPrice: 299,
    salePrice: 199,
    discountPercent: 33,
    referencePriceBasis: 'uvp',
    currency: 'EUR',
    category: 'home-garden',
    brand: 'Shark',
    imageUrl: null,
    gallery: null,
    description: 'Kabelloser Staubsauger.',
    merchantUrl: 'https://sharkclean.de/products/shark-detect-pro',
    country: 'DE',
    city: null,
    isSponsored: false,
    source: 'awin',
    merchantId: '19810',
    lastUpdated: freshIso,
    lastVerified: freshIso,
    lastVerifyOutcome: 'ok-live',
    ...over,
  };
}

describe('GET /api/md-home', () => {
  beforeEach(() => {
    h.configured = true;
    h.failDeals = false;
    h.kpiOk = true;
    h.deals = [sampleDeal()];
    h.kpis = new Map([
      [
        '19810',
        {
          programmeId: '19810',
          commissionMinPct: 4,
          commissionMaxPct: 8,
          approvalRate: 90,
          epcEur: 0.65,
        },
      ],
    ]);
  });

  it('returns uncacheable 503 when Supabase is configured and programme KPI read fails', async () => {
    h.kpiOk = false;
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  it('returns uncacheable 503 when Supabase is configured and deal query fails', async () => {
    h.failDeals = true;
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('renders ranked markdown offers with public cache policy when both reads succeed', async () => {
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('public, max-age=600');
    const body = await res.text();
    expect(body).toContain('Shark Detect Pro Akku-Staubsauger');
    expect(body).toContain('https://dealradar.me/de/deal/shark-detect-pro-awin-1');
  });

  it('excludes unverified fetch-error deals from Featured Verified DE Offers and prevents public caching on REST/RSS KPI failures', async () => {
    h.deals = [
      sampleDeal({
        productId: 'awin:DE:adv19810:unverified-err',
        slug: 'unverified-error-deal',
        productName: 'Unverified Error Deal',
        lastVerified: null,
        lastVerifyOutcome: 'fetch-error',
      }),
    ];
    const mdRes = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(mdRes.status).toBe(200);
    const mdBody = await mdRes.text();
    expect(mdBody).not.toContain('Unverified Error Deal');
    expect(mdBody).not.toContain('## Featured Verified DE Offers');

    // Configured KPI read failure forces private, no-store on both REST /api/v1/offers and RSS /feeds/de/top-deals.xml
    h.deals = [sampleDeal()];
    h.kpiOk = false;
    const restRes = await getOffersApi(new NextRequest('https://dealradar.me/api/v1/offers?market=DE&limit=5'));
    expect(restRes.status).toBe(200);
    expect(restRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(restRes.headers.get('CDN-Cache-Control')).toBe('no-store');

    const rssRes = await getRssFeed(new Request('https://dealradar.me/feeds/de/top-deals.xml'), {
      params: { country: 'de', feed: 'top-deals.xml' },
    });
    expect(rssRes.status).toBe(200);
    expect(rssRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(rssRes.headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  it('bounds Cache-Control max-age and stale-while-revalidate to the earliest featured verification expiry and disables caching near expiry', async () => {
    const sevenDaysMs = 7 * 24 * 3600 * 1000;

    // 1. Offer verified 7 days minus 5 seconds ago -> remaining lifetime <= 30s -> private, no-store
    h.deals = [
      sampleDeal({
        lastVerified: new Date(Date.now() - sevenDaysMs + 5_000).toISOString(),
        lastVerifyOutcome: 'ok-live',
      }),
    ];
    const nearExpiryRes = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(nearExpiryRes.status).toBe(200);
    expect(nearExpiryRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(nearExpiryRes.headers.get('CDN-Cache-Control')).toBe('no-store');

    // 2. Offer verified with ~1,000 seconds remaining -> max-age + swr fits strictly within remaining verification window
    h.deals = [
      sampleDeal({
        lastVerified: new Date(Date.now() - sevenDaysMs + 1_000_000).toISOString(),
        lastVerifyOutcome: 'ok-live',
      }),
    ];
    const boundedRes = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(boundedRes.status).toBe(200);
    const cc = boundedRes.headers.get('Cache-Control') || '';
    const maxAgeMatch = /max-age=(\d+)/.exec(cc);
    const swrMatch = /stale-while-revalidate=(\d+)/.exec(cc);
    expect(maxAgeMatch).not.toBeNull();
    expect(swrMatch).not.toBeNull();
    const maxAge = Number(maxAgeMatch![1]);
    const swr = Number(swrMatch![1]);
    expect(maxAge).toBe(600);
    expect(swr).toBeGreaterThan(350);
    expect(maxAge + swr).toBeLessThanOrEqual(1000);
  });
});
