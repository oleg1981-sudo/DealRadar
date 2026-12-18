import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import { isPromotionApplicableToDeal, resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import {
  isPublisherInternalNotice,
  isShopperOfferPromotion,
  partitionMerchantVoucherPromotions,
} from '@/lib/offers/voucher-hub';
import { parseEnergyWh } from '@/lib/tools/solar-index';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';
import { isJunkOffer } from '@/lib/utils/deal-yield';

const req = createRequire(import.meta.url);
const { classifyCategory, isGiftCardProduct, advertiserCategory } = req('../../../scripts/lib/awin-category.cjs');
const { mapGoogleCategory, normalizeEnhancedRow } = req('../../../scripts/lib/enhanced-feed.cjs');
const {
  inferDiscount,
  inferMinSpend,
  normalizePromotion,
  preparePromotionsSyncSnapshot,
} = req('../../../scripts/sync-awin-promotions.cjs');
const cjsPromoMatch = req('../../../scripts/lib/promo-match.cjs');
const {
  planIngestMerge,
  recordRetainedCategoryStats,
  reportUncategorised,
} = req('../../../scripts/ingest-awin.cjs');
const {
  decide,
  decideVerifyAction,
  pickVariant,
  toState,
  liveState,
  extractHtmlOfferState,
  fetchNonShopifyTargets,
  isSafePublicUrl,
} = req('../../../scripts/verify-awin.cjs');
const {
  evaluateHostLivenessBreaker,
  markCircuitBreakerSuppressedBatch,
} = req('../../../scripts/verify-liveness.cjs');
const { safeFetch } = req('../../../scripts/lib/safe-fetch.cjs');
const { selectPublishableDeals, runBroadcastCycle } = req('../../../scripts/publish-deal-alerts.cjs');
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
      approvedEur: 0,
      undatedCount: 1,
      epcEur: 0,
      nonEurCount: 2,
    });

    const unboundedLedger = summarizeLedger([txUndated], new Map([['19810', 1]]));
    expect(unboundedLedger[0]).toMatchObject({
      advertiserId: '19810',
      approvedEur: 7,
      undatedCount: 0,
      epcEur: 7,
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

  it('disambiguates coffee capsules, supplements, craft supplies, pet toys, consoles, thermometers, medical gloves, and standalone Gutschein titles', () => {
    expect(classifyCategory({ advertiserName: 'Coffee Shop', categoryName: 'Food', productName: 'Nespresso Kapseln 50 Stück' }).slug).toBe('food-grocery');
    expect(classifyCategory({ advertiserName: 'Roaster DE', categoryName: '', productName: 'Kaffee Kapseln Crema Intensiv' }).slug).toBe('food-grocery');
    expect(classifyCategory({ advertiserName: 'Drinks DE', categoryName: '', productName: 'Dolce Gusto Kapseln Latte' }).slug).toBe('food-grocery');
    expect(classifyCategory({ advertiserName: 'Vital DE', categoryName: 'Fitness & Nutrition', productName: 'Magnesium Citrat 400mg Kapseln' }).slug).toBe('health');
    expect(classifyCategory({ advertiserName: 'Craft Shop', categoryName: 'Electronics', productName: 'Encaustic Wachs 100g' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Garden Store', categoryName: 'Electronics', productName: 'Outsunny Solar Springbrunnen mit LED' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Pet World', categoryName: 'Dog Toys', productName: 'Kauknochen Plüsch' }).slug).toBe('pets');
    expect(classifyCategory({ advertiserName: 'Outdoor DE', categoryName: 'Camping > Sleeping Bags', productName: 'Trekking Mumienmodell' }).slug).toBe('sports');
    expect(classifyCategory({ advertiserName: 'Baby Shop', categoryName: 'Baby & Toddler', productName: 'Schlafsack Baby Baumwolle' }).slug).toBe('fashion');
    expect(classifyCategory({ advertiserName: 'Tech Store', categoryName: 'Video Game Consoles', productName: 'Handheld Konsole' }).slug).toBe('electronics');
    expect(classifyCategory({ advertiserName: 'Media Shop', categoryName: 'Movies', productName: 'Klassiker Edition Blu-ray' }).slug).toBe('electronics');
    expect(
      classifyCategory({
        advertiserName: 'Aosom DE/AT',
        categoryName: 'Furniture',
        productName: 'HOMCOM Set mit 2 Säulenregalen CD-DVD Aufbewahrungsschrank 6 + 6 Fächer',
      }).slug,
    ).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Kitchen DE', categoryName: 'Kitchen > Meat Thermometers', productName: 'Digitales Bratenthermometer' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Praxisbedarf', categoryName: 'Apparel', productName: 'Medizinische Handschuhe Nitril 100er' }).slug).toBe('health');

    expect(mapGoogleCategory('Business & Industrial > Medical > Medical Supplies')).toBe('health');
    expect(mapGoogleCategory('Media > DVDs & Videos')).toBe('electronics');

    for (const giftTitle of ['Gutschein 50 Euro', 'Guthabenkarte 25 EUR', 'Prepaid Karte 15€']) {
      expect(isGiftCardProduct(giftTitle), giftTitle).toBe(true);
      expect(
        isJunkOffer({ salePrice: 50, discountPercent: 10, lastVerified: null, referencePriceBasis: null, productName: giftTitle }),
        giftTitle,
      ).toBe(true);
    }
    expect(isGiftCardProduct('Geschenkkarten-Halter aus Holz')).toBe(false);

    const glitchEnhanced = normalizeEnhancedRow(
      (k: string) =>
        ({
          advertiser_id: '99999',
          advertiser_name: 'Tech Merchant DE',
          id: 'sku-glitch',
          title: 'OLED Monitor 27 Zoll',
          description: '4K OLED Gaming Monitor',
          link: 'https://shop.de/p/oled',
          image_link: 'https://shop.de/oled.jpg',
          aw_deep_link: 'https://www.awin1.com/cread.php?awinmid=99999',
          google_product_category: 'Electronics > Video > Computer Monitors',
          availability: 'in_stock',
          price: '100.00 EUR',
          sale_price: '5.00 EUR',
          condition: 'new',
        })[k] ?? '',
      {
        country: 'DE',
        allowedCurrencies: new Set(['EUR']),
        feedDescription: (s: string) => s || null,
        advertiserCategory,
        fallbackCategory: () => ({ slug: 'electronics', defaulted: false }),
      },
    );
    expect(glitchEnhanced?.sale_price).toBe(100);
    expect(glitchEnhanced?.discount_percent).toBe(0);
  });

  it('enforces German über word boundaries, maximal € voucher caps, VAT disclaimer stripping, sync identity safety, and voucher hub filtering', () => {
    const checkBoth = (deal: NormalizedDeal, promo: MerchantPromotion) => {
      const ts = isPromotionApplicableToDeal(deal, promo);
      const cjs = cjsPromoMatch.isPromotionApplicableToDeal(deal, promo);
      expect(cjs).toBe(ts);
      return ts;
    };

    const ueberTermsPromo = makePromo({ title: '10% Rabatt', terms: 'Nicht gültig für Produkte über 100 Euro' });
    expect(checkBoth(makeDeal({ salePrice: 99 }), ueberTermsPromo)).toBe(true);
    expect(checkBoth(makeDeal({ salePrice: 100 }), ueberTermsPromo)).toBe(true);
    expect(checkBoth(makeDeal({ salePrice: 101 }), ueberTermsPromo)).toBe(false);

    const cappedPromo = makePromo({
      code: 'CAP20',
      title: '10% Rabatt (maximal 20€)',
      discountType: 'percentage',
      discountValue: 10,
    });
    const resolvedCapped = resolveVerifiedOffer({
      deal: makeDeal({ salePrice: 500, originalPrice: 500 }),
      promotions: [cappedPromo],
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00Z'),
    });
    expect(resolvedCapped.bestVoucher?.savingsEur).toBe(20);
    expect(resolvedCapped.effectivePrice).toBe(480);
    expect(cjsPromoMatch.computeVoucherSavings(500, cappedPromo)).toBe(20);

    for (const gatedTitle of [
      '10% Welcome-Gutschein',
      '15€ Begrüßungsrabatt',
      '10% off for first-time buyers',
      '10% Rabatt bei Newsletteranmeldung',
    ]) {
      expect(checkBoth(makeDeal(), makePromo({ title: gatedTitle })), gatedTitle).toBe(false);
    }

    expect(inferDiscount('MwSt. geschenkt 19%')).toEqual({ type: 'percentage', value: 15.97 });
    expect(inferDiscount('Spare die 19 % MwSt. auf TV & Audio')).toEqual({ type: 'percentage', value: 15.97 });
    expect(inferDiscount('Alle Preise inkl. 19% MwSt. - 10% Rabatt auf Zubehör')).toEqual({ type: 'percentage', value: 10 });

    const mismatchedStructured = normalizePromotion({
      id: 'p-mismatch',
      advertiserId: '19810',
      title: '20% Rabatt auf Staubsauger',
      discountType: 'fixed',
      discountValue: null,
    });
    expect(mismatchedStructured?.discount_type).toBe('percentage');
    expect(mismatchedStructured?.discount_value).toBe(20);

    const rawWithMissingAid = Object.assign(
      [
        { id: 'p-valid', advertiserId: '19810', title: '10% Rabatt', code: 'OK10' },
        { id: 'p-corrupt', advertiserId: '', title: '15% Rabatt', code: 'BAD15' },
      ],
      { _complete: true },
    );
    const snap = preparePromotionsSyncSnapshot(rawWithMissingAid, new Set(['19810']), '2026-12-17T12:00:00Z');
    expect(snap.missingIdentityCount).toBe(1);
    expect(snap.snapshotComplete).toBe(false);

    const internalNotice = makePromo({
      promotionId: 'notice-1',
      code: null,
      title: 'NEW TRACKING LINK from 19.Mai 2026 on - USE THIS!',
      discountType: null,
      discountValue: null,
    });
    const codelessNewsletter = makePromo({
      promotionId: 'nl-1',
      code: null,
      title: '10% Rabatt bei Newsletteranmeldung',
      discountType: 'percentage',
      discountValue: 10,
    });
    const quantifiedSale = makePromo({
      promotionId: 'sale-1',
      code: null,
      title: '15% Weihnachtsrabatt auf Heißluftfritteusen',
      discountType: 'percentage',
      discountValue: 15,
    });
    const codeVoucher = makePromo({
      promotionId: 'code-1',
      code: 'SHARK12',
      title: '12% Gutscheincode',
      discountType: 'percentage',
      discountValue: 12,
    });
    expect(isPublisherInternalNotice(internalNotice)).toBe(true);
    expect(isShopperOfferPromotion(internalNotice)).toBe(false);
    expect(isShopperOfferPromotion(codelessNewsletter)).toBe(false);
    const partitioned = partitionMerchantVoucherPromotions(
      [internalNotice, codelessNewsletter, quantifiedSale, codeVoucher],
      Date.parse('2026-12-17T12:00:00Z'),
    );
    expect(partitioned.active.map((p) => p.promotionId)).toEqual(['code-1', 'sale-1']);
  });

  it('rejects null/malformed Shopify prices, missing variant IDs, speculative market 404s, contradictory HTML meta fallbacks, and resets stale ingest verification', async () => {
    for (const badPrice of [null, undefined, '', 'oops', 0, -5]) {
      expect(toState({ body_html: '', images: [] }, { id: 1, price: badPrice, available: true }, true, true)).toEqual({
        error: 'no-price',
      });
    }

    expect(
      pickVariant(
        [{ id: 222, price: '4999', available: true }],
        { sale_price: 49.99 },
        '111',
        true,
      ),
    ).toBeNull();

    const missingVariantLive = await liveState(
      { merchant_url: 'https://shop.de/products/item?variant=111', country: 'DE', sale_price: 49.99 },
      async (url: string) => ({
        status: 200,
        url,
        json: { variants: [{ id: 222, price: 4999, available: true }] },
      }),
    );
    expect(missingVariantLive).toEqual({ error: 'no-variant' });

    const nonDeMarket404 = await liveState(
      { merchant_url: 'https://globalshop.com/products/item', country: 'DE', sale_price: 49.99 },
      async (url: string) => ({ status: 404, url, error: 'http-404' }),
    );
    expect(nonDeMarket404).toEqual({ error: 'unreachable' });

    const oosUnchangedAction = decideVerifyAction(
      {
        product_id: 'awin:DE:adv1:oos',
        hidden: true,
        last_verify_outcome: 'out-of-stock',
        sale_price: 99,
        original_price: 129,
        discount_percent: 23,
        first_published_at: '2026-12-01T00:00:00Z',
      },
      { hide: false, available: null, sale: 99, orig: 129, disc: 23, outcome: 'ok-live' },
    );
    expect(oosUnchangedAction).toEqual({ type: 'verified-only', okInc: 1 });

    const oosPriceTrackAction = decideVerifyAction(
      {
        product_id: 'awin:DE:adv1:oos',
        hidden: true,
        last_verify_outcome: 'out-of-stock',
        sale_price: 99,
        original_price: 129,
        discount_percent: 23,
        first_published_at: '2026-12-01T00:00:00Z',
      },
      { hide: false, available: null, sale: 89, orig: 129, disc: 31, outcome: 'ok-live' },
    );
    expect(oosPriceTrackAction.fields?.hidden).toBeUndefined();
    expect(oosPriceTrackAction.fields?.sale_price).toBe(89);
    expect(oosPriceTrackAction.outcome).toBe('out-of-stock');

    const skuConflictWithMetaHtml = `
      <meta property="product:price:amount" content="89.00" />
      <meta property="product:price:currency" content="EUR" />
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        sku: 'WRONG-SKU',
        mpn: 'SHARED-MPN',
        offers: { '@type': 'Offer', price: '89.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
      })}</script>`;
    expect(
      extractHtmlOfferState(skuConflictWithMetaHtml, {
        merchant_sku: 'RIGHT-SKU',
        mpn: 'SHARED-MPN',
        sale_price: 89,
        currency: 'EUR',
      }),
    ).toEqual({ error: 'no-price' });

    const extremeGlitchHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      sku: 'RIGHT-SKU',
      offers: { '@type': 'Offer', price: '1.29', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
    })}</script>`;
    expect(
      extractHtmlOfferState(extremeGlitchHtml, {
        merchant_sku: 'RIGHT-SKU',
        sale_price: 1299,
        currency: 'EUR',
      }),
    ).toEqual({ error: 'no-price' });

    const runNow = new Date('2026-12-17T12:00:00Z');
    const fourDaysOldIso = '2026-12-13T08:00:00Z';
    const existingMap = new Map([
      [
        'awin:DE:adv19810:changed',
        {
          product_name: 'Airfryer XL',
          shop_name: 'Store DE',
          category: 'home-garden',
          currency: 'EUR',
          sale_price: 149,
          original_price: 199,
          discount_percent: 25,
          reference_price_basis: 'uvp',
          last_verified: fourDaysOldIso,
          last_verify_outcome: 'ok-live',
          gallery: null,
          hidden: false,
          first_published_at: '2026-12-10T00:00:00Z',
        },
      ],
    ]);
    const incomingFeedRow = {
      product_id: 'awin:DE:adv19810:changed',
      product_name: 'Airfryer XL',
      shop_name: 'Store DE',
      category: 'home-garden',
      currency: 'EUR',
      sale_price: 179,
      original_price: 199,
      discount_percent: 10,
      reference_price_basis: 'uvp',
      feed_attrs: {},
    };
    const mergePlan = planIngestMerge([incomingFeedRow], existingMap, { runNow });
    expect(mergePlan.verificationReset).toBe(1);
    expect(mergePlan.updatesResetVerify).toHaveLength(1);
    expect(mergePlan.updatesResetVerify[0]).toMatchObject({
      product_id: 'awin:DE:adv19810:changed',
      sale_price: 179,
      last_verified: null,
      last_verify_outcome: null,
    });
    const resetDealOffer = resolveVerifiedOffer({
      deal: makeDeal({
        salePrice: mergePlan.updatesResetVerify[0].sale_price,
        lastVerified: mergePlan.updatesResetVerify[0].last_verified,
        lastVerifyOutcome: mergePlan.updatesResetVerify[0].last_verify_outcome,
      }),
      baseUrl: 'https://dealradar.me',
      now: runNow,
    });
    expect(resetDealOffer.isLiveVerified).toBe(false);
    expect(
      selectPublishableDeals([
        {
          ...mergePlan.updatesResetVerify[0],
          hidden: false,
        },
      ]),
    ).toEqual([]);

    recordRetainedCategoryStats([
      { shop_name: 'Mystery Catalogue DE', product_name: 'Artikel A', feed_attrs: { _category_defaulted: 'true' } },
      { shop_name: 'Mystery Catalogue DE', product_name: 'Artikel B', feed_attrs: { _category_defaulted: 'true' } },
      { shop_name: 'Mystery Catalogue DE', product_name: 'Artikel C', feed_attrs: {} },
    ]);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(reportUncategorised()).toBe(true);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      recordRetainedCategoryStats([]);
    }
  });

  it('stamps liveness circuit-breaker suppressions, blocks IPv6 transition/oversized responses, checkpoints per-channel broadcasts, and guards invitation/ledger currencies', async () => {
    const breakerVerdict = evaluateHostLivenessBreaker({
      host: 'shop.example.de',
      hostHides: ['awin:DE:adv1:1', 'awin:DE:adv1:2', 'awin:DE:adv1:3'],
      checked: 10,
    });
    expect(breakerVerdict.tripped).toBe(true);
    expect(breakerVerdict.toHide).toEqual([]);
    expect(breakerVerdict.suppressed).toHaveLength(3);

    const patchBodies: Array<Record<string, unknown>> = [];
    const stamped = await markCircuitBreakerSuppressedBatch(breakerVerdict.suppressed, {
      baseUrl: 'https://supa.example',
      supa: {},
      fetchFn: async (_url: string, init?: RequestInit) => {
        patchBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      },
    });
    expect(stamped).toBe(3);
    expect(patchBodies[0]).toMatchObject({ last_verify_outcome: 'fetch-error' });
    expect(patchBodies[0].last_updated).toBeUndefined();

    for (const unsafeV6 of [
      'http://[fec0::1]/',
      'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/',
      'http://[2002:7f00:0001::1]/',
    ]) {
      expect(isSafePublicUrl(unsafeV6), unsafeV6).toBe(false);
    }

    const oversized = await safeFetch('https://shop.example.de/huge', {
      maxBytes: 64,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () => new Response('x'.repeat(512), { status: 200 }),
    });
    expect(oversized.res).toBeNull();
    expect(oversized.error).toBe('response-too-large');

    const candidateDeals = [
      {
        product_id: 'awin:DE:adv19810:alert1',
        slug: 'shark-airfryer-1',
        product_name: 'Shark Airfryer',
        shop_name: 'SharkNinja DE',
        sale_price: 149,
        original_price: 229,
        discount_percent: 35,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-17T10:00:00Z',
        last_verify_outcome: 'ok-live',
        merchant_id: '19810',
      },
    ];
    const checkpoints: unknown[] = [];
    const attemptedUrls: string[] = [];
    let discordOk = false;
    const channels = {
      tgToken: 'tg-tok',
      tgChat: '12345',
      discordUrl: 'https://discord.example/webhook',
      waToken: '',
      waPhoneId: '',
      waRecipients: [],
      distributionWebhookUrl: '',
    };
    const cycle1 = await runBroadcastCycle({
      deals: candidateDeals,
      promos: [],
      prevMeta: { ids: [], byChannel: {} },
      channels,
      now: new Date('2026-12-17T12:00:00Z'),
      fetchImpl: async (url: string) => {
        attemptedUrls.push(url);
        if (url.includes('discord.example') && !discordOk) {
          return new Response('boom', { status: 500 });
        }
        return new Response('ok', { status: 200 });
      },
      persistProgressFn: async (meta: unknown) => {
        checkpoints.push(meta);
      },
    });
    expect(cycle1.broadcasted).toBe(0);
    expect(cycle1.partialCount).toBe(1);
    expect(cycle1.meta.byChannel['awin:DE:adv19810:alert1']).toEqual(['telegram']);
    expect(checkpoints).toHaveLength(1);

    attemptedUrls.length = 0;
    discordOk = true;
    const cycle2 = await runBroadcastCycle({
      deals: candidateDeals,
      promos: [],
      prevMeta: cycle1.meta,
      channels,
      now: new Date('2026-12-17T12:05:00Z'),
      fetchImpl: async (url: string) => {
        attemptedUrls.push(url);
        return new Response('ok', { status: 200 });
      },
      persistProgressFn: async (meta: unknown) => {
        checkpoints.push(meta);
      },
    });
    expect(attemptedUrls).toEqual(['https://discord.example/webhook']);
    expect(cycle2.broadcasted).toBe(1);
    expect(cycle2.meta.ids).toContain('awin:DE:adv19810:alert1');

    await expect(
      runBroadcastCycle({
        deals: candidateDeals,
        promos: [],
        prevMeta: { ids: [], byChannel: {} },
        channels: { ...channels, tgToken: '', tgChat: '' },
        now: new Date('2026-12-17T12:10:00Z'),
        fetchImpl: async () => new Response('down', { status: 503 }),
      }),
    ).rejects.toThrow(/failed/i);

    const conflictRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [77777],
      dryRun: true,
      fetchImpl: async (url: string) => {
        if (url.includes('programmedetails')) {
          return new Response(
            JSON.stringify({
              primaryRegion: { countryCode: 'US' },
              currencyCode: 'USD',
              commissionRange: [{ min: 8, max: 8, type: 'percentage' }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 77777,
                name: 'Hardware Store',
                primaryRegion: { countryCode: 'DE' },
                currencyCode: 'EUR',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(conflictRes).toMatchObject([{ id: 77777, status: 'rejected', reason: 'metadata_conflict' }]);

    const txTopEurWithMixedParts = normalizeAwinTransaction({
      id: 'tx-top-mixed',
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 14, currency: 'EUR' },
      transactionParts: [
        { commissionAmount: { amount: 5, currency: 'EUR' }, amount: { amount: 50, currency: 'EUR' } },
        { commissionAmount: { amount: 9, currency: 'USD' }, amount: { amount: 90, currency: 'USD' } },
      ],
      transactionDate: '2026-12-15T10:00:00Z',
    });
    expect(txTopEurWithMixedParts.currency).toBe('EUR/USD');

    const txEurCommForeignSale = normalizeAwinTransaction({
      id: 'tx-eur-comm-gbp-sale',
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 8.5, currency: 'EUR' },
      saleAmount: { amount: 100, currency: 'GBP' },
      transactionDate: '2026-12-15T10:00:00Z',
    });
    expect(txEurCommForeignSale.currency).toBe('EUR');
    expect(txEurCommForeignSale.commission_earned).toBe(8.5);
    expect(txEurCommForeignSale.sale_amount).toBeNull();
  });
});
