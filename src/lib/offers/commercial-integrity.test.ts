import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import { isPromotionApplicableToDeal, resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { parseEnergyWh } from '@/lib/tools/solar-index';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';
import { isJunkOffer } from '@/lib/utils/deal-yield';

const req = createRequire(import.meta.url);
const { classifyCategory, isGiftCardProduct, advertiserCategory } = req('../../../scripts/lib/awin-category.cjs');
const { mapGoogleCategory, normalizeEnhancedRow } = req('../../../scripts/lib/enhanced-feed.cjs');
const { inferDiscount, inferMinSpend, normalizePromotion } = req('../../../scripts/sync-awin-promotions.cjs');
const cjsPromoMatch = req('../../../scripts/lib/promo-match.cjs');
const {
  decide,
  liveState,
  extractHtmlOfferState,
  fetchNonShopifyTargets,
  isSafePublicUrl,
} = req('../../../scripts/verify-awin.cjs');
const { safeFetch } = req('../../../scripts/lib/safe-fetch.cjs');
const { selectPublishableDeals } = req('../../../scripts/publish-deal-alerts.cjs');
const { acceptInvitations } = req('../../../scripts/awin-programmes-sync.cjs');
const {
  finiteOrNull,
  normalizeAwinTransaction,
  summarizeLedger,
  upsertTransactionsResilient,
} = req('../../../scripts/awin-reconcile.cjs');

function makeDeal(over: Partial<NormalizedDeal> = {}): NormalizedDeal {
  return {
    productId: 'awin:DE:adv19810:1',
    productName: 'Pixel 8 Pro',
    shopName: 'Store DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
    shopLogoUrl: null,
    originalPrice: 100,
    salePrice: 100,
    discountPercent: 0,
    referencePriceBasis: null,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Google',
    imageUrl: null,
    gallery: null,
    description: 'Flagship smartphone.',
    merchantUrl: 'https://store.example.de/products/pixel-8-pro',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-17T10:00:00.000Z',
    lastVerified: '2026-12-17T10:00:00.000Z',
    lastVerifyOutcome: 'ok-live',
    slug: 'pixel-8-pro',
    eanCode: null,
    upcCode: null,
    mpn: null,
    modelNumber: null,
    historicalLowPrice: 100,
    merchantId: '19810',
    affiliateSubid: null,
    hidden: false,
    ...over,
  };
}

function makePromo(over: Partial<MerchantPromotion> = {}): MerchantPromotion {
  return {
    promotionId: 'p-1',
    advertiserId: '19810',
    advertiserName: 'Store DE',
    code: 'SAVE10',
    title: '10% Rabatt',
    description: null,
    discountType: 'percentage',
    discountValue: 10,
    minSpend: null,
    currency: 'EUR',
    attributable: true,
    deeplink: null,
    terms: null,
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '2026-12-31T23:59:59Z',
    status: 'active',
    source: 'awin_api',
    ...over,
  };
}

describe('commercial integrity across taxonomy, voucher matching, live verifiers, cache bounds, and ledger', () => {
  it('classifies enhanced Google feeds and German edge titles without mis-shelving or missing gift cards', () => {
    const ctx = {
      country: 'DE',
      allowedCurrencies: new Set(['EUR']),
      feedDescription: (s: string) => s || null,
      advertiserCategory,
      fallbackCategory: (title: string, googleCatPath: string, productType: string, advName: string) =>
        classifyCategory({
          categoryName: googleCatPath || '',
          merchantCategory: productType || '',
          advertiserName: advName || '',
          productName: title || '',
        }),
    };
    const mkRow = (over: Record<string, string>) => {
      const base: Record<string, string> = {
        advertiser_id: '99999',
        advertiser_name: 'Mixed Merchant DE',
        id: 'sku-1',
        title: 'Test',
        description: 'Desc',
        link: 'https://shop.de/p/1',
        image_link: 'https://shop.de/1.jpg',
        additional_image_link: '',
        aw_deep_link: 'https://www.awin1.com/cread.php?awinmid=99999',
        google_product_category: '',
        product_type: '',
        gtin: '',
        mpn: '',
        brand: '',
        availability: 'in_stock',
        price: '49.99 EUR',
        sale_price: '',
        condition: 'new',
        ...over,
      };
      return (k: string) => base[k] ?? '';
    };

    const enhancedCases: Array<[string, string, string]> = [
      ['Magnesium Citrat 400mg Kapseln', 'Health & Beauty > Health Care > Fitness & Nutrition > Vitamins & Supplements', 'health'],
      ['Magnesium Citrat 400mg Kapseln', 'Health & Beauty', 'health'],
      ['Blutzuckermessgerät Set', 'Health & Beauty > Health Care > Medical Supplies', 'health'],
      ['Blutdruckmessgerät Oberarm', 'Health & Beauty > Health Care', 'health'],
      ['Encaustic Wachs 100g', 'Arts & Entertainment > Hobbies & Creative Arts', 'home-garden'],
      ['PawHut Haartrockner für Hunde', 'Home & Garden', 'pets'],
      ['PawHut Haartrockner für Hunde', 'Health & Beauty > Personal Care > Hair Care', 'pets'],
      ['AIYAPLAY Kinder Elektroauto', 'Vehicles & Parts', 'toys'],
    ];

    for (const [title, google_product_category, expected] of enhancedCases) {
      const normalized = normalizeEnhancedRow(mkRow({ title, google_product_category }), ctx);
      expect(normalized?.category, `${title} (${google_product_category})`).toBe(expected);
      expect(normalized?.feed_attrs?._category_defaulted).toBeUndefined();
    }

    expect(mapGoogleCategory('Health & Beauty')).toBeNull();
    expect(mapGoogleCategory('Health & Beauty > Personal Care > Cosmetics')).toBe('beauty');

    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: 'Health & Beauty > Parfum', productName: 'Duft' }).slug).toBe('beauty');
    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: 'Health & Beauty', productName: 'Maybelline Mascara' }).slug).toBe('beauty');
    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: 'Health & Beauty', productName: 'Nivea Creme 150ml' }).slug).toBe('beauty');
    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: '', productName: 'Anti-Aging Hyaluron Ampullen' }).slug).toBe('beauty');
    expect(classifyCategory({ advertiserName: 'Zizzz', categoryName: '', productName: 'Baby Schlafsack Bio-Baumwolle' }).slug).toBe('fashion');
    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: 'Bathroom', productName: 'Wandhalterung für Haartrockner' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Unknown', categoryName: 'Lighting', productName: 'Solar Gartenleuchte 4er Set' }).slug).toBe('home-garden');

    for (const gift of ['Geschenk-Karte 50€', 'Gutschein-Karten Set', 'eGift Karte 25 EUR', 'Digital egift', 'Geschenk Karte', 'Gift Certificate']) {
      expect(isGiftCardProduct(gift), gift).toBe(true);
      expect(
        isJunkOffer({ salePrice: 50, discountPercent: 10, lastVerified: null, referencePriceBasis: null, productName: gift }),
        gift,
      ).toBe(true);
    }
  });

  it('rejects >70% suffixes ("150%"), handles German VAT phrasing & "Nur 20%", and parses comma-thousands minSpend', () => {
    expect(inferDiscount('80% Rabatt')).toEqual({ type: null, value: null });
    expect(inferDiscount('150% Rabatt')).toEqual({ type: null, value: null });
    expect(
      normalizePromotion({
        id: '1',
        advertiserId: '19810',
        title: '150% Rabatt Aktion',
        discountType: 'percentage',
        discountValue: 150,
      })?.discount_value,
    ).toBeNull();

    expect(inferDiscount('19 % Mehrwertsteuer geschenkt')).toEqual({ type: 'percentage', value: 15.97 });
    expect(inferDiscount('Wir schenken Ihnen 19% MwSt. auf alles')).toEqual({ type: 'percentage', value: 15.97 });
    expect(inferDiscount('Nur 20% Rabatt auf Zubehör')).toEqual({ type: 'percentage', value: 20 });
    expect(inferMinSpend('Mindestbestellwert 1,000€')).toBe(1000);
  });

  it('keeps TS and CJS voucher eligibility identical across single-digit models, Wh capacities, ab/über, z.B., and Willkommens-Gutschein', () => {
    const checkBoth = (deal: NormalizedDeal, promo: MerchantPromotion) => {
      const ts = isPromotionApplicableToDeal(deal, promo);
      const cjs = cjsPromoMatch.isPromotionApplicableToDeal(deal, promo);
      expect(cjs).toBe(ts);
      return ts;
    };

    const pixel8Pro = makeDeal({ productName: 'Google Pixel 8 Pro 128GB', brand: 'Google' });
    const pixel9Pro = makeDeal({ productName: 'Google Pixel 9 Pro 128GB', brand: 'Google' });
    expect(checkBoth(pixel8Pro, makePromo({ title: '10% auf Pixel 9 Pro' }))).toBe(false);
    expect(checkBoth(pixel9Pro, makePromo({ title: '10% auf Pixel 9 Pro' }))).toBe(true);
    expect(checkBoth(pixel8Pro, makePromo({ title: '10% Rabatt', terms: 'Nur gültig für Pixel 9 Pro' }))).toBe(false);
    expect(checkBoth(pixel9Pro, makePromo({ title: '10% Rabatt', terms: 'Nur gültig für Pixel 9 Pro' }))).toBe(true);

    const akku1200 = makeDeal({ productName: 'Solarspeicher Akku 1200Wh', brand: 'Renogy' });
    const akkuDot1200 = makeDeal({ productName: 'Solarspeicher Akku 1.200 Wh', brand: 'Renogy' });
    const akku200 = makeDeal({ productName: 'Solarspeicher Akku 200Wh', brand: 'Renogy' });
    const akkuSpace200 = makeDeal({ productName: 'Solarspeicher Akku 200 Wh', brand: 'Renogy' });
    expect(checkBoth(akku1200, makePromo({ title: '10% auf Akku 200Wh' }))).toBe(false);
    expect(checkBoth(akkuDot1200, makePromo({ title: '10% auf Akku 200Wh' }))).toBe(false);
    expect(checkBoth(akku200, makePromo({ title: '10% auf Akku 200Wh' }))).toBe(true);
    expect(checkBoth(akkuSpace200, makePromo({ title: '10% auf Akku 200Wh' }))).toBe(true);

    const eur100Deal = makeDeal({ productName: 'Hollyland Lark Max', salePrice: 100 });
    expect(
      checkBoth(eur100Deal, makePromo({ title: '10% Rabatt', terms: 'Nicht gültig für Produkte ab 100 Euro' })),
    ).toBe(false);
    expect(
      checkBoth(eur100Deal, makePromo({ title: '10% Rabatt', terms: 'Nicht gültig für Produkte über 100 Euro' })),
    ).toBe(true);

    const larkM2 = makeDeal({ productName: 'Hollyland Lark M2 Combo', brand: 'Hollyland' });
    expect(
      checkBoth(larkM2, makePromo({ title: '10% Rabatt', terms: 'z.B. Lark M2 Produkte sind ausgeschlossen.' })),
    ).toBe(false);

    expect(checkBoth(larkM2, makePromo({ title: '10% Willkommens-Gutschein' }))).toBe(false);

    const discountedDeal = makeDeal({ productName: 'Shark Staubsauger', salePrice: 149, originalPrice: 199, discountPercent: 25 });
    expect(
      checkBoth(discountedDeal, makePromo({ title: '10% Extra', terms: 'Auf reduzierte Ware gibt es keinen Rabatt.' })),
    ).toBe(false);
  });

  it('enforces Shopify .json major units, HTML SKU/currency guards, dated stale metadata, verification outcomes, and SSRF/redirect checks', async () => {
    const shopifyDeal = {
      merchant_url: 'https://shop.de/products/test-item',
      country: 'DE',
      sale_price: 56.99,
    };
    const live = await liveState(shopifyDeal, async (url: string) => {
      if (url.includes('.js?')) return { status: 404, url, error: 'http-404' };
      return {
        status: 200,
        url,
        json: {
          product: {
            variants: [{ id: 1, price: '56.99', compare_at_price: '99.00' }],
            body_html: '<p>German product</p>',
            images: ['https://cdn.shopify.com/1.jpg'],
          },
        },
      };
    });
    expect(live.ok).toBe(true);
    expect(live.price).toBe(56.99);
    expect(live.compareAt).toBe(99);
    const decision = decide(shopifyDeal, live);
    expect(decision).toMatchObject({
      hide: false,
      sale: 56.99,
      orig: 99,
      disc: 42,
      referenceBasis: 'merchant_previous',
      outcome: 'ok-live',
    });

    const skuConflictHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      sku: 'OTHER-SKU',
      offers: { '@type': 'Offer', price: '100.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
    })}</script>`;
    expect(extractHtmlOfferState(skuConflictHtml, { merchant_sku: 'ABC', sale_price: 100, currency: 'EUR' })).toEqual({
      error: 'no-price',
    });

    const missingCurrencyHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      sku: 'ABC',
      offers: { '@type': 'Offer', price: '100.00', availability: 'https://schema.org/InStock' },
    })}</script>`;
    expect(extractHtmlOfferState(missingCurrencyHtml, { merchant_sku: 'ABC', sale_price: 100, currency: 'EUR' })).toEqual({
      error: 'no-price',
    });

    const bogusCompareAtHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      sku: 'ABC',
      offers: {
        '@type': 'Offer',
        price: '80.00',
        priceCurrency: 'EUR',
        priceSpecification: [{ priceType: 'https://schema.org/ListPrice', price: '800.00', priceCurrency: 'EUR' }],
      },
    })}</script>`;
    const bogusExtracted = extractHtmlOfferState(bogusCompareAtHtml, { merchant_sku: 'ABC', sale_price: 80, currency: 'EUR' });
    expect(bogusExtracted.ok).toBe(true);
    expect(bogusExtracted.compareAt).toBeNull();

    const undatedTargets = await fetchNonShopifyTargets({
      baseUrl: 'https://supa.example',
      supa: {},
      fetchFn: async (url: string) => {
        if (url.includes('ops_metrics')) {
          return new Response(JSON.stringify([{ recorded_at: null, meta: { advertiserIds: ['19810'] } }]), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    expect(undatedTargets.staleMetadataOk).toBe(false);

    const emptyMetaTargets = await fetchNonShopifyTargets({
      baseUrl: 'https://supa.example',
      supa: {},
      fetchFn: async (url: string) => {
        if (url.includes('ops_metrics')) {
          return new Response(JSON.stringify([{ recorded_at: new Date().toISOString(), meta: {} }]), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });
    expect(emptyMetaTargets.staleMetadataOk).toBe(false);

    const nullOutcomeOffer = resolveVerifiedOffer({
      deal: makeDeal({ lastVerified: '2026-12-17T10:00:00Z', lastVerifyOutcome: null }),
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00Z'),
    });
    expect(nullOutcomeOffer.isLiveVerified).toBe(false);
    expect(nullOutcomeOffer.verifiedAt).toBeNull();

    expect(
      selectPublishableDeals([
        { product_id: 'unverified-1', sale_price: 100, discount_percent: 20, hidden: false },
      ]),
    ).toHaveLength(0);

    for (const unsafe of [
      'http://localhost./admin',
      'http://[::ffff:127.0.0.1]/',
      'http://[::]/',
      'http://100.64.0.1/',
      'http://192.0.0.192/',
      'http://198.18.0.1/',
      'http://127.0.0.1.nip.io/',
    ]) {
      expect(isSafePublicUrl(unsafe), unsafe).toBe(false);
    }
    expect(isSafePublicUrl('https://fcbayern.com/products/trikot')).toBe(true);
    expect(isSafePublicUrl('https://fd.nl/artikel')).toBe(true);

    const hopUrls: string[] = [];
    const redirectBlocked = await safeFetch('https://shop.example.de/products/1', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (u: string) => {
        hopUrls.push(u);
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
      },
    });
    expect(redirectBlocked.res).toBeNull();
    expect(redirectBlocked.error).toBe('unsafe-redirect');
    expect(hopUrls).toEqual(['https://shop.example.de/products/1']);

    const dnsRebindBlocked = await safeFetch('https://rebind.example.com/products/1', {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      fetchFn: async () => new Response('should never fire', { status: 200 }),
    });
    expect(dnsRebindBlocked.res).toBeNull();
    expect(dnsRebindBlocked.error).toBe('unsafe-dns');
  });

  it('handles subsecond & future-start cache transitions, postfix/ca. solar yield, and linear-time BOT_UA_RE', () => {
    const subsecond = resolveVerifiedOffer({
      deal: makeDeal(),
      promotions: [makePromo({ endsAt: '2026-12-17T12:00:00.400Z' })],
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00.000Z'),
    });
    expect(subsecond.nextTransitionSeconds).toBe(0);
    expect(subsecond.cacheTtlSeconds).toBe(0);

    const futureStart = resolveVerifiedOffer({
      deal: makeDeal(),
      promotions: [makePromo({ startsAt: '2026-12-17T12:00:20.000Z', endsAt: '2026-12-18T00:00:00.000Z' })],
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00.000Z'),
    });
    expect(futureStart.bestVoucher).toBeNull();
    expect(futureStart.nextTransitionSeconds).toBe(20);
    expect(futureStart.cacheTtlSeconds).toBe(20);

    expect(parseEnergyWh('Balkonspeicher 1.200 kWh Jahresertrag 2 kWh Speicher')).toBe(2000);
    expect(parseEnergyWh('Jahresertrag ca. 1.250 kWh')).toBeNull();
    expect(parseEnergyWh('Jahresertrag ca. 1.250 kWh, Kapazität 2,04 kWh')).toBe(2040);

    const adversarialUa = 'a-'.repeat(32_768) + '!';
    const t0 = performance.now();
    expect(isAutomatedBotUserAgent(adversarialUa)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(25);
  });

  it('rejects {} and fixed-amount invitations, isolates mixed/unknown ledger currencies & undated cohorts, preserves null KPIs, and guards 23514 vs 23503 FK retry', async () => {
    let detailsPayload: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('programmedetails')) {
        return new Response(JSON.stringify(detailsPayload), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 55555,
              name: 'Hardware DE',
              primaryRegion: { countryCode: 'DE' },
              currencyCode: 'EUR',
              commissionRange: [{ min: 4, max: 4, type: 'percentage' }],
            },
          ],
        }),
        { status: 200 },
      );
    });

    const emptyDetailsRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [55555],
      dryRun: true,
      fetchImpl: fetchMock,
    });
    expect(emptyDetailsRes).toMatchObject([{ id: 55555, status: 'rejected', reason: 'economic_gate_failed' }]);

    detailsPayload = { commissionRange: [{ min: 5, max: 5, type: 'amount' }] };
    const fixedCommissionRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [55555],
      dryRun: true,
      fetchImpl: fetchMock,
    });
    expect(fixedCommissionRes).toMatchObject([{ id: 55555, status: 'rejected', reason: 'economic_gate_failed' }]);

    expect(finiteOrNull(null)).toBeNull();
    expect(finiteOrNull('')).toBeNull();
    expect(finiteOrNull(82.5)).toBe(82.5);

    const txMissingCommCurrency = normalizeAwinTransaction({
      id: 'tx-1',
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 6 },
      saleAmount: { amount: 100, currency: 'EUR' },
      transactionDate: '2026-12-15T10:00:00Z',
    });
    const txMixedParts = normalizeAwinTransaction({
      id: 'tx-2',
      advertiserId: 19810,
      commissionStatus: 'approved',
      transactionParts: [
        { commissionAmount: { amount: 5, currency: 'EUR' }, amount: { amount: 50, currency: 'EUR' } },
        { commissionAmount: { amount: 9, currency: 'USD' }, amount: { amount: 90, currency: 'USD' } },
      ],
      transactionDate: '2026-12-15T10:00:00Z',
    });
    const txUndated = normalizeAwinTransaction({
      id: 'tx-3',
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 7, currency: 'EUR' },
      saleAmount: { amount: 70, currency: 'EUR' },
      transactionDate: null,
    });

    expect(txMissingCommCurrency.currency).toBeNull();
    expect(txMixedParts.currency).toBe('EUR/USD');

    const ledger = summarizeLedger(
      [txMissingCommCurrency, txMixedParts, txUndated],
      new Map([['19810', 1]]),
      { windowStartIso: '2026-12-01T00:00:00Z' },
    );
    expect(ledger[0]).toMatchObject({
      advertiserId: '19810',
      approvedEur: 7,
      epcEur: 0,
      nonEurCount: 2,
    });

    const postBodies: unknown[] = [];
    const upRes = await upsertTransactionsResilient(
      'https://supa.example',
      {},
      [
        {
          transaction_id: '23503',
          product_id: 'awin:DE:adv19810:1',
          network: 'awin',
          commission_earned: 10,
          status: 'approved',
        },
      ],
      async (url: string, init?: RequestInit) => {
        if (url.includes('/deals?')) {
          return new Response(JSON.stringify([{ product_id: 'awin:DE:adv19810:1' }]), { status: 200 });
        }
        postBodies.push(JSON.parse(String(init?.body || '[]')));
        return new Response(
          JSON.stringify({ code: '23514', message: 'check constraint failed for row 23503' }),
          { status: 400 },
        );
      },
    );
    expect(upRes).toEqual({ committed: 0, isolatedErrors: 1 });
    expect(postBodies).toHaveLength(2);
  });
});
