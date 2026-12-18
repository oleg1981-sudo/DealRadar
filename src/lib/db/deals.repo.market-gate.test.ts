import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NormalizedDeal } from '../providers/types';

const h = vi.hoisted(() => ({
  configured: false,
  providerCalls: 0,
  mockDeals: [] as NormalizedDeal[],
  sbQueryRows: [] as Record<string, unknown>[],
  sbSingleRow: null as Record<string, unknown> | null,
  sbCalls: [] as { op: string; args: unknown[] }[],
}));

vi.mock('server-only', () => ({}));

vi.mock('../providers/registry', () => ({
  fetchDealsAcrossProviders: vi.fn(async () => {
    h.providerCalls++;
    return h.mockDeals;
  }),
}));

vi.mock('./supabase', () => ({
  supabaseConfigured: () => h.configured,
  supabase: () => {
    const makeBuilder = () => {
      let mode: 'list' | 'single' | 'head' = 'list';
      const b: any = {
        select(_cols: string, opts?: { count?: string; head?: boolean }) {
          if (opts?.head) mode = 'head';
          return b;
        },
        in(col: string, vals: unknown[]) { h.sbCalls.push({ op: 'in', args: [col, vals] }); return b; },
        eq(col: string, val: unknown) { h.sbCalls.push({ op: 'eq', args: [col, val] }); return b; },
        neq(col: string, val: unknown) { h.sbCalls.push({ op: 'neq', args: [col, val] }); return b; },
        order() { return b; },
        limit() { return b; },
        range() { return b; },
        async maybeSingle() {
          mode = 'single';
          return { data: h.sbSingleRow, error: null };
        },
        then(resolve: (r: any) => void) {
          if (mode === 'head') resolve({ count: h.sbQueryRows.length, error: null });
          else resolve({ data: h.sbQueryRows, error: null });
        },
      };
      return b;
    };
    return {
      from: () => makeBuilder(),
      rpc: async () => ({ data: [], error: null }),
    };
  },
}));

import { ACTIVE_COUNTRIES } from '../geo/countries';
import {
  queryDeals,
  countDeals,
  distinctBrands,
  distinctShops,
  getDealBySlug,
  getRelatedDeals,
  dealsByIds,
} from './deals.repo';

function makeDeal(overrides: Partial<NormalizedDeal> = {}): NormalizedDeal {
  return {
    productId: 'awin:DE:1',
    productName: 'Test Deal',
    shopName: 'TestShop',
    shopUrl: 'https://example.com/deal',
    shopLogoUrl: null,
    originalPrice: 100,
    salePrice: 50,
    discountPercent: 50,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Acme',
    imageUrl: 'https://example.com/img.jpg',
    gallery: null,
    description: 'Description',
    merchantUrl: null,
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-10-01T00:00:00Z',
    slug: 'test-deal-awin-de-1',
    eanCode: null,
    upcCode: null,
    mpn: null,
    modelNumber: null,
    historicalLowPrice: null,
    merchantId: null,
    affiliateSubid: null,
    hidden: false,
    ...overrides,
  };
}

function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    product_id: 'awin:DE:1',
    product_name: 'Test Deal',
    shop_name: 'TestShop',
    shop_url: 'https://example.com/deal',
    shop_logo_url: null,
    original_price: 100,
    sale_price: 50,
    discount_percent: 50,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Acme',
    image_url: 'https://example.com/img.jpg',
    gallery: null,
    description: 'Description',
    description_html: null,
    feed_attrs: null,
    rating_value: null,
    rating_count: null,
    rating_source: null,
    merchant_url: null,
    country: 'DE',
    city: null,
    is_sponsored: true,
    source: 'awin',
    last_updated: '2026-10-01T00:00:00Z',
    slug: 'test-deal-awin-de-1',
    ean_code: null,
    upc_code: null,
    mpn: null,
    model_number: null,
    merchant_sku: null,
    historical_low_price: null,
    merchant_id: null,
    affiliate_subid: null,
    hidden: false,
    ...overrides,
  };
}

