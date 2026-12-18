import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isZeroDiscountAllowlistRow,
  decide,
  decideVerifyAction,
  isShopifyProductUrl,
  shopifyMarketCandidates,
  parsePriceNumber,
  extractHtmlOfferState,
  fetchNonShopifyTargets,
} = require('../../../scripts/verify-awin.cjs');

describe('verify-awin non-Shopify & expired-voucher allowlist regressions', () => {
  it('identifies zero-discount allowlist rows via merchant_id or product_id adv token', () => {
    expect(
      isZeroDiscountAllowlistRow({
        product_id: 'awin:shark-1',
        merchant_id: '19810',
        discount_percent: 0,
      }),
    ).toBe(true);
    expect(
      isZeroDiscountAllowlistRow({
        product_id: 'awin:DE:adv44051:artist-16',
        merchant_id: null,
        discount_percent: 0,
      }),
    ).toBe(true);
    expect(
      isZeroDiscountAllowlistRow({
        product_id: 'awin:DE:adv19810:shark-1',
        merchant_id: '19810',
        discount_percent: 15,
      }),
    ).toBe(false);
    expect(
      isZeroDiscountAllowlistRow({
        product_id: 'awin:DE:adv999999:other',
        merchant_id: '999999',
        discount_percent: 0,
      }),
    ).toBe(false);
  });

  it('keeps previously-published expired-voucher 0% allowlist rows hidden on no-discount via content write, while un-hiding on ok-live', () => {
    const allowlistRow = {
      product_id: 'awin:DE:adv19810:hydrovac',
      merchant_id: '19810',
      sale_price: 149.99,
      original_price: 149.99,
      discount_percent: 0,
      hidden: true,
      first_published_at: '2026-12-10T00:00:00Z',
      last_verify_outcome: null,
      _nonShopify: true,
    };

    // Regular price (no-discount): must stay hidden (content-class patch, never hidden: false).
    const regularWant = decide(allowlistRow, { ok: true, available: true, price: 139.99, compareAt: null });
    expect(regularWant).toMatchObject({ hide: false, disc: 0, outcome: 'no-discount' });

    const regularAction = decideVerifyAction(allowlistRow, regularWant, {});
    expect(regularAction.type).toBe('patch');
    expect(regularAction.klass).toBe('content');
    expect(regularAction.outcome).toBe('no-discount');
    expect(regularAction.fields.hidden).toBeUndefined();
    expect(regularAction.fields.sale_price).toBe(139.99);

    // Real compare-at discount (ok-live): must un-hide via liveness-class patch.
    const promoWant = decide(allowlistRow, { ok: true, available: true, price: 119.99, compareAt: 169.99 });
    expect(promoWant).toMatchObject({ hide: false, sale: 119.99, orig: 169.99, disc: 29, outcome: 'ok-live' });

    const liveAction = decideVerifyAction(allowlistRow, promoWant, {});
    expect(liveAction.type).toBe('patch');
    expect(liveAction.klass).toBe('liveness');
    expect(liveAction.outcome).toBe('ok-live');
    expect(liveAction.fields.hidden).toBe(false);
    expect(liveAction.fields.discount_percent).toBe(29);
  });

  it('extractHtmlOfferState parses JSON-LD Offer/ListPrice, <meta> fallback, and OutOfStock availability', () => {
    const jsonLdHtml = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "XPPen Artist 16",
            "offers": {
              "@type": "Offer",
              "priceCurrency": "EUR",
              "price": "279.00",
              "availability": "https://schema.org/InStock",
              "priceSpecification": [{ "@type": "UnitPriceSpecification", "priceType": "https://schema.org/ListPrice", "price": "349.00" }]
            }
          }
        </script>
      </head><body><div class="product-description">Rich drawing display details.</div></body></html>
    `;
    const ldState = extractHtmlOfferState(jsonLdHtml, { currency: 'EUR', sale_price: 279 });
    expect(ldState).toMatchObject({
      ok: true,
      available: true,
      price: 279,
      compareAt: 349,
    });

    const metaOutOfStockHtml = `
      <html><head>
        <meta property="product:price:amount" content="199,99" />
        <meta property="product:price:currency" content="EUR" />
        <meta property="product:availability" content="OutOfStock" />
      </head><body></body></html>
    `;
    const metaState = extractHtmlOfferState(metaOutOfStockHtml, { currency: 'EUR', sale_price: 199.99 });
    expect(metaState).toMatchObject({
      ok: true,
      available: false,
      price: 199.99,
      compareAt: null,
    });

    // R-8: Multi-price AggregateOffer range must NOT overwrite a €300 deal with €19
    const rangeHtml = `
      <html><head>
        <script type="application/ld+json">
          {"@type":"Product","offers":{"@type":"AggregateOffer","priceCurrency":"EUR","lowPrice":"19.00","highPrice":"400.00","availability":"https://schema.org/InStock"}}
        </script>
      </head><body></body></html>
    `;
    expect(extractHtmlOfferState(rangeHtml, { currency: 'EUR', sale_price: 300 })).toMatchObject({
      error: 'no-price',
    });

    // R2-04: Exact SKU match wins even when OOS, and nested USD price inside outer EUR offer is rejected
    const variantHtml = `
      <html><head>
        <script type="application/ld+json">
          {
            "@type":"Product",
            "offers":[
              {"@type":"Offer","sku":"SKU-TARGET","priceCurrency":"EUR","price":"100.00","availability":"https://schema.org/OutOfStock"},
              {"@type":"Offer","sku":"SKU-SIBLING","priceCurrency":"EUR","price":"125.00","availability":"https://schema.org/InStock"}
            ]
          }
        </script>
      </head><body></body></html>
    `;
    expect(
      extractHtmlOfferState(variantHtml, { currency: 'EUR', sale_price: 100, merchant_sku: 'SKU-TARGET' }),
    ).toMatchObject({ ok: true, available: false, price: 100 });

    const mixedCurrencyHtml = `
      <html><head>
        <script type="application/ld+json">
          {
            "@type":"Product",
            "offers":{
              "@type":"Offer",
              "priceCurrency":"EUR",
              "priceSpecification":[{"@type":"UnitPriceSpecification","priceCurrency":"USD","price":"88.00"}]
            }
          }
        </script>
      </head><body></body></html>
    `;
    expect(extractHtmlOfferState(mixedCurrencyHtml, { currency: 'EUR', sale_price: 100 })).toMatchObject({
      error: 'no-price',
    });
  });

  it('fetchNonShopifyTargets queries bounded stale+allowlist non-/products/ rows and unwraps tracker URLs', async () => {
    const calls: { url: string; range?: string }[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, range: headers.Range });
      if (url.includes('ops_metrics')) {
        return new Response(
          JSON.stringify([{ recorded_at: new Date().toISOString(), meta: { advertiserIds: ['998877'] } }]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify([
          {
            product_id: 'awin:DE:adv44051:xp1',
            merchant_id: '44051',
            merchant_url: 'https://track.example/click?ued=https%3A%2F%2Fwww.storexppen.de%2Fartist-16',
            sale_price: 299,
          },
          {
            product_id: 'awin:DE:adv19810:sh-shopify',
            merchant_id: '19810',
            merchant_url: 'https://shop.example/products/shopify-item',
            sale_price: 199,
          },
        ]),
        { status: 200 },
      );
    });

    const res = await fetchNonShopifyTargets({
      baseUrl: 'https://supa.example.co',
      supa: { apikey: 'k', Authorization: 'Bearer k' },
      fetchFn,
      limit: 500, // clamped to NON_SHOPIFY_SWEEP_CAP (250)
    });

    expect(res.staleFeedAdvIds.has('998877')).toBe(true);
    expect(calls[1].range).toBe('0-249');
    expect(calls[1].url).toContain('998877');
    expect(calls[1].url).toContain('44051');
    expect(calls[1].url).toContain('merchant_url=not.like.*%2Fproducts%2F*');
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      product_id: 'awin:DE:adv44051:xp1',
      _nonShopify: true,
      probe_url: 'https://www.storexppen.de/artist-16',
    });
  });

  it('builds regional Shopify market candidates (/de-de/, /de/) while preserving UK currency isolation', () => {
    const imou = shopifyMarketCandidates('https://store.imou.com/de-de/products/imou-cam?variant=9', 'DE');
    expect(imou.variantId).toBe('9');
    expect(imou.candidates).toEqual([
      { base: 'https://store.imou.com/de-de/products/imou-cam', isMarket: true },
      { base: 'https://store.imou.com/de/products/imou-cam', isMarket: true },
    ]);
    expect(imou.marketRegex.test('/de-de/products/imou-cam.js')).toBe(true);
    expect(imou.marketRegex.test('/de/products/imou-cam.js')).toBe(true);
    expect(imou.marketRegex.test('/products/imou-cam.js')).toBe(false);
    expect(imou.marketRegex.test('/en-gb/products/imou-cam.js')).toBe(false);

    const kuishi = shopifyMarketCandidates('https://kuishi.com/products/dispenser', 'DE');
    expect(kuishi.candidates).toEqual([
      { base: 'https://kuishi.com/de/products/dispenser', isMarket: true },
      { base: 'https://kuishi.com/de-de/products/dispenser', isMarket: true },
    ]);

    const deHost = shopifyMarketCandidates('https://de.example-shop.com/products/widget', 'DE');
    expect(deHost.candidates).toEqual([
      { base: 'https://de.example-shop.com/de/products/widget', isMarket: true },
      { base: 'https://de.example-shop.com/de-de/products/widget', isMarket: true },
      { base: 'https://de.example-shop.com/products/widget', isMarket: false },
    ]);
  });
});
