import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { NormalizedDeal } from '@/lib/providers/types';

const h = vi.hoisted(() => ({
  deal: null as NormalizedDeal | null,
  deals: null as NormalizedDeal[] | null,
  rateOk: true,
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitPublicApi: async () => ({ success: h.rateOk }),
}));

vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => false,
  supabase: () => ({}),
}));

vi.mock('@/lib/db/deals.repo', () => ({
  getDealBySlug: vi.fn(async () => h.deal),
  queryDeals: vi.fn(async () => h.deals ?? (h.deal ? [h.deal] : [])),
}));

vi.mock('@/lib/db/gtin', () => ({
  lookupDealsByGtin: vi.fn(async () => (h.deal ? [h.deal] : [])),
}));

vi.mock('@/lib/db/price-history.repo', () => ({
  queryPriceHistory: vi.fn(async () => [
    { day: '2026-12-01', salePrice: 169, originalPrice: 200 },
    { day: '2026-12-02', salePrice: 150, originalPrice: 200 },
  ]),
  queryPriceHistoryBatch: vi.fn(async (ids: string[]) => {
    const m = new Map();
    for (const id of ids) {
      m.set(id, [
        { day: '2026-12-01', salePrice: 169, originalPrice: 200 },
        { day: '2026-12-02', salePrice: 150, originalPrice: 200 },
      ]);
    }
    return m;
  }),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionsForMerchant: vi.fn(async () => [
    {
      promotionId: 'p-api',
      advertiserId: '19810',
      advertiserName: 'SharkNinja DE',
      code: 'LUFT129',
      title: '10% Extra',
      description: null,
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
      attributable: true,
      deeplink: null,
      terms: null,
      startsAt: null,
      endsAt: '2099-12-31T23:59:59Z',
      status: 'active',
      source: 'awin_api',
    },
  ]),
}));

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { GET } from './route';

function makeDeal(): NormalizedDeal {
  return {
    productId: 'awin:DE:adv19810:1',
    productName: 'Shark Luftreiniger',
    shopName: 'SharkNinja DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
    shopLogoUrl: null,
    originalPrice: 200,
    salePrice: 150,
    discountPercent: 25,
    referencePriceBasis: 'uvp',
    currency: 'EUR',
    category: 'home-garden',
    brand: 'Shark',
    imageUrl: null,
    gallery: null,
    description: 'Air purifier.',
    merchantUrl: 'https://sharkclean.de/p',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-16T00:00:00.000Z',
    lastVerified: '2026-12-17T05:00:00.000Z',
    slug: 'shark-luftreiniger-awin-1',
    eanCode: '0622356290001',
    upcCode: null,
    mpn: 'HP100EU',
    modelNumber: null,
    historicalLowPrice: 150,
    merchantId: '19810',
    affiliateSubid: null,
    hidden: false,
  };
}

beforeEach(() => {
  h.deal = makeDeal();
  h.deals = null;
  h.rateOk = true;
});

describe('GET /api/v1/offers', () => {
  it('returns verified offer envelope with effective voucher price, ETag, and 304 support', async () => {
    const res = await GET(new NextRequest('https://dealradar.me/api/v1/offers?market=DE&slug=shark-luftreiniger-awin-1'));
    expect(res.status).toBe(200);
    const etag = res.headers.get('etag');
    expect(etag).toBeTruthy();

    const json = await res.json();
    expect(json.market).toBe('DE');
    expect(json.count).toBe(1);
    expect(json.offers[0]).toMatchObject({
      slug: 'shark-luftreiniger-awin-1',
      effective_price: 135,
      reference_basis: 'uvp',
      go_url: 'https://dealradar.me/go/shark-luftreiniger-awin-1?c=api',
    });
    expect(json.offers[0].voucher.code).toBe('LUFT129');

    const res304 = await GET(
      new NextRequest('https://dealradar.me/api/v1/offers?market=DE&slug=shark-luftreiniger-awin-1', {
        headers: { 'if-none-match': etag! },
      }),
    );
    expect(res304.status).toBe(304);
  });

  it('rejects unsupported markets with HTTP 400 RFC 9457 problem+json and includes RateLimit headers', async () => {
    const res = await GET(new NextRequest('https://dealradar.me/api/v1/offers?market=US&q=nas'));
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.headers.get('ratelimit-limit')).toBe('60');
    expect(await res.json()).toMatchObject({
      code: 'unsupported_market',
      status: 400,
    });
  });

  it('returns consistent observed_days across limit=5 and limit=6 without truncating price history', async () => {
    h.deals = Array.from({ length: 8 }, (_, i) => ({
      ...makeDeal(),
      productId: `awin:DE:adv19810:${i + 1}`,
      slug: `shark-deal-${i + 1}`,
      salePrice: 150 + i * 10,
      originalPrice: 220 + i * 10,
    }));

    const res5 = await GET(new NextRequest('https://dealradar.me/api/v1/offers?market=DE&limit=5'));
    const res6 = await GET(new NextRequest('https://dealradar.me/api/v1/offers?market=DE&limit=6'));
    const json5 = await res5.json();
    const json6 = await res6.json();

    expect(json5.count).toBe(5);
    expect(json6.count).toBe(6);
    expect(json5.offers[0].observed_days).toBe(2);
    expect(json6.offers[0].observed_days).toBe(2);
    expect(json6.offers[5].observed_days).toBe(2);
  });

  it('disables stale-while-revalidate when an active voucher expires within the cache window', async () => {
    const { getPromotionsForMerchant } = await import('@/lib/db/promotions.repo');
    vi.mocked(getPromotionsForMerchant).mockResolvedValueOnce([
      {
        promotionId: 'p-10s',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'FLASH10',
        title: '10% Flash',
        description: null,
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        currency: 'EUR',
        attributable: true,
        deeplink: null,
        terms: null,
        startsAt: null,
        endsAt: new Date(Date.now() + 10_500).toISOString(),
        status: 'active',
        source: 'awin_api',
      },
    ]);

    const res = await GET(new NextRequest('https://dealradar.me/api/v1/offers?market=DE&slug=shark-luftreiniger-awin-1'));
    expect(res.status).toBe(200);
    const cc = res.headers.get('cache-control') ?? '';
    expect(cc).toContain('stale-while-revalidate=0');
    expect(cc).toMatch(/s-maxage=(?:9|10)\b/);

    const gtinMod = await import('@/lib/db/gtin');
    vi.mocked(gtinMod.lookupDealsByGtin).mockRejectedValueOnce(new Error('gtin hydration timeout'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const gtinErrRes = await GET(
        new NextRequest('https://dealradar.me/api/v1/offers?market=DE&gtin=4006381333931'),
      );
      expect(gtinErrRes.status).toBe(500);
      expect(gtinErrRes.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      errSpy.mockRestore();
    }
  });
});