beforeEach(() => {
  h.configured = false;
  h.providerCalls = 0;
  h.mockDeals = [];
  h.sbQueryRows = [];
  h.sbSingleRow = null;
  h.sbCalls = [];
});

describe('deals.repo runtime legal_cleared market gate', () => {
  it('short-circuits inactive markets without querying providers or Supabase', async () => {
    h.configured = true;
    await expect(queryDeals({ country: 'AT' })).resolves.toEqual([]);
    await expect(countDeals('FR')).resolves.toBe(0);
    await expect(distinctBrands('AT')).resolves.toEqual([]);
    await expect(distinctShops('GB')).resolves.toEqual([]);
    await expect(getDealBySlug('some-slug', 'AT')).resolves.toBeNull();
    await expect(getRelatedDeals({ productId: 'x', country: 'AT', category: 'electronics', brand: null })).resolves.toEqual([]);
    expect(h.providerCalls).toBe(0);
    expect(h.sbCalls).toHaveLength(0);
  });

  it('rejects a Supabase deal row belonging to a non-active market even when queried without country param', async () => {
    h.configured = true;
    h.sbSingleRow = makeRow({ country: 'AT', slug: 'austrian-deal' });
    await expect(getDealBySlug('austrian-deal')).resolves.toBeNull();

    h.sbSingleRow = makeRow({ country: 'DE', slug: 'german-deal' });
    const found = await getDealBySlug('german-deal');
    expect(found?.country).toBe('DE');
    expect(h.sbCalls.some((c) => c.op === 'in' && c.args[0] === 'country')).toBe(true);
  });

  it('restricts dealsByIds queries to ACTIVE_COUNTRIES', async () => {
    h.configured = true;
    h.sbQueryRows = [makeRow({ country: 'DE', product_id: 'awin:DE:1' })];
    const rows = await dealsByIds(['awin:DE:1', 'awin:AT:2']);
    expect(rows).toHaveLength(1);
    expect(h.sbCalls).toContainEqual({ op: 'in', args: ['country', [...ACTIVE_COUNTRIES]] });
    expect(h.sbCalls).toContainEqual({ op: 'in', args: ['product_id', ['awin:DE:1', 'awin:AT:2']] });
    expect(h.sbCalls).toContainEqual({ op: 'eq', args: ['hidden', false] });

    h.configured = false;
    await expect(dealsByIds(['awin:DE:1'])).resolves.toEqual([]);
  });

  it('allows active DE queries', async () => {
    h.configured = false;
    h.mockDeals = [makeDeal({ country: 'DE' })];
    await expect(queryDeals({ country: 'DE' })).resolves.toHaveLength(1);
    await expect(countDeals('DE')).resolves.toBe(1);
  });
});

describe('getRelatedDeals', () => {
  it('excludes the current deal, ignores hidden rows, and prioritizes matching brand', async () => {
    h.configured = false;
    h.mockDeals = [
      makeDeal({ productId: 'awin:DE:current', productName: 'Anker Powerbank', brand: 'Anker', discountPercent: 70 }),
      makeDeal({ productId: 'awin:DE:other1', productName: 'Sony Headphones', brand: 'Sony', discountPercent: 60 }),
      makeDeal({ productId: 'awin:DE:same1', productName: 'Anker Charger', brand: 'anker', discountPercent: 40 }),
      makeDeal({ productId: 'awin:DE:hidden', productName: 'Anker Stand', brand: 'Anker', hidden: true }),
      makeDeal({ productId: 'awin:DE:same2', productName: 'Anker Cable', brand: 'Anker', discountPercent: 30 }),
    ];

    const rel = await getRelatedDeals(
      { productId: 'awin:DE:current', country: 'DE', category: 'electronics', brand: 'Anker' },
      3,
    );
    expect(rel.map((d) => d.productId)).toEqual([
      'awin:DE:same1',
      'awin:DE:same2',
      'awin:DE:other1',
    ]);
  });
});
