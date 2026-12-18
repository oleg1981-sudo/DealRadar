import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  points: [{ day: '2026-12-01', salePrice: 499.99, currency: 'EUR' }],
  queriedId: null as string | null,
  queriedCurrency: undefined as string | undefined,
  resolvedCurrency: 'EUR' as string | undefined,
  resolutionError: false,
  historyQueryError: false,
  cacheSetCalls: 0,
  lastCacheKey: null as string | null,
  rateOk: true,
}));

vi.mock('@/lib/db/price-history.repo', () => ({
  queryPriceHistory: vi.fn(async (productId: string, _days?: number, currency?: string) => {
    h.queriedId = productId;
    h.queriedCurrency = currency;
    if (h.historyQueryError) throw new Error('supabase unavailable');
    return h.points;
  }),
  resolveProductCurrency: vi.fn(async () => {
    if (h.resolutionError) throw new Error('db down');
    return h.resolvedCurrency;
  }),
  resolveProductCurrencyState: vi.fn(async () => {
    if (h.resolutionError) return { status: 'error' as const, message: 'db down' };
    if (h.resolvedCurrency) return { status: 'found' as const, currency: h.resolvedCurrency };
    return { status: 'not_found' as const };
  }),
}));

vi.mock('@/lib/cache/redis', () => ({
  cacheKey: (prefix: string, params: Record<string, string | undefined>) => {
    const k = `${prefix}:${params.productId}:${params.currency ?? ''}`;
    h.lastCacheKey = k;
    return k;
  },
  cacheGet: vi.fn(async () => null),
  cacheSet: vi.fn(async () => {
    h.cacheSetCalls += 1;
  }),
  rateLimitPublicApi: vi.fn(async () => ({ success: h.rateOk })),
}));

import { GET } from './route';

beforeEach(() => {
  h.queriedId = null;
  h.queriedCurrency = undefined;
  h.resolvedCurrency = 'EUR';
  h.resolutionError = false;
  h.historyQueryError = false;
  h.cacheSetCalls = 0;
  h.lastCacheKey = null;
  h.rateOk = true;
});

describe('GET /api/price-history', () => {
  it('accepts multi-colon enhanced AWIN product IDs and returns recorded history', async () => {
    const productId = 'awin:DE:adv127459:46139558297731';
    const req = new NextRequest(`https://dealradar.me/api/price-history?productId=${encodeURIComponent(productId)}`);
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(h.queriedId).toBe(productId);
    expect(body.points).toEqual(h.points);
  });

  it('accepts standard single-colon provider IDs and printable slash merchant IDs', async () => {
    for (const productId of ['awin:12345', 'awin:DE:adv19810:X/1']) {
      const req = new NextRequest(`https://dealradar.me/api/price-history?productId=${encodeURIComponent(productId)}`);
      const res = await GET(req);
      expect(res.status).toBe(200);
      expect(h.queriedId).toBe(productId);
    }
  });

  it.each([
    '',
    'no-colon-id',
    'awin:123;drop-table',
    'awin:../etc/passwd',
    'awin:DE:adv19810:X\u00811',
    `awin:${'x'.repeat(121)}`,
  ])('rejects invalid productId %j with 400 bad_product_id', async (bad) => {
    const req = new NextRequest(`https://dealradar.me/api/price-history?productId=${encodeURIComponent(bad)}`);
    const res = await GET(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('bad_product_id');
    expect(h.queriedId).toBeNull();
  });

  it('returns 429 rate_limit_exceeded when per-IP quota is exhausted', async () => {
    h.rateOk = false;
    const req = new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345');
    const res = await GET(req);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
  });

  it('isolates price history and Redis cache key by canonical deal currency and rejects invalid ?currency=', async () => {
    h.resolvedCurrency = 'EUR';
    const req = new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345');
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(h.queriedCurrency).toBe('EUR');
    expect(h.lastCacheKey).toBe('price-history:awin:12345:EUR');

    const badCur = await GET(
      new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345&currency=EURO'),
    );
    expect(badCur.status).toBe(400);
    expect((await badCur.json()).error).toBe('bad_currency');
  });

  it('refuses unscoped mixed-currency queries and suppresses caching on lookup failure or absent deal', async () => {
    h.resolutionError = true;
    const errRes = await GET(new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345'));
    expect(errRes.status).toBe(503);
    expect(errRes.headers.get('cache-control')).toBe('private, no-store');
    expect(h.queriedId).toBeNull();
    expect(h.cacheSetCalls).toBe(0);

    h.resolutionError = false;
    h.resolvedCurrency = undefined;
    const missingRes = await GET(new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345'));
    expect(missingRes.status).toBe(200);
    expect(missingRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await missingRes.json()).toEqual({ points: [], cached: false });
    expect(h.queriedId).toBeNull();
    expect(h.cacheSetCalls).toBe(0);

    h.resolvedCurrency = 'EUR';
    h.historyQueryError = true;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const queryFailRes = await GET(
        new NextRequest('https://dealradar.me/api/price-history?productId=awin:12345&currency=EUR'),
      );
      expect(queryFailRes.status).toBe(503);
      expect(queryFailRes.headers.get('cache-control')).toBe('private, no-store');
      expect(h.cacheSetCalls).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});
