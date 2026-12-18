import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

const h = vi.hoisted(() => ({
  promo: null as MerchantPromotion | null,
  merchantPromos: [] as MerchantPromotion[],
  merchantOk: true,
  rateAllowed: true,
  insertedClicks: [] as Record<string, unknown>[],
  onMerchantLookup: null as null | (() => void),
  onClickInsert: null as null | (() => void),
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitOutboundClick: async () => ({ success: h.rateAllowed }),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionById: vi.fn(async () => h.promo),
  getPromotionsForMerchantResult: vi.fn(async () => {
    h.onMerchantLookup?.();
    return {
      promotions: h.merchantPromos,
      ok: h.merchantOk,
    };
  }),
}));

vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => ({
    from: (table: string) => ({
      insert: async (row: Record<string, unknown>) => {
        h.onClickInsert?.();
        if (table === 'outbound_clicks') h.insertedClicks.push(row);
        return { error: null };
      },
    }),
  }),
}));

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { GET } from './route';

function makePromo(over: Partial<MerchantPromotion> = {}): MerchantPromotion {
  return {
    promotionId: 'promo-19810-save10',
    advertiserId: '19810',
    advertiserName: 'SharkNinja DE',
    code: 'SAVE10',
    title: '10% Rabatt auf alles',
    description: null,
    discountType: 'percentage',
    discountValue: 10,
    minSpend: 150,
    currency: 'EUR',
    attributable: true,
    deeplink: 'https://www.awin1.com/cread.php?awinmid=19810&awinaffid=2951525&ued=https%3A%2F%2Fsharkclean.de%2F',
    terms: null,
    startsAt: null,
    endsAt: '2099-12-31T23:59:59Z',
    status: 'active',
    source: 'awin_api',
    ...over,
  };
}

