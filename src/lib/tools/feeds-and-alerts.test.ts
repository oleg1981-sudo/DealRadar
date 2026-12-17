import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';

const require = createRequire(import.meta.url);
const { selectPublishableDeals, formatAlertMessage } = require('../../../scripts/publish-deal-alerts.cjs');

vi.mock('@/lib/db/deals.repo', () => ({
  queryDeals: vi.fn(async () => [
    {
      productId: 'awin:DE:adv127459:1',
      productName: 'Renogy 12V 200Ah LiFePO4',
      shopName: 'Renogy DE',
      shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459',
      shopLogoUrl: null,
      originalPrice: 599,
      salePrice: 429,
      discountPercent: 28,
      currency: 'EUR',
      category: 'electronics',
      brand: 'Renogy',
      imageUrl: null,
      gallery: null,
      description: 'Battery storage',
      merchantUrl: null,
      country: 'DE',
      city: null,
      isSponsored: true,
      source: 'awin',
      lastUpdated: '2026-12-17T00:00:00Z',
      slug: 'renogy-200ah',
      merchantId: '127459',
      hidden: false,
    },
  ]),
}));

vi.mock('@/lib/db/promotions.repo', () => ({
  getPromotionsForMerchant: vi.fn(async () => []),
}));

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { GET as getFeed } from '@/app/feeds/[country]/[feed]/route';
import { GET as getWidget } from '@/app/api/widget/[slug]/route';

describe('RSS feeds, setup widgets, and alert broadcaster', () => {
  it('renders valid RSS 2.0 XML on /feeds/de/top-deals.xml and 404 on invalid feeds', async () => {
    const res = await getFeed(new Request('https://dealradar.me/feeds/de/top-deals.xml'), {
      params: { country: 'de', feed: 'top-deals.xml' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/rss+xml');
    const xml = await res.text();
    expect(xml).toContain('<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">');
    expect(xml).toContain('rel="self" type="application/rss+xml"');
    expect(xml).toContain('Renogy 12V 200Ah LiFePO4');
    expect(xml).toContain('https://dealradar.me/go/renogy-200ah?c=alert');

    const bad = await getFeed(new Request('https://dealradar.me/feeds/us/top-deals.xml'), {
      params: { country: 'us', feed: 'top-deals.xml' },
    });
    expect(bad.status).toBe(404);
  });

  it('serves embeddable HTML & JSON widgets for curated setups', async () => {
    const htmlRes = await getWidget(new NextRequest('https://dealradar.me/api/widget/ugreen-nas-home-server'), {
      params: { slug: 'ugreen-nas-home-server' },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('UGREEN NASync');
    expect(html).toContain('/go/renogy-200ah?c=widget');
  });

  it('selects and formats high-EV alerts with deduplication and affiliate disclosure', () => {
    const chosen = selectPublishableDeals(
      [
        { product_id: 'cheap', sale_price: 9, discount_percent: 60, hidden: false },
        { product_id: 'already', sale_price: 399, discount_percent: 30, hidden: false },
        { product_id: 'hero', slug: 'hero-1', product_name: 'UGREEN NASync', shop_name: 'UGREEN', sale_price: 349, discount_percent: 22, currency: 'EUR', hidden: false },
      ],
      new Set(['already']),
    );
    expect(chosen).toHaveLength(1);
    const msg = formatAlertMessage(chosen[0]);
    expect(msg).toContain('[Anzeige] UGREEN NASync');
    expect(msg).toContain('https://dealradar.me/go/hero-1?c=alert');
  });
});
