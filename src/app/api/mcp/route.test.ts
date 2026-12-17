import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { NormalizedDeal } from '@/lib/providers/types';

const h = vi.hoisted(() => ({
  deal: null as NormalizedDeal | null,
  gtinQueries: [] as string[],
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitPublicApi: async () => ({ success: true }),
}));

vi.mock('@/lib/db/deals.repo', () => ({
  getDealBySlug: vi.fn(async () => h.deal),
  queryDeals: vi.fn(async () => (h.deal ? [h.deal] : [])),
}));

vi.mock('@/lib/db/gtin', () => ({
  lookupDealsByGtin: vi.fn(async (gtin: string) => {
    h.gtinQueries.push(gtin);
    return h.deal ? [h.deal] : [];
  }),
}));

vi.mock('@/lib/db/price-history.repo', () => ({
  queryPriceHistory: vi.fn(async () =>
    Array.from({ length: 22 }, (_, i) => ({
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      salePrice: 449,
      currency: 'EUR',
    })),
  ),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionsForMerchant: vi.fn(async () => []),
  getAllActiveAndRevokedPromotions: vi.fn(async () => []),
}));

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { POST, GET } from './route';

function rpcReq(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://dealradar.me/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.gtinQueries.length = 0;
  h.deal = {
    productId: 'awin:DE:adv127459:1',
    productName: 'Renogy LiFePO4 200Ah',
    shopName: 'Renogy DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459',
    shopLogoUrl: null,
    originalPrice: 599,
    salePrice: 449,
    discountPercent: 25,
    referencePriceBasis: 'uvp',
    currency: 'EUR',
    category: 'electronics',
    brand: 'Renogy',
    imageUrl: null,
    gallery: null,
    description: '200Ah battery.',
    merchantUrl: 'https://de.renogy.com/p',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-16T00:00:00.000Z',
    lastVerified: '2026-12-17T04:00:00.000Z',
    slug: 'renogy-lifepo4-200ah-awin-1',
    eanCode: '0712345678901',
    upcCode: null,
    mpn: null,
    modelNumber: null,
    historicalLowPrice: 449,
    merchantId: '127459',
    affiliateSubid: null,
    hidden: false,
  };
});

describe('/api/mcp Streamable HTTP JSON-RPC server', () => {
  it('returns 405 Method Not Allowed on GET (non-SSE Streamable HTTP spec) and 202 empty body on notifications', async () => {
    const getRes = await GET();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST, OPTIONS');
    expect(getRes.headers.get('content-type')).toContain('application/problem+json');

    const notifRes = await POST(rpcReq({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe('');
  });

  it('exposes 4 readOnly tools on initialize + tools/list with MCP-Protocol-Version CORS header', async () => {
    const initRes = await POST(rpcReq({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    expect(initRes.headers.get('mcp-protocol-version')).toBe('2025-03-26');
    expect(initRes.headers.get('access-control-allow-headers')).toContain('MCP-Protocol-Version');
    const initJson = await initRes.json();
    expect(initJson.result.serverInfo.name).toBe('dealradar-mcp');

    const listRes = await POST(rpcReq({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const listJson = await listRes.json();
    expect(listJson.result.tools).toHaveLength(4);
    for (const tool of listJson.result.tools) {
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
  });

  it('uses direct GTIN lookup on find_exact_offer and returns isError:true on unsupported markets', async () => {
    const callRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'find_exact_offer', arguments: { gtin: '0712345678901' } },
      }),
    );
    const json = await callRes.json();
    expect(h.gtinQueries).toEqual(['0712345678901']);
    expect(json.result.structuredContent).toMatchObject({
      found: true,
      effective_price: 449,
      is_verified_historical_low: true,
      go_url: 'https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=mcp',
    });

    const badMarketRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'find_exact_offer', arguments: { market: 'US', query: 'nas' } },
      }),
    );
    const badMarketJson = await badMarketRes.json();
    expect(badMarketJson.result.isError).toBe(true);
  });

  it('rejects malformed or cross-origin Origin headers with 403, JSON-RPC batches with -32600, and unknown methods with -32601', async () => {
    const badOrigin = await POST(rpcReq({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'not-a-valid-origin' }));
    expect(badOrigin.status).toBe(403);

    const evilOrigin = await POST(rpcReq({ jsonrpc: '2.0', id: 5, method: 'ping' }, { origin: 'https://evil.example' }));
    expect(evilOrigin.status).toBe(403);

    const batchRes = await POST(rpcReq([{ jsonrpc: '2.0', id: 1, method: 'ping' }]));
    expect(batchRes.status).toBe(400);
    expect((await batchRes.json()).error.code).toBe(-32600);

    const errRes = await POST(rpcReq({ jsonrpc: '2.0', id: 6, method: 'resources/delete' }));
    const json = await errRes.json();
    expect(json.error.code).toBe(-32601);
  });

  it('does not leak global promotions when check_voucher queries an unknown slug and hides go_url on hidden deals', async () => {
    h.deal = null;
    const unknownSlugRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { slug: 'nonexistent-slug' } },
      }),
    );
    const unknownJson = await unknownSlugRes.json();
    expect(unknownJson.result.structuredContent).toMatchObject({
      found: false,
      error: 'deal_not_found',
      active_count: 0,
      active_promotions: [],
    });

    h.deal = {
      ...h.deal!,
      productId: 'awin:DE:adv127459:hidden',
      productName: 'Hidden Battery',
      shopName: 'Renogy DE',
      shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459',
      shopLogoUrl: null,
      originalPrice: 599,
      salePrice: 449,
      discountPercent: 25,
      currency: 'EUR',
      category: 'electronics',
      brand: 'Renogy',
      imageUrl: null,
      gallery: null,
      description: '200Ah battery.',
      merchantUrl: 'https://de.renogy.com/p',
      country: 'DE',
      city: null,
      isSponsored: true,
      source: 'awin',
      lastUpdated: '2026-12-16T00:00:00.000Z',
      slug: 'hidden-battery',
      hidden: true,
    };
    const hiddenRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'find_exact_offer', arguments: { slug: 'hidden-battery' } },
      }),
    );
    const hiddenJson = await hiddenRes.json();
    expect(hiddenJson.result.structuredContent).toMatchObject({
      found: true,
      availability: 'out_of_stock',
      go_url: null,
    });
  });
});
