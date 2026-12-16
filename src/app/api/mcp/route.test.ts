import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { NormalizedDeal } from '@/lib/providers/types';

const h = vi.hoisted(() => ({
  deal: null as NormalizedDeal | null,
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitDeals: async () => ({ success: true }),
}));

vi.mock('@/lib/db/deals.repo', () => ({
  getDealBySlug: vi.fn(async () => h.deal),
  queryDeals: vi.fn(async () => (h.deal ? [h.deal] : [])),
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

function rpcReq(body: unknown) {
  return new NextRequest('https://dealradar.me/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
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
    eanCode: null,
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
  it('exposes server metadata on GET and 4 readOnly tools on initialize + tools/list', async () => {
    const infoRes = await GET();
    expect(infoRes.status).toBe(200);
    expect((await infoRes.json()).tools).toContain('find_exact_offer');

    const initRes = await POST(rpcReq({ jsonrpc: '2.0', id: 1, method: 'initialize' }));
    const initJson = await initRes.json();
    expect(initJson.result.serverInfo.name).toBe('dealradar-mcp');

    const listRes = await POST(rpcReq({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const listJson = await listRes.json();
    expect(listJson.result.tools).toHaveLength(4);
    for (const tool of listJson.result.tools) {
      expect(tool.annotations.readOnlyHint).toBe(true);
    }
  });

  it('executes find_exact_offer and returns verified metadata plus /go/[slug]?c=mcp link', async () => {
    const callRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'find_exact_offer', arguments: { slug: 'renogy-lifepo4-200ah-awin-1' } },
      }),
    );
    const json = await callRes.json();
    expect(json.result.structuredContent).toMatchObject({
      found: true,
      effective_price: 449,
      is_verified_historical_low: true,
      go_url: 'https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=mcp',
    });
  });

  it('returns JSON-RPC method-not-found error on unknown methods', async () => {
    const errRes = await POST(rpcReq({ jsonrpc: '2.0', id: 4, method: 'resources/delete' }));
    const json = await errRes.json();
    expect(json.error.code).toBe(-32601);
  });
});