describe('GET /go/promo/[promotionId] affiliate voucher redirector', () => {
  beforeEach(() => {
    vi.useRealTimers();
    h.promo = makePromo();
    h.merchantPromos = [];
    h.merchantOk = true;
    h.rateAllowed = true;
    h.insertedClicks.length = 0;
    h.onMerchantLookup = null;
    h.onClickInsert = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('redirects active eligible vouchers with unique reconcilable dp1 clickref2 tokens matching outbound_clicks', async () => {
    const req1 = new NextRequest('https://dealradar.me/go/promo/promo-p1?c=voucher', {
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    });
    h.promo = makePromo({ promotionId: 'promo-p1' });
    const res1 = await GET(req1, { params: { promotionId: 'promo-p1' } });
    expect(res1.status).toBe(302);
    expect(res1.headers.get('cache-control')).toBe('private, no-store');
    expect(res1.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const parsed1 = new URL(res1.headers.get('location') || '');
    expect(parsed1.hostname).toBe('www.awin1.com');
    expect(parsed1.searchParams.get('awinmid')).toBe('19810');
    expect(parsed1.searchParams.get('awinaffid')).toBe('2951525');
    expect(parsed1.searchParams.get('clickref')).toContain('dealradar_DE_voucher_');
    expect(parsed1.searchParams.get('clickref4')).toBe('voucher');
    const clickId1 = String(h.insertedClicks[0]?.click_id || '');
    expect(clickId1.length).toBeGreaterThan(12);
    expect(parsed1.searchParams.get('clickref2')).toBe(`dp1:${clickId1}`);

    // Second promotion for the exact same advertiser gets a distinct dp1 token and slug
    h.promo = makePromo({ promotionId: 'promo-p2', code: 'SAVE15' });
    const res2 = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-p2?c=voucher', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-p2' } },
    );
    const parsed2 = new URL(res2.headers.get('location') || '');
    const clickId2 = String(h.insertedClicks[1]?.click_id || '');
    expect(clickId2).not.toBe(clickId1);
    expect(parsed2.searchParams.get('clickref2')).toBe(`dp1:${clickId2}`);
    expect(h.insertedClicks[0]).toMatchObject({ product_id: null, slug: 'promo:promo-p1', advertiser_id: '19810', channel: 'voucher' });
    expect(h.insertedClicks[1]).toMatchObject({ product_id: null, slug: 'promo:promo-p2', advertiser_id: '19810', channel: 'voucher' });
  });

  it('blocks initially expired offers AND offers expiring mid-flight during merchant lookup or click insert', async () => {
    const baseMs = Date.parse('2026-12-18T12:00:00.000Z');
    vi.useFakeTimers();
    vi.setSystemTime(baseMs);

    // 1. Initial expiry
    h.promo = makePromo({ endsAt: new Date(baseMs - 1000).toISOString() });
    const expiredInit = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(expiredInit.status).toBe(302);
    expect(expiredInit.headers.get('location')).toBe('https://dealradar.me/de/gutscheine/sharkninja-de');
    expect(h.insertedClicks).toHaveLength(0);

    // 2. Expires during merchant revocation lookup (+1000ms past +500ms lifetime -> zero click logged, hub redirect)
    h.promo = makePromo({ endsAt: new Date(baseMs + 500).toISOString() });
    h.onMerchantLookup = () => {
      vi.setSystemTime(baseMs + 1000);
    };
    const expiredDuringLookup = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(expiredDuringLookup.status).toBe(302);
    expect(expiredDuringLookup.headers.get('location')).toBe('https://dealradar.me/de/gutscheine/sharkninja-de');
    expect(h.insertedClicks).toHaveLength(0);

    // 3. Expires during outbound_clicks insert (+800ms past +500ms lifetime -> hub redirect instead of AWIN)
    vi.setSystemTime(baseMs);
    h.onMerchantLookup = null;
    h.onClickInsert = () => {
      vi.setSystemTime(baseMs + 800);
    };
    const expiredDuringInsert = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(expiredDuringInsert.status).toBe(302);
    expect(expiredDuringInsert.headers.get('location')).toBe('https://dealradar.me/de/gutscheine/sharkninja-de');
  });

  it('blocks revoked codes, bots, and untrusted or unpinned deeplinks across all AWIN hosts', async () => {
    // 1. Revoked tombstone sharing (advertiserId, code) redirects back to merchant voucher hub
    h.merchantPromos = [
      makePromo({ promotionId: 'revoked:19810:SAVE10', status: 'revoked', source: 'revocation_tombstone' }),
    ];
    const revokedRes = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(revokedRes.status).toBe(302);
    expect(revokedRes.headers.get('location')).toBe('https://dealradar.me/de/gutscheine/sharkninja-de');
    expect(h.insertedClicks).toHaveLength(0);

    // 2. Untrusted external host AND non-pinnable host (dwin1/zenaps) fall back to canonical pinned AWIN cread URL
    h.merchantPromos = [];
    for (const badLink of [
      'https://evil.example/phish?x=1',
      'https://www.dwin1.com/19810.js',
      'https://www.zenaps.com/rclick.php?mid=19810',
      'https://www.awin1.com/cread.php?awinmid=99999&awinaffid=111111',
    ]) {
      h.promo = makePromo({ deeplink: badLink });
      const res = await GET(
        new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
          headers: { 'user-agent': 'Mozilla/5.0' },
        }),
        { params: { promotionId: 'promo-19810-save10' } },
      );
      expect(res.status, badLink).toBe(302);
      const url = new URL(res.headers.get('location') || '');
      expect(url.hostname, badLink).toBe('www.awin1.com');
      expect(url.pathname, badLink).toBe('/cread.php');
      expect(url.searchParams.get('awinmid'), badLink).toBe('19810');
      expect(url.searchParams.get('awinaffid'), badLink).toBe('2951525');
    }

    // 3. Automated crawler redirects to merchant hub without logging click
    h.insertedClicks.length = 0;
    const botRes = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(botRes.status).toBe(302);
    expect(botRes.headers.get('location')).toBe('https://dealradar.me/de/gutscheine/sharkninja-de');
    expect(h.insertedClicks).toHaveLength(0);
  });
});
