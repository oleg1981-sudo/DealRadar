import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  points: [{ day: '2026-12-01', salePrice: 499.99, currency: 'EUR' }],
  queriedId: null as string | null,
  rateOk: true,
}));

vi.mock('@/lib/db/price-history.repo', () => ({
  queryPriceHistory: vi.fn(async (productId: string) => {
    h.queriedId = productId;
    return h.points;
  }),
}));

vi.mock('@/lib/cache/redis', () => ({
  cacheKey: (prefix: string, params: Record<string, string>) => `${prefix}:${params.productId}`,
  cacheGet: vi.fn(async () => null),
  cacheSet: vi.fn(async () => undefined),
  rateLimitPublicApi: vi.fn(async () => ({ success: h.rateOk })),
}));

import { GET } from './route';

beforeEach(() => {
  h.queriedId = null;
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

  it('accepts standard single-colon provider IDs', async () => {
    const productId = 'awin:12345';
    const req = new NextRequest(`https://dealradar.me/api/price-history?productId=${encodeURIComponent(productId)}`);
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(h.queriedId).toBe(productId);
  });

  it.each([
    '',
    'no-colon-id',
    'awin:123;drop-table',
    'awin:../etc/passwd',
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
});
