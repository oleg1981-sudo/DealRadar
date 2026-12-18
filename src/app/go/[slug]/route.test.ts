import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { NormalizedDeal } from '@/lib/providers/types';

const h = vi.hoisted(() => ({
  deal: null as NormalizedDeal | null,
  clicks: [] as Record<string, unknown>[],
  throwOnInsert: false,
}));

vi.mock('@/lib/db/deals.repo', () => ({
  getDealBySlug: vi.fn(async () => h.deal),
}));

vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => ({
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        if (h.throwOnInsert) throw new Error('db timeout');
        h.clicks.push(row);
        return { error: null };
      },
    }),
  }),
}));

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { GET } from './route';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';

function makeDeal(over: Partial<NormalizedDeal> = {}): NormalizedDeal {
  return {
    productId: 'awin:DE:adv127459:46139558297731',
    productName: 'Renogy LiFePO4 12V 200Ah',
    shopName: 'Renogy DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459&awinaffid=2951525&ued=https%3A%2F%2Fde.renogy.com',
    shopLogoUrl: null,
    originalPrice: 599,
    salePrice: 449,
    discountPercent: 25,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Renogy',
    imageUrl: null,
    gallery: null,
    description: 'Deep cycle battery.',
    merchantUrl: 'https://de.renogy.com/p',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-16T00:00:00.000Z',
    slug: 'renogy-lifepo4-200ah-awin-1',
    eanCode: null,
    upcCode: null,
    mpn: null,
    modelNumber: null,
    historicalLowPrice: 449,
    merchantId: '127459',
    affiliateSubid: null,
    hidden: false,
    ...over,
  };
}

beforeEach(() => {
  h.deal = makeDeal();
  h.clicks.length = 0;
  h.throwOnInsert = false;
});

describe('GET /go/[slug]', () => {
  it('redirects automated search/AI bots to canonical PDP without logging affiliate clicks', async () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'OAI-SearchBot/1.0',
      'PerplexityBot/1.0',
      'Claude-SearchBot/1.0',
      'curl/8.4.0',
      'node-fetch/1.0',
      'axios/1.7.2',
      'Mozilla/5.0 (compatible; GoogleOther)',
      'Mozilla/5.0 Chrome-Lighthouse',
    ]) {
      expect(isAutomatedBotUserAgent(ua)).toBe(true);
      const req = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=mcp', {
        headers: { 'user-agent': ua },
      });
      const res = await GET(req, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://dealradar.me/de/deal/renogy-lifepo4-200ah-awin-1');
    }
    expect(h.clicks).toHaveLength(0);
  });

  it('redirects hidden/unavailable offers back to canonical PDP without logging clicks', async () => {
    h.deal = makeDeal({ hidden: true });
    const req = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1', {
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/537.36 Chrome/128.0 Safari/537.36' },
    });
    const res = await GET(req, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://dealradar.me/de/deal/renogy-lifepo4-200ah-awin-1');
    expect(h.clicks).toHaveLength(0);
  });

  it('logs anonymous outbound click and redirects human shoppers with compact clickref, clickref2, and clickref4 without pipes', async () => {
    const req = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=voucher', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      },
    });
    const res = await GET(req, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');

    const location = res.headers.get('location') ?? '';
    const u = new URL(location);
    expect(u.hostname).toBe('www.awin1.com');
    expect(u.searchParams.get('clickref')).toContain('dealradar_DE_electronics_');
    expect(u.searchParams.get('clickref2')).toBe('awin:DE:adv127459:46139558297731');
    expect(u.searchParams.get('clickref4')).toBe('voucher');
    expect(u.searchParams.get('clickref4')!.length).toBeLessThanOrEqual(50);
    expect(location).not.toContain('|');

    expect(h.clicks).toHaveLength(1);
    expect(h.clicks[0]).toMatchObject({
      product_id: 'awin:DE:adv127459:46139558297731',
      slug: 'renogy-lifepo4-200ah-awin-1',
      advertiser_id: '127459',
      channel: 'voucher',
    });
    expect(typeof h.clicks[0].click_id).toBe('string');
  });

  it('still completes merchant redirect if click logging throws', async () => {
    h.throwOnInsert = true;
    const req = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=web', {
      headers: { 'user-agent': 'Mozilla/5.0 Firefox/130.0' },
    });
    const res = await GET(req, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('https://www.awin1.com/');
  });

  it('forwards sanitized GA clickref3 through /go/[slug] without pipe characters', async () => {
    const req = new NextRequest(
      'https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=web&clickref3=GA1.1.123456.1720000000_987654321',
      { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' } },
    );
    const res = await GET(req, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get('location') ?? '');
    expect(u.searchParams.get('clickref3')).toBe('GA1.1.123456.1720000000_987654321');
    expect(u.searchParams.get('clickref4')).toBe('web');
  });

  it('accepts c=card for human DealCard clicks while rejecting bots on c=card', async () => {
    const humanReq = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=card', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      },
    });
    const humanRes = await GET(humanReq, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(humanRes.status).toBe(302);
    const u = new URL(humanRes.headers.get('location') ?? '');
    expect(u.hostname).toBe('www.awin1.com');
    expect(u.searchParams.get('clickref4')).toBe('card');
    expect(h.clicks).toHaveLength(1);
    expect(h.clicks[0].channel).toBe('card');

    const botReq = new NextRequest('https://dealradar.me/go/renogy-lifepo4-200ah-awin-1?c=card', {
      headers: { 'user-agent': 'PerplexityBot/1.0' },
    });
    const botRes = await GET(botReq, { params: { slug: 'renogy-lifepo4-200ah-awin-1' } });
    expect(botRes.status).toBe(302);
    expect(botRes.headers.get('location')).toBe('https://dealradar.me/de/deal/renogy-lifepo4-200ah-awin-1');
    expect(h.clicks).toHaveLength(1);
  });

  it('allows real CUBOT Android smartphones, blocks Sec-Purpose: prefetch, and accepts long slugs + setup/rss channels', async () => {
    const cubotUa =
      'Mozilla/5.0 (Linux; Android 13; CUBOT P80) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36';
    expect(isAutomatedBotUserAgent(cubotUa)).toBe(false);

    const longSlug = `${'a'.repeat(240)}-awin-1`;
    h.deal = makeDeal({ slug: longSlug });
    const cubotReq = new NextRequest(`https://dealradar.me/go/${longSlug}?c=setup`, {
      headers: { 'user-agent': cubotUa },
    });
    const cubotRes = await GET(cubotReq, { params: { slug: longSlug } });
    expect(cubotRes.status).toBe(302);
    const u = new URL(cubotRes.headers.get('location') ?? '');
    expect(u.hostname).toBe('www.awin1.com');
    expect(u.searchParams.get('clickref4')).toBe('setup');
    expect(h.clicks).toHaveLength(1);

    const prefetchReq = new NextRequest(`https://dealradar.me/go/${longSlug}?c=rss`, {
      headers: { 'user-agent': cubotUa, 'sec-purpose': 'prefetch;prerender' },
    });
    const prefetchRes = await GET(prefetchReq, { params: { slug: longSlug } });
    expect(prefetchRes.status).toBe(302);
    expect(prefetchRes.headers.get('location')).toBe(`https://dealradar.me/de/deal/${longSlug}`);
    expect(h.clicks).toHaveLength(1);
  });
});
