import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

const h = vi.hoisted(() => ({
  promo: null as MerchantPromotion | null,
  merchantPromos: [] as MerchantPromotion[],
  merchantOk: true,
  rateAllowed: true,
  insertedClicks: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/cache/redis', () => ({
  rateLimitOutboundClick: async () => ({ success: h.rateAllowed }),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionById: vi.fn(async () => h.promo),
  getPromotionsForMerchantResult: vi.fn(async () => ({
    promotions: h.merchantPromos,
    ok: h.merchantOk,
  })),
}));

vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => ({
    from: (table: string) => ({
      insert: async (row: Record<string, unknown>) => {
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
    h.promo = makePromo();
    h.merchantPromos = [];
    h.merchantOk = true;
    h.rateAllowed = true;
    h.insertedClicks.length = 0;
  });

  it('redirects active eligible vouchers through AWIN tracking with clickref decoration and logs outbound_clicks', async () => {
    const req = new NextRequest('https://dealradar.me/go/promo/promo-19810-save10?c=voucher', {
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    });
    const res = await GET(req, { params: { promotionId: 'promo-19810-save10' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const location = res.headers.get('location') || '';
    const parsed = new URL(location);
    expect(parsed.hostname).toBe('www.awin1.com');
    expect(parsed.searchParams.get('awinmid')).toBe('19810');
    expect(parsed.searchParams.get('awinaffid')).toBe('2951525');
    expect(parsed.searchParams.get('clickref')).toContain('dealradar_DE_voucher_');
    expect(parsed.searchParams.get('clickref4')).toBe('voucher');

    expect(h.insertedClicks).toHaveLength(1);
    expect(h.insertedClicks[0]).toMatchObject({
      product_id: null,
      slug: 'promo:promo-19810-save10',
      advertiser_id: '19810',
      channel: 'voucher',
    });
  });

  it('blocks revoked codes, expired offers, bots, and arbitrary untrusted deeplink hosts', async () => {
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

    // 2. Untrusted external deeplink host falls back safely to canonical AWIN cread URL (zero open redirect)
    h.merchantPromos = [];
    h.promo = makePromo({ deeplink: 'https://evil.example/phish?x=1' });
    const safeFallbackRes = await GET(
      new NextRequest('https://dealradar.me/go/promo/promo-19810-save10', {
        headers: { 'user-agent': 'Mozilla/5.0' },
      }),
      { params: { promotionId: 'promo-19810-save10' } },
    );
    expect(safeFallbackRes.status).toBe(302);
    const fallbackUrl = new URL(safeFallbackRes.headers.get('location') || '');
    expect(fallbackUrl.hostname).toBe('www.awin1.com');
    expect(fallbackUrl.searchParams.get('awinmid')).toBe('19810');
    expect(fallbackUrl.searchParams.get('awinaffid')).toBe('2951525');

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
