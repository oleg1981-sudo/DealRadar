import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { NormalizedDeal } from '@/lib/providers/types';

const h = vi.hoisted(() => ({
  deal: null as NormalizedDeal | null,
  throwOnGetByProductId: false,
  throwOnQueryDeals: false,
  gtinQueries: [] as string[],
  merchantPromos: [] as Record<string, unknown>[],
  allPromos: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitPublicApi: async () => ({ success: true }),
}));

vi.mock('@/lib/db/deals.repo', () => ({
  getDealBySlug: vi.fn(async () => h.deal),
  getDealByProductId: vi.fn(async () => {
    if (h.throwOnGetByProductId) throw new Error('statement timeout on deals_by_product_id');
    return h.deal;
  }),
  queryDeals: vi.fn(async () => {
    if (h.throwOnQueryDeals) throw new Error('statement timeout on query_deals');
    return h.deal ? [h.deal] : [];
  }),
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
      salePrice: i === 0 ? 499 : 449,
      currency: 'EUR',
    })),
  ),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionsForMerchant: vi.fn(async () => h.merchantPromos),
  getAllActiveAndRevokedPromotions: vi.fn(async () => h.allPromos),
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
  h.throwOnGetByProductId = false;
  h.throwOnQueryDeals = false;
  h.gtinQueries.length = 0;
  h.merchantPromos = [];
  h.allPromos = [];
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
    lastVerifyOutcome: 'ok-live',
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

  it('isolates missing-merchantId deals, enforces minSpend, suppresses nameless revocations, and matches historical low by product_id', async () => {
    h.allPromos = [
      {
        promotionId: 'other-1',
        advertiserId: '99999',
        advertiserName: 'Unrelated Shop',
        code: 'LEAK10',
        title: '10% auf alles',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'sn-act',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'XMAS12',
        title: '12% auf alles',
        discountType: 'percentage',
        discountValue: 12,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'sn-rev-nameless',
        advertiserId: '19810',
        advertiserName: null,
        code: 'XMAS12',
        title: 'Revoked XMAS12',
        discountType: null,
        discountValue: null,
        minSpend: null,
        status: 'revoked',
      },
    ];

    // 1. Existing deal with missing merchantId and non-AWIN productId must NOT leak global promotions
    h.deal = {
      ...h.deal!,
      productId: 'kelkoo:991',
      merchantId: null,
      shopName: 'Local Shop',
      slug: 'local-shop-item',
    };
    const noMidRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { slug: 'local-shop-item' } },
      }),
    );
    expect((await noMidRes.json()).result.structuredContent).toMatchObject({
      found: true,
      active_count: 0,
      active_promotions: [],
    });

    // 2. €100 deal must exclude €150 minSpend voucher
    h.deal = {
      ...h.deal!,
      productId: 'awin:DE:adv127459:small',
      merchantId: '127459',
      salePrice: 100,
      slug: 'renogy-100',
    };
    h.merchantPromos = [
      {
        promotionId: 'high-min',
        advertiserId: '127459',
        advertiserName: 'Renogy DE',
        code: 'MIN150',
        title: '15€ ab 150€',
        discountType: 'fixed',
        discountValue: 15,
        minSpend: 150,
        status: 'active',
      },
    ];
    const minSpendRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { slug: 'renogy-100' } },
      }),
    );
    expect((await minSpendRes.json()).result.structuredContent.active_count).toBe(0);

    // 3. Merchant-name lookup suppresses code revoked by a nameless tombstone sharing advertiserId
    const byNameRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'SharkNinja' } },
      }),
    );
    const byNameJson = await byNameRes.json();
    expect(byNameJson.result.structuredContent.active_count).toBe(0);
    expect(byNameJson.result.structuredContent.revoked_promotions).toHaveLength(1);

    // 4. compare_observed_prices agrees on is_verified_historical_low by product_id alone
    h.deal = {
      ...h.deal!,
      productId: 'awin:DE:adv127459:1',
      salePrice: 449,
      historicalLowPrice: 449,
    };
    const cmpRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'compare_observed_prices', arguments: { product_id: 'awin:DE:adv127459:1' } },
      }),
    );
    expect((await cmpRes.json()).result.structuredContent.is_verified_historical_low).toBe(true);

    // 5. Cross-advertiser revocations do not collide ("Shop DE" SAVE vs "Shop AT" revoked SAVE),
    // code-less campaigns are excluded, and merchant substring "dm" does not match "Goldmaid"
    h.allPromos = [
      {
        promotionId: 'de-save',
        advertiserId: '1001',
        advertiserName: 'Shop DE',
        code: 'SAVE',
        title: '10% auf alles',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'at-revoked-save',
        advertiserId: '2002',
        advertiserName: 'Shop AT',
        code: 'SAVE',
        title: 'Revoked SAVE in AT',
        discountType: null,
        discountValue: null,
        minSpend: null,
        status: 'revoked',
      },
      {
        promotionId: 'codeless-sale',
        advertiserId: '1001',
        advertiserName: 'Shop DE',
        code: null,
        title: 'General Sale Campaign',
        discountType: null,
        discountValue: null,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'goldmaid-1',
        advertiserId: '3003',
        advertiserName: 'Goldmaid DE',
        code: 'GOLD10',
        title: '10% Schmuck',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        status: 'active',
      },
    ];
    const shopRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'Shop' } },
      }),
    );
    const shopJson = (await shopRes.json()).result.structuredContent;
    expect(shopJson.active_count).toBe(1);
    expect(shopJson.active_promotions[0].promotionId).toBe('de-save');
    // Agents only ever receive first-party redirector links (re-validated on click, attributable),
    // never raw affiliate network deeplinks.
    expect(shopJson.active_promotions[0].go_url).toBe('https://dealradar.me/go/promo/de-save?c=mcp');
    expect('deeplink' in shopJson.active_promotions[0]).toBe(false);
    expect(shopJson.go_url).toBe('https://dealradar.me/go/promo/de-save?c=mcp');
    expect(JSON.stringify(shopJson)).not.toContain('awin1.com');

    h.deal = null;
    const dmRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'dm' } },
      }),
    );
    expect((await dmRes.json()).result.structuredContent.active_count).toBe(0);
  });

  it('prioritizes exact merchant names over regional suffixes, blocks bare country/legal tokens, requires resolved deal on price history, and caps streamed bodies at 32KB', async () => {
    h.allPromos = [
      {
        promotionId: 'exact-shop',
        advertiserId: '1000',
        advertiserName: 'Shop',
        code: 'EXACT10',
        title: '10% auf Shop',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'regional-shop-de',
        advertiserId: '2002',
        advertiserName: 'Shop DE',
        code: 'REGIONAL20',
        title: '20% auf Shop DE',
        discountType: 'percentage',
        discountValue: 20,
        minSpend: null,
        status: 'active',
      },
      {
        promotionId: 'acme-gmbh',
        advertiserId: '3003',
        advertiserName: 'Acme Hardware GmbH',
        code: 'ACME15',
        title: '15% auf Hardware',
        discountType: 'percentage',
        discountValue: 15,
        minSpend: null,
        status: 'active',
      },
    ];

    const exactShopRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'Shop' } },
      }),
    );
    const exactShopJson = (await exactShopRes.json()).result.structuredContent;
    expect(exactShopJson.active_count).toBe(1);
    expect(exactShopJson.active_promotions[0].promotionId).toBe('exact-shop');

    h.deal = null;
    for (const genericToken of ['de', 'DE', 'GmbH']) {
      const genericRes = await POST(
        rpcReq({
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: { name: 'check_voucher', arguments: { merchant: genericToken } },
        }),
      );
      expect((await genericRes.json()).result.structuredContent.active_count).toBe(0);
    }

    const unresolvedHistoryRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: 'compare_observed_prices', arguments: { product_id: 'unknown:pid:1' } },
      }),
    );
    expect((await unresolvedHistoryRes.json()).result.structuredContent).toEqual({
      found: false,
      points: [],
    });

    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"pad":"'));
        controller.enqueue(enc.encode('a'.repeat(35_000)));
        controller.enqueue(enc.encode('"}}'));
        controller.close();
      },
    });
    const streamedReq = new NextRequest('https://dealradar.me/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      // @ts-expect-error Node fetch duplex option required for ReadableStream request bodies
      duplex: 'half',
    });
    const streamedRes = await POST(streamedReq);
    expect(streamedRes.status).toBe(413);
  });

  it('surfaces secondary DB timeouts as isError:true and deduplicates revocation tombstones while excluding restricted codes', async () => {
    h.deal = null;
    h.throwOnGetByProductId = true;
    const pidTimeoutRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: { name: 'compare_observed_prices', arguments: { product_id: 'awin:DE:adv127459:1' } },
      }),
    );
    expect((await pidTimeoutRes.json()).result.isError).toBe(true);

    h.throwOnGetByProductId = false;
    h.throwOnQueryDeals = true;
    h.allPromos = [];
    const fallbackTimeoutRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'Renogy' } },
      }),
    );
    expect((await fallbackTimeoutRes.json()).result.isError).toBe(true);

    h.throwOnQueryDeals = false;
    h.allPromos = [
      {
        promotionId: '11',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'XMAS12',
        title: '12% Weihnachtsrabatt',
        status: 'revoked',
        source: 'awin_api',
      },
      {
        promotionId: 'revoked:19810:XMAS12',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'XMAS12',
        title: 'XMAS12',
        status: 'revoked',
        source: 'revocation_tombstone',
      },
      {
        promotionId: 'news-code-1',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'NEWS10',
        title: '10% off when you sign up for the newsletter',
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
        status: 'active',
        source: 'awin_api',
      },
    ];
    const dedupedRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { merchant: 'SharkNinja DE' } },
      }),
    );
    const dedupedJson = (await dedupedRes.json()).result.structuredContent;
    expect(dedupedJson.revoked_promotions).toHaveLength(1);
    expect(dedupedJson.revoked_promotions[0].title).toBe('12% Weihnachtsrabatt');
    expect(dedupedJson.active_count).toBe(0);
  });

  it('rejects minimum-order-value false discounts, currency-first exclusions, and trailing-newline oversized terms across find_exact_offer and check_voucher', async () => {
    const { createRequire } = await import('node:module');
    const cjsReq = createRequire(import.meta.url);
    const { normalizePromotion } = cjsReq('../../../../scripts/sync-awin-promotions.cjs');

    h.deal = {
      ...h.deal!,
      productId: 'awin:DE:adv19810:item-260',
      slug: 'shark-260-item',
      productName: 'Shark Staubsauger 260',
      shopName: 'SharkNinja DE',
      merchantId: '19810',
      salePrice: 260,
      originalPrice: 260,
      discountPercent: 0,
      currency: 'EUR',
      hidden: false,
    };

    const rawMbwPromo = normalizePromotion({
      id: 'eng-mov-150',
      advertiserId: '19810',
      voucherCode: 'MOV150',
      title: 'Voucher: minimum order value €150',
      currency: 'EUR',
    });
    expect(rawMbwPromo?.discount_type).toBeNull();
    expect(rawMbwPromo?.discount_value).toBeNull();
    expect(rawMbwPromo?.min_spend).toBe(150);

    h.merchantPromos = [
      {
        promotionId: rawMbwPromo.promotion_id,
        advertiserId: rawMbwPromo.advertiser_id,
        advertiserName: 'SharkNinja DE',
        code: rawMbwPromo.code,
        title: rawMbwPromo.title,
        discountType: rawMbwPromo.discount_type,
        discountValue: rawMbwPromo.discount_value,
        minSpend: rawMbwPromo.min_spend,
        currency: rawMbwPromo.currency,
        status: 'active',
      },
      {
        promotionId: 'cur-first-excl',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'EXCL250',
        title: '10% Rabatt',
        terms: 'MBW 150 - Produkte ab €250 sind ausgeschlossen',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: 150,
        currency: 'EUR',
        status: 'active',
      },
      {
        promotionId: 'raw-32k-newline',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'NL32K',
        title: '10% Rabatt',
        terms: `${'a'.repeat(32_000)}\n`,
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        currency: 'EUR',
        status: 'active',
      },
    ];

    const offerRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: { name: 'find_exact_offer', arguments: { slug: 'shark-260-item' } },
      }),
    );
    const offerBody = (await offerRes.json()).result.structuredContent;
    expect(offerBody.effective_price).toBe(260);
    expect(offerBody.best_voucher).toBeNull();

    const checkRes = await POST(
      rpcReq({
        jsonrpc: '2.0',
        id: 41,
        method: 'tools/call',
        params: { name: 'check_voucher', arguments: { slug: 'shark-260-item' } },
      }),
    );
    const checkBody = (await checkRes.json()).result.structuredContent;
    expect(checkBody.active_count).toBe(0);
    expect(checkBody.active_promotions).toEqual([]);
  });

  it('enforces German regional rates, spending-instruction floors, market-headed exclusions, fixed-discount caps, and strict > cent thresholds across MCP tools', async () => {
    const { createRequire } = await import('node:module');
    const cjsReq = createRequire(import.meta.url);
    const { normalizePromotion } = cjsReq('../../../../scripts/sync-awin-promotions.cjs');

    h.deal = {
      ...h.deal!,
      productId: 'awin:DE:adv19810:item-300',
      slug: 'shark-300-item',
      productName: 'Shark Staubsauger 300',
      shopName: 'SharkNinja DE',
      merchantId: '19810',
      salePrice: 300,
      originalPrice: 300,
      discountPercent: 0,
      currency: 'EUR',
      hidden: false,
    };

    // 1. Regional rate heading: "Österreich: 20% Rabatt. Deutschland: 10% Rabatt" -> €270 (10%) on €300 DE deal
    const regNorm = normalizePromotion({
      id: 'reg-de-10',
      advertiserId: '19810',
      voucherCode: 'REGDE10',
      title: 'Österreich: 20% Rabatt. Deutschland: 10% Rabatt',
      currency: 'EUR',
    });
    h.merchantPromos = [
      {
        promotionId: regNorm.promotion_id,
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: regNorm.code,
        title: regNorm.title,
        discountType: regNorm.discount_type,
        discountValue: regNorm.discount_value,
        minSpend: regNorm.min_spend,
        currency: 'EUR',
        status: 'active',
      },
    ];
    const regOffer = (
      await (
        await POST(
          rpcReq({
            jsonrpc: '2.0',
            id: 50,
            method: 'tools/call',
            params: { name: 'find_exact_offer', arguments: { slug: 'shark-300-item' } },
          }),
        )
      ).json()
    ).result.structuredContent;
    expect(regOffer.effective_price).toBe(270);

    // 2. Spending instructions + market-headed exclusion + contradictory fixed > maxCap all evaluate to €300 / active_count=0 on €300 deal
    const spendEn = normalizePromotion({
      id: 'spend-en',
      advertiserId: '19810',
      voucherCode: 'SPEND150EN',
      title: 'Voucher: spend €150 on everything',
      currency: 'EUR',
    });
    const spendDe = normalizePromotion({
      id: 'spend-de',
      advertiserId: '19810',
      voucherCode: 'SPEND150DE',
      title: 'Gutschein: ab mindestens 150 € auf alles',
      currency: 'EUR',
    });
    const headedExcl = normalizePromotion({
      id: 'de-excl-250',
      advertiserId: '19810',
      voucherCode: 'DEEXCL250',
      title: '10% Rabatt',
      terms: 'Deutschland: Produkte ab €250 sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const contraCap = normalizePromotion({
      id: 'contra-cap-20-10',
      advertiserId: '19810',
      voucherCode: 'CONTRA20',
      title: '20 € Rabatt',
      terms: 'Maximaler Rabatt: €10',
      discountType: 'fixed',
      discountValue: 20,
      currency: 'EUR',
    });
    h.merchantPromos = [spendEn, spendDe, headedExcl, contraCap].map((p) => ({
      promotionId: p.promotion_id,
      advertiserId: '19810',
      advertiserName: 'SharkNinja DE',
      code: p.code,
      title: p.title,
      terms: p.terms,
      discountType: p.discount_type,
      discountValue: p.discount_value,
      minSpend: p.min_spend,
      currency: 'EUR',
      status: 'active',
    }));

    const blockedOffer = (
      await (
        await POST(
          rpcReq({
            jsonrpc: '2.0',
            id: 51,
            method: 'tools/call',
            params: { name: 'find_exact_offer', arguments: { slug: 'shark-300-item' } },
          }),
        )
      ).json()
    ).result.structuredContent;
    expect(blockedOffer.effective_price).toBe(300);
    expect(blockedOffer.best_voucher).toBeNull();

    const blockedCheck = (
      await (
        await POST(
          rpcReq({
            jsonrpc: '2.0',
            id: 52,
            method: 'tools/call',
            params: { name: 'check_voucher', arguments: { slug: 'shark-300-item' } },
          }),
        )
      ).json()
    ).result.structuredContent;
    expect(blockedCheck.active_count).toBe(0);

    // 3. Strict `>` ("10% off orders over €150") rejects exact €150.00 and discounts €150.01
    h.merchantPromos = [
      {
        promotionId: 'strict-over-150',
        advertiserId: '19810',
        advertiserName: 'SharkNinja DE',
        code: 'OVER150',
        title: '10% off orders over €150',
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        currency: 'EUR',
        status: 'active',
      },
    ];
    h.deal = { ...h.deal!, salePrice: 150, originalPrice: 150, slug: 'shark-150-exact' };
    const exact150Offer = (
      await (
        await POST(
          rpcReq({
            jsonrpc: '2.0',
            id: 53,
            method: 'tools/call',
            params: { name: 'find_exact_offer', arguments: { slug: 'shark-150-exact' } },
          }),
        )
      ).json()
    ).result.structuredContent;
    expect(exact150Offer.effective_price).toBe(150);

    h.deal = { ...h.deal!, salePrice: 150.01, originalPrice: 150.01, slug: 'shark-15001' };
    const over150Offer = (
      await (
        await POST(
          rpcReq({
            jsonrpc: '2.0',
            id: 54,
            method: 'tools/call',
            params: { name: 'find_exact_offer', arguments: { slug: 'shark-15001' } },
          }),
        )
      ).json()
    ).result.structuredContent;
    expect(over150Offer.effective_price).toBe(135.01);
  });
});
