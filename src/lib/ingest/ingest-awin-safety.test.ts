import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  runFeedListFeeds,
  fetchExistingPrices,
  normalizeRow,
  isExpiredMhd,
  applyMerchantCapsAndSlices,
  capSub25Rows,
  shouldHideNewDeal,
  extractStaleFeeds,
  HIGH_EV_LEGACY_ALLOWLIST,
  HIGH_EV_ALLOWLIST_CAPS,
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

  it('enforces bounded 200-row slices for Hawesko (#14179) & Reifen.com (#7605), GSMnet <= 500, and sub-€25 <= 250/merchant', () => {
    expect(HIGH_EV_LEGACY_ALLOWLIST.has('14179')).toBe(true);
    expect(HIGH_EV_LEGACY_ALLOWLIST.has('7605')).toBe(true);
    expect(HIGH_EV_ALLOWLIST_CAPS['14179']).toEqual({ cap: 200, minPrice: 80 });
    expect(HIGH_EV_ALLOWLIST_CAPS['7605']).toEqual({ cap: 200, minPrice: 80 });

    const haweskoRows = Array.from({ length: 260 }, (_, i) => ({
      product_id: `awin:h-${i}`,
      merchant_id: '14179',
      sale_price: 80 + i,
      discount_percent: 0,
    }));
    const reifenRows = Array.from({ length: 250 }, (_, i) => ({
      product_id: `awin:r-${i}`,
      merchant_id: '7605',
      sale_price: i < 20 ? 50 : 85 + i, // 20 items < 80 EUR should be excluded
      discount_percent: 0,
    }));
    const gsmRows = Array.from({ length: 650 }, (_, i) => ({
      product_id: `awin:g-${i}`,
      merchant_id: '127701',
      sale_price: i < 550 ? 45 : 10,
      discount_percent: 25,
    }));
    const cheapOther = Array.from({ length: 320 }, (_, i) => ({
      product_id: `awin:o-${i}`,
      merchant_id: '99999',
      sale_price: 15,
      discount_percent: 10 + (i % 40),
    }));

    const capped = applyMerchantCapsAndSlices([...haweskoRows, ...reifenRows, ...gsmRows, ...cheapOther]);
    const hOut = capped.filter((r: { merchant_id: string }) => r.merchant_id === '14179');
    const rOut = capped.filter((r: { merchant_id: string }) => r.merchant_id === '7605');
    const gOut = capped.filter((r: { merchant_id: string }) => r.merchant_id === '127701');
    const oOut = capped.filter((r: { merchant_id: string }) => r.merchant_id === '99999');

    expect(hOut).toHaveLength(200);
    expect(Math.min(...hOut.map((r: { sale_price: number }) => r.sale_price))).toBeGreaterThanOrEqual(80);
    expect(hOut[0].sale_price).toBe(339); // sorted desc by sale_price

    expect(rOut).toHaveLength(200);
    expect(Math.min(...rOut.map((r: { sale_price: number }) => r.sale_price))).toBeGreaterThanOrEqual(80);

    expect(gOut).toHaveLength(500);
    expect(oOut).toHaveLength(250);

    // Enhanced Google feed sub-25 cap + variant dedupe + 1,000 zero-discount merchant cap
    const enhancedSub25 = capSub25Rows(cheapOther);
    expect(enhancedSub25).toHaveLength(250);

    const sneakerVariants = Array.from({ length: 1400 }, (_, i) => ({
      product_id: `awin:DE:adv114336:v-${i}`,
      merchant_id: '114336',
      merchant_url: `https://house-of-sneakers.de/products/jordan-${Math.floor(i / 2)}?variant=${i}`,
      sale_price: 120 + Math.floor(i / 2) * 0.01,
      discount_percent: 0,
    }));
    // 1400 size-pairs collapse to 700 distinct handles; adding 500 more unique handles caps at 1000
    const extraUniqueSneakers = Array.from({ length: 500 }, (_, i) => ({
      product_id: `awin:DE:adv114336:u-${i}`,
      merchant_id: '114336',
      merchant_url: `https://house-of-sneakers.de/products/unique-${i}`,
      sale_price: 95 + i,
      discount_percent: 0,
    }));
    const cappedSneakers = capSub25Rows([...sneakerVariants, ...extraUniqueSneakers]);
    expect(cappedSneakers).toHaveLength(1000);

    // Already-live / published Enhanced rows in `existing` must never be dropped by the 1,000 zero-discount cap
    const lowPriceLiveId = 'awin:DE:adv114336:u-0';
    const existingMap = new Map([
      [lowPriceLiveId, { hidden: false, discount_percent: 25, first_published_at: '2026-12-10T00:00:00Z' }],
    ]);
    const cappedWithExisting = capSub25Rows([...sneakerVariants, ...extraUniqueSneakers], 250, {
      existing: existingMap,
    });
    expect(cappedWithExisting).toHaveLength(1001);
    expect(cappedWithExisting.some((r: { product_id: string }) => r.product_id === lowPriceLiveId)).toBe(true);
  });

  it('rejects expired MHD rows in normalizeRow and runFeedListFeeds, and tracks stale feeds (> 14d)', async () => {
    const now = new Date('2026-12-17T00:00:00Z');
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 11/2026', now)).toBe(true);
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 03-2026', now)).toBe(true);
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 15.12.2026', now)).toBe(true);
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 12/2026', now)).toBe(false);
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 31.12.2026', now)).toBe(false);
    expect(isExpiredMhd('1 kg Lecker Pet Snack MHD 02/2027', now)).toBe(false);

    const expiredLegacy = normalizeRow(
      makeLookup({
        in_stock: '1',
        currency: 'EUR',
        aw_product_id: 'mhd-old',
        aw_deep_link: 'https://www.awin1.com/cread.php?id=mhd',
        product_name: 'Futter Snack MHD 11/2026',
        merchant_name: 'Lyra Pet',
        merchant_id: '102589',
        search_price: '9.99',
        rrp_price: '19.99',
        description: 'Snack.',
      }),
      null,
      { now },
    );
    expect(expiredLegacy).toBeNull();

    const staleFeeds = extractStaleFeeds(
      [
        {
          'Feed ID': 'F3',
          'Advertiser ID': '44051',
          'Advertiser Name': 'XPPen DE',
          'Datafeed Format': 'Awin',
          'Last Imported': '2026-11-25 10:00:00',
        },
        {
          'Feed ID': 'F2',
          'Advertiser ID': '19810',
          'Advertiser Name': 'SharkNinja DE',
          'Datafeed Format': 'Awin',
          'Last Imported': '2026-12-16 10:00:00',
        },
      ],
      now,
      14,
    );
    expect(staleFeeds).toHaveLength(1);
    expect(staleFeeds[0].advertiserId).toBe('44051');
    expect(staleFeeds[0].ageDays).toBeGreaterThan(14);

    // runFeedListFeeds also filters expired MHD rows and returns staleFeedAdvIds
    const feedListCsv = [
      'Feed ID,Advertiser ID,Advertiser Name,Membership Status,Language,Primary Region,Datafeed Format,Last Imported,URL',
      'F1,44051,XPPen DE,active,German,DE,Awin,2026-11-25 10:00:00,https://feeds.example.com/xppen.csv.gz',
    ].join('\n');
    const legacyHeader = [
      'aw_deep_link', 'product_name', 'aw_product_id', 'merchant_product_id', 'merchant_image_url',
      'description', 'product_short_description', 'merchant_category', 'search_price', 'merchant_name',
      'merchant_id', 'category_name', 'aw_image_url', 'currency', 'delivery_cost', 'merchant_deep_link',
      'brand_name', 'rrp_price', 'product_price_old', 'delivery_time', 'in_stock',
    ];
    const mhdRow = [
      'https://www.awin1.com/cread.php?id=mhd1', 'Snack MHD 10/2026', 'mhd-1', 'MHD1',
      'https://img.example.com/m.jpg', 'Expired snack.', '', 'Pets', '12.99', 'Lyra Pet',
      '44051', 'Pets', 'https://img.example.com/m.jpg', 'EUR', '0', 'https://shop.de/m1',
      'Lyra', '19.99', '', '2 days', '1',
    ];
    const validRow = [
      'https://www.awin1.com/cread.php?id=xp1', 'XPPen Artist 13.3 Pro', 'xp-1', 'XP1',
      'https://img.example.com/xp.jpg', 'Drawing tablet display.', '', 'Tablets', '249.00', 'XPPen DE',
      '44051', 'Monitors', 'https://img.example.com/xp.jpg', 'EUR', '0', 'https://storexppen.de/p',
      'XPPen', '', '', '2 days', '1',
    ];

    const res = await runFeedListFeeds(
      { byCategory: new Map(), byMerchant: new Map(), fillRates: new FillRates() },
      {
        feedUrl: 'https://productdata.awin.com/datafeed/download/apikey/deadbeef0123456789abcdef/cid/98',
        now,
        fetchTextFn: async () => feedListCsv,
        ingestFn: async (_url: string, onHeader: (h: string[]) => void, onRow: (r: string[]) => void) => {
          onHeader(legacyHeader);
          onRow(mhdRow);
          onRow(validRow);
        },
      },
    );
    expect(res.staleFeedAdvIds.has('44051')).toBe(true);
    expect(res.rows.map((r: { product_id: string }) => r.product_id)).toEqual(['awin:xp-1']);

    // Regression: shouldHideNewDeal hides brand-new discounted rows from stale (>14d) feeds,
    // while fresh-feed discounted rows remain un-hidden.
    const staleSet = new Set(['44051']);
    expect(
      shouldHideNewDeal(
        { product_id: 'awin:DE:adv44051:xp-disc', merchant_id: '44051', discount_percent: 25 },
        staleSet,
      ),
    ).toBe(true);
    expect(
      shouldHideNewDeal(
        { product_id: 'awin:DE:adv44051:xp-disc-no-mid', merchant_id: null, discount_percent: 30 },
        staleSet,
      ),
    ).toBe(true);
    expect(
      shouldHideNewDeal(
        { product_id: 'awin:DE:adv19810:shark-disc', merchant_id: '19810', discount_percent: 25 },
        staleSet,
      ),
    ).toBe(false);
    expect(
      shouldHideNewDeal(
        { product_id: 'awin:DE:adv19810:shark-zero', merchant_id: '19810', discount_percent: 0 },
        staleSet,
      ),
    ).toBe(true);
  });
});
