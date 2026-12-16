import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  runFeedListFeeds,
  fetchExistingPrices,
  normalizeRow,
  HIGH_EV_LEGACY_ALLOWLIST,
} = require('../../../scripts/ingest-awin.cjs');
const { FillRates } = require('../../../scripts/lib/feed-attrs.cjs');

function makeLookup(row: Record<string, string>) {
  return (k: string) => row[k] ?? '';
}

describe('ingest-awin safety & allowlist gates', () => {
  it('executes runFeedListFeeds across Google, allowlisted legacy, unmapped categories, and isolates failed per-fid feeds', async () => {
    const feedListCsv = [
      'Feed ID,Advertiser ID,Advertiser Name,Membership Status,Language,Primary Region,Datafeed Format,URL',
      'F1,127459,Renogy DE,active,German,DE,Google,https://feeds.example.com/renogy.csv.gz',
      'F2,19810,SharkNinja DE,active,German,DE,Awin,https://feeds.example.com/shark.csv.gz',
      'F3,44051,XPPen DE,active,German,DE,Awin,https://feeds.example.com/xppen.csv.gz',
    ].join('\n');

    const googleHeader = [
      'id', 'title', 'description', 'link', 'aw_deep_link', 'image_link', 'additional_image_link',
      'availability', 'condition', 'price', 'sale_price', 'brand', 'gtin', 'mpn',
      'google_product_category', 'advertiser_id', 'advertiser_name',
    ];
    const googleRow = [
      '46139558297731', 'Renogy LiFePO4 12V 200Ah', 'High cycle storage battery for camper vans.',
      'https://de.renogy.com/battery', 'https://www.awin1.com/cread.php?id=renogy1',
      'https://img.example.com/r1.jpg', '', 'in_stock', 'new', '499.99 EUR', '',
      'Renogy', '0712345678901', 'RNG-200', 'Unmapped > Battery > Custom', '127459', 'Renogy DE',
    ];

    const legacyHeader = [
      'aw_deep_link', 'product_name', 'aw_product_id', 'merchant_product_id', 'merchant_image_url',
      'description', 'product_short_description', 'merchant_category', 'search_price', 'merchant_name',
      'merchant_id', 'category_name', 'aw_image_url', 'currency', 'delivery_cost', 'merchant_deep_link',
      'brand_name', 'rrp_price', 'product_price_old', 'delivery_time', 'in_stock',
    ];
    const sharkHeroRow = [
      'https://www.awin1.com/cread.php?id=wd210', 'Shark HydroVac WD210EU', 'shark-wd210', 'WD210EU',
      'https://img.example.com/wd210.jpg', 'Wet dry hard floor cleaner with self-cleaning brush.',
      '', 'Haushalt', '149.99', 'SharkNinja DE', '19810', 'Home Appliances',
      'https://img.example.com/wd210.jpg', 'EUR', '0', 'https://sharkclean.de/wd210',
      'Shark', '', '', '2 days', '1',
    ];
    const sharkAccessoryRow = [
      'https://www.awin1.com/cread.php?id=filter', 'Shark Ersatzfilter', 'shark-filter', 'FIL-1',
      'https://img.example.com/f1.jpg', 'Replacement filter.',
      '', 'Haushalt', '19.99', 'SharkNinja DE', '19810', 'Home Appliances',
      'https://img.example.com/f1.jpg', 'EUR', '0', 'https://sharkclean.de/f1',
      'Shark', '', '', '2 days', '1',
    ];

    const counters = {
      byCategory: new Map(),
      byMerchant: new Map(),
      fillRates: new FillRates(),
    };

    const result = await runFeedListFeeds(counters, {
      feedUrl: 'https://productdata.awin.com/datafeed/download/apikey/deadbeef0123456789abcdef/cid/98',
      fetchTextFn: async () => feedListCsv,
      ingestFn: async (url: string, onHeader: (h: string[]) => void, onRow: (r: string[]) => void) => {
        if (url.includes('renogy.csv.gz')) {
          onHeader(googleHeader);
          onRow(googleRow);
          return;
        }
        if (url.includes('/fid/2/')) {
          onHeader(legacyHeader);
          onRow(sharkHeroRow);
          onRow(sharkAccessoryRow);
          return;
        }
        throw new Error('upstream 502');
      },
    });

    expect(result).not.toBeNull();
    // Google enhanced row must survive without ReferenceError from missing category helpers.
    expect(result.enhancedRows).toHaveLength(1);
    expect(result.enhancedRows[0].product_id).toBe('awin:DE:adv127459:46139558297731');
    expect(result.unmapped.get('Unmapped > Battery > Custom')).toBe(1);

    // Allowlisted legacy hero item (>= 80 EUR) kept at 0% discount; <80 EUR zero-discount accessory dropped.
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].sale_price).toBe(149.99);
    expect(result.rows[0].discount_percent).toBe(0);

    // Succeeded per-fid advertisers exclude cid; failed feed (44051) stays eligible for cid fallback.
    expect(result.advertiserIds.has('127459')).toBe(true);
    expect(result.advertiserIds.has('19810')).toBe(true);
    expect(result.advertiserIds.has('44051')).toBe(false);
  });

  it('orders fetchExistingPrices deterministically by product_id.asc across Range pages', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      requestedUrls.push(url);
      return new Response(
        JSON.stringify([
          {
            product_id: 'awin:DE:adv127459:46139558297731',
            sale_price: 399.99,
            original_price: 499.99,
            discount_percent: 20,
            gallery: null,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const existing = await fetchExistingPrices({
      supaUrl: 'https://supa.example.co',
      key: 'service-key',
      fetchFn: fetchMock,
    });

    expect(requestedUrls[0]).toContain('order=product_id.asc');
    expect(existing.get('awin:DE:adv127459:46139558297731')?.discount_percent).toBe(20);
  });

  it('gates zero-discount legacy ingest strictly to allowlisted merchants with sale_price >= 80 EUR', () => {
    expect(HIGH_EV_LEGACY_ALLOWLIST.has('19810')).toBe(true);
    const baseRow = {
      in_stock: '1',
      currency: 'EUR',
      aw_product_id: 'sku-1',
      aw_deep_link: 'https://www.awin1.com/cread.php?id=1',
      product_name: 'UGREEN NASync DXP2800',
      merchant_name: 'UGREEN',
      merchant_id: '19810',
      description: 'Two-bay NAS enclosure.',
    };

    const nonAllowlisted = normalizeRow(makeLookup({ ...baseRow, search_price: '349.00' }), null, {
      allowZeroDiscount: false,
    });
    expect(nonAllowlisted).toBeNull();

    const tooCheap = normalizeRow(makeLookup({ ...baseRow, search_price: '49.99' }), null, {
      allowZeroDiscount: true,
    });
    expect(tooCheap).toBeNull();

    const hero = normalizeRow(makeLookup({ ...baseRow, search_price: '349.00' }), null, {
      allowZeroDiscount: true,
    });
    expect(hero).not.toBeNull();
    expect(hero.original_price).toBe(349);
    expect(hero.discount_percent).toBe(0);
  });
});
