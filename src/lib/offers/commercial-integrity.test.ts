import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import zlib from 'node:zlib';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import {
  computeVoucherSavings,
  extractInlineMinSpend,
  isPromotionApplicableToDeal,
  resolveVerifiedOffer,
} from '@/lib/offers/resolve-verified-offer';
import { computeWebMcpOfferPayload } from '@/components/deals/WebMcpBridge';
import {
  isPublisherInternalNotice,
  isShopperOfferPromotion,
  partitionMerchantVoucherPromotions,
} from '@/lib/offers/voucher-hub';
import { buildSolarIndexRows, parseEnergyWh } from '@/lib/tools/solar-index';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';
import { isJunkOffer } from '@/lib/utils/deal-yield';

const req = createRequire(import.meta.url);
const { classifyCategory, isGiftCardProduct, advertiserCategory } = req('../../../scripts/lib/awin-category.cjs');
const { mapGoogleCategory, normalizeEnhancedRow } = req('../../../scripts/lib/enhanced-feed.cjs');
const {
  inferDiscount,
  inferMinSpend,
  normalizePromotion,
  mergeWithRevocations,
  persistMergedPromotionsSafely,
  fetchAwinPromotions,
  preparePromotionsSyncSnapshot,
  selectPromotionsToRetire,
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
  parseShopifyPrice,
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
const {
  safeFetch,
  decompressBufferBounded,
  requestWithPinnedAddress,
} = req('../../../scripts/lib/safe-fetch.cjs');
const {
  selectPublishableDeals,
  configuredDestinationKeys,
  applyMonotonicCheckpoint,
  runBroadcastCycle,
  main: runPublishDealAlertsMain,
} = req('../../../scripts/publish-deal-alerts.cjs');
const { acceptInvitations, evaluateInvitation, normalizeInvitation } = req('../../../scripts/awin-programmes-sync.cjs');
const {
  finiteOrNull,
  normalizeAwinTransaction,
  summarizeLedger,
  resolveProgrammeEpcAssessment,
  resolveProgrammeEpcEur,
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
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);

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

  it('preserves out-of-stock evidence across ingest price changes, keeps coffee machines in home-garden, rejects coerced Shopify/Schema.org fallbacks, hashes WhatsApp checkpoints, prevents channel starvation, and enforces multipack/currency invariants', async () => {
    // 1. Out-of-stock evidence survives ingest price changes & blocks premature promo/JSON un-hide
    const runNow = new Date('2026-12-17T12:00:00Z');
    const oosExisting = new Map([
      [
        'awin:DE:adv19810:oos-item',
        {
          product_name: 'Shark Staubsauger',
          shop_name: 'SharkNinja DE',
          category: 'home-garden',
          currency: 'EUR',
          sale_price: 120,
          original_price: 120,
          discount_percent: 0,
          reference_price_basis: null,
          last_verified: '2026-12-12T08:00:00Z',
          last_verify_outcome: 'out-of-stock',
          gallery: null,
          hidden: true,
          first_published_at: '2026-12-01T00:00:00Z',
        },
      ],
    ]);
    const oosIncoming = {
      product_id: 'awin:DE:adv19810:oos-item',
      product_name: 'Shark Staubsauger',
      shop_name: 'SharkNinja DE',
      merchant_id: '19810',
      category: 'home-garden',
      currency: 'EUR',
      sale_price: 130,
      original_price: 130,
      discount_percent: 0,
      description: 'Kabelloser Staubsauger',
      last_updated: '2026-12-17T12:00:00Z',
      feed_attrs: {},
    };
    const oosMerge = planIngestMerge([oosIncoming], oosExisting, { runNow });
    expect(oosMerge.verificationReset).toBe(0);
    expect(oosMerge.hiddenResetVerify).toHaveLength(0);
    expect(oosMerge.hiddenNew).toHaveLength(1);
    expect(oosMerge.hiddenNew[0].hidden).toBe(true);
    expect(oosMerge.hiddenNew[0].last_verify_outcome).toBeUndefined();

    const simulatedPersistedOos = {
      ...oosMerge.hiddenNew[0],
      last_verified: '2026-12-12T08:00:00Z',
      last_verify_outcome: 'out-of-stock',
    };
    const promoEval = cjsPromoMatch.evaluateAllowlistLifecycle(
      [simulatedPersistedOos],
      [makePromo({ advertiserId: '19810', code: 'SHARK10', title: '10% auf alles', discountType: 'percentage', discountValue: 10 })],
      { now: runNow },
    );
    expect(promoEval.unlockIds).toEqual([]);

    const missingJsAvail = toState({ body_html: '', images: [] }, { id: 1, price: 13000 }, true, true);
    expect(missingJsAvail).toMatchObject({ ok: true, price: 130, available: null });

    // 2. Coffee machines, frothers & drinkware stay in home-garden while capsules/pods stay in food-grocery
    for (const applianceTitle of [
      'Philips Senseo Select Kaffeepadmaschine',
      'Krups Dolce Gusto Piccolo XS',
      'Bosch Tassimo Suny Kapselmaschine',
      'DeLonghi Nespresso Vertuo Kaffeemaschine',
      'Nespresso Aeroccino Milchaufschäumer',
      'Nespresso Tassen Set',
    ]) {
      expect(
        classifyCategory({ advertiserName: 'Appliance Shop', categoryName: 'Coffee Makers', productName: applianceTitle }).slug,
        applianceTitle,
      ).toBe('home-garden');
    }
    expect(
      classifyCategory({ advertiserName: 'Roaster DE', categoryName: 'Drinks', productName: 'Nespresso Kapseln Lungo 50er' }).slug,
    ).toBe('food-grocery');

    // 3. Strict Shopify price types & full Schema.org JSON-LD URI recognition
    for (const coerced of [true, false, ['21500'], '0x2710', '1e5', '49.99']) {
      expect(parseShopifyPrice(coerced, true), String(coerced)).toBeNull();
    }
    expect(parseShopifyPrice('4999', true)).toBe(49.99);
    expect(parseShopifyPrice('49.99', false)).toBe(49.99);

    const expandedSchemaUriHtml = `
      <meta property="product:price:amount" content="104.00" />
      <meta property="product:price:currency" content="EUR" />
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'https://schema.org/Product',
        sku: 'OTHER-SKU',
        offers: {
          '@type': 'https://schema.org/Offer',
          price: '104.00',
          priceCurrency: 'EUR',
          availability: 'https://schema.org/InStock',
        },
      })}</script>`;
    expect(
      extractHtmlOfferState(expandedSchemaUriHtml, { merchant_sku: 'TARGET-SKU', sale_price: 104, currency: 'EUR' }),
    ).toEqual({ error: 'no-price' });

    // 4. Duplicate upstream promotion IDs suppress retirement completeness; foreign fixed vouchers are stripped
    const dupRaw = Object.assign(
      [
        { id: 'promo-A', advertiserId: '19810', title: '10% Rabatt', code: 'CODEA' },
        { id: 'promo-A', advertiserId: '19810', title: '10% Rabatt', code: 'CODEA' },
      ],
      { _complete: true },
    );
    const dupSnap = preparePromotionsSyncSnapshot(dupRaw, new Set(['19810']), '2026-12-17T12:00:00Z');
    expect(dupSnap.duplicateIdentityCount).toBe(1);
    expect(dupSnap.snapshotComplete).toBe(false);

    const gbpFixedPromo = normalizePromotion({
      id: 'p-gbp',
      advertiserId: '19810',
      title: 'Save £20 off orders',
      code: 'UK20',
      discountType: 'fixed',
      discountValue: 20,
      currency: 'GBP',
    });
    expect(gbpFixedPromo?.currency).toBe('GBP');
    expect(gbpFixedPromo?.discount_value).toBeNull();

    // 5. Newsletter phrasing, spaceless über100€/ab100€, and multi-advertiser slug isolation
    const nlAnmeldung = makePromo({ title: '10% Rabatt bei Anmeldung zum Newsletter', code: 'NL10' });
    expect(isPromotionApplicableToDeal(makeDeal(), nlAnmeldung)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(makeDeal(), nlAnmeldung)).toBe(false);

    const spacelessUeber = makePromo({ title: '10% Rabatt', terms: 'Nicht gültig für Produkte über100€' });
    expect(isPromotionApplicableToDeal(makeDeal({ salePrice: 100 }), spacelessUeber)).toBe(true);
    expect(isPromotionApplicableToDeal(makeDeal({ salePrice: 101 }), spacelessUeber)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(makeDeal({ salePrice: 101 }), spacelessUeber)).toBe(false);

    const adv10Revoked = makePromo({ promotionId: 'a10-rev', advertiserId: '10', advertiserName: 'Shop DE', code: 'SAVE10', status: 'revoked' });
    const adv10Active = makePromo({ promotionId: 'a10-act', advertiserId: '10', advertiserName: 'Shop DE', code: 'TEN5', discountValue: 5, status: 'active' });
    const adv11ActiveSameCode = makePromo({ promotionId: 'a11-act', advertiserId: '11', advertiserName: 'Shop DE', code: 'SAVE10', discountValue: 20, status: 'active' });
    const sharedSlugPartition = partitionMerchantVoucherPromotions(
      [adv10Revoked, adv10Active, adv11ActiveSameCode],
      Date.parse('2026-12-17T12:00:00Z'),
    );
    expect(sharedSlugPartition.active.map((p) => p.promotionId)).toEqual(['a10-act', 'a11-act']);

    const dealAdv10 = makeDeal({ productId: 'awin:DE:adv10:1', merchantId: '10', salePrice: 200, originalPrice: 200 });
    const crossAdvResolved = resolveVerifiedOffer({
      deal: dealAdv10,
      promotions: [adv11ActiveSameCode],
      baseUrl: 'https://dealradar.me',
      now: runNow,
    });
    expect(crossAdvResolved.bestVoucher).toBeNull();
    expect(crossAdvResolved.effectivePrice).toBe(200);

    // 6. Solar multipack voltage*Ah / Set / Stück multipliers and battery-free micro-inverter exclusion
    expect(parseEnergyWh('LiFePO4 2 x 12V 100Ah Batterie')).toBe(2400);
    expect(parseEnergyWh('2x 12V 100Ah LiFePO4 Akku Set')).toBe(2400);
    expect(parseEnergyWh('12V 100Ah LiFePO4 2er Set')).toBe(2400);
    expect(parseEnergyWh('4 Stück LiFePO4 12V 100Ah')).toBe(4800);
    expect(parseEnergyWh('12V 100Ah LiFePO4 (2 Stück)')).toBe(2400);

    const solarRows = buildSolarIndexRows([
      makeDeal({
        productId: 'awin:DE:adv1:inverter-no-bat',
        productName: 'Solar Speicher 2 kWh Mikro-Wechselrichter ohne Batterie',
        salePrice: 500,
      }),
    ]);
    expect(solarRows).toEqual([]);

    // 7. Hashed WhatsApp checkpoint keys (zero raw phone PII) & anti-starvation when one channel returns permanent 404
    const waChannels = {
      tgToken: 'tg-tok',
      tgChat: '111',
      discordUrl: 'https://discord.example/dead',
      waToken: 'wa-secret',
      waPhoneId: 'phone-id-1',
      waRecipients: ['4915123456789'],
      distributionWebhookUrl: '',
    };
    const destKeys = configuredDestinationKeys(waChannels);
    expect(destKeys.some((k: string) => k.includes('4915123456789'))).toBe(false);
    expect(destKeys.some((k: string) => /^whatsapp:v2_[0-9a-f]{16}$/.test(k))).toBe(true);

    const sixDeals = Array.from({ length: 6 }, (_, idx) => ({
      product_id: `awin:DE:adv${100 + idx}:item`,
      slug: `deal-${idx + 1}`,
      product_name: `Hardware Deal ${idx + 1}`,
      shop_name: `Merchant ${idx + 1}`,
      merchant_id: String(100 + idx),
      sale_price: 200,
      original_price: 300,
      discount_percent: 33 - idx,
      currency: 'EUR',
      hidden: false,
      last_verified: '2026-12-17T10:00:00Z',
      last_verify_outcome: 'ok-live',
    }));
    const tgTextsRun1: string[] = [];
    const tgTextsRun2: string[] = [];
    const run1 = await runBroadcastCycle({
      deals: sixDeals,
      promos: [],
      prevMeta: { ids: [], byChannel: { 'legacy-pid': ['whatsapp:4915123456789'] } },
      channels: { ...waChannels, waToken: '', waPhoneId: '', waRecipients: [] },
      now: runNow,
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes('api.telegram.org')) {
          tgTextsRun1.push(JSON.parse(String(init?.body || '{}')).text);
          return new Response('ok', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(tgTextsRun1).toHaveLength(3);
    expect(JSON.stringify(run1.meta)).not.toContain('4915123456789');

    const run2 = await runBroadcastCycle({
      deals: sixDeals,
      promos: [],
      prevMeta: run1.meta,
      channels: { ...waChannels, waToken: '', waPhoneId: '', waRecipients: [] },
      now: new Date('2026-12-17T12:15:00Z'),
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes('api.telegram.org')) {
          tgTextsRun2.push(JSON.parse(String(init?.body || '{}')).text);
          return new Response('ok', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    // Telegram receives the remaining 3 fresh deals (4..6) instead of being starved by the dead 404 Discord webhook!
    expect(tgTextsRun2).toHaveLength(3);
    expect(tgTextsRun2[0]).toContain('Hardware Deal 4');
    expect(run2.totalDelivered).toBe(3);

    // 8. Simultaneous contradictory nested + top-level invitation metadata, 429 exit status, and unlabelled sale parts / conflicting KPI currencies
    const internalConflict = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [88888],
      dryRun: true,
      fetchImpl: async (url: string) => {
        if (url.includes('programmedetails')) {
          return new Response(
            JSON.stringify({
              programmeInfo: { primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' },
              primaryRegion: { countryCode: 'US' },
              currencyCode: 'USD',
              commissionRange: [{ min: 6, max: 6, type: 'percentage' }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            results: [{ id: 88888, name: 'Dual Metadata Store', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' }],
          }),
          { status: 200 },
        );
      },
    });
    expect(internalConflict).toMatchObject([{ id: 88888, status: 'rejected', reason: 'metadata_conflict' }]);

    const prevExitCode = process.exitCode;
    try {
      process.exitCode = 0;
      const rateLimitedAccept = await acceptInvitations({
        token: 'fake-token',
        approvedIds: [88889],
        dryRun: true,
        fetchImpl: async (url: string) => {
          if (url.includes('programmedetails')) {
            return new Response('rate limit', { status: 429 });
          }
          return new Response(
            JSON.stringify({
              results: [{ id: 88889, name: 'Rate Limited Store', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' }],
            }),
            { status: 200 },
          );
        },
      });
      expect(rateLimitedAccept).toMatchObject([{ id: 88889, status: 'rejected', reason: 'details_unavailable', httpStatus: 429 }]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevExitCode;
    }

    const txPartialSaleCurrency = normalizeAwinTransaction({
      id: 'tx-partial-sale-cur',
      advertiserId: 19810,
      commissionStatus: 'approved',
      transactionParts: [
        { commissionAmount: { amount: 5, currency: 'EUR' }, amount: { amount: 50, currency: 'EUR' } },
        { commissionAmount: { amount: 9, currency: 'EUR' }, amount: { amount: 90 } },
      ],
      transactionDate: '2026-12-15T10:00:00Z',
    });
    expect(txPartialSaleCurrency.currency).toBe('EUR');
    expect(txPartialSaleCurrency.commission_earned).toBe(14);
    expect(txPartialSaleCurrency.sale_amount).toBeNull();

    expect(
      resolveProgrammeEpcEur(
        { kpi: { epc: 2.0, currency: 'USD' }, programmeInfo: { currencyCode: 'EUR' } },
        { currencyCode: 'EUR' },
      ),
    ).toBeNull();
    expect(
      resolveProgrammeEpcEur(
        { kpi: { epc: 1.45, currency: 'EUR' }, programmeInfo: { currencyCode: 'EUR' } },
        { currencyCode: 'EUR' },
      ),
    ).toBe(1.45);

    // 9. Socket-pinned safe-fetch transport: blocks dual-record DNS rebinding and aborts gzip decompression bombs
    const compressedBomb = zlib.gzipSync(Buffer.alloc(4096, 0x41));
    expect(compressedBomb.length).toBeLessThan(128);
    const bombRes = await decompressBufferBounded(compressedBomb, 'gzip', 256);
    expect(bombRes).toEqual({ ok: false, error: 'response-too-large' });

    let lookupCount = 0;
    const rebindRes = await safeFetch('https://shop.example.de/item', {
      lookupFn: async () => {
        lookupCount++;
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ];
      },
    });
    expect(lookupCount).toBe(1);
    expect(rebindRes.res).toBeNull();
    expect(rebindRes.error).toBe('unsafe-dns');
  });

  it('handles HTTP 204/205/304 null-body responses without unhandled rejections and aborts unsafe loopback sockets', async () => {
    for (const nullStatus of [204, 205, 304]) {
      const fallbackNull = await safeFetch(`https://shop.example.de/status-${nullStatus}`, {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async () => new Response(null, { status: nullStatus }),
      });
      expect(fallbackNull.error).toBeNull();
      expect(fallbackNull.res?.status).toBe(nullStatus);
    }

    // Exercise `requestWithPinnedAddress` directly across 204, 205, and 304 using a mocked http.request stream
    // so the null-body Response path runs even inside socket-restricted read-only sandboxes.
    const { EventEmitter } = await import('node:events');
    for (const nullStatus of [204, 205, 304]) {
      const reqSpy = vi.spyOn(http, 'request').mockImplementation(((_opts: unknown, cb?: unknown) => {
        const fakeReq = Object.assign(new EventEmitter(), {
          end: () => {
            const incoming = Object.assign(new EventEmitter(), {
              statusCode: nullStatus,
              headers: { etag: '"v1"' },
              resume: () => {},
              destroy: () => {},
            });
            if (typeof cb === 'function') (cb as (inc: unknown) => void)(incoming);
            incoming.emit('end');
          },
          destroy: () => {},
        });
        return fakeReq as unknown as http.ClientRequest;
      }) as typeof http.request);
      try {
        const pinnedNull = await requestWithPinnedAddress(
          `http://shop.example.de/empty-${nullStatus}`,
          { address: '93.184.216.34', family: 4, isIpLiteral: false },
          { timeoutMs: 1000 },
        );
        expect(pinnedNull.error).toBeNull();
        expect(pinnedNull.res?.status).toBe(nullStatus);
      } finally {
        reqSpy.mockRestore();
      }
    }

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('secret-loopback-payload');
    });
    const listened = await new Promise<boolean>((resolve, reject) => {
      srv.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EPERM' || err.code === 'EACCES') resolve(false);
        else reject(err);
      });
      srv.listen(0, '127.0.0.1', () => resolve(true));
    });
    if (listened) {
      try {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const pinnedLoopback = await requestWithPinnedAddress(
          `http://rebind.example.de:${port}/secret`,
          { address: '127.0.0.1', family: 4, isIpLiteral: false },
          { timeoutMs: 3000 },
        );
        expect(pinnedLoopback.res).toBeNull();
        expect(pinnedLoopback.error).toBe('unsafe-socket-ip');
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
  });

  it('prevents unavailable Shopify variants from republishing via parent product.available or gone/fetch-error states', () => {
    const parentTrueVariantOmitted = toState(
      { available: true, body_html: '', images: [] },
      { id: 1, price: 9500 },
      true,
      true,
    );
    expect(parentTrueVariantOmitted.available).toBeNull();

    for (const prevOutcome of ['out-of-stock', 'gone', 'fetch-error', 'no-price'] as const) {
      const want = decide(
        { sale_price: 95, original_price: 120 },
        { ok: true, available: null, price: 95, compareAt: 120 },
      );
      const action = decideVerifyAction(
        {
          product_id: `awin:DE:adv1:${prevOutcome}`,
          hidden: true,
          last_verify_outcome: prevOutcome,
          sale_price: 95,
          original_price: 120,
          discount_percent: 21,
          first_published_at: '2026-12-01T00:00:00Z',
        },
        want,
      );
      expect(action.fields?.hidden, prevOutcome).toBeUndefined();
      expect(action.unhiddenInc ?? 0, prevOutcome).toBe(0);
    }
  });

  it('enforces foreign monetary promotion exclusions, positive spaceless ab50€/ab150€ minimums, permanent code tombstones, and safe retirement guards', async () => {
    const gbpInTerms = normalizePromotion({
      id: 'p-gbp-terms',
      advertiserId: '19810',
      title: 'Save 20',
      terms: '£20 off your basket',
      code: 'UKTERMS20',
      discountType: 'fixed',
      discountValue: 20,
    });
    expect(gbpInTerms?.currency).toBe('GBP');
    expect(gbpInTerms?.discount_value).toBeNull();

    const gbpMinSpendPct = normalizePromotion({
      id: 'p-gbp-min',
      advertiserId: '19810',
      title: '10% Rabatt',
      terms: 'Minimum spend 200 GBP',
      code: 'UKMIN10',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'GBP',
    });
    expect(gbpMinSpendPct?.currency).toBe('GBP');
    expect(gbpMinSpendPct?.min_spend).toBe(200);
    const eur100Deal = makeDeal({ salePrice: 100, originalPrice: 100, currency: 'EUR' });
    const gbpPromoModel = makePromo({
      code: 'UKMIN10',
      title: '10% Rabatt',
      terms: 'Minimum spend 200 GBP',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: 200,
      currency: 'GBP',
    });
    expect(isPromotionApplicableToDeal(eur100Deal, gbpPromoModel)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(eur100Deal, gbpPromoModel)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: eur100Deal, promotions: [gbpPromoModel], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);

    // Positive spaceless ab50€ / ab150€ minimum spend across ingest normalization & live matchers
    expect(inferMinSpend('10% Rabatt ab50€')).toBe(50);
    expect(inferMinSpend('10% Rabatt', 'Gültig ab150€ Bestellwert')).toBe(150);
    expect(inferMinSpend('Nicht gültig für Produkte ab100€')).toBeNull();

    const ab150Raw = normalizePromotion({
      id: 'p-ab150',
      advertiserId: '19810',
      title: '10% Rabatt',
      terms: 'ab150€',
      code: 'AB150',
    });
    expect(ab150Raw?.min_spend).toBe(150);

    const unnormalizedSpacelessMin = makePromo({
      code: 'AB150RAW',
      title: '10% Rabatt',
      terms: 'ab150€',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    expect(isPromotionApplicableToDeal(eur100Deal, unnormalizedSpacelessMin)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(eur100Deal, unnormalizedSpacelessMin)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: eur100Deal, promotions: [unnormalizedSpacelessMin], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);

    // Permanent voucher revocation survives upstream promotion ID code mutation & reintroduction
    const nowIso = '2026-12-18T00:00:00Z';
    const sync1 = mergeWithRevocations(
      [{ promotion_id: '1', advertiser_id: '19810', code: 'CODE', title: '10%', status: 'active', currency: 'EUR' }],
      [],
      new Map([['19810:CODE', true]]),
      nowIso,
    );
    expect(sync1.find((r: { promotion_id: string }) => r.promotion_id === 'revoked:19810:CODE')?.status).toBe('revoked');

    const sync2 = mergeWithRevocations(
      [{ promotion_id: '1', advertiser_id: '19810', code: 'NEW', title: '10%', status: 'active', currency: 'EUR' }],
      sync1.filter((r: { status: string }) => r.status === 'revoked'),
      new Map(),
      nowIso,
    );
    expect(sync2.find((r: { code: string; promotion_id: string }) => r.promotion_id === '1')?.status).toBe('active');
    expect(sync2.find((r: { promotion_id: string }) => r.promotion_id === 'revoked:19810:CODE')?.status).toBe('revoked');

    const sync3 = mergeWithRevocations(
      [{ promotion_id: '2', advertiser_id: '19810', code: 'CODE', title: '10%', status: 'active', currency: 'EUR' }],
      sync2.filter((r: { status: string }) => r.status === 'revoked'),
      new Map(),
      nowIso,
    );
    expect(sync3.find((r: { promotion_id: string }) => r.promotion_id === '2')?.status).toBe('revoked');

    // Retirement guard rejects singleton 1/1 replacement and out-of-scope advertisers
    expect(
      selectPromotionsToRetire({
        snapshotComplete: true,
        dachIds: new Set(['19810']),
        raw: [{ id: 'new-1', advertiserId: '19810' }],
        merged: [{ promotion_id: 'new-1', advertiser_id: '19810' }],
        existingActive: [{ promotion_id: 'old-1', advertiser_id: '19810' }],
      }).staleIds,
    ).toEqual([]);

    expect(
      selectPromotionsToRetire({
        snapshotComplete: true,
        dachIds: new Set(['adv1', 'adv2']),
        raw: [
          { id: 'p1', advertiserId: 'adv1' },
          { id: 'p2', advertiserId: 'adv2' },
          { id: 'p3', advertiserId: 'adv3' },
        ],
        merged: [
          { promotion_id: 'p1', advertiser_id: 'adv1' },
          { promotion_id: 'p2', advertiser_id: 'adv2' },
        ],
        existingActive: [
          { promotion_id: 'p1', advertiser_id: 'adv1' },
          { promotion_id: 'p2', advertiser_id: 'adv2' },
          { promotion_id: 'p3', advertiser_id: 'adv3' },
        ],
      }).staleIds,
    ).toEqual([]);

    // Voucher hub rejects codeless "sign up for the newsletter"
    expect(
      isShopperOfferPromotion(
        makePromo({
          code: null,
          title: '15% off when you sign up for the newsletter',
          discountType: 'percentage',
          discountValue: 15,
        }),
      ),
    ).toBe(false);
  });

  it('classifies coffee consumables vs coffee hardware/drinkware under Coffee taxonomy, prevents solar accessory/aggregate double-counting, stabilizes WhatsApp token rotation, and isolates hanging channels', async () => {
    for (const coffeeHardwareOrCup of [
      'Nespresso Kaffeetasse',
      'Kaffeetasse Set 6 Stück',
      'Thermobecher Edelstahl',
      'Tassen Set Porzellan',
      'Vollautomat mit Milchsystem',
    ]) {
      expect(
        classifyCategory({ advertiserName: 'Generic Store', categoryName: 'Coffee', productName: coffeeHardwareOrCup })
          .slug,
        coffeeHardwareOrCup,
      ).toBe('home-garden');
    }
    for (const coffeeConsumable of [
      'Nespresso Vertuo Kapseln Double Espresso Scuro 40 Stück',
      'NESCAFÉ Dolce Gusto Espresso Intenso 90 Kapseln (90 Tassen)',
      'Senseo Classic Kaffeepads 240 Tassen',
      'Tassimo Jacobs Krönung 8 Tassen Pads',
      'Nespresso Original Kapseln Select 50 Stück',
      'Nespresso Original Kapseln Pixie Edition',
    ]) {
      expect(
        classifyCategory({ advertiserName: 'Generic Store', categoryName: 'Coffee', productName: coffeeConsumable })
          .slug,
        coffeeConsumable,
      ).toBe('food-grocery');
    }

    // Solar storage bundle & aggregate Wh accuracy
    expect(parseEnergyWh('Balkonkraftwerk Speicher 2,56 kWh inkl. 2 Stück Solarmodul 410W')).toBe(2560);
    expect(parseEnergyWh('Anker SOLIX Solarbank 1,6 kWh + 2 Stück Solarpanel')).toBe(1600);
    expect(parseEnergyWh('Growatt NOAH 2000 Speicher 2,0 kWh 4 Stück Montageset')).toBe(2000);
    expect(parseEnergyWh('LiFePO4 5,12 kWh 48V 100Ah 2 Stück parallel verbindbar')).toBe(5120);
    expect(parseEnergyWh('LiFePO4 12V 100Ah 2er Set, Gesamtkapazität 2400 Wh')).toBe(2400);
    expect(parseEnergyWh('LiFePO4 12V 100Ah mit 2 Stück Kabel')).toBe(1200);
    expect(
      buildSolarIndexRows([
        makeDeal({
          productId: 'awin:DE:adv1:mixed-micro',
          productName: 'Solar Speicher 2 kWh Micro-Wechselrichter',
          salePrice: 500,
        }),
      ]),
    ).toEqual([]);

    // Whitespace-only sale currency on transaction part nulls sale_amount
    const txWhitespaceSaleCur = normalizeAwinTransaction({
      id: 'tx-ws-sale',
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 8, currency: 'EUR' },
      transactionParts: [
        { commissionAmount: { amount: 5, currency: 'EUR' }, amount: { amount: 100, currency: 'EUR' } },
        { commissionAmount: { amount: 3, currency: 'EUR' }, amount: { amount: 50, currency: '  ' } },
      ],
      transactionDate: '2026-12-15T10:00:00Z',
    });
    expect(txWhitespaceSaleCur.currency).toBe('EUR');
    expect(txWhitespaceSaleCur.sale_amount).toBeNull();

    // Idle broadcast cycle persists legacy raw WhatsApp phone key sanitation, and token rotation keeps hash stable
    const idlePersisted: unknown[] = [];
    await runBroadcastCycle({
      deals: [],
      promos: [],
      prevMeta: { ids: [], byChannel: { 'old-deal': ['whatsapp:4915123456789'] } },
      channels: {
        tgToken: '',
        tgChat: '',
        discordUrl: '',
        waToken: 'token-v1',
        waPhoneId: 'pid-1',
        waRecipients: ['4915123456789'],
        broadcastKeySalt: 'stable-salt-1',
        distributionWebhookUrl: '',
      },
      persistProgressFn: async (meta: unknown) => {
        idlePersisted.push(meta);
      },
    });
    expect(idlePersisted).toHaveLength(1);
    expect(JSON.stringify(idlePersisted[0])).not.toContain('4915123456789');

    const keysTokenV1 = configuredDestinationKeys({
      waToken: 'token-v1',
      waPhoneId: 'pid-1',
      waRecipients: ['4915123456789'],
      broadcastKeySalt: 'stable-salt-1',
    });
    const keysTokenV2 = configuredDestinationKeys({
      waToken: 'token-v2-rotated',
      waPhoneId: 'pid-1',
      waRecipients: ['4915123456789'],
      broadcastKeySalt: 'stable-salt-1',
    });
    expect(keysTokenV2).toEqual(keysTokenV1);

    // Hanging Discord destination times out cleanly while Telegram delivers and checkpoints immediately
    const hangDeal = [
      {
        product_id: 'awin:DE:adv19810:hang1',
        slug: 'hang-deal-1',
        product_name: 'Shark Vacuum',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 199,
        original_price: 299,
        discount_percent: 33,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-17T10:00:00Z',
        last_verify_outcome: 'ok-live',
      },
    ];
    const hangCheckpoints: Array<{ byChannel?: Record<string, string[]> }> = [];
    const hangCycle = await runBroadcastCycle({
      deals: hangDeal,
      promos: [],
      prevMeta: { ids: [], byChannel: {} },
      channels: {
        tgToken: 'tg-tok',
        tgChat: '123',
        discordUrl: 'https://discord.example/hang',
        waToken: '',
        waPhoneId: '',
        waRecipients: [],
        distributionWebhookUrl: '',
        requestTimeoutMs: 40,
      },
      now: new Date('2026-12-17T12:00:00Z'),
      fetchImpl: (url: string) => {
        if (url.includes('discord.example')) {
          return new Promise(() => {}); // permanently hung webhook
        }
        return Promise.resolve(new Response('ok', { status: 200 }));
      },
      persistProgressFn: async (meta: { byChannel?: Record<string, string[]> }) => {
        hangCheckpoints.push(meta);
      },
    });
    expect(hangCycle.totalDelivered).toBe(1);
    expect(hangCheckpoints[0]?.byChannel?.['awin:DE:adv19810:hang1']).toEqual(['telegram']);
  });

  it('rejects attached and post-2000-char foreign currency vouchers, preserves positive minimums next to exclusions, commits tombstones first, and keeps pagination invalidity sticky', async () => {
    const eur100CoffeeDeal = makeDeal({
      productId: 'awin:DE:adv19810:coffee100',
      productName: 'Philips Senseo Kaffeemaschine',
      salePrice: 100,
      originalPrice: 100,
      discountPercent: 0,
      currency: 'EUR',
      hidden: true,
      lastVerifyOutcome: 'no-discount',
      lastVerified: '2026-12-17T10:00:00Z',
    });

    // 1. Attached `ab150CHF` and >2,000-char `ab 150 CHF` never produce EUR savings or unlock hidden 0%-discount deals
    const attachedChfNorm = normalizePromotion({
      id: 'p-chf-attached',
      advertiserId: '19810',
      title: '10% Rabatt',
      terms: 'ab150CHF',
      code: 'XMAS10',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(attachedChfNorm?.currency).toBe('CHF');
    expect(attachedChfNorm?.min_spend).toBe(150);

    const longTermsChfNorm = normalizePromotion({
      id: 'p-chf-long',
      advertiserId: '19810',
      title: '10% Rabatt',
      terms: `${'Bedingungen für die Aktion. '.repeat(90)} Gültig erst ab 150 CHF Einkaufswert.`,
      code: 'LONGCHF10',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(longTermsChfNorm?.currency).toBe('CHF');
    expect(longTermsChfNorm?.min_spend).toBe(150);

    const mislabelledAttachedChfModel = makePromo({
      promotionId: 'p-chf-attached',
      advertiserId: '19810',
      code: 'XMAS10',
      title: '10% Rabatt',
      terms: 'ab150CHF',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(isPromotionApplicableToDeal(eur100CoffeeDeal, mislabelledAttachedChfModel)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(eur100CoffeeDeal, mislabelledAttachedChfModel)).toBe(false);
    expect(computeVoucherSavings(100, mislabelledAttachedChfModel, 'EUR')).toBe(0);
    expect(cjsPromoMatch.computeVoucherSavings(100, mislabelledAttachedChfModel, 'EUR')).toBe(0);
    expect(isShopperOfferPromotion(mislabelledAttachedChfModel)).toBe(false);
    expect(
      resolveVerifiedOffer({
        deal: { ...eur100CoffeeDeal, hidden: false },
        promotions: [mislabelledAttachedChfModel],
        baseUrl: 'https://dealradar.me',
      }).effectivePrice,
    ).toBe(100);

    // 2. Negative exclusions across fields, comma clauses, and postfix sentences never erase positive minimums
    const splitFieldNorm = normalizePromotion({
      id: 'p-split-excl',
      advertiserId: '19810',
      title: '10% Rabatt',
      description: 'Ausgenommen Geschenkkarten',
      terms: 'ab150€',
      code: 'SPLIT150',
      discountType: 'percentage',
      discountValue: 10,
    });
    expect(splitFieldNorm?.min_spend).toBe(150);

    const splitFieldRuntimePromo = makePromo({
      promotionId: 'p-split-runtime',
      advertiserId: '19810',
      code: 'SPLIT150',
      title: '10% Rabatt',
      description: 'Ausgenommen Geschenkkarten',
      terms: 'ab150€',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    expect(extractInlineMinSpend(splitFieldRuntimePromo)).toBe(150);
    expect(cjsPromoMatch.extractInlineMinSpend(splitFieldRuntimePromo)).toBe(150);
    expect(
      resolveVerifiedOffer({
        deal: { ...eur100CoffeeDeal, hidden: false },
        promotions: [splitFieldRuntimePromo],
        baseUrl: 'https://dealradar.me',
      }).effectivePrice,
    ).toBe(100);
    expect(
      cjsPromoMatch.evaluateAllowlistLifecycle(
        [
          {
            product_id: eur100CoffeeDeal.productId,
            product_name: eur100CoffeeDeal.productName,
            description: 'Kaffeemaschine',
            sale_price: 100,
            discount_percent: 0,
            currency: 'EUR',
            hidden: true,
            merchant_id: '19810',
            last_updated: '2026-12-17T10:00:00Z',
            last_verify_outcome: 'no-discount',
            last_verified: '2026-12-17T10:00:00Z',
          },
        ],
        [mislabelledAttachedChfModel, splitFieldRuntimePromo],
        { allowlistIds: new Set(['19810']), now: new Date('2026-12-17T12:00:00Z') },
      ).unlockIds,
    ).toEqual([]);

    expect(inferMinSpend('Ausgenommen Geschenkkarten, ab150€')).toBe(150);
    expect(extractInlineMinSpend({ title: '10%', description: null, terms: 'Ausgenommen Geschenkkarten, gültig ab150€' })).toBe(150);
    expect(cjsPromoMatch.extractInlineMinSpend({ title: '10%', description: null, terms: 'Ausgenommen Geschenkkarten, gültig ab150€' })).toBe(150);

    expect(inferMinSpend('Produkte ab150€ sind ausgeschlossen')).toBeNull();
    expect(extractInlineMinSpend({ title: '10%', description: null, terms: 'Produkte ab150€ sind ausgeschlossen' })).toBeNull();
    expect(cjsPromoMatch.extractInlineMinSpend({ title: '10%', description: null, terms: 'Produkte ab150€ sind ausgeschlossen' })).toBeNull();

    // Multi-currency DACH terms prefer the EUR threshold rather than an earlier CHF threshold
    expect(inferMinSpend('Schweiz: ab 50 CHF. Deutschland: ab 150 EUR')).toBe(150);

    // 3. Qualifying target phrase with spaceless `ab50€` matches identically in TypeScript and CommonJS
    const targetAb50Promo = makePromo({
      promotionId: 'p-target-ab50',
      advertiserId: '19810',
      code: 'KAFFEE10',
      title: '10% Rabatt auf Kaffeemaschine ab50€',
      discountType: 'percentage',
      discountValue: 10,
    });
    const visibleCoffeeDeal = { ...eur100CoffeeDeal, hidden: false };
    expect(isPromotionApplicableToDeal(visibleCoffeeDeal, targetAb50Promo)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(visibleCoffeeDeal, targetAb50Promo)).toBe(true);

    // 4. Two-phase tombstone persistence prevents permanent revocation loss when batch 2 fails mid-sync
    const legacyRevokedDb = [
      {
        promotion_id: '1',
        advertiser_id: '19810',
        advertiser_name: 'SharkNinja DE',
        code: 'OLD',
        title: 'Legacy revoked row',
        status: 'revoked',
        source: 'awin_api',
      },
    ];
    const incoming200 = Array.from({ length: 200 }, (_, i) => ({
      promotion_id: String(i + 1),
      advertiser_id: '19810',
      advertiser_name: 'SharkNinja DE',
      code: i === 0 ? 'NEW' : `CODE${i + 1}`,
      title: '10% Rabatt',
      description: null,
      discount_type: 'percentage',
      discount_value: 10,
      min_spend: null,
      currency: 'EUR',
      attributable: true,
      deeplink: null,
      terms: null,
      starts_at: null,
      ends_at: null,
      status: 'active',
      source: 'awin_api',
      synced_at: '2026-12-17T12:00:00Z',
    }));
    const mergedForPersist = mergeWithRevocations(incoming200, legacyRevokedDb, new Map(), '2026-12-17T12:00:00Z');
    const simulatedDb = new Map<string, Record<string, unknown>>(
      legacyRevokedDb.map((r) => [r.promotion_id, r]),
    );
    let batchCalls = 0;
    await expect(
      persistMergedPromotionsSafely(
        mergedForPersist,
        async (chunk: Array<Record<string, unknown>>) => {
          batchCalls++;
          if (batchCalls === 2) throw new Error('simulated network failure on batch 2');
          for (const r of chunk) simulatedDb.set(String(r.promotion_id), r);
        },
        200,
      ),
    ).rejects.toThrow('simulated network failure on batch 2');
    // Batch 1 already committed `revoked:19810:OLD`, so a later sync re-introducing `OLD` under a new ID stays revoked!
    expect(simulatedDb.has('revoked:19810:OLD')).toBe(true);
    const nextRunRevokedRows = [...simulatedDb.values()].filter((r) => r.status === 'revoked');
    const nextSyncMerged = mergeWithRevocations(
      [
        {
          ...incoming200[0],
          promotion_id: '999',
          code: 'OLD',
          status: 'active',
        },
      ],
      nextRunRevokedRows,
      new Map(),
      '2026-12-17T13:00:00Z',
    );
    expect(nextSyncMerged.find((r: { promotion_id: string }) => r.promotion_id === '999')?.status).toBe('revoked');

    // 5. Tombstone dedupe + neutral non-English copy + coded newsletter/multi-buy voucher hub exclusion
    const tombstoneRow = mergedForPersist.find((r: { promotion_id: string }) => r.promotion_id === 'revoked:19810:OLD');
    expect(tombstoneRow?.title).toBe('OLD');
    expect(tombstoneRow?.description).toBeNull();

    const hubPartition = partitionMerchantVoucherPromotions(
      [
        makePromo({
          promotionId: '11',
          advertiserId: '19810',
          code: 'XMAS12',
          title: '12% Weihnachtsrabatt',
          status: 'revoked',
          source: 'awin_api',
        }),
        makePromo({
          promotionId: 'revoked:19810:XMAS12',
          advertiserId: '19810',
          code: 'XMAS12',
          title: 'Code XMAS12 cancelled',
          status: 'revoked',
          source: 'revocation_tombstone',
        }),
        makePromo({
          promotionId: 'news-coded',
          advertiserId: '19810',
          code: 'NEWS10',
          title: '10% off when you sign up for the newsletter',
          discountType: 'percentage',
          discountValue: 10,
          status: 'active',
        }),
        makePromo({
          promotionId: 'news-de-coded',
          advertiserId: '19810',
          code: 'NEWSDE10',
          title: '10% Rabatt wenn Sie sich zum Newsletter anmelden',
          discountType: 'percentage',
          discountValue: 10,
          status: 'active',
        }),
        makePromo({
          promotionId: 'multibuy-coded',
          advertiserId: '19810',
          code: 'BUY2SAVE',
          title: 'Buy 2 get 10% off',
          discountType: 'percentage',
          discountValue: 10,
          status: 'active',
        }),
        makePromo({
          promotionId: 'three-for-two-coded',
          advertiserId: '19810',
          code: 'BUNDLE32',
          title: '3 für 2 Aktion auf Zubehör',
          discountType: 'percentage',
          discountValue: 33,
          status: 'active',
        }),
      ],
      Date.parse('2026-12-17T12:00:00Z'),
    );
    expect(hubPartition.revoked).toHaveLength(1);
    expect(hubPartition.revoked[0].title).toBe('12% Weihnachtsrabatt');
    expect(hubPartition.active).toHaveLength(0);

    // 6. Sticky pagination invalidity: page 1 `total: true` followed by page 2 `total: 201` never authorizes retirement
    const origFetch = globalThis.fetch;
    let pageCalls = 0;
    globalThis.fetch = (async () => {
      pageCalls++;
      if (pageCalls === 1) {
        return new Response(
          JSON.stringify({
            data: Array.from({ length: 200 }, (_, i) => ({
              id: `pg1-${i + 1}`,
              advertiser: { id: 19810, name: 'SharkNinja DE' },
              title: '10% Rabatt',
            })),
            pagination: { total: true },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: 'pg2-201', advertiser: { id: 19810, name: 'SharkNinja DE' }, title: '10% Rabatt' }],
          pagination: { total: 201 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const fetched = await fetchAwinPromotions('2951525', 'fake-tok', ['DE', 'AT', 'CH']);
      expect(fetched).toHaveLength(201);
      expect(fetched._complete).toBe(false);
      const snap = preparePromotionsSyncSnapshot(fetched, new Set(['19810']), '2026-12-17T12:00:00Z');
      expect(snap.snapshotComplete).toBe(false);
      const retireDecision = selectPromotionsToRetire({
        existingActive: [
          { promotion_id: 'pg1-1', advertiser_id: '19810' },
          { promotion_id: 'pg1-2', advertiser_id: '19810' },
          { promotion_id: 'missing-3', advertiser_id: '19810' },
        ],
        merged: snap.normalized,
        raw: snap.scopedRaw,
        dachIds: new Set(['19810']),
        snapshotComplete: snap.snapshotComplete,
      });
      expect(retireDecision.staleIds).toEqual([]);
      expect(retireDecision.skippedReason).toBe('incomplete_snapshot');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('disambiguates solar Plus/wattage/aggregate capacities, coffee models vs compatible capsules, KPI currencies, WhatsApp v2 migration, checkpoint recovery, transport 304/999, and WebMCP expiry', async () => {
    // 1. Solar storage Wh & EUR/kWh accuracy
    expect(parseEnergyWh('Balkonspeicher 2 kWh 2 Stück 400W Solarmodule')).toBe(2000);
    expect(parseEnergyWh('400W Solarmodule (2 Stück) + Balkonspeicher 2 kWh')).toBe(2000);
    expect(parseEnergyWh('LiFePO4 2 x 12V 100Ah, Gesamtkapazität 2560 Wh')).toBe(2560);
    expect(parseEnergyWh('Jackery Explorer 1000 Plus 1264Wh 2er Set')).toBe(2528);
    expect(parseEnergyWh('Anker SOLIX F2000 Plus 2048Wh 2 Stück')).toBe(4096);

    const solarRows = buildSolarIndexRows([
      makeDeal({
        productId: 'awin:DE:adv1:panel-bundle',
        productName: 'Balkonspeicher 2 kWh 2 Stück 400W Solarmodule',
        salePrice: 600,
      }),
      makeDeal({
        productId: 'awin:DE:adv1:agg-2560',
        productName: 'LiFePO4 2 x 12V 100Ah, Gesamtkapazität 2560 Wh',
        salePrice: 600,
      }),
    ]);
    const byPid = new Map(solarRows.map((r) => [r.deal.productId, r]));
    expect(byPid.get('awin:DE:adv1:panel-bundle')?.eurPerKwh).toBe(300);
    expect(byPid.get('awin:DE:adv1:agg-2560')?.eurPerKwh).toBe(234.38);

    // 2. Coffee model-only hardware vs compatibility-phrased consumables
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Philips Senseo Select CSA230/50',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Philips Senseo Select Kaffeepadmaschine',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Senseo Select Kaffeepads 240 Tassen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('food-grocery');
    for (const consumableWithCompat of [
      'Nespresso Kapseln für die Vertuo Maschine',
      'Kaffeekapseln kompatibel mit Nespresso Maschinen',
      'Bio Kaffee Bohnen 1kg für Vollautomaten',
      'Espresso Pads für Senseo-Maschinen',
      'Kapseln für Nespresso Maschinen 100 Stück',
    ]) {
      expect(
        classifyCategory({
          categoryName: 'Coffee',
          productName: consumableWithCompat,
          advertiserName: 'Generic Merchant',
        }).slug,
        consumableWithCompat,
      ).toBe('food-grocery');
    }
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'DeLonghi Magnifica S Kaffeevollautomat + 1kg Kaffeebohnen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');

    // 3. Conflicting `kpi.currencyCode: GBP` on a German EUR invitation fails metadataConflict & economicOk
    const kpiConflictEval = evaluateInvitation(
      { id: 91234, name: 'Hybrid Store DE', country: 'DE', currency: 'EUR', displayUrl: 'https://example.de' },
      {
        programmeInfo: { primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR', termsAndConditions: 'Standard terms' },
        kpi: { currencyCode: 'GBP', averageOrderValue: 300, approvalPercentage: 80 },
        commissionRange: [{ type: 'percentage', min: 2, max: 10, currency: 'EUR' }],
      },
    );
    expect(kpiConflictEval.metadataConflict).toBe(true);
    expect(kpiConflictEval.economicOk).toBe(false);

    // 4. Legacy token-based `whatsapp:h_...` checkpoint migrates to `whatsapp:v2_...` without resending,
    // disabled-channel cycle sanitizes plaintext keys, and transient checkpoint failures self-recover
    const nodeCrypto = req('node:crypto');
    const oldToken = 'old-meta-token';
    const recipient = '4915123456789';
    const legacyTokenDigest = nodeCrypto.createHmac('sha256', oldToken).update(recipient).digest('hex').slice(0, 16);
    const legacyCheckpointKey = `whatsapp:h_${legacyTokenDigest}`;
    const alertCandidate = [
      {
        product_id: 'awin:DE:adv19810:migrated-1',
        slug: 'migrated-deal-1',
        product_name: 'Shark Vacuum Pro',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 229,
        original_price: 329,
        discount_percent: 30,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-17T10:00:00Z',
        last_verify_outcome: 'ok-live',
      },
    ];
    let waSends = 0;
    const migratedSnapshots: Array<{ byChannel?: Record<string, string[]> }> = [];
    const migratedRun = await runBroadcastCycle({
      deals: alertCandidate,
      promos: [],
      prevMeta: {
        ids: ['awin:DE:adv19810:migrated-1'],
        byChannel: { 'awin:DE:adv19810:migrated-1': [legacyCheckpointKey] },
      },
      channels: {
        tgToken: '',
        tgChat: '',
        discordUrl: '',
        waToken: oldToken,
        waPhoneId: 'pid-1',
        waRecipients: [recipient],
        broadcastKeySalt: 'dedicated-salt-v2',
        distributionWebhookUrl: '',
      },
      now: new Date('2026-12-17T12:00:00Z'),
      fetchImpl: async () => {
        waSends++;
        return new Response('ok', { status: 200 });
      },
      persistProgressFn: async (meta: { byChannel?: Record<string, string[]> }) => {
        migratedSnapshots.push(meta);
      },
    });
    expect(waSends).toBe(0);
    expect(migratedRun.chosenCount).toBe(0);
    expect(migratedSnapshots).toHaveLength(1);
    expect(migratedSnapshots[0]?.byChannel?.['awin:DE:adv19810:migrated-1']?.[0]).toMatch(/^whatsapp:v2_[0-9a-f]{16}$/);

    // Subsequent token rotation still performs zero resends
    const postRotateRun = await runBroadcastCycle({
      deals: alertCandidate,
      promos: [],
      prevMeta: migratedRun.meta,
      channels: {
        tgToken: '',
        tgChat: '',
        discordUrl: '',
        waToken: 'brand-new-rotated-meta-token',
        waPhoneId: 'pid-1',
        waRecipients: [recipient],
        broadcastKeySalt: 'dedicated-salt-v2',
        distributionWebhookUrl: '',
      },
      now: new Date('2026-12-17T12:05:00Z'),
      fetchImpl: async () => {
        waSends++;
        return new Response('ok', { status: 200 });
      },
    });
    expect(waSends).toBe(0);
    expect(postRotateRun.chosenCount).toBe(0);

    // Disabled-channel cycle still sanitizes and persists plaintext WhatsApp phone numbers
    const disabledPersisted: unknown[] = [];
    await runBroadcastCycle({
      deals: [],
      promos: [],
      prevMeta: { ids: ['p-raw'], byChannel: { 'p-raw': ['whatsapp:491709876543'] } },
      channels: {
        tgToken: '',
        tgChat: '',
        discordUrl: '',
        waToken: '',
        waPhoneId: '',
        waRecipients: [],
        broadcastKeySalt: 'dedicated-salt-v2',
        distributionWebhookUrl: '',
      },
      persistProgressFn: async (meta: unknown) => {
        disabledPersisted.push(meta);
      },
    });
    expect(disabledPersisted).toHaveLength(1);
    expect(JSON.stringify(disabledPersisted[0])).not.toContain('491709876543');

    // Transient first checkpoint rejection recovers and persists cumulative multi-channel delivery state
    let persistAttempts = 0;
    const recoveredSnapshots: Array<{ byChannel?: Record<string, string[]>; ids?: string[] }> = [];
    const recoveredCycle = await runBroadcastCycle({
      deals: alertCandidate,
      promos: [],
      prevMeta: { ids: [], byChannel: {} },
      channels: {
        tgToken: 'tg-tok',
        tgChat: '111',
        discordUrl: 'https://discord.example/ok',
        waToken: '',
        waPhoneId: '',
        waRecipients: [],
        distributionWebhookUrl: '',
      },
      now: new Date('2026-12-17T12:10:00Z'),
      fetchImpl: async () => new Response('ok', { status: 200 }),
      persistProgressFn: async (meta: { byChannel?: Record<string, string[]>; ids?: string[] }) => {
        persistAttempts++;
        if (persistAttempts === 1) {
          throw new Error('transient postgrest 503');
        }
        recoveredSnapshots.push(meta);
      },
    });
    expect(recoveredCycle.broadcasted).toBe(1);
    expect(persistAttempts).toBeGreaterThanOrEqual(2);
    const finalSnap = recoveredSnapshots[recoveredSnapshots.length - 1];
    expect(finalSnap?.ids).toContain('awin:DE:adv19810:migrated-1');
    expect(finalSnap?.byChannel?.['awin:DE:adv19810:migrated-1']?.sort()).toEqual(['discord', 'telegram']);

    // 5. Fallback `safeFetch` accepts bodyless 304 with large representation Content-Length,
    // and `requestWithPinnedAddress` rejects non-standard status 999 cleanly without RangeError
    const fallback304 = await safeFetch('https://shop.example/item', {
      maxBytes: 100,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () => new Response(null, { status: 304, headers: { 'Content-Length': '101' } }),
    });
    expect(fallback304.error).toBeNull();
    expect(fallback304.res?.status).toBe(304);

    const reqSpy = vi.spyOn(http, 'request').mockImplementation(((_opts: unknown, cb?: unknown) => {
      const fakeIncoming = Object.assign(new (req('node:events').EventEmitter)(), {
        statusCode: 999,
        headers: {},
        resume: () => {},
        destroy: () => {},
      });
      queueMicrotask(() => {
        if (typeof cb === 'function') (cb as (inc: unknown) => void)(fakeIncoming);
      });
      return {
        on: () => {},
        end: () => {},
        destroy: () => {},
      } as unknown as http.ClientRequest;
    }) as typeof http.request);
    try {
      const status999Res = await requestWithPinnedAddress(
        'http://shop.example/protected',
        { address: '93.184.216.34', family: 4 },
        { discardBody: true, timeoutMs: 500 },
      );
      expect(status999Res.res).toBeNull();
      expect(status999Res.error).toBe('http-999');
    } finally {
      reqSpy.mockRestore();
    }

    // 6. WebMCP `get_current_offer` re-evaluates `voucherEndsAt` dynamically and falls back to regular price & link
    const webMcpProps = {
      productId: 'awin:DE:adv19810:pdp-1',
      slug: 'shark-detect-pro',
      productName: 'Shark Detect Pro',
      shopName: 'SharkNinja DE',
      salePrice: 100,
      originalPrice: 149,
      effectivePrice: 90,
      currency: 'EUR',
      referenceBasis: 'uvp',
      observedDays: 30,
      isVerifiedHistoricalLow: true,
      checkedAt: '2026-12-17T10:00:00Z',
      verifiedAt: '2026-12-17T10:00:00Z',
      availability: 'in_stock' as const,
      voucherCode: 'SAVE10',
      voucherEndsAt: '2026-12-17T12:16:40Z',
      goUrl: 'https://dealradar.me/go/shark-detect-pro?c=web&v=SAVE10',
      regularGoUrl: 'https://dealradar.me/go/shark-detect-pro?c=web',
    };
    const beforeExpiry = computeWebMcpOfferPayload(webMcpProps, Date.parse('2026-12-17T12:10:00Z'));
    expect(beforeExpiry.effective_price).toBe(90);
    expect(beforeExpiry.voucher_code).toBe('SAVE10');
    expect(beforeExpiry.go_url).toBe('https://dealradar.me/go/shark-detect-pro?c=web&v=SAVE10');

    const afterExpiry = computeWebMcpOfferPayload(webMcpProps, Date.parse('2026-12-17T12:16:41Z'));
    expect(afterExpiry.effective_price).toBe(100);
    expect(afterExpiry.voucher_code).toBeNull();
    expect(afterExpiry.go_url).toBe('https://dealradar.me/go/shark-detect-pro?c=web');
  });

  it('enforces foreign-restricted EUR rejection, unified min-spend vs exclusion clause tokenization, >2KB commercial terms retention, attached-ISO SKU masking, and sub-€80 revoked-voucher rehiding', async () => {
    const coffee100 = makeDeal({
      productId: 'awin:DE:adv19810:cm-100',
      productName: 'Philips Senseo Kaffeemaschine',
      salePrice: 100,
      originalPrice: 100,
      discountPercent: 0,
      currency: 'EUR',
      hidden: false,
    });
    const coffee200 = makeDeal({
      ...coffee100,
      productId: 'awin:DE:adv19810:cm-200',
      salePrice: 200,
      originalPrice: 200,
    });
    const coffee260 = makeDeal({
      ...coffee100,
      productId: 'awin:DE:adv19810:cm-260',
      salePrice: 260,
      originalPrice: 260,
    });

    // 1. Euro-denominated discount text paired with a Swiss-only minimum spend ("Nur für die Schweiz ab150CHF")
    // is rejected across ingestion, voucher hub, TypeScript/CommonJS matchers, and effective-price resolution,
    // while legitimate parallel German + Swiss thresholds remain eligible at/above the EUR minimum.
    const chfLockedNorm = normalizePromotion({
      id: 'swiss-eur-mix',
      advertiserId: '19810',
      currency: 'EUR',
      voucherCode: 'CH10',
      title: '10 € Rabatt',
      terms: 'Nur für die Schweiz ab150CHF',
    });
    expect(chfLockedNorm?.code).toBe('CH10');
    expect(chfLockedNorm?.currency).toBe('CHF');
    expect(chfLockedNorm?.min_spend).toBe(150);
    expect(chfLockedNorm?.discount_value).toBeNull();

    const persistedChfLockedPromo = makePromo({
      promotionId: 'swiss-eur-mix-db',
      advertiserId: '19810',
      code: 'CH10',
      title: '10 € Rabatt',
      terms: 'Nur für die Schweiz ab150CHF',
      discountType: 'fixed',
      discountValue: 10,
      minSpend: 150,
      currency: 'EUR',
      status: 'active',
    });
    expect(
      partitionMerchantVoucherPromotions([persistedChfLockedPromo], Date.parse('2026-12-18T12:00:00Z')).active,
    ).toHaveLength(0);
    expect(isPromotionApplicableToDeal(coffee200, persistedChfLockedPromo)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee200, persistedChfLockedPromo)).toBe(false);
    expect(
      resolveVerifiedOffer({
        deal: coffee200,
        promotions: [persistedChfLockedPromo],
        baseUrl: 'https://dealradar.me',
      }).effectivePrice,
    ).toBe(200);

    const parallelDachPromo = makePromo({
      promotionId: 'parallel-dach',
      advertiserId: '19810',
      code: 'DACH10',
      title: '10% Rabatt',
      terms: 'Schweiz: ab 50 CHF. Deutschland: ab 150 EUR',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
      status: 'active',
    });
    expect(
      resolveVerifiedOffer({ deal: coffee100, promotions: [parallelDachPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [parallelDachPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);

    // 2. Unified clause segmentation keeps minimum-spend extraction and exclusion matching consistent end-to-end
    const giftcardExclThenMin = makePromo({
      promotionId: 'excl-then-min',
      advertiserId: '19810',
      code: 'COFFEE10',
      title: '10% Rabatt',
      terms: 'Ausgenommen Geschenkkarten, ab150€',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    expect(isPromotionApplicableToDeal(coffee100, giftcardExclThenMin)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee100, giftcardExclThenMin)).toBe(false);
    expect(isPromotionApplicableToDeal(coffee200, giftcardExclThenMin)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee200, giftcardExclThenMin)).toBe(true);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [giftcardExclThenMin], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);

    const minThenUpperCapExcl = makePromo({
      promotionId: 'min-then-cap-excl',
      advertiserId: '19810',
      code: 'WINDOW10',
      title: '10% Rabatt',
      terms: 'ab150€, Produkte ab250€ sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    expect(inferMinSpend('ab150€, Produkte ab250€ sind ausgeschlossen')).toBe(150);
    expect(
      resolveVerifiedOffer({ deal: coffee100, promotions: [minThenUpperCapExcl], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [minThenUpperCapExcl], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);
    expect(
      resolveVerifiedOffer({ deal: coffee260, promotions: [minThenUpperCapExcl], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(260);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee100, minThenUpperCapExcl)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee200, minThenUpperCapExcl)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee260, minThenUpperCapExcl)).toBe(false);

    const minSpendClauseCases: Array<[string, number]> = [
      ['ab 50€ Mindestbestellwert, Sale-Artikel sind ausgeschlossen', 50],
      ['Gültig ab 100€ Warenkorbwert (ohne Versandkosten) - Bücher sind ausgenommen', 100],
      ['ab 40€ Bestellwert - Sale-Artikel sind ausgeschlossen', 40],
      ['Mindestbestellwert 50.', 50],
      ['MBW 50, nur online', 50],
      ['ab 149,95€, Produkte ab 250,00€ sind ausgeschlossen', 149.95],
      ['Mindestbestellwert 1,000€', 1000],
    ];
    for (const [termsText, expectedMin] of minSpendClauseCases) {
      expect(inferMinSpend(termsText), termsText).toBe(expectedMin);
      expect(extractInlineMinSpend({ title: '10% Rabatt', description: null, terms: termsText }), termsText).toBe(
        expectedMin,
      );
      expect(
        cjsPromoMatch.extractInlineMinSpend({ title: '10% Rabatt', description: null, terms: termsText }),
        termsText,
      ).toBe(expectedMin);
    }

    // 3. Long terms (>2,020 chars) preserve newsletter gates, multi-buy restrictions, and maximum savings caps
    const longPad = 'Allgemeine Aktionshinweise für Online-Bestellungen im Aktionszeitraum. '.repeat(32);
    expect(longPad.length).toBeGreaterThan(2020);

    const normLongNewsletter = normalizePromotion({
      id: 'long-nl',
      advertiserId: '19810',
      voucherCode: 'LONGNL10',
      title: '10% Rabatt',
      terms: `${longPad} Gültig nur wenn Sie sich zum Newsletter anmelden.`,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const normLongMultiBuy = normalizePromotion({
      id: 'long-3for2',
      advertiserId: '19810',
      voucherCode: 'LONG32',
      title: '10% Rabatt',
      terms: `${longPad} Gilt ausschließlich im Rahmen der 3 für 2 Aktion.`,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const normLongCap = normalizePromotion({
      id: 'long-cap5',
      advertiserId: '19810',
      voucherCode: 'LONGCAP5',
      title: '10% Rabatt',
      terms: `${longPad} Es gilt maximal 5€ Rabatt pro Bestellung.`,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });

    const toRuntimePromo = (n: Record<string, unknown>) =>
      makePromo({
        promotionId: String(n.promotion_id),
        advertiserId: String(n.advertiser_id),
        code: n.code as string,
        title: String(n.title),
        description: (n.description as string) ?? null,
        terms: (n.terms as string) ?? null,
        discountType: (n.discount_type as string) ?? null,
        discountValue: (n.discount_value as number) ?? null,
        minSpend: (n.min_spend as number) ?? null,
        currency: String(n.currency),
        status: 'active',
      });

    const rtNewsletter = toRuntimePromo(normLongNewsletter!);
    const rtMultiBuy = toRuntimePromo(normLongMultiBuy!);
    const rtCap5 = toRuntimePromo(normLongCap!);
    expect(rtNewsletter.code).toBe('LONGNL10');
    expect(rtMultiBuy.code).toBe('LONG32');
    expect(rtCap5.code).toBe('LONGCAP5');

    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [rtNewsletter], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(200);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [rtMultiBuy], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(200);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [rtCap5], baseUrl: 'https://dealradar.me' }).effectivePrice,
    ).toBe(195);
    expect(cjsPromoMatch.computeVoucherSavings(200, normLongCap, 'EUR')).toBe(5);
    expect(
      partitionMerchantVoucherPromotions([rtNewsletter, rtMultiBuy], Date.parse('2026-12-18T12:00:00Z')).active,
    ).toHaveLength(0);
    expect(
      cjsPromoMatch.evaluateAllowlistLifecycle(
        [
          {
            product_id: 'awin:DE:adv19810:hidden-200',
            product_name: 'Philips Senseo Kaffeemaschine',
            description: 'Kaffeemaschine',
            sale_price: 200,
            discount_percent: 0,
            currency: 'EUR',
            hidden: true,
            merchant_id: '19810',
            last_updated: '2026-12-18T10:00:00Z',
            last_verify_outcome: 'no-discount',
            last_verified: '2026-12-18T10:00:00Z',
          },
        ],
        [normLongNewsletter, normLongMultiBuy],
        { allowlistIds: new Set(['19810']), now: new Date('2026-12-18T12:00:00Z') },
      ).unlockIds,
    ).toEqual([]);

    // 4. Attached ISO currency minimum ("ab150EUR") is never mistaken for a hardware SKU token
    const attachedEurIsoPromo = makePromo({
      promotionId: 'iso-ab150eur',
      advertiserId: '19810',
      code: 'KAFFEE10',
      title: '10% Rabatt auf Kaffeemaschine ab150EUR',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    expect(cjsPromoMatch.extractExplicitSkuTokens(attachedEurIsoPromo.title, 'KAFFEE10')).toEqual([]);
    expect(isPromotionApplicableToDeal(coffee200, attachedEurIsoPromo)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(coffee200, attachedEurIsoPromo)).toBe(true);
    expect(
      resolveVerifiedOffer({ deal: coffee200, promotions: [attachedEurIsoPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);

    // 5. Legacy tombstone copy is sanitized in resolveVerifiedOffer, and visible 0%-discount allowlist rows
    // that drop below €80 are still re-hidden when their voucher is revoked
    const legacyTombstoneResolved = resolveVerifiedOffer({
      deal: coffee200,
      promotions: [
        makePromo({
          promotionId: 'revoked:19810:TEST10',
          advertiserId: '19810',
          code: 'TEST10',
          title: 'Code TEST10 cancelled',
          description: 'Cancelled upstream',
          status: 'revoked',
          source: 'revocation_tombstone',
        }),
      ],
      baseUrl: 'https://dealradar.me',
    });
    expect(legacyTombstoneResolved.revokedPromotions).toHaveLength(1);
    expect(legacyTombstoneResolved.revokedPromotions[0].title).toBe('TEST10');
    expect(legacyTombstoneResolved.revokedPromotions[0].description).toBeNull();

    const sub80VisibleLifecycle = cjsPromoMatch.evaluateAllowlistLifecycle(
      [
        {
          product_id: 'awin:DE:adv19810:dropped-70',
          product_name: 'Shark Handstaubsauger',
          description: 'Kompakter Sauger',
          sale_price: 70,
          original_price: 70,
          discount_percent: 0,
          currency: 'EUR',
          hidden: false,
          merchant_id: '19810',
          last_updated: '2026-12-18T10:00:00Z',
          last_verify_outcome: 'no-discount',
          last_verified: '2026-12-18T10:00:00Z',
        },
        {
          product_id: 'awin:DE:adv19810:hidden-70',
          product_name: 'Shark Zubehör',
          description: 'Zubehörset',
          sale_price: 70,
          original_price: 70,
          discount_percent: 0,
          currency: 'EUR',
          hidden: true,
          merchant_id: '19810',
          last_updated: '2026-12-18T10:00:00Z',
          last_verify_outcome: 'no-discount',
          last_verified: '2026-12-18T10:00:00Z',
        },
      ],
      [
        {
          promotion_id: 'revoked-1',
          advertiser_id: '19810',
          code: 'SHARK10',
          title: '10% auf alles',
          discount_type: 'percentage',
          discount_value: 10,
          currency: 'EUR',
          status: 'revoked',
        },
      ],
      { allowlistIds: new Set(['19810']), now: new Date('2026-12-18T12:00:00Z') },
    );
    expect(sub80VisibleLifecycle.checked).toBe(1);
    expect(sub80VisibleLifecycle.unlockIds).toEqual([]);
    expect(sub80VisibleLifecycle.rehideIds).toEqual(['awin:DE:adv19810:dropped-70']);
  });

  it('verifies Shopify merchant_sku identity and .json unavailable fallback, retrieves page 3+ under invalid pagination totals, and guards solar/coffee/KPI/broadcast edge cases', async () => {
    // 1. Shopify variant verification: exact merchant_sku wins over price proximity, contradictory SKUs fail closed,
    // and `.json` fallback preserves explicit `available: false`
    const skuMismatchDeal = {
      product_id: 'awin:DE:adv1:shopify-sku',
      merchant_sku: 'AAA',
      sale_price: 200,
      country: 'DE',
      merchant_url: 'https://shop.example.de/products/coffee-maker',
    };
    const stateCaseA = await liveState(skuMismatchDeal, async (url: string) => {
      if (url.includes('.js')) {
        return {
          status: 200,
          url,
          json: {
            available: true,
            variants: [
              { id: 101, sku: 'BBB', price: 20000, available: true },
              { id: 102, sku: 'AAA', price: 20900, available: false },
            ],
          },
        };
      }
      return { status: 404, url, json: null };
    });
    expect(stateCaseA.ok).toBe(true);
    expect(stateCaseA.available).toBe(false);
    expect(stateCaseA.price).toBe(209);
    expect(decide(skuMismatchDeal, stateCaseA)).toEqual({ hide: true, reason: 'out-of-stock' });

    const contradictorySkuState = await liveState(skuMismatchDeal, async (url: string) => ({
      status: 200,
      url,
      json: {
        available: true,
        variants: [
          { id: 101, sku: 'BBB', price: 20000, available: true },
          { id: 103, sku: 'CCC', price: 20000, available: true },
        ],
      },
    }));
    expect(contradictorySkuState).toEqual({ error: 'no-variant' });

    const jsonFallbackUnavailable = await liveState(
      {
        ...skuMismatchDeal,
        merchant_url: 'https://shop.example.de/products/coffee-maker?variant=102',
      },
      async (url: string) => {
        if (url.includes('.js?')) return { status: 503, url, json: null };
        return {
          status: 200,
          url,
          json: {
            product: {
              variants: [
                {
                  id: 102,
                  sku: 'AAA',
                  price: '200.00',
                  compare_at_price: '250.00',
                  available: false,
                },
              ],
            },
          },
        };
      },
    );
    expect(jsonFallbackUnavailable.ok).toBe(true);
    expect(jsonFallbackUnavailable.available).toBe(false);
    const wantB = decide(skuMismatchDeal, jsonFallbackUnavailable);
    expect(wantB).toEqual({ hide: true, reason: 'out-of-stock' });
    const actionB = decideVerifyAction({ hidden: false }, wantB);
    expect(actionB.type).toBe('patch');
    expect(actionB.fields.hidden).toBe(true);
    expect(actionB.outcome).toBe('out-of-stock');

    // 2. Sticky pagination invalidity continues fetching page 3 (401 rows total) while keeping `_complete === false`
    const origFetch = globalThis.fetch;
    try {
      for (const badFirstTotal of [true, undefined, 400.5]) {
        let calls = 0;
        globalThis.fetch = (async () => {
          calls++;
          if (calls === 1) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `p1-${i + 1}`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: badFirstTotal === undefined ? {} : { total: badFirstTotal },
              }),
              { status: 200 },
            );
          }
          if (calls === 2) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `p2-${i + 1}`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: { total: 401 },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              data: [{ id: 'p3-401', advertiser: { id: 19810, name: 'SharkNinja DE' }, title: '10% Rabatt' }],
              pagination: { total: 401 },
            }),
            { status: 200 },
          );
        }) as typeof fetch;

        const rows = await fetchAwinPromotions('2951525', 'tok', ['DE', 'AT', 'CH']);
        expect(calls).toBe(3);
        expect(rows).toHaveLength(401);
        expect(rows._complete).toBe(false);
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. Solar storage capacity parser ignores accessory quantities with `mit`, `je`, hyphenated wattage, and unlisted bags/cables/models
    const solarCases: Array<[string, number]> = [
      ['Balkonspeicher 2 kWh mit 2 Stück je 400W Solarmodule', 2000],
      ['Balkonspeicher 2 kWh mit 2 Stück 400-Watt-Solarmodulen', 2000],
      ['EcoFlow Delta 2 1024Wh mit 2 Stück Tragetasche', 1024],
      ['Powerstation 1024Wh mit 2 Stück Ladekabeln', 1024],
      ['Bluetti AC200 2048Wh mit 2 Stück PV200 Solarpanels', 2048],
      ['Jackery Explorer 1000 Plus 1264Wh mit 2 Stück SolarSaga 200W', 1264],
      ['Jackery Explorer 1000 Plus 1264Wh 2er Set', 2528],
    ];
    for (const [title, expectedWh] of solarCases) {
      expect(parseEnergyWh(title), title).toBe(expectedWh);
    }

    // 4. Coffee hardware with `für Kaffeepads`/`für Kaffeekapseln` vs multi-brand `/` & `,` compatibility lists, plus Pets precedence
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Philips Senseo Select CSA230/50 für Kaffeepads',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Nespresso Vertuo Pop für Kaffeekapseln',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Nespresso Essenza Mini inkl. 14 Kapseln',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Kaffeekapseln kompatibel mit Nespresso / Senseo Maschinen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('food-grocery');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Kaffeekapseln kompatibel mit Nespresso, Senseo & Dolce Gusto Maschinen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('food-grocery');
    expect(
      classifyCategory({
        categoryName: 'Kitchen',
        productName: 'Lyra Pet Kaffeetasse Napf',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('pets');
    expect(
      classifyCategory({
        categoryName: 'Furniture',
        productName: 'PawHut Hundesofa mit Kaffeetasse Halter',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('pets');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Hundefutter Nespresso Style Kapseln',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('pets');

    // 5. Nested currency alias conflicts (`currency: 'EUR'` + `currencyCode: 'GBP'`) fail invitation & invalidate stored EPC
    const nestedEpcConflict = evaluateInvitation(
      { id: 91235, name: 'Alias Conflict DE', country: 'DE', currency: 'EUR', displayUrl: 'https://example.de' },
      {
        programmeInfo: { primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR', termsAndConditions: 'Standard' },
        kpi: {
          epc: { currency: 'EUR', currencyCode: 'GBP', amount: 1.2 },
          averageOrderValue: 250,
          approvalPercentage: 85,
        },
        commissionRange: [{ type: 'percentage', min: 3, max: 8, currency: 'EUR' }],
      },
    );
    expect(nestedEpcConflict.metadataConflict).toBe(true);
    expect(nestedEpcConflict.economicOk).toBe(false);

    expect(
      resolveProgrammeEpcAssessment(
        {
          programmeInfo: { currencyCode: 'EUR' },
          kpi: { epc: { currencyCode: 'GBP', amount: 1.2 } },
        },
        { currency: 'EUR' },
      ),
    ).toEqual({ epcEur: null, invalidateStoredEpc: true });
    expect(resolveProgrammeEpcAssessment({ kpi: {} }, {})).toEqual({
      epcEur: null,
      invalidateStoredEpc: false,
    });

    // 6. Broadcast entrypoint sanitizes storage when channels are disabled, migrates service-role v2 keys on salt introduction,
    // aborts timed-out checkpoint requests, and enforces monotonic checkpoint revisions
    const mainOpsWrites: Array<Record<string, unknown>> = [];
    await runPublishDealAlertsMain({
      skipEnvLoad: true,
      env: {
        SUPABASE_URL: 'https://supa.example.co',
        SUPABASE_SERVICE_ROLE_KEY: 'srk-secret-1',
        BROADCAST_KEY_SALT: 'dedicated-salt-1',
      },
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes('/rest/v1/ops_metrics') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify([
              {
                meta: {
                  revision: 1,
                  ids: ['awin:DE:adv19810:raw-wa'],
                  byChannel: { 'awin:DE:adv19810:raw-wa': ['whatsapp:+491601234567'] },
                },
              },
            ]),
            { status: 200 },
          );
        }
        if (url.includes('/rest/v1/ops_metrics') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body));
          mainOpsWrites.push(parsed[0]);
          return new Response('', { status: 201 });
        }
        throw new Error(`unexpected fetch in disabled-channel main: ${url}`);
      },
    });
    expect(mainOpsWrites).toHaveLength(1);
    expect(JSON.stringify(mainOpsWrites[0])).not.toContain('491601234567');
    expect(JSON.stringify(mainOpsWrites[0])).toContain('whatsapp:v2_');

    // Service-role-derived v2 checkpoint migrates cleanly when BROADCAST_KEY_SALT is introduced on the next run
    const saltMigrationDeals = [
      {
        product_id: 'awin:DE:adv19810:salt-1',
        slug: 'salt-deal-1',
        product_name: 'Shark Stratos Pro',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 249,
        original_price: 349,
        discount_percent: 29,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-18T10:00:00Z',
        last_verify_outcome: 'ok-live',
      },
    ];
    let cycle1Deliveries = 0;
    const cycle1 = await runBroadcastCycle({
      deals: saltMigrationDeals,
      promos: [],
      prevMeta: null,
      channels: {
        waToken: 'wa-tok-1',
        waPhoneId: 'phone-1',
        waRecipients: ['4915199988877'],
        serviceRoleKey: 'srk-initial',
        broadcastKeySalt: '',
      },
      now: new Date('2026-12-18T12:00:00Z'),
      fetchImpl: async () => {
        cycle1Deliveries++;
        return new Response('ok', { status: 200 });
      },
    });
    expect(cycle1Deliveries).toBe(1);

    let cycle2Deliveries = 0;
    const cycle2 = await runBroadcastCycle({
      deals: saltMigrationDeals,
      promos: [],
      prevMeta: cycle1.meta,
      channels: {
        waToken: 'wa-tok-1',
        waPhoneId: 'phone-1',
        waRecipients: ['4915199988877'],
        serviceRoleKey: 'srk-initial',
        broadcastKeySalt: 'newly-introduced-dedicated-salt',
      },
      now: new Date('2026-12-18T12:05:00Z'),
      fetchImpl: async () => {
        cycle2Deliveries++;
        return new Response('ok', { status: 200 });
      },
    });
    expect(cycle2Deliveries).toBe(0);
    expect(cycle2.totalDelivered).toBe(0);

    // Timed-out first checkpoint receives aborted signal and monotonic revision guard blocks delayed stale writes
    const twoDeals = [
      saltMigrationDeals[0],
      {
        ...saltMigrationDeals[0],
        product_id: 'awin:DE:adv44051:salt-2',
        slug: 'xppen-artist-pro',
        product_name: 'XPPen Artist Pro 16',
        shop_name: 'XPPen DE',
        merchant_id: '44051',
      },
    ];
    let simulatedDbMeta = null as Record<string, unknown> | null;
    let firstWriteSignal: AbortSignal | undefined;
    let delayedFirstComplete: Promise<void> | null = null;
    let writeCall = 0;

    await runBroadcastCycle({
      deals: twoDeals,
      promos: [],
      prevMeta: null,
      channels: {
        tgToken: 'tg-tok',
        tgChat: '555',
        checkpointTimeoutMs: 25,
      },
      now: new Date('2026-12-18T12:10:00Z'),
      fetchImpl: async () => new Response('ok', { status: 200 }),
      persistProgressFn: async (snap: Record<string, unknown>, _count: number, signal?: AbortSignal) => {
        const myWrite = ++writeCall;
        if (myWrite === 1) {
          firstWriteSignal = signal;
          delayedFirstComplete = new Promise<void>((resolve) => {
            setTimeout(() => {
              simulatedDbMeta = applyMonotonicCheckpoint(simulatedDbMeta, snap);
              resolve();
            }, 70);
          });
          await delayedFirstComplete;
          return;
        }
        simulatedDbMeta = applyMonotonicCheckpoint(simulatedDbMeta, snap);
      },
    });
    if (delayedFirstComplete) await delayedFirstComplete;
    expect(firstWriteSignal?.aborted).toBe(true);
    const committedIds = (simulatedDbMeta as { ids?: string[] } | null)?.ids;
    expect(committedIds).toEqual([
      'awin:DE:adv19810:salt-1',
      'awin:DE:adv44051:salt-2',
    ]);

    let nextCycleDeliveries = 0;
    await runBroadcastCycle({
      deals: twoDeals,
      promos: [],
      prevMeta: simulatedDbMeta,
      channels: {
        tgToken: 'tg-tok',
        tgChat: '555',
      },
      now: new Date('2026-12-18T12:15:00Z'),
      fetchImpl: async () => {
        nextCycleDeliveries++;
        return new Response('ok', { status: 200 });
      },
    });
    expect(nextCycleDeliveries).toBe(0);
  });

  it('rejects non-DE market locks, currency-first thresholds as fake discounts, spaced-dash/decimal exclusion interference, and oversized >32KB terms', async () => {
    const item100 = makeDeal({
      productId: 'awin:DE:adv19810:item-100',
      productName: 'Philips Senseo Kaffeemaschine',
      salePrice: 100,
      originalPrice: 100,
      discountPercent: 0,
      currency: 'EUR',
      hidden: false,
    });
    const item200 = makeDeal({ ...item100, productId: 'awin:DE:adv19810:item-200', salePrice: 200, originalPrice: 200 });
    const item260 = makeDeal({ ...item100, productId: 'awin:DE:adv19810:item-260', salePrice: 260, originalPrice: 260 });

    // 1. Austrian "Nur gültig in Österreich ab 150 EUR", Swiss "ab CHF 150", and explicit minSpend: 50 vs "Deutschland: ab 150 EUR"
    const atLockedNorm = normalizePromotion({
      id: 'at-only-eur',
      advertiserId: '19810',
      currency: 'EUR',
      voucherCode: 'AT10',
      title: '10 € Rabatt',
      terms: 'Nur gültig in Österreich ab 150 EUR',
    });
    expect(atLockedNorm?.currency).toBe('NON_DE');
    expect(atLockedNorm?.discount_value).toBeNull();

    const persistedAtLocked = makePromo({
      promotionId: 'at-only-persisted',
      advertiserId: '19810',
      code: 'AT10',
      title: '10 € Rabatt',
      terms: 'Nur gültig in Österreich ab 150 EUR',
      discountType: 'fixed',
      discountValue: 10,
      minSpend: 150,
      currency: 'EUR',
    });
    expect(isShopperOfferPromotion(persistedAtLocked)).toBe(false);
    expect(isPromotionApplicableToDeal(item200, persistedAtLocked)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(item200, persistedAtLocked)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: item200, promotions: [persistedAtLocked], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(200);

    const chfPrefixPromo = makePromo({
      promotionId: 'chf-prefix-150',
      advertiserId: '19810',
      code: 'CHF10',
      title: '10 € Rabatt',
      terms: 'Nur gültig in der Schweiz ab CHF 150',
      discountType: 'fixed',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(isShopperOfferPromotion(chfPrefixPromo)).toBe(false);
    expect(isPromotionApplicableToDeal(item100, chfPrefixPromo)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(item100, chfPrefixPromo)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: item100, promotions: [chfPrefixPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);

    const conflictingStructuredMinDach = makePromo({
      promotionId: 'dach-struct-50',
      advertiserId: '19810',
      code: 'DACH50',
      title: '10% Rabatt',
      terms: 'Schweiz: ab 50 CHF. Deutschland: ab 150 EUR',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: 50,
      currency: 'EUR',
    });
    expect(isPromotionApplicableToDeal(item100, conflictingStructuredMinDach)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(item100, conflictingStructuredMinDach)).toBe(false);
    expect(
      resolveVerifiedOffer({
        deal: item100,
        promotions: [conflictingStructuredMinDach],
        baseUrl: 'https://dealradar.me',
      }).effectivePrice,
    ).toBe(100);
    expect(
      resolveVerifiedOffer({
        deal: item200,
        promotions: [conflictingStructuredMinDach],
        baseUrl: 'https://dealradar.me',
      }).effectivePrice,
    ).toBe(180);

    // 2. Currency-first minimum spend ("Gutschein: Mindestbestellwert €150", "ab EUR150") never fabricates fixed discounts
    const curFirstMbwNorm = normalizePromotion({
      id: 'mbw-cur-first',
      advertiserId: '19810',
      title: 'Gutschein: Mindestbestellwert €150',
      currency: 'EUR',
      voucherCode: 'TEST10',
    });
    expect(curFirstMbwNorm?.discount_type).toBeNull();
    expect(curFirstMbwNorm?.discount_value).toBeNull();
    expect(curFirstMbwNorm?.min_spend).toBe(150);
    const curFirstRuntime = makePromo({
      promotionId: 'mbw-cur-first',
      advertiserId: '19810',
      code: 'TEST10',
      title: 'Gutschein: Mindestbestellwert €150',
      discountType: curFirstMbwNorm?.discount_type ?? null,
      discountValue: curFirstMbwNorm?.discount_value ?? null,
      minSpend: curFirstMbwNorm?.min_spend ?? null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: item260, promotions: [curFirstRuntime], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(260);

    const abEur150Promo = makePromo({
      promotionId: 'ab-eur150',
      advertiserId: '19810',
      code: 'EUR150CODE',
      title: '10% Rabatt',
      terms: 'ab EUR150',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: item100, promotions: [abEur150Promo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(100);
    expect(
      resolveVerifiedOffer({ deal: item200, promotions: [abEur150Promo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);

    // 3. Bare minimum + spaced dash ("MBW 150 - Produkte ab 250€ sind ausgeschlossen") and decimal-dot exclusion ("ab250.00€")
    const bareDashExclPromo = makePromo({
      promotionId: 'bare-dash-excl',
      advertiserId: '19810',
      code: 'DASH10',
      title: '10% Rabatt',
      terms: 'MBW 150 - Produkte ab 250€ sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    const dotDecimalExclPromo = makePromo({
      promotionId: 'dot-dec-excl',
      advertiserId: '19810',
      code: 'DOT10',
      title: '10% Rabatt',
      terms: 'ab150€, Produkte ab250.00€ sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });
    for (const p of [bareDashExclPromo, dotDecimalExclPromo]) {
      expect(
        resolveVerifiedOffer({ deal: item100, promotions: [p], baseUrl: 'https://dealradar.me' }).effectivePrice,
        p.promotionId,
      ).toBe(100);
      expect(
        resolveVerifiedOffer({ deal: item200, promotions: [p], baseUrl: 'https://dealradar.me' }).effectivePrice,
        p.promotionId,
      ).toBe(180);
      expect(
        resolveVerifiedOffer({ deal: item260, promotions: [p], baseUrl: 'https://dealradar.me' }).effectivePrice,
        p.promotionId,
      ).toBe(260);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(item100, p)).toBe(false);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(item200, p)).toBe(true);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(item260, p)).toBe(false);
    }

    // 4. Oversized >32,000-character terms fail closed across TS resolver, CJS matcher, and voucher hub
    const oversizedMiddleNewsletterTerms = `${'Hinweis. '.repeat(3114)}zum Newsletter anmelden ${'Hinweis. '.repeat(500)}`;
    expect(oversizedMiddleNewsletterTerms.length).toBeGreaterThan(32_000);
    const oversizedNorm = normalizePromotion({
      id: 'oversized-nl',
      advertiserId: '19810',
      voucherCode: 'OVER10',
      title: '10% Rabatt',
      terms: oversizedMiddleNewsletterTerms,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const oversizedRuntime = makePromo({
      promotionId: 'oversized-nl',
      advertiserId: '19810',
      code: 'OVER10',
      title: String(oversizedNorm?.title),
      terms: (oversizedNorm?.terms as string) ?? null,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(isShopperOfferPromotion(oversizedRuntime)).toBe(false);
    expect(isPromotionApplicableToDeal(item200, oversizedRuntime)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(item200, oversizedRuntime)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: item200, promotions: [oversizedRuntime], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(200);
  });

  it('preserves WhatsApp recipient history across temporary recipient removal, handles null-price unavailable variants, understated integer totals, positive solar bindings, coffee bundles, and allowlist slash IDs', async () => {
    // 1. WhatsApp recipient roster changes ([A, B] -> [A] -> [A, B]) never collapse v2 digests or replay to B
    const broadcastDeals = [
      {
        product_id: 'awin:DE:adv19810:roster-1',
        slug: 'roster-deal-1',
        product_name: 'Shark Detect Pro',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 219,
        original_price: 299,
        discount_percent: 27,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-18T10:00:00Z',
        last_verify_outcome: 'ok-live',
      },
    ];
    const sentTo: string[] = [];
    const mockWaFetch = async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.to) sentTo.push(String(body.to));
      return new Response('ok', { status: 200 });
    };

    const rosterCycle1 = await runBroadcastCycle({
      deals: broadcastDeals,
      promos: [],
      prevMeta: null,
      channels: {
        waToken: 'wa-tok',
        waPhoneId: 'phone-1',
        waRecipients: ['491510000001', '491510000002'],
        broadcastKeySalt: 'fixed-salt',
      },
      now: new Date('2026-12-18T12:00:00Z'),
      fetchImpl: mockWaFetch,
    });
    expect(sentTo.sort()).toEqual(['491510000001', '491510000002']);

    sentTo.length = 0;
    const rosterCycle2 = await runBroadcastCycle({
      deals: broadcastDeals,
      promos: [],
      prevMeta: rosterCycle1.meta,
      channels: {
        waToken: 'wa-tok',
        waPhoneId: 'phone-1',
        waRecipients: ['491510000001'],
        broadcastKeySalt: 'fixed-salt',
      },
      now: new Date('2026-12-18T12:05:00Z'),
      fetchImpl: mockWaFetch,
    });
    expect(sentTo).toEqual([]);
    expect(rosterCycle2.meta.byChannel['awin:DE:adv19810:roster-1']).toHaveLength(2);

    sentTo.length = 0;
    await runBroadcastCycle({
      deals: broadcastDeals,
      promos: [],
      prevMeta: rosterCycle2.meta,
      channels: {
        waToken: 'wa-tok',
        waPhoneId: 'phone-1',
        waRecipients: ['491510000001', '491510000002'],
        broadcastKeySalt: 'fixed-salt',
      },
      now: new Date('2026-12-18T12:10:00Z'),
      fetchImpl: mockWaFetch,
    });
    expect(sentTo).toEqual([]);

    // Equal and older checkpoint revisions are both rejected identically to PostgreSQL trigger
    expect(applyMonotonicCheckpoint({ revision: 7, ids: ['A', 'B'] }, { revision: 7, ids: ['A'] })).toEqual({
      revision: 7,
      ids: ['A', 'B'],
    });
    expect(applyMonotonicCheckpoint({ revision: 7, ids: ['A', 'B'] }, { ids: ['A'] })).toEqual({
      revision: 7,
      ids: ['A', 'B'],
    });

    // 2. Shopify `.json` variant with `available: false` and `price: null` hides as `out-of-stock`,
    // and duplicate matching SKUs with opposing availability fail closed as `no-variant`
    const nullPriceSoldOutDeal = {
      product_id: 'awin:DE:adv1:null-price-oos',
      merchant_sku: 'ABC',
      sale_price: 200,
      country: 'DE',
      merchant_url: 'https://shop.example.de/products/item',
    };
    const nullPriceOosState = await liveState(nullPriceSoldOutDeal, async (url: string) => {
      if (url.includes('.js?')) return { status: 503, url, json: null };
      return {
        status: 200,
        url,
        json: { product: { variants: [{ id: 1, sku: 'ABC', available: false, price: null }] } },
      };
    });
    expect(nullPriceOosState.ok).toBe(true);
    expect(nullPriceOosState.available).toBe(false);
    expect(decide(nullPriceSoldOutDeal, nullPriceOosState)).toEqual({ hide: true, reason: 'out-of-stock' });

    const duplicateOpposingSkuState = await liveState(nullPriceSoldOutDeal, async (url: string) => ({
      status: 200,
      url,
      json: {
        variants: [
          { id: 1, sku: 'ABC', price: 20000, available: true },
          { id: 2, sku: 'ABC', price: 21000, available: false },
        ],
      },
    }));
    expect(duplicateOpposingSkuState).toEqual({ error: 'no-variant' });

    // 3. Understated integer `pagination.total` (0, 50, 100 on a 200-row page) fetches all 401 rows with `_complete: false`
    const origFetch = globalThis.fetch;
    try {
      for (const understatedTotal of [0, 50, 100]) {
        let reqs = 0;
        globalThis.fetch = (async () => {
          reqs++;
          if (reqs === 1) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `u1-${i + 1}`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: { total: understatedTotal },
              }),
              { status: 200 },
            );
          }
          if (reqs === 2) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `u2-${i + 1}`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: { total: 401 },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              data: [{ id: 'u3-401', advertiser: { id: 19810, name: 'SharkNinja DE' }, title: '10% Rabatt' }],
              pagination: { total: 401 },
            }),
            { status: 200 },
          );
        }) as typeof fetch;

        const fetched = await fetchAwinPromotions('2951525', 'tok', ['DE', 'AT', 'CH']);
        expect(reqs).toBe(3);
        expect(fetched).toHaveLength(401);
        expect(fetched._complete).toBe(false);
      }
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. Solar index positive storage binding ignores USB-C cable and standalone PV200 accessory counts
    const solar512Deals = [
      makeDeal({
        productId: 'awin:DE:adv1:usbc-1',
        productName: 'Powerstation 1024Wh, 2 Stück USB-C Ladekabel',
        salePrice: 512,
      }),
      makeDeal({
        productId: 'awin:DE:adv1:pv200-1',
        productName: 'EcoFlow Powerstation 1024Wh, 2 Stück PV200',
        salePrice: 512,
      }),
      makeDeal({
        productId: 'awin:DE:adv1:mit-usbc',
        productName: 'Powerstation 1024Wh mit 2 Stück USB-C Ladekabel',
        salePrice: 512,
      }),
    ];
    for (const d of solar512Deals) {
      expect(parseEnergyWh(d.productName), d.productName).toBe(1024);
    }
    const solar512Rows = buildSolarIndexRows(solar512Deals);
    expect(solar512Rows).toHaveLength(3);
    for (const r of solar512Rows) {
      expect(r.eurPerKwh).toBe(500);
    }

    // 5. Coffee compatibility colons, multi-brand `für` lists, and appliance + starter consumable bundles
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Kaffeekapseln für Nespresso, Senseo & Dolce Gusto Maschinen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('food-grocery');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Kaffeekapseln kompatibel mit: Nespresso / Senseo Maschinen',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('food-grocery');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Philips Senseo Select CSA230/50 mit 48 Kaffeepads',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');
    expect(
      classifyCategory({
        categoryName: 'Coffee',
        productName: 'Nespresso Vertuo Pop mit 14 Kaffeekapseln',
        advertiserName: 'Generic Merchant',
      }).slug,
    ).toBe('home-garden');

    // 6. Full normalizeInvitation -> evaluateInvitation pipeline detects conflicting currency vs currencyCode
    const normInv = normalizeInvitation({
      id: 91236,
      name: 'Conflicting Alias Store',
      countryCode: 'DE',
      currency: 'GBP',
      currencyCode: 'EUR',
      displayUrl: 'https://example.de',
    });
    const evalInv = evaluateInvitation(normInv, {
      programmeInfo: { primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR', termsAndConditions: 'Standard' },
      kpi: { averageOrderValue: 250, approvalPercentage: 85 },
      commissionRange: [{ type: 'percentage', min: 3, max: 8, currency: 'EUR' }],
    });
    expect(evalInv.metadataConflict).toBe(true);
    expect(evalInv.economicOk).toBe(false);

    // 7. Enhanced feed rounded 0% normalization, slash-containing product_id PATCH support, and 960s PDP voucher horizon
    const roundedEnhanced = normalizeEnhancedRow(
      (k: string) =>
        (
          ({
            availability: 'in_stock',
            condition: 'new',
            advertiser_id: '19810',
            advertiser_name: 'SharkNinja DE',
            id: 'X/1',
            aw_deep_link: 'https://www.awin1.com/cread.php?awinmid=19810',
            title: 'Shark Handstaubsauger',
            description: 'Kompakt',
            price: '70.05 EUR',
            sale_price: '70.00 EUR',
            google_product_category: 'Home & Garden',
          }) as Record<string, string>
        )[k] || '',
      {
        country: 'DE',
        allowedCurrencies: new Set(['EUR']),
        feedDescription: (s: string) => s || null,
        fallbackCategory: () => ({ slug: 'home-garden', defaulted: false }),
      },
    );
    expect(roundedEnhanced?.discount_percent).toBe(0);
    expect(roundedEnhanced?.original_price).toBe(70);
    expect(roundedEnhanced?.sale_price).toBe(70);

    let slashPatchCount = 0;
    let patchedUrl = '';
    const slashRehideRes = await cjsPromoMatch.matchAndUnlockAllowlistDeals({
      supabaseUrl: 'https://supa.example.co',
      serviceRoleKey: 'srk-test',
      allowlistIds: new Set(['19810']),
      staleFeedAdvIds: new Set(),
      now: new Date('2026-12-18T12:00:00Z'),
      fetchFn: async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          slashPatchCount++;
          patchedUrl = url;
          return new Response(null, { status: 204 });
        }
        if (url.includes('/rest/v1/merchant_promotions')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(
          JSON.stringify([
            {
              product_id: 'awin:DE:adv19810:X/1',
              product_name: 'Shark Handstaubsauger',
              description: 'Kompakt',
              sale_price: 70,
              original_price: 70.05,
              discount_percent: 0,
              currency: 'EUR',
              hidden: false,
              merchant_id: '19810',
              last_updated: '2026-12-18T10:00:00Z',
              last_verify_outcome: 'no-discount',
              last_verified: '2026-12-18T10:00:00Z',
            },
          ]),
          { status: 200 },
        );
      },
    });
    expect(slashRehideRes.rehidden).toBe(1);
    expect(slashPatchCount).toBe(1);
    expect(decodeURIComponent(patchedUrl)).toContain('"awin:DE:adv19810:X/1"');

    // Voucher expiring in 5 minutes (<= 960s PDP cache horizon) never unlocks a hidden 0%-discount row
    const horizonCheck = cjsPromoMatch.evaluateAllowlistLifecycle(
      [
        {
          product_id: 'awin:DE:adv19810:horizon-120',
          product_name: 'Shark Staubsauger',
          description: 'Sauger',
          sale_price: 120,
          original_price: 120,
          discount_percent: 0,
          currency: 'EUR',
          hidden: true,
          merchant_id: '19810',
          last_updated: '2026-12-18T11:00:00Z',
          last_verify_outcome: 'no-discount',
          last_verified: '2026-12-18T11:00:00Z',
        },
      ],
      [
        {
          promotion_id: 'exp-5min',
          advertiser_id: '19810',
          code: 'SOON10',
          title: '10% auf alles',
          discount_type: 'percentage',
          discount_value: 10,
          currency: 'EUR',
          ends_at: '2026-12-18T12:05:00Z',
          status: 'active',
        },
      ],
      { allowlistIds: new Set(['19810']), now: new Date('2026-12-18T12:00:00Z') },
    );
    expect(horizonCheck.unlockIds).toEqual([]);
  });

  it('enforces negated DE eligibility, multi-regional EUR floors, reversed/English spend thresholds, comma-thousands + decimal-dot amounts, currency-first exclusions and caps, and raw oversized boundaries', async () => {
    const deal100 = makeDeal({
      productId: 'awin:DE:adv19810:d-100',
      merchantId: '19810',
      salePrice: 100,
      originalPrice: 100,
      discountPercent: 0,
      currency: 'EUR',
      hidden: false,
      description: 'Kompaktgerät',
      lastVerifyOutcome: 'no-discount',
      lastVerified: '2026-12-18T10:00:00Z',
    });
    const deal200 = makeDeal({ ...deal100, productId: 'awin:DE:adv19810:d-200', salePrice: 200, originalPrice: 200 });
    const deal260 = makeDeal({ ...deal100, productId: 'awin:DE:adv19810:d-260', salePrice: 260, originalPrice: 260 });

    // 1. Negated German eligibility ("Nur gültig in Österreich, nicht in Deutschland") & multi-regional EUR floors
    for (const terms of [
      'Nur gültig in Österreich, nicht in Deutschland',
      'Gültig in AT und CH, ausgenommen Deutschland',
      'Valid in Austria, not in Germany',
      'Österreich: ab 50 EUR. Deutschland: ab 150 EUR',
      'AT: ab 50 EUR / DE: ab 150 EUR',
    ]) {
      const norm = normalizePromotion({
        id: `reg-${terms.slice(0, 12)}`,
        advertiserId: '19810',
        voucherCode: 'REG10',
        title: '10 € Rabatt',
        terms,
        discountType: 'fixed',
        discountValue: 10,
        minSpend: 50,
        currency: 'EUR',
      });
      const runtime = makePromo({
        promotionId: String(norm?.promotion_id),
        advertiserId: '19810',
        code: 'REG10',
        title: String(norm?.title),
        terms: (norm?.terms as string) ?? null,
        discountType: (norm?.discount_type as string) ?? null,
        discountValue: (norm?.discount_value as number) ?? null,
        minSpend: (norm?.min_spend as number) ?? null,
        currency: String(norm?.currency),
      });
      expect(
        resolveVerifiedOffer({ deal: deal100, promotions: [runtime], baseUrl: 'https://dealradar.me' }).effectivePrice,
        terms,
      ).toBe(100);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal100, runtime), terms).toBe(false);
    }

    // Conversely, "Deutschland: ab 50 EUR. Österreich: ab 150 EUR" honors the €50 German floor for a €100 German deal,
    // and lowercase French "de" in "Ausgenommen: Eau de Parfum" never triggers false German exclusion.
    const de50At150Promo = makePromo({
      promotionId: 'de50-at150',
      advertiserId: '19810',
      code: 'DE50',
      title: '10 € Rabatt',
      terms: 'Deutschland: ab 50 EUR. Österreich: ab 150 EUR. Ausgenommen: Eau de Parfum.',
      discountType: 'fixed',
      discountValue: 10,
      minSpend: 50,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal100, promotions: [de50At150Promo], baseUrl: 'https://dealradar.me' }).effectivePrice,
    ).toBe(90);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal100, de50At150Promo)).toBe(true);

    // 2. Minimum order values never become fabricated fixed discounts across English, punctuation, and reversed noun orders
    for (const mbwTitle of [
      'Gutschein: Mindestbestellwert €150',
      'Voucher: minimum order value €150',
      'Voucher: minimum spend: EUR 150',
      'Gutschein: 150 € Mindestbestellwert',
      'Coupon: orders over €150',
      'Voucher: min. basket value EUR 150',
    ]) {
      const norm = normalizePromotion({
        id: `mbw-${mbwTitle.slice(0, 14)}`,
        advertiserId: '19810',
        voucherCode: 'MBWONLY',
        title: mbwTitle,
        currency: 'EUR',
      });
      expect(norm?.discount_type, mbwTitle).toBeNull();
      expect(norm?.discount_value, mbwTitle).toBeNull();
      const expectedFloor = mbwTitle === 'Coupon: orders over €150' ? 150.01 : 150;
      expect(norm?.min_spend, mbwTitle).toBe(expectedFloor);
      const runtime = makePromo({
        promotionId: String(norm?.promotion_id),
        advertiserId: '19810',
        code: 'MBWONLY',
        title: mbwTitle,
        discountType: norm?.discount_type ?? null,
        discountValue: norm?.discount_value ?? null,
        minSpend: norm?.min_spend ?? null,
        currency: 'EUR',
      });
      expect(
        resolveVerifiedOffer({ deal: deal260, promotions: [runtime], baseUrl: 'https://dealradar.me' }).effectivePrice,
        mbwTitle,
      ).toBe(260);
    }

    // Genuine fixed-EUR discount phrases continue to normalize accurately
    expect(inferDiscount('15 € Gutschein auf alles')).toEqual({ type: 'fixed', value: 15 });
    expect(inferDiscount('Save €20 on vacuums')).toEqual({ type: 'fixed', value: 20 });
    expect(inferDiscount('Gutschein über €25')).toEqual({ type: 'fixed', value: 25 });

    // 3. Both comma-thousands + decimal-dot ("1,250.00") and dot-thousands + decimal-comma ("1.250,00") preserve €1,250 minimum spend
    for (const formattedFloor of ['Mindestbestellwert 1,250.00 EUR', 'Mindestbestellwert 1.250,00 EUR']) {
      expect(inferMinSpend(formattedFloor), formattedFloor).toBe(1250);
      const norm = normalizePromotion({
        id: 'fmt-1250',
        advertiserId: '19810',
        voucherCode: 'HIGH10',
        title: '10% Rabatt',
        terms: formattedFloor,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(norm?.min_spend, formattedFloor).toBe(1250);
      const unparsedRuntime = makePromo({
        promotionId: 'fmt-1250-inline',
        advertiserId: '19810',
        code: 'HIGH10',
        title: '10% Rabatt',
        terms: formattedFloor,
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        currency: 'EUR',
      });
      expect(extractInlineMinSpend(unparsedRuntime), formattedFloor).toBe(1250);
      expect(cjsPromoMatch.extractInlineMinSpend(unparsedRuntime), formattedFloor).toBe(1250);
      expect(
        resolveVerifiedOffer({ deal: deal260, promotions: [unparsedRuntime], baseUrl: 'https://dealradar.me' })
          .effectivePrice,
        formattedFloor,
      ).toBe(260);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal260, unparsedRuntime), formattedFloor).toBe(false);
    }

    // 4. Currency-first exclusions ("Produkte ab €250 sind ausgeschlossen") and savings caps ("Maximaler Rabatt: EUR 10")
    const curFirstExclusion = makePromo({
      promotionId: 'cur-first-excl',
      advertiserId: '19810',
      code: 'EXCL10',
      title: '10% Rabatt',
      terms: 'MBW 150 - Produkte ab €250 sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal200, promotions: [curFirstExclusion], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);
    expect(
      resolveVerifiedOffer({ deal: deal260, promotions: [curFirstExclusion], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(260);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal200, curFirstExclusion)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal260, curFirstExclusion)).toBe(false);

    for (const capTerms of ['Maximaler Rabatt: EUR 10', 'Maximaler Rabatt: €10', 'capped at EUR 10']) {
      const curFirstCap = makePromo({
        promotionId: 'cur-first-cap',
        advertiserId: '19810',
        code: 'CAP20',
        title: '20% Rabatt',
        terms: capTerms,
        discountType: 'percentage',
        discountValue: 20,
        minSpend: null,
        currency: 'EUR',
      });
      expect(
        resolveVerifiedOffer({ deal: deal200, promotions: [curFirstCap], baseUrl: 'https://dealradar.me' })
          .effectivePrice,
        capTerms,
      ).toBe(190);
      expect(cjsPromoMatch.computeVoucherSavings(200, curFirstCap, 'EUR'), capTerms).toBe(10);
    }

    // 5. Raw untrimmed oversized terms (32,000 'a' + '\n' and 32,001 'x') stamp marker and fail closed across every surface
    for (const rawTerms of [`${'a'.repeat(32_000)}\n`, 'x'.repeat(32_001)]) {
      expect(rawTerms.length).toBe(32_001);
      const norm = normalizePromotion({
        id: 'raw-over',
        advertiserId: '19810',
        voucherCode: 'RAWOVER10',
        title: '10% Rabatt',
        terms: rawTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(norm?.discount_value).toBeNull();
      expect(String(norm?.terms || '')).toContain('[UNVERIFIED_OVERSIZED_TERMS]');
      const runtimeFromNorm = makePromo({
        promotionId: 'raw-over',
        advertiserId: '19810',
        code: 'RAWOVER10',
        title: '10% Rabatt',
        terms: (norm?.terms as string) ?? null,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(isShopperOfferPromotion(runtimeFromNorm)).toBe(false);
      expect(isPromotionApplicableToDeal(deal260, runtimeFromNorm)).toBe(false);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal260, runtimeFromNorm)).toBe(false);

      // Direct un-ingested raw 32,001-char object also fails closed without relying on ingestion marker
      const directRawPromo = makePromo({
        promotionId: 'direct-raw-over',
        advertiserId: '19810',
        code: 'RAWOVER10',
        title: '10% Rabatt',
        terms: rawTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(isShopperOfferPromotion(directRawPromo)).toBe(false);
      expect(isPromotionApplicableToDeal(deal260, directRawPromo)).toBe(false);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal260, directRawPromo)).toBe(false);
      expect(computeVoucherSavings(260, directRawPromo, 'EUR')).toBe(0);
      expect(cjsPromoMatch.computeVoucherSavings(260, directRawPromo, 'EUR')).toBe(0);
    }
  });

  it('performs full-page pagination lookahead, preserves legacy WhatsApp h_ digests across roster removals, handles printable slash IDs, conflicting variant IDs, null-price JSON-LD OOS, solar Stk./12V cables, + coffee bundles, supplement capsules, and post-fetch clock horizon', async () => {
    const syncModule = req('../../../scripts/sync-awin-promotions.cjs');
    const verifyModule = req('../../../scripts/verify-awin.cjs');
    const livenessModule = req('../../../scripts/verify-liveness.cjs');
    const productIdModule = req('../../../scripts/lib/product-id.cjs');
    const broadcastModule = req('../../../scripts/publish-deal-alerts.cjs');
    const nodeCrypto = req('node:crypto');
    const fsNode = req('node:fs');
    const pathNode = req('node:path');

    // 1. Full-page pagination lookahead: understated total=200 on page 1 and total=400 on page 2 fetch all 401 rows with _complete=false,
    // while a genuine 200-row catalogue confirms empty page 2 lookahead with _complete=true.
    const origFetch = globalThis.fetch;
    try {
      for (const misleadingFullPageTotal of [200, 400]) {
        let calls = 0;
        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
          calls++;
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          const page = Number(body?.pagination?.page || 1);
          if (page === 1) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `${ i + 1 }`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: { total: misleadingFullPageTotal },
              }),
              { status: 200 },
            );
          }
          if (page === 2) {
            return new Response(
              JSON.stringify({
                data: Array.from({ length: 200 }, (_, i) => ({
                  id: `${ 201 + i }`,
                  advertiser: { id: 19810, name: 'SharkNinja DE' },
                  title: '10% Rabatt',
                })),
                pagination: { total: misleadingFullPageTotal === 200 ? 401 : 400 },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              data: [{ id: '401', advertiser: { id: 19810, name: 'SharkNinja DE' }, title: '10% Rabatt' }],
              pagination: { total: 401 },
            }),
            { status: 200 },
          );
        }) as typeof fetch;

        const rows = await fetchAwinPromotions('2951525', 'tok', ['DE', 'AT', 'CH']);
        expect(calls).toBe(3);
        expect(rows).toHaveLength(401);
        expect(rows._complete).toBe(false);
        const snap = preparePromotionsSyncSnapshot(rows, new Set(['19810']), '2026-12-18T12:00:00Z');
        expect(snap.snapshotComplete).toBe(false);
        const retire = selectPromotionsToRetire({
          snapshotComplete: snap.snapshotComplete,
          dachIds: new Set(['19810']),
          raw: snap.scopedRaw,
          merged: snap.normalized,
          existingActive: [
            { promotion_id: '1', advertiser_id: '19810' },
            { promotion_id: '2', advertiser_id: '19810' },
            { promotion_id: '401', advertiser_id: '19810' },
          ],
        });
        expect(retire.staleIds).toEqual([]);
      }

      // Genuine 200-row catalogue: page 1 returns 200 rows (total=200), page 2 lookahead returns [] (total=200) -> _complete=true
      let exact200Calls = 0;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        exact200Calls++;
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const page = Number(body?.pagination?.page || 1);
        return new Response(
          JSON.stringify({
            data:
              page === 1
                ? Array.from({ length: 200 }, (_, i) => ({
                    id: `ok-${i + 1}`,
                    advertiser: { id: 19810, name: 'SharkNinja DE' },
                    title: '10% Rabatt',
                  }))
                : [],
            pagination: { total: 200 },
          }),
          { status: 200 },
        );
      }) as typeof fetch;
      const exact200 = await fetchAwinPromotions('2951525', 'tok', ['DE', 'AT', 'CH']);
      expect(exact200Calls).toBe(2);
      expect(exact200).toHaveLength(200);
      expect(exact200._complete).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2. Legacy `whatsapp:h_` checkpoint history preserves absent recipient B across [A] -> [A, B] without replaying B
    const histWaToken = 'known-hist-wa-token';
    const recA = '491510000111';
    const recB = '491510000222';
    const hA = `whatsapp:h_${nodeCrypto.createHmac('sha256', histWaToken).update(recA).digest('hex').slice(0, 16)}`;
    const hB = `whatsapp:h_${nodeCrypto.createHmac('sha256', histWaToken).update(recB).digest('hex').slice(0, 16)}`;
    const waDeals = [
      {
        product_id: 'awin:DE:adv19810:hist-wa-1',
        slug: 'hist-wa-1',
        product_name: 'Shark Stratos',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 220,
        original_price: 300,
        discount_percent: 27,
        currency: 'EUR',
        hidden: false,
        last_verified: '2026-12-18T10:00:00Z',
        last_verify_outcome: 'ok-live',
      },
    ];
    const deliveredRecipients: string[] = [];
    const mockFetchWa = async (_url: string, init?: RequestInit) => {
      const b = init?.body ? JSON.parse(String(init.body)) : {};
      if (b.to) deliveredRecipients.push(String(b.to));
      return new Response('ok', { status: 200 });
    };

    const runOnlyA = await broadcastModule.runBroadcastCycle({
      deals: waDeals,
      promos: [],
      prevMeta: {
        revision: 4,
        ids: ['awin:DE:adv19810:hist-wa-1'],
        byChannel: { 'awin:DE:adv19810:hist-wa-1': [hA, hB] },
      },
      channels: {
        waToken: 'new-wa-token',
        legacyWaTokens: [histWaToken],
        waPhoneId: 'phone-1',
        waRecipients: [recA],
        broadcastKeySalt: 'stable-v2-salt',
      },
      now: new Date('2026-12-18T12:00:00Z'),
      fetchImpl: mockFetchWa,
    });
    expect(deliveredRecipients).toEqual([]);
    expect(runOnlyA.meta.byChannel['awin:DE:adv19810:hist-wa-1']).toHaveLength(2);
    expect(runOnlyA.meta.byChannel['awin:DE:adv19810:hist-wa-1']).toContain(hB);

    const runRestoredAB = await broadcastModule.runBroadcastCycle({
      deals: waDeals,
      promos: [],
      prevMeta: runOnlyA.meta,
      channels: {
        waToken: 'new-wa-token',
        legacyWaTokens: [histWaToken],
        waPhoneId: 'phone-1',
        waRecipients: [recA, recB],
        broadcastKeySalt: 'stable-v2-salt',
      },
      now: new Date('2026-12-18T12:05:00Z'),
      fetchImpl: mockFetchWa,
    });
    expect(deliveredRecipients).toEqual([]);
    const finalKeys = runRestoredAB.meta.byChannel['awin:DE:adv19810:hist-wa-1'];
    expect(finalKeys).toHaveLength(2);
    expect(finalKeys.every((k: string) => /^whatsapp:v2_[0-9a-f]{16}$/.test(k))).toBe(true);

    // 3. Printable product ID contract (`awin:DE:adv19810:X/1` vs C1 `\u0081`) across promo-match, verify-awin, verify-liveness, and enhanced-feed
    expect(() => cjsPromoMatch.quotePostgrestInValue('awin:DE:adv19810:X\u00811')).toThrow();
    expect(productIdModule.isValidCanonicalProductId('awin:DE:adv19810:X/1')).toBe(true);
    expect(productIdModule.isValidCanonicalProductId('awin:DE:adv19810:X\u00811')).toBe(false);

    verifyModule._test.resetStats();
    const verifyPatchedUrls: string[] = [];
    verifyModule._test.queuePatch('awin:DE:adv19810:X/1', { hidden: true }, 'liveness', false, 'out-of-stock');
    const flushOk = await verifyModule._test.flushPatches(async (url: string) => {
      verifyPatchedUrls.push(url);
      return new Response(null, { status: 204 });
    });
    expect(flushOk).toEqual({ attempted: 1, committed: 1, failed: 0 });
    expect(verifyPatchedUrls[0]).toContain('product_id=eq.awin%3ADE%3Aadv19810%3AX%2F1');

    // Uncommitted patch failure increments uncommittedPatches counter for non-zero job exit
    verifyModule._test.resetStats();
    verifyModule._test.queuePatch('awin:DE:adv19810:X/1', { hidden: true }, 'liveness', false, 'out-of-stock');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const flushFail = await verifyModule._test.flushPatches(async () => new Response('db down', { status: 503 }));
      expect(flushFail).toEqual({ attempted: 1, committed: 0, failed: 1 });
      expect(verifyModule._test.stats().uncommittedPatches).toBe(1);
    } finally {
      errSpy.mockRestore();
      verifyModule._test.resetStats();
    }

    let livenessUrl = '';
    const supCount = await livenessModule.markCircuitBreakerSuppressedBatch(['awin:DE:adv19810:X/1'], {
      baseUrl: 'https://supa.example.co',
      supa: { apikey: 'k', Authorization: 'Bearer k' },
      fetchFn: async (url: string) => {
        livenessUrl = url;
        return new Response(null, { status: 204 });
      },
    });
    expect(supCount).toBe(1);
    expect(decodeURIComponent(livenessUrl)).toContain('"awin:DE:adv19810:X/1"');

    // 4. Implicit variant ID collision checks conflicting duplicate-SKU stock first; JSON-LD OutOfStock with null price hides deal;
    // and 0%-rounded enhanced-feed rows store `reference_price_basis: null`.
    expect(
      pickVariant(
        [
          { id: 123, sku: '123', available: true, price: 10000 },
          { id: 124, sku: '123', available: false, price: null },
        ],
        { merchant_sku: '123', sale_price: 100 },
        null,
        true,
      ),
    ).toBeNull();

    const oosJsonLdHtml = `<html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      sku: 'SN-OOS-1',
      offers: {
        '@type': 'Offer',
        price: null,
        priceCurrency: 'EUR',
        availability: 'https://schema.org/OutOfStock',
      },
    })}</script></head><body><h1>Out of stock</h1></body></html>`;
    const oosState = extractHtmlOfferState(oosJsonLdHtml, {
      merchant_sku: 'SN-OOS-1',
      sale_price: 199,
      currency: 'EUR',
    });
    expect(oosState).toMatchObject({ ok: true, available: false, price: null });
    expect(decide({ sale_price: 199 }, oosState)).toEqual({ hide: true, reason: 'out-of-stock' });

    const microCols: Record<string, string> = {
      availability: 'in_stock',
      condition: 'new',
      advertiser_id: '19810',
      id: 'X/1',
      aw_deep_link: 'https://www.awin1.com/cread.php?awinmid=19810',
      title: 'Shark Handstaubsauger',
      description: 'Kompakt',
      price: '70.05 EUR',
      sale_price: '70.00 EUR',
      advertiser_name: 'SharkNinja DE',
      google_product_category: 'Home & Garden > Household Appliances',
    };
    const microNorm = normalizeEnhancedRow((k: string) => microCols[k] || '', {
      country: 'DE',
      allowedCurrencies: new Set(['EUR']),
      feedDescription: (s: string) => s,
      fallbackCategory: () => ({ slug: 'home-garden', defaulted: false }),
    });
    expect(microNorm?.product_id).toBe('awin:DE:adv19810:X/1');
    expect(microNorm?.discount_percent).toBe(0);
    expect(microNorm?.reference_price_basis).toBeNull();

    // 5. Solar capacity handles terminal `Stk.` / `Stück.` and ignores `12V Ladekabel` / `12V Autoladekabel` / `Batteriekabel`
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück 12V Ladekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück 12V Autoladekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Batteriekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 2048Wh 2 Stk.')).toBe(4096);
    expect(parseEnergyWh('Powerstation 2048Wh 2 Stück.')).toBe(4096);
    expect(parseEnergyWh('Akku 12V 100Ah, 2 Stk.')).toBe(2400);

    // 6. Coffee `+` starter bundles classify as `home-garden` and supplement `… Kapseln` classify as `health` (`defaulted: false`)
    for (const applianceBundle of [
      'Nespresso Vertuo Pop + 14 Kaffeekapseln',
      'Philips Senseo Select CSA230/50 + 48 Kaffeepads',
    ]) {
      expect(
        classifyCategory({
          categoryName: 'Coffee',
          productName: applianceBundle,
          advertiserName: 'Generic Shop',
        }),
        applianceBundle,
      ).toEqual({ slug: 'home-garden', defaulted: false });
    }
    for (const supplementCapsules of [
      'Kurkuma Kapseln',
      'Q10 Kapseln',
      'Magnesiumglycinat Kapseln',
      'Kreatin Kapseln',
      'Multivitamin Kapseln',
      'Biotin Kapseln',
      'NAC 600 Kapseln',
    ]) {
      expect(
        classifyCategory({
          categoryName: '',
          productName: supplementCapsules,
          advertiserName: 'Generic Supplement Shop',
        }),
        supplementCapsules,
      ).toEqual({ slug: 'health', defaulted: false });
    }

    // 7. Post-fetch clock sampling rejects a voucher whose remaining lifetime drops from 965s (at sync start) to 955s (after DB fetch)
    let clockReads = 0;
    const syncStartMs = Date.parse('2026-12-18T12:00:00Z');
    const voucherEndsIso = new Date(syncStartMs + 965_000).toISOString();
    let unlockPatchCount = 0;
    const postFetchClockRes = await cjsPromoMatch.matchAndUnlockAllowlistDeals({
      supabaseUrl: 'https://supa.example.co',
      serviceRoleKey: 'srk-test',
      allowlistIds: new Set(['19810']),
      staleFeedAdvIds: new Set(),
      nowFn: () => {
        clockReads++;
        // Advance clock by 10 seconds (955s remaining <= 960s horizon) by the time data retrieval completes
        return new Date(syncStartMs + 10_000);
      },
      fetchFn: async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          unlockPatchCount++;
          return new Response(null, { status: 204 });
        }
        if (url.includes('/rest/v1/merchant_promotions')) {
          return new Response(
            JSON.stringify([
              {
                promotion_id: 'exp-965',
                advertiser_id: '19810',
                code: 'EDGE10',
                title: '10% auf alles',
                discount_type: 'percentage',
                discount_value: 10,
                currency: 'EUR',
                ends_at: voucherEndsIso,
                status: 'active',
              },
            ]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify([
            {
              product_id: 'awin:DE:adv19810:clock-1',
              product_name: 'Shark Staubsauger',
              description: 'Sauger',
              sale_price: 150,
              original_price: 150,
              discount_percent: 0,
              currency: 'EUR',
              hidden: true,
              merchant_id: '19810',
              last_updated: '2026-12-18T11:30:00Z',
              last_verify_outcome: 'no-discount',
              last_verified: '2026-12-18T11:30:00Z',
            },
          ]),
          { status: 200 },
        );
      },
    });
    expect(clockReads).toBeGreaterThanOrEqual(1);
    expect(postFetchClockRes.unlocked).toBe(0);
    expect(unlockPatchCount).toBe(0);

    // 8. Production promotion sync revalidation helper verifies HTTP 200 + tags, workflow exports CRON_SECRET/APP_URL, and PDP wires tagged cache
    await expect(
      syncModule.revalidatePromotionCaches({
        siteBase: 'https://dealradar.me',
        cronSecret: '',
        requireAuth: true,
      }),
    ).rejects.toThrow('CRON_SECRET');
    await expect(
      syncModule.revalidatePromotionCaches({
        siteBase: 'https://dealradar.me',
        cronSecret: 'sec',
        requireAuth: true,
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
      }),
    ).rejects.toThrow('HTTP 401');
    const okReval = await syncModule.revalidatePromotionCaches({
      siteBase: 'https://dealradar.me',
      cronSecret: 'sec',
      requireAuth: true,
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true, revalidatedTags: ['promotions', 'deals'] }), { status: 200 }),
    });
    expect(okReval).toEqual({ skipped: false, revalidatedTags: ['promotions', 'deals'] });

    const syncWf = fsNode.readFileSync(
      pathNode.join(process.cwd(), '.github/workflows/sync-promotions.yml'),
      'utf8',
    );
    expect(syncWf).toContain('CRON_SECRET: ${{ secrets.CRON_SECRET }}');
    expect(syncWf).toContain('APP_URL: ${{ secrets.APP_URL }}');

    const pdpSource = fsNode.readFileSync(
      pathNode.join(process.cwd(), 'src/app/[locale]/deal/[slug]/page.tsx'),
      'utf8',
    );
    expect(pdpSource).toContain('loadFreshMerchantPromotionsForPdp');
  });

  it('enforces linear-time whitespace semantics, market-headed clauses, strict > cent floors, fixed-discount caps, untouched feed IDs, collision-safe slugs, zero-row PostgREST accounting, per-chunk clock checks, partial-sync revalidation, solar cable compounds, capsule taxonomy, long-ID clickref2 digests, and well-formed Unicode truncation', async () => {
    const syncModule = req('../../../scripts/sync-awin-promotions.cjs');
    const ingestModule = req('../../../scripts/ingest-awin.cjs');
    const verifyModule = req('../../../scripts/verify-awin.cjs');
    const livenessModule = req('../../../scripts/verify-liveness.cjs');
    const reconcileModule = req('../../../scripts/awin-reconcile.cjs');
    const productIdModule = req('../../../scripts/lib/product-id.cjs');
    const fsNode = req('node:fs');
    const pathNode = req('node:path');
    const { decorateAffiliateUrl } = await import('@/lib/utils/affiliate');
    const { isValidCanonicalProductId: tsIsValidPid } = await import('@/lib/utils/product-id');

    const deal150Exact = makeDeal({
      productId: 'awin:DE:adv19810:item-15000',
      merchantId: '19810',
      salePrice: 150,
      originalPrice: 150,
      discountPercent: 0,
      currency: 'EUR',
    });
    const deal15001 = makeDeal({
      productId: 'awin:DE:adv19810:item-15001',
      merchantId: '19810',
      salePrice: 150.01,
      originalPrice: 150.01,
      discountPercent: 0,
      currency: 'EUR',
    });
    const deal100 = makeDeal({
      productId: 'awin:DE:adv19810:item-100',
      merchantId: '19810',
      salePrice: 100,
      originalPrice: 100,
      discountPercent: 0,
      currency: 'EUR',
    });
    const deal200 = makeDeal({
      productId: 'awin:DE:adv19810:item-200',
      merchantId: '19810',
      salePrice: 200,
      originalPrice: 200,
      discountPercent: 0,
      currency: 'EUR',
    });
    const deal260 = makeDeal({
      productId: 'awin:DE:adv19810:item-260',
      merchantId: '19810',
      salePrice: 260,
      originalPrice: 260,
      discountPercent: 0,
      currency: 'EUR',
    });
    const deal300 = makeDeal({
      productId: 'awin:DE:adv19810:item-300',
      merchantId: '19810',
      salePrice: 300,
      originalPrice: 300,
      discountPercent: 0,
      currency: 'EUR',
    });

    // 1. Linear-time O(N) whitespace resilience: 32,000 spaces in promotion terms complete well under 150ms
    const adversarialSpacesTerms = `Produkte ab 250 EUR${' '.repeat(31_900)}sind nicht ausgeschlossen`;
    const t0 = Date.now();
    const wsNorm = normalizePromotion({
      id: 'ws-32k',
      advertiserId: '19810',
      voucherCode: 'WS10',
      title: '10% Rabatt',
      terms: adversarialSpacesTerms,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const wsPromo = makePromo({
      promotionId: 'ws-32k',
      advertiserId: '19810',
      code: 'WS10',
      title: '10% Rabatt',
      terms: adversarialSpacesTerms,
      discountType: 'percentage',
      discountValue: 10,
      minSpend: (wsNorm?.min_spend as number) ?? null,
      currency: 'EUR',
    });
    resolveVerifiedOffer({ deal: deal300, promotions: [wsPromo], baseUrl: 'https://dealradar.me' });
    cjsPromoMatch.isPromotionApplicableToDeal(deal300, wsPromo);
    expect(Date.now() - t0).toBeLessThan(150);

    // 2. Market-scoped headings: shared slashes, mid-sentence conjunctions, uppercase NICHT IN DE, France lock, and DE regional discount rate
    const sharedSlashNorm = normalizePromotion({
      id: 'shared-de-at',
      advertiserId: '19810',
      voucherCode: 'DEAT150',
      title: '10% Rabatt',
      terms: 'Deutschland/Österreich: ab 150 EUR. MBW 50 EUR.',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(sharedSlashNorm?.min_spend).toBe(150);

    const midConjNorm = normalizePromotion({
      id: 'mid-conj',
      advertiserId: '19810',
      voucherCode: 'DE50UND',
      title: '10% Rabatt',
      terms: 'Deutschland: ab 50 EUR und Österreich: ab 150 EUR',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(midConjNorm?.min_spend).toBe(50);
    const midConjPromo = makePromo({
      promotionId: 'mid-conj',
      advertiserId: '19810',
      code: 'DE50UND',
      title: '10% Rabatt',
      terms: 'Deutschland: ab 50 EUR und Österreich: ab 150 EUR',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal100, promotions: [midConjPromo], baseUrl: 'https://dealradar.me' }).effectivePrice,
    ).toBe(90);

    for (const ineligibleTerms of ['NICHT IN DE', 'Nur gültig in Frankreich', 'Valid only in France']) {
      const blockedNorm = normalizePromotion({
        id: `blk-${ineligibleTerms}`,
        advertiserId: '19810',
        voucherCode: 'BLK10',
        title: '10% Rabatt',
        terms: ineligibleTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(blockedNorm?.discount_value, ineligibleTerms).toBeNull();
      const blockedPromo = makePromo({
        promotionId: `blk-${ineligibleTerms}`,
        advertiserId: '19810',
        code: 'BLK10',
        title: '10% Rabatt',
        terms: ineligibleTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(
        resolveVerifiedOffer({ deal: deal300, promotions: [blockedPromo], baseUrl: 'https://dealradar.me' })
          .effectivePrice,
        ineligibleTerms,
      ).toBe(300);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal300, blockedPromo), ineligibleTerms).toBe(false);
    }

    const regionalRateNorm = normalizePromotion({
      id: 'reg-rate',
      advertiserId: '19810',
      voucherCode: 'REG10',
      title: 'Österreich: 20% Rabatt. Deutschland: 10% Rabatt',
      currency: 'EUR',
    });
    expect(regionalRateNorm?.discount_type).toBe('percentage');
    expect(regionalRateNorm?.discount_value).toBe(10);
    const regionalRateRuntime = makePromo({
      promotionId: 'reg-rate-raw',
      advertiserId: '19810',
      code: 'REG10',
      title: 'Österreich: 20% Rabatt. Deutschland: 10% Rabatt',
      discountType: 'percentage',
      discountValue: 20,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal300, promotions: [regionalRateRuntime], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(270);
    expect(cjsPromoMatch.computeVoucherSavings(300, regionalRateRuntime, 'EUR')).toBe(30);

    // 3. Market heading before postfix exclusion ("Deutschland: Produkte ab €250 sind ausgeschlossen") stays an upper-bound exclusion
    const deHeadedExclusionNorm = normalizePromotion({
      id: 'de-headed-excl',
      advertiserId: '19810',
      voucherCode: 'DEEXCL',
      title: '10% Rabatt',
      terms: 'Deutschland: Produkte ab €250 sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(deHeadedExclusionNorm?.min_spend).toBeNull();
    const deHeadedExclusionPromo = makePromo({
      promotionId: 'de-headed-excl',
      advertiserId: '19810',
      code: 'DEEXCL',
      title: '10% Rabatt',
      terms: 'Deutschland: Produkte ab €250 sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: deHeadedExclusionNorm?.min_spend ?? null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal200, promotions: [deHeadedExclusionPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(180);
    expect(
      resolveVerifiedOffer({ deal: deal260, promotions: [deHeadedExclusionPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(260);
    expect(
      resolveVerifiedOffer({ deal: deal300, promotions: [deHeadedExclusionPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(300);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal200, deHeadedExclusionPromo)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal300, deHeadedExclusionPromo)).toBe(false);

    // 4. Spending instructions never manufacture fixed discounts, strict `>` rejects exact €150.00, and contradictory fixed > maxCap fails closed
    for (const spendInstruction of [
      'Voucher: spend €150 on everything',
      'Gutschein: ab mindestens 150 € auf alles',
    ]) {
      const spNorm = normalizePromotion({
        id: `sp-${spendInstruction.slice(0, 10)}`,
        advertiserId: '19810',
        voucherCode: 'SPEND150',
        title: spendInstruction,
        currency: 'EUR',
      });
      expect(spNorm?.discount_type, spendInstruction).toBeNull();
      expect(spNorm?.discount_value, spendInstruction).toBeNull();
      expect(spNorm?.min_spend, spendInstruction).toBe(150);
    }

    const strictOverPromo = makePromo({
      promotionId: 'strict-over-150',
      advertiserId: '19810',
      code: 'OVER150',
      title: '10% off orders over €150',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal150Exact, promotions: [strictOverPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(150);
    expect(
      resolveVerifiedOffer({ deal: deal15001, promotions: [strictOverPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(135.01);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal150Exact, strictOverPromo)).toBe(false);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal15001, strictOverPromo)).toBe(true);

    const contradictoryCapNorm = normalizePromotion({
      id: 'contra-cap',
      advertiserId: '19810',
      voucherCode: 'CAP10',
      title: '20 € Rabatt',
      terms: 'Maximaler Rabatt: €10',
      discountType: 'fixed',
      discountValue: 20,
      currency: 'EUR',
    });
    expect(contradictoryCapNorm?.discount_value).toBeNull();
    const contradictoryCapPromo = makePromo({
      promotionId: 'contra-cap',
      advertiserId: '19810',
      code: 'CAP10',
      title: '20 € Rabatt',
      terms: 'Maximaler Rabatt: €10',
      discountType: 'fixed',
      discountValue: 20,
      currency: 'EUR',
    });
    expect(isShopperOfferPromotion(contradictoryCapPromo)).toBe(false);
    expect(
      resolveVerifiedOffer({ deal: deal300, promotions: [contradictoryCapPromo], baseUrl: 'https://dealradar.me' })
        .effectivePrice,
    ).toBe(300);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal300, contradictoryCapPromo)).toBe(false);

    // 5. Untouched feed IDs reject C1 control characters (`X\u00811` at €90 does not overwrite `X1` at €100),
    // paired astral emoji surrogates pass, lone surrogates fail, and `X/1` vs `X-1` slugs never collide.
    expect(productIdModule.isValidCanonicalProductId('awin:DE:adv19810:item-💡')).toBe(true);
    expect(tsIsValidPid('awin:DE:adv19810:item-💡')).toBe(true);
    expect(productIdModule.isValidCanonicalProductId('awin:DE:adv19810:item-\ud83d')).toBe(false);
    expect(tsIsValidPid('awin:DE:adv19810:item-\ud83d')).toBe(false);

    const feedListRes = await ingestModule.runFeedListFeeds(
      { byCategory: new Map(), byMerchant: new Map(), fillRates: null },
      {
        feedUrl: 'https://productdata.awin.com/datafeed/download/apikey/deadbeef01/cid/1/',
        fetchTextFn: async () =>
          [
            'Advertiser ID,Advertiser Name,Primary Region,Membership Status,Datafeed Format,Feed ID,Language,URL,Last Imported',
            '19810,SharkNinja DE,DE,active,Google,F901,German,https://feeds.example/f901.csv,2026-12-18 01:00:00',
          ].join('\n'),
        ingestFn: async (_url: string, onHeader: (h: string[]) => void, onRow: (c: string[]) => void) => {
          onHeader([
            'id',
            'advertiser_id',
            'advertiser_name',
            'title',
            'description',
            'price',
            'sale_price',
            'availability',
            'condition',
            'aw_deep_link',
            'google_product_category',
          ]);
          onRow([
            'X\u00811',
            '19810',
            'SharkNinja DE',
            'Corrupted Item',
            'Desc',
            '120.00 EUR',
            '90.00 EUR',
            'in_stock',
            'new',
            'https://www.awin1.com/cread.php?awinmid=19810',
            'Home & Garden > Household Appliances',
          ]);
          onRow([
            'X1',
            '19810',
            'SharkNinja DE',
            'Clean Item',
            'Desc',
            '120.00 EUR',
            '100.00 EUR',
            'in_stock',
            'new',
            'https://www.awin1.com/cread.php?awinmid=19810',
            'Home & Garden > Household Appliances',
          ]);
          return 512;
        },
        now: new Date('2026-12-18T12:00:00Z'),
      },
    );
    expect(feedListRes.enhancedRows).toHaveLength(1);
    expect(feedListRes.enhancedRows[0].product_id).toBe('awin:DE:adv19810:X1');
    expect(feedListRes.enhancedRows[0].sale_price).toBe(100);
    expect(feedListRes.perFeed[0].rejectedInvalidIds).toBe(1);

    const slugLower = productIdModule.buildCollisionSafeDealSlug('Shark Handstaubsauger', 'awin:DE:adv19810:x-1');
    const slugSlash = productIdModule.buildCollisionSafeDealSlug('Shark Handstaubsauger', 'awin:DE:adv19810:X/1');
    const slugDash = productIdModule.buildCollisionSafeDealSlug('Shark Handstaubsauger', 'awin:DE:adv19810:X-1');
    expect(slugLower).toBe('shark-handstaubsauger-awin-de-adv19810-x-1');
    expect(slugDash).toMatch(/^shark-handstaubsauger-awin-de-adv19810-x-1-h[0-9a-f]{8}$/);
    expect(slugSlash).toMatch(/^shark-handstaubsauger-awin-de-adv19810-x-1-h[0-9a-f]{8}$/);
    expect(new Set([slugLower, slugDash, slugSlash]).size).toBe(3);

    const mergedSlugs = ingestModule.planIngestMerge(
      [
        {
          product_id: 'awin:DE:adv19810:X/1',
          product_name: 'Shark Handstaubsauger',
          shop_name: 'SharkNinja DE',
          category: 'home-garden',
          sale_price: 99,
          original_price: 129,
          discount_percent: 23,
          currency: 'EUR',
        },
        {
          product_id: 'awin:DE:adv19810:X-1',
          product_name: 'Shark Handstaubsauger',
          shop_name: 'SharkNinja DE',
          category: 'home-garden',
          sale_price: 99,
          original_price: 129,
          discount_percent: 23,
          currency: 'EUR',
        },
      ],
      new Map([
        [
          'awin:DE:adv19810:X-1',
          {
            slug: 'published-custom-slug',
            sale_price: 99,
            original_price: 129,
            discount_percent: 23,
            currency: 'EUR',
            hidden: false,
          },
        ],
      ]),
    );
    const outRows = [...mergedSlugs.updates, ...mergedSlugs.hiddenNew];
    expect(outRows.find((r: { product_id: string }) => r.product_id === 'awin:DE:adv19810:X-1')?.slug).toBe(
      'published-custom-slug',
    );
    expect(outRows.find((r: { product_id: string }) => r.product_id === 'awin:DE:adv19810:X/1')?.slug).toBe(slugSlash);

    // 6. Duplicate SKU selection in pickVariant rejects implicit numeric variant ID collisions,
    // and extractHtmlOfferState rejects priced conflicting duplicate-SKU JSON-LD offers
    expect(
      pickVariant(
        [
          { id: 123, sku: 'OTHER', available: false, price: null },
          { id: 124, sku: '123', available: true, price: 10000 },
          { id: 125, sku: '123', available: true, price: 11000 },
        ],
        { merchant_sku: '123', sale_price: 100 },
        null,
        true,
      ),
    ).toBeNull();

    const conflictDuplicateJsonLd = `<html><head><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      offers: [
        {
          '@type': 'Offer',
          sku: 'DUP-1',
          price: '100.00',
          priceCurrency: 'EUR',
          availability: 'https://schema.org/InStock',
        },
        {
          '@type': 'Offer',
          sku: 'DUP-1',
          price: '120.00',
          priceCurrency: 'EUR',
          availability: 'https://schema.org/OutOfStock',
        },
      ],
    })}</script></head><body></body></html>`;
    expect(
      extractHtmlOfferState(conflictDuplicateJsonLd, {
        merchant_sku: 'DUP-1',
        sale_price: 100,
        currency: 'EUR',
      }),
    ).toEqual({ error: 'no-price' });

    // 7. Zero-row PostgREST writes (`204` + `Content-Range: */0` or `200 []`) count as 0 committed rows
    verifyModule._test.resetStats();
    verifyModule._test.queuePatch('awin:DE:adv19810:missing-row', { hidden: true }, 'liveness', false, 'out-of-stock');
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const zeroFlush = await verifyModule._test.flushPatches(
        async () => new Response(null, { status: 204, headers: { 'content-range': '*/0' } }),
      );
      expect(zeroFlush).toEqual({ attempted: 1, committed: 0, failed: 1 });
      expect(verifyModule._test.stats().uncommittedPatches).toBe(1);
    } finally {
      warnSpy.mockRestore();
      verifyModule._test.resetStats();
    }

    const zeroSuppressed = await livenessModule.markCircuitBreakerSuppressedBatch(['awin:DE:adv19810:missing-row'], {
      baseUrl: 'https://supa.example.co',
      supa: { apikey: 'k', Authorization: 'Bearer k' },
      fetchFn: async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    expect(zeroSuppressed).toBe(0);

    // 8. Per-chunk 960s clock check in promo-match stops unlocking chunk 2 (row 81) after chunk 1 advances the clock,
    // and executePromotionsPersistenceAndInvalidation fires `/api/refresh` in finally on partial persistence failure
    const baseClockMs = Date.parse('2026-12-18T12:00:00Z');
    const promoEndsAt = new Date(baseClockMs + 965_000).toISOString();
    let patchChunks = 0;
    const twoBatchUnlock = await cjsPromoMatch.matchAndUnlockAllowlistDeals({
      supabaseUrl: 'https://supa.example.co',
      serviceRoleKey: 'srk',
      allowlistIds: new Set(['19810']),
      staleFeedAdvIds: new Set(),
      nowFn: () => new Date(patchChunks === 0 ? baseClockMs : baseClockMs + 10_000),
      fetchFn: async (url: string, init?: RequestInit) => {
        if (init?.method === 'PATCH') {
          patchChunks++;
          return new Response(
            JSON.stringify(Array.from({ length: 80 }, (_, idx) => ({ product_id: `awin:DE:adv19810:b-${idx}` }))),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/rest/v1/merchant_promotions')) {
          return new Response(
            JSON.stringify([
              {
                promotion_id: 'chunk-exp',
                advertiser_id: '19810',
                code: 'CHUNK10',
                title: '10% auf alles',
                discount_type: 'percentage',
                discount_value: 10,
                currency: 'EUR',
                ends_at: promoEndsAt,
                status: 'active',
              },
            ]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify(
            Array.from({ length: 81 }, (_, idx) => ({
              product_id: `awin:DE:adv19810:b-${idx}`,
              product_name: `Shark Item ${idx}`,
              description: 'Sauger',
              sale_price: 150,
              original_price: 150,
              discount_percent: 0,
              currency: 'EUR',
              hidden: true,
              merchant_id: '19810',
              last_updated: '2026-12-18T11:30:00Z',
              last_verify_outcome: 'no-discount',
              last_verified: '2026-12-18T11:30:00Z',
            })),
          ),
          { status: 200 },
        );
      },
    });
    expect(patchChunks).toBe(1);
    expect(twoBatchUnlock.unlocked).toBe(80);

    let revalidatedAfterPartialFailure = 0;
    await expect(
      syncModule.executePromotionsPersistenceAndInvalidation({
        merged: [
          { promotion_id: 'revoked:19810:DEAD10', status: 'revoked', source: 'revocation_tombstone' },
          { promotion_id: 'live-1', status: 'active', source: 'awin_api' },
        ],
        retirement: { staleIds: [], skippedReason: null },
        supaUrl: 'https://supa.example.co',
        srk: 'srk',
        nowIso: '2026-12-18T12:00:00Z',
        siteBase: 'https://dealradar.me',
        cronSecret: 'sec',
        fetchFn: async (_url: string, init?: RequestInit) => {
          const rows = init?.body ? JSON.parse(String(init.body)) : [];
          if (rows[0]?.source === 'revocation_tombstone') {
            return new Response(null, { status: 201 });
          }
          return new Response('simulated Phase 2 upsert outage', { status: 503 });
        },
        revalidateFn: async () => {
          revalidatedAfterPartialFailure++;
          return { skipped: false, revalidatedTags: ['promotions', 'deals'] };
        },
      }),
    ).rejects.toThrow('simulated Phase 2 upsert outage');
    expect(revalidatedAfterPartialFailure).toBe(1);

    // 9. German compound cable nouns, capsule taxonomy, long-ID opaque clickref2 attribution, well-formed Unicode truncation, and workflow env wiring
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Batterieanschlusskabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku-Ladekabel')).toBe(1024);

    for (const [productName, expectedCategory] of [
      ['Kapseln für Spülmaschinen 100 Stück', 'home-garden'],
      ['Ariel 3in1 Pods 30 Kapseln Waschmittel', 'home-garden'],
      ["De'Longhi Dolce Gusto Mini Me + 16 Kapseln", 'home-garden'],
      ['Krups Nescafe Dolce Gusto Piccolo + 3 Packungen Kapseln', 'home-garden'],
      ['Lavazza Espresso Maestro 36 Kapseln', 'food-grocery'],
      ['Illy Iperespresso 21 Kapseln', 'food-grocery'],
      ['Starbucks House Blend 12 Kapseln', 'food-grocery'],
      ['Bio Tee Kapseln Kamille 10 Stück', 'food-grocery'],
      ['Heiße Trinkschokolade Kakao Kapseln 16er', 'food-grocery'],
    ] as const) {
      expect(
        classifyCategory({
          categoryName: '',
          productName,
          advertiserName: 'Generic Marketplace',
        }),
        productName,
      ).toEqual({ slug: expectedCategory, defaulted: false });
    }

    const longPid = `awin:DE:adv19810:${'LONG-SKU-SEGMENT-'.repeat(4)}99`;
    expect(longPid.length).toBeGreaterThan(50);
    const clickToken = 'clk_0123456789abcdef0123';
    const decorated = decorateAffiliateUrl({
      shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
      source: 'awin',
      channel: 'web',
      country: 'DE',
      category: 'home-garden',
      productId: longPid,
      clickId: clickToken,
    });
    const parsedAwinUrl = new URL(decorated);
    const clickref2 = parsedAwinUrl.searchParams.get('clickref2') || '';
    expect(clickref2.length).toBeGreaterThan(0);
    expect(clickref2.length).toBeLessThanOrEqual(50);
    expect(clickref2.startsWith('dr1:')).toBe(true);

    const normOpaqueTx = reconcileModule.normalizeAwinTransaction({
      id: 909100,
      advertiserId: 19810,
      commissionStatus: 'approved',
      commissionAmount: { amount: 14.5, currency: 'EUR' },
      saleAmount: { amount: 290, currency: 'EUR' },
      clickRefs: { clickRef: 'web_de_home-garden', clickRef2: clickref2 },
      transactionDate: '2026-12-18T11:00:00Z',
    });
    expect(normOpaqueTx.product_id).toBeNull();
    expect(normOpaqueTx.clickref2).toBe(clickref2);

    const resolvedTxs = await reconcileModule.resolveOpaqueTransactionReferences(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [normOpaqueTx],
      async (url: string) => {
        if (url.includes('/rest/v1/outbound_clicks')) {
          return new Response(JSON.stringify([{ click_id: clickToken, product_id: longPid }]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      },
    );
    expect(resolvedTxs[0].product_id).toBe(longPid);

    const astralOversizedTerms = `${'a'.repeat(28_069)}💡${'b'.repeat(4_000)}`;
    const astralNorm = normalizePromotion({
      id: 'astral-32k',
      advertiserId: '19810',
      voucherCode: 'EMOJI10',
      title: '10% Rabatt',
      terms: astralOversizedTerms,
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    const storedTerms = String(astralNorm?.terms || '');
    expect(storedTerms.length).toBeLessThanOrEqual(32_000);
    expect(storedTerms.isWellFormed()).toBe(true);

    const publishWf = fsNode.readFileSync(
      pathNode.join(process.cwd(), '.github/workflows/publish-deals.yml'),
      'utf8',
    );
    expect(publishWf).toContain('PREVIOUS_BROADCAST_KEY_SALTS');
    expect(publishWf).toContain('WHATSAPP_PREVIOUS_ACCESS_TOKENS');

    const verifyWf = fsNode.readFileSync(
      pathNode.join(process.cwd(), '.github/workflows/verify-awin.yml'),
      'utf8',
    );
    expect(verifyWf).toMatch(/Liveness-check non-Shopify sellers[\s\S]{0,160}if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}/);

    const nextCfg = fsNode.readFileSync(pathNode.join(process.cwd(), 'next.config.mjs'), 'utf8');
    expect(nextCfg).toContain("const DEAL_CDN_CACHE = 'no-store'");
    const pdpPageSource = fsNode.readFileSync(
      pathNode.join(process.cwd(), 'src/app/[locale]/deal/[slug]/page.tsx'),
      'utf8',
    );
    expect(pdpPageSource).toContain("export const dynamic = 'force-dynamic'");
    const merchantHubSource = fsNode.readFileSync(
      pathNode.join(process.cwd(), 'src/app/[locale]/gutscheine/[merchant]/page.tsx'),
      'utf8',
    );
    expect(merchantHubSource).toContain("export const dynamic = 'force-dynamic'");
  });

  it('preserves abbreviated max. caps, multi-market conjunctions, negated foreign markets, foreign locks, expanded German/English spend phrasing, contradictory fixed-vs-cap DB round-trips, duplicate-SKU JSON-LD price/condition conflicts, partial promo-match invalidation, verified dr1 attribution, solar accessory splits, and compound/botanical capsule taxonomy', async () => {
    const syncModule = req('../../../scripts/sync-awin-promotions.cjs');
    const reconcileModule = req('../../../scripts/awin-reconcile.cjs');
    const { decorateAffiliateUrl } = await import('@/lib/utils/affiliate');

    const deal30 = makeDeal({ productId: 'awin:DE:adv19810:item-30', merchantId: '19810', salePrice: 30, originalPrice: 30, discountPercent: 0, currency: 'EUR' });
    const deal100 = makeDeal({ productId: 'awin:DE:adv19810:item-100', merchantId: '19810', salePrice: 100, originalPrice: 100, discountPercent: 0, currency: 'EUR' });
    const deal10001 = makeDeal({ productId: 'awin:DE:adv19810:item-10001', merchantId: '19810', salePrice: 100.01, originalPrice: 100.01, discountPercent: 0, currency: 'EUR' });
    const deal200 = makeDeal({ productId: 'awin:DE:adv19810:item-200', merchantId: '19810', salePrice: 200, originalPrice: 200, discountPercent: 0, currency: 'EUR' });
    const deal2000 = makeDeal({ productId: 'awin:DE:adv19810:item-2000', merchantId: '19810', salePrice: 2000, originalPrice: 2000, discountPercent: 0, currency: 'EUR' });

    // 1. Abbreviated `max.` savings caps never split on `.` across all German & English phrasings
    for (const capTitle of [
      '10% Rabatt, max. 50 € Ersparnis',
      '10% Rabatt (max. 50 €)',
      '10% Rabatt, Rabatt max. 50 €',
      '10% Rabatt, max. Rabatt 50 €',
      '10% Rabatt, bis max. 50 €',
      '10% Rabatt, max. €50 discount',
    ]) {
      const capPromo = makePromo({
        promotionId: `cap-${capTitle.slice(0, 12)}`,
        advertiserId: '19810',
        code: 'MAX50',
        title: capTitle,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(computeVoucherSavings(2000, capPromo, 'EUR'), capTitle).toBe(50);
      expect(cjsPromoMatch.computeVoucherSavings(2000, capPromo, 'EUR'), capTitle).toBe(50);
    }

    // 2. Contradictory fixed discount vs cap (`20 € Rabatt` + `Maximaler Rabatt: €10` / `max. 10 €`) fails closed AFTER DB round-trip
    for (const capTerms of ['Maximaler Rabatt: €10', 'max. 10 € Rabatt']) {
      const ingested = normalizePromotion({
        id: `contra-rt-${capTerms.slice(0, 6)}`,
        advertiserId: '19810',
        voucherCode: 'CAPRT',
        title: '20 € Rabatt',
        terms: capTerms,
        currency: 'EUR',
      });
      expect(ingested?.discount_type).toBeNull();
      expect(ingested?.discount_value).toBeNull();
      const persistedPromo = makePromo({
        promotionId: String(ingested?.promotion_id),
        advertiserId: '19810',
        code: 'CAPRT',
        title: '20 € Rabatt',
        terms: capTerms,
        discountType: null,
        discountValue: null,
        currency: 'EUR',
      });
      expect(isShopperOfferPromotion(persistedPromo), capTerms).toBe(false);
      expect(partitionMerchantVoucherPromotions([persistedPromo], Date.now()).active, capTerms).toHaveLength(0);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal200, persistedPromo), capTerms).toBe(false);
    }

    // 3. Shared conjunction market headings ("Deutschland und Österreich: ab 150 EUR", "DE und AT: ab €150")
    // preserve the €150 DE floor; negated foreign exclusions stay DE-valid; expanded foreign-only locks fail closed.
    for (const sharedTerms of [
      'Deutschland und Österreich: ab 150 EUR. MBW 50 EUR.',
      'DE und AT: ab €150',
    ]) {
      const n = normalizePromotion({
        id: `shared-${sharedTerms.slice(0, 8)}`,
        advertiserId: '19810',
        voucherCode: 'SHARED150',
        title: '10% Rabatt',
        terms: sharedTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(n?.min_spend, sharedTerms).toBe(150);
      expect(n?.currency, sharedTerms).toBe('EUR');
    }

    for (const negatedForeignTitle of [
      '10% Rabatt (ausgenommen Österreich)',
      '15% Rabatt außer in Österreich',
      '20% Rabatt (nicht für AT)',
      '20% Rabatt ohne Österreich',
    ]) {
      const n = normalizePromotion({
        id: `neg-f-${negatedForeignTitle.slice(0, 8)}`,
        advertiserId: '19810',
        voucherCode: 'DEOK',
        title: negatedForeignTitle,
        currency: 'EUR',
      });
      expect(n?.currency, negatedForeignTitle).toBe('EUR');
      expect(n?.discount_type, negatedForeignTitle).toBe('percentage');
      expect(n?.discount_value, negatedForeignTitle).toBeGreaterThan(0);
    }

    for (const foreignOnlyTerms of [
      'Valid for Austria only',
      'Nur Österreich',
      'AT only',
      'CH only',
      'Gültig für Österreich',
      'Gültig in AT und CH',
      'Für Kunden aus Österreich',
      'Gutschein gilt für Bestellungen aus Österreich',
    ]) {
      const n = normalizePromotion({
        id: `fo-${foreignOnlyTerms.slice(0, 8)}`,
        advertiserId: '19810',
        voucherCode: 'ATONLY',
        title: '10% Rabatt',
        terms: foreignOnlyTerms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(n?.currency, foreignOnlyTerms).toBe('NON_DE');
      expect(n?.discount_value, foreignOnlyTerms).toBeNull();
    }

    // 4. Expanded German & English minimum-spend phrasings + string-start `über 100 € Bestellwert` strict `>`
    for (const spendTerms of [
      'Mindestbestellsumme 100 €',
      'Mindestbestellbetrag 100 €',
      'Mindestkaufbetrag 100 €',
      'Mindestwarenkorbwert 100 €',
      'ab einer Bestellung von 100 €',
      'ab einem Einkauf von 100 €',
      'ab einer Einkaufssumme von 100 €',
      'ab einem Kaufpreis von 100 €',
      'für Bestellungen von 100 € oder mehr',
      'bei Einkauf von 100 € oder mehr',
      'Mindestbestellwert i.H.v. 100 €',
      'Mindestbestellwert (brutto) 100 €',
      'Bestellwert min. 100 €',
      'spend a minimum of €100',
    ]) {
      const spPromo = makePromo({
        promotionId: `min100-${spendTerms.slice(0, 8)}`,
        advertiserId: '19810',
        code: 'MIN100',
        title: '10% Rabatt',
        terms: spendTerms,
        discountType: 'percentage',
        discountValue: 10,
        minSpend: null,
        currency: 'EUR',
      });
      expect(
        resolveVerifiedOffer({ deal: deal30, promotions: [spPromo], baseUrl: 'https://dealradar.me' }).effectivePrice,
        spendTerms,
      ).toBe(30);
      expect(
        resolveVerifiedOffer({ deal: deal100, promotions: [spPromo], baseUrl: 'https://dealradar.me' }).effectivePrice,
        spendTerms,
      ).toBe(90);
    }

    const strictStartUeber = makePromo({
      promotionId: 'strict-start-ueber',
      advertiserId: '19810',
      code: 'UEBER100',
      title: '10% Rabatt',
      terms: 'über 100 € Bestellwert',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
      currency: 'EUR',
    });
    expect(
      resolveVerifiedOffer({ deal: deal100, promotions: [strictStartUeber], baseUrl: 'https://dealradar.me' }).effectivePrice,
    ).toBe(100);
    expect(
      resolveVerifiedOffer({ deal: deal10001, promotions: [strictStartUeber], baseUrl: 'https://dealradar.me' }).effectivePrice,
    ).toBe(90.01);

    const singularBestellungOver = normalizePromotion({
      id: 'bestellung-ueber-150',
      advertiserId: '19810',
      voucherCode: 'BEST150',
      title: '10% Rabatt',
      terms: 'Bestellung über 150 €',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(singularBestellungOver?.min_spend).toBe(150.01);

    // 5. Duplicate-SKU JSON-LD price conflicts, unpriced InStock vs OutOfStock conflicts, and UsedCondition offers fail closed
    const pricedConflictHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      offers: [
        { '@type': 'Offer', sku: 'SKU-A', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
        { '@type': 'Offer', sku: 'SKU-A', price: 120, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
      ],
    })}</script>`;
    expect(extractHtmlOfferState(pricedConflictHtml, { merchant_sku: 'SKU-A', sale_price: 100, currency: 'EUR' })).toEqual({
      error: 'no-price',
    });

    const unpricedInStockVsOosHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      offers: [
        { '@type': 'Offer', sku: 'SKU-B', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
        { '@type': 'Offer', sku: 'SKU-B', price: 120, priceCurrency: 'EUR', availability: 'https://schema.org/OutOfStock' },
      ],
    })}</script>`;
    expect(
      extractHtmlOfferState(unpricedInStockVsOosHtml, { merchant_sku: 'SKU-B', sale_price: 120, currency: 'EUR' }),
    ).toEqual({ error: 'no-price' });

    const newVsUsedHtml = `<script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      offers: [
        {
          '@type': 'Offer',
          sku: 'SKU-C',
          price: 120,
          priceCurrency: 'EUR',
          availability: 'https://schema.org/InStock',
          itemCondition: 'https://schema.org/NewCondition',
        },
        {
          '@type': 'Offer',
          sku: 'SKU-C',
          price: 105,
          priceCurrency: 'EUR',
          availability: 'https://schema.org/InStock',
          itemCondition: 'https://schema.org/UsedCondition',
        },
      ],
    })}</script>`;
    expect(extractHtmlOfferState(newVsUsedHtml, { merchant_sku: 'SKU-C', sale_price: 100, currency: 'EUR' })).toMatchObject({
      ok: true,
      available: true,
      price: 120,
    });

    // 6. Failed second promo-match visibility batch still triggers cache invalidation in finally
    let patchCall = 0;
    let revalCalls = 0;
    await expect(
      syncModule.executePromotionsPersistenceAndInvalidation({
        merged: [],
        retirement: { staleIds: [], skippedReason: null },
        supaUrl: 'https://supa.example.co',
        srk: 'srk',
        nowIso: '2026-12-18T12:00:00Z',
        siteBase: 'https://dealradar.me',
        cronSecret: 'sec',
        fetchFn: async (url: string, init?: RequestInit) => {
          if (init?.method === 'PATCH') {
            patchCall++;
            if (patchCall === 1) {
              return new Response(
                JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ product_id: `awin:DE:adv19810:r-${i}` }))),
                { status: 200 },
              );
            }
            return new Response('second batch 503', { status: 503 });
          }
          if (url.includes('/rest/v1/deals?')) {
            return new Response(
              JSON.stringify(
                Array.from({ length: 81 }, (_, i) => ({
                  product_id: `awin:DE:adv19810:r-${i}`,
                  sale_price: 100,
                  original_price: 100,
                  discount_percent: 0,
                  hidden: false,
                  merchant_id: '19810',
                  last_updated: '2026-12-18T11:00:00Z',
                })),
              ),
              { status: 200 },
            );
          }
          return new Response('[]', { status: 200 });
        },
        revalidateFn: async () => {
          revalCalls++;
          return { skipped: false, revalidatedTags: ['promotions', 'deals'] };
        },
      }),
    ).rejects.toThrow('second batch 503');
    expect(patchCall).toBe(2);
    expect(revalCalls).toBe(1);

    // 7. Reconcile cross-verifies dr1 pidHash16 against outbound_clicks, preserves existing product_id on stale raw IDs,
    // and omits product_id on unreadable existing-transaction checks rather than overwriting with null.
    const longPid = `awin:DE:adv19810:${'q'.repeat(58)}`;
    const clickTok = '1'.repeat(24);
    const opaqueRef = new URL(
      decorateAffiliateUrl({ shopUrl: 'https://www.awin1.com/', source: 'awin', productId: longPid, clickId: clickTok }),
    ).searchParams.get('clickref2');

    const capturedConflictPayloads: Record<string, unknown>[] = [];
    await reconcileModule.upsertTransactionsResilient(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [{ transaction_id: 'tx-conflict', clickref2: opaqueRef, product_id: null }],
      async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          capturedConflictPayloads.push(JSON.parse(String(init.body))[0]);
          return new Response(null, { status: 201 });
        }
        if (url.includes('/outbound_clicks?')) {
          return new Response(JSON.stringify([{ click_id: clickTok, product_id: 'awin:other' }]), { status: 200 });
        }
        if (url.includes('/transactions?')) {
          return new Response(JSON.stringify([{ transaction_id: 'tx-conflict', product_id: longPid }]), { status: 200 });
        }
        if (url.includes('/deals?product_id')) {
          return new Response(JSON.stringify([{ product_id: longPid }, { product_id: 'awin:other' }]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      },
    );
    expect(capturedConflictPayloads[0]?.product_id).toBe(longPid);

    const capturedUnreadablePayloads: Record<string, unknown>[] = [];
    await reconcileModule.upsertTransactionsResilient(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [{ transaction_id: 'tx-unreadable', clickref2: opaqueRef, product_id: null }],
      async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          capturedUnreadablePayloads.push(JSON.parse(String(init.body))[0]);
          return new Response(null, { status: 201 });
        }
        if (url.includes('/transactions?')) {
          return new Response('db down', { status: 503 });
        }
        return new Response('[]', { status: 200 });
      },
    );
    expect(capturedUnreadablePayloads[0] && 'product_id' in capturedUnreadablePayloads[0]).toBe(false);

    // 8. Solar space-separated accessories + Batteriemodule and compound/botanical capsule taxonomy
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku Ladekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku USB-C Ladekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku Kabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku-Ladestation')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Batterie-Box')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Batteriemodule')).toBe(2048);

    for (const [name, expectedCat] of [
      ['Spülmaschinenkapseln 100 Stück', 'home-garden'],
      ['Geschirrspülkapseln All in One', 'home-garden'],
      ['Hanföl Kapseln 60 Stück', 'health'],
      ['Propolis Kapseln', 'health'],
      ['Moringa Kapseln 120 Stück', 'health'],
      ['Cranberry Kapseln 90 Stück', 'health'],
      ['Reishi Kapseln', 'health'],
      ["Lion's Mane Kapseln", 'health'],
      ['Colostrum Kapseln', 'health'],
      ['Kapseln 120 Stück', 'health'],
      ['Wella Koleston Me + PN 2/0 schwarz 60 ml', 'beauty'],
      ['Fujifilm Instax Wide Evo', 'electronics'],
      ['HOMCOM Bausteine für Kinder 5er-Set Bauspielzeug', 'toys'],
    ] as const) {
      expect(
        classifyCategory({ categoryName: '', productName: name, advertiserName: 'Generic Shop' }),
        name,
      ).toEqual({ slug: expectedCat, defaulted: false });
    }
  });

  it('closes abbreviated Nachlass/post-exclusion caps, comma market lists, VAT/colon spend minimums, product-level/object JSON-LD itemCondition, 1-cent SKU conflicts, non-DE clause scoping, contradictory DB persistence, dp1 promo attribution, solar PV bundles, and botanical/CO2 capsule taxonomy', async () => {
    const reconcileModule = req('../../../scripts/awin-reconcile.cjs');
    const { decorateAffiliateUrl } = await import('@/lib/utils/affiliate');

    const deal100 = makeDeal({ productId: 'awin:DE:adv19810:sofa-100', productName: 'Design Sofa Grau', merchantId: '19810', salePrice: 100, originalPrice: 100, discountPercent: 0, currency: 'EUR' });
    const deal10001 = makeDeal({ productId: 'awin:DE:adv19810:sofa-10001', productName: 'Design Sofa Grau', merchantId: '19810', salePrice: 100.01, originalPrice: 100.01, discountPercent: 0, currency: 'EUR' });
    const deal150 = makeDeal({ productId: 'awin:DE:adv19810:sofa-150', productName: 'Design Sofa Grau', merchantId: '19810', salePrice: 150, originalPrice: 150, discountPercent: 0, currency: 'EUR' });
    const deal2000 = makeDeal({ productId: 'awin:DE:adv19810:ebike-2000', productName: 'E-Bike Pro', merchantId: '19810', salePrice: 2000, originalPrice: 2000, discountPercent: 0, currency: 'EUR' });

    // 1. Abbreviated `max. Nachlass:` and post-exclusion `max. 50 € Ersparnis` caps clamp €2,000 item to €1,950
    for (const capTitle of [
      '10% Rabatt, max. 50 € Ersparnis',
      '10% Rabatt, max. Nachlass: 50 €',
      '10% Rabatt, ausgenommen Österreich, max. 50 € Ersparnis',
    ]) {
      const n = normalizePromotion({
        id: `cap-w16-${capTitle.slice(0, 12)}`,
        advertiserId: '19810',
        voucherCode: 'CAP50',
        title: capTitle,
        currency: 'EUR',
      });
      const promo = makePromo({
        promotionId: String(n?.promotion_id),
        advertiserId: '19810',
        code: 'CAP50',
        title: capTitle,
        discountType: n?.discount_type ?? 'percentage',
        discountValue: n?.discount_value ?? 10,
        currency: 'EUR',
      });
      expect(resolveVerifiedOffer({ deal: deal2000, promotions: [promo], baseUrl: 'https://dealradar.me' }).effectivePrice, capTitle).toBe(1950);
    }

    // 2. Comma-separated shared market lists (`DE, AT und CH:`, `Deutschland, Österreich:`) retain €150 floor
    for (const terms of [
      'Deutschland und Österreich: ab 150 EUR. MBW 50 EUR.',
      'DE, AT und CH: ab €150',
      'Deutschland, Österreich: ab 150 EUR. MBW 50 EUR.',
    ]) {
      const n = normalizePromotion({
        id: `mlist-${terms.slice(0, 8)}`,
        advertiserId: '19810',
        voucherCode: 'ML150',
        title: '10% Rabatt',
        terms,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(n?.min_spend, terms).toBe(150);
      const promo = makePromo({
        promotionId: String(n?.promotion_id),
        advertiserId: '19810',
        code: 'ML150',
        title: '10% Rabatt',
        terms,
        discountType: 'percentage',
        discountValue: 10,
        minSpend: n?.min_spend ?? null,
        currency: 'EUR',
      });
      expect(resolveVerifiedOffer({ deal: deal100, promotions: [promo], baseUrl: 'https://dealradar.me' }).effectivePrice, terms).toBe(100);
      expect(resolveVerifiedOffer({ deal: deal150, promotions: [promo], baseUrl: 'https://dealradar.me' }).effectivePrice, terms).toBe(135);
    }

    // 3. Colon-separated strict comparator (`Bestellwert: über 100 €`) and VAT abbreviation (`Mindestbestellwert (inkl. MwSt.) 150 €`)
    const colonOverNorm = normalizePromotion({
      id: 'colon-over-100',
      advertiserId: '19810',
      voucherCode: 'OVER100',
      title: '10% Rabatt',
      terms: 'Bestellwert: über 100 €',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(colonOverNorm?.min_spend).toBe(100.01);
    const colonOverPromo = makePromo({
      promotionId: 'colon-over-100',
      advertiserId: '19810',
      code: 'OVER100',
      title: '10% Rabatt',
      terms: 'Bestellwert: über 100 €',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: colonOverNorm?.min_spend ?? null,
      currency: 'EUR',
    });
    expect(resolveVerifiedOffer({ deal: deal100, promotions: [colonOverPromo], baseUrl: 'https://dealradar.me' }).effectivePrice).toBe(100);
    expect(resolveVerifiedOffer({ deal: deal10001, promotions: [colonOverPromo], baseUrl: 'https://dealradar.me' }).effectivePrice).toBe(90.01);

    const vatMinNorm = normalizePromotion({
      id: 'vat-min-150',
      advertiserId: '19810',
      voucherCode: 'VAT150',
      title: '10% Rabatt',
      terms: 'Mindestbestellwert (inkl. MwSt.) 150 €',
      discountType: 'percentage',
      discountValue: 10,
      currency: 'EUR',
    });
    expect(vatMinNorm?.min_spend).toBe(150);
    const vatMinPromo = makePromo({
      promotionId: 'vat-min-150',
      advertiserId: '19810',
      code: 'VAT150',
      title: '10% Rabatt',
      terms: 'Mindestbestellwert (inkl. MwSt.) 150 €',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: vatMinNorm?.min_spend ?? null,
      currency: 'EUR',
    });
    expect(resolveVerifiedOffer({ deal: deal100, promotions: [vatMinPromo], baseUrl: 'https://dealradar.me' }).effectivePrice).toBe(100);
    expect(resolveVerifiedOffer({ deal: deal150, promotions: [vatMinPromo], baseUrl: 'https://dealradar.me' }).effectivePrice).toBe(135);

    // 4. Negated foreign market in title (`20% Rabatt (nicht für AT)`) matches German products in BOTH TS and CJS matchers
    const negAtNorm = normalizePromotion({
      id: 'neg-at-match',
      advertiserId: '19810',
      voucherCode: 'DE20',
      title: '20% Rabatt (nicht für AT)',
      currency: 'EUR',
    });
    const negAtPromo = makePromo({
      promotionId: 'neg-at-match',
      advertiserId: '19810',
      code: 'DE20',
      title: '20% Rabatt (nicht für AT)',
      discountType: negAtNorm?.discount_type ?? null,
      discountValue: negAtNorm?.discount_value ?? null,
      currency: negAtNorm?.currency ?? 'EUR',
    });
    expect(isPromotionApplicableToDeal(deal100, negAtPromo)).toBe(true);
    expect(cjsPromoMatch.isPromotionApplicableToDeal(deal100, negAtPromo)).toBe(true);
    expect(resolveVerifiedOffer({ deal: deal100, promotions: [negAtPromo], baseUrl: 'https://dealradar.me' }).effectivePrice).toBe(80);

    // 5. Order-independent coordinated market locks AND clause-scoped foreign-only locks
    for (const sharedOnly of ['Valid for Germany and Austria only', 'Valid for Austria and Germany only']) {
      const n = normalizePromotion({
        id: `shared-only-${sharedOnly.slice(10, 18)}`,
        advertiserId: '19810',
        voucherCode: 'DEAT',
        title: '10% Rabatt',
        terms: sharedOnly,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(n?.currency, sharedOnly).toBe('EUR');
      expect(n?.discount_value, sharedOnly).toBe(10);
    }
    for (const lockedForeign of [
      'Nur gültig für Kunden aus Österreich. Lieferung nach Deutschland und Österreich möglich.',
      'Nur für Kunden aus Österreich. Versandkostenfrei ab 50 € innerhalb Deutschlands.',
      'Only valid for customers in Austria. Ships from Germany.',
    ]) {
      const n = normalizePromotion({
        id: `locked-at-${lockedForeign.slice(0, 12)}`,
        advertiserId: '19810',
        voucherCode: 'ATLOCK',
        title: '10% Rabatt',
        terms: lockedForeign,
        discountType: 'percentage',
        discountValue: 10,
        currency: 'EUR',
      });
      expect(n?.currency, lockedForeign).toBe('NON_DE');
      expect(n?.discount_value, lockedForeign).toBeNull();
    }

    // 6. Structured-only and percentage-accompanied contradictory fixed-vs-cap rows stay excluded after DB round-trip
    for (const rawContra of [
      {
        id: 'contra-struct',
        advertiserId: '19810',
        voucherCode: 'CSTRUCT',
        title: 'Aktion',
        terms: 'Maximaler Rabatt: €10',
        discountType: 'fixed',
        discountValue: 20,
        currency: 'EUR',
      },
      {
        id: 'contra-cotton',
        advertiserId: '19810',
        voucherCode: 'CCOTTON',
        title: '20 € Rabatt',
        terms: 'Maximaler Rabatt: €10. 100% Baumwolle.',
        currency: 'EUR',
      },
    ]) {
      const ingested = normalizePromotion(rawContra);
      expect(ingested?.discount_type, rawContra.id).toBeNull();
      expect(ingested?.discount_value, rawContra.id).toBeNull();
      expect(ingested?.status, rawContra.id).toBe('ineligible');
      // Even if a downstream row were forced to status:'active', persisted terms & text cap check fail closed!
      const persistedAsActive = makePromo({
        promotionId: String(ingested?.promotion_id),
        advertiserId: '19810',
        code: rawContra.voucherCode,
        title: rawContra.title,
        terms: ingested?.terms ?? rawContra.terms,
        discountType: ingested?.discount_type ?? null,
        discountValue: ingested?.discount_value ?? null,
        status: 'active',
        currency: 'EUR',
      });
      expect(isShopperOfferPromotion(persistedAsActive), rawContra.id).toBe(false);
      expect(partitionMerchantVoucherPromotions([persistedAsActive], Date.now()).active, rawContra.id).toHaveLength(0);
      expect(cjsPromoMatch.isPromotionApplicableToDeal(deal150, persistedAsActive), rawContra.id).toBe(false);
    }

    // 7. Product-level / variant-level / @id-object itemCondition AND 1-cent duplicate-SKU price conflicts fail closed
    for (const badConditionHtml of [
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', sku: 'SKU-U', itemCondition: 'https://schema.org/UsedCondition', offers: { '@type': 'Offer', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } })}</script>`,
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', sku: 'SKU-U', itemCondition: 'https://schema.org/RefurbishedCondition', offers: { '@type': 'Offer', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } })}</script>`,
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', sku: 'SKU-U', itemCondition: 'https://schema.org/DamagedCondition', offers: { '@type': 'Offer', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' } })}</script>`,
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', offers: { '@type': 'Offer', sku: 'SKU-U', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock', itemCondition: { '@id': 'https://schema.org/UsedCondition' } } })}</script>`,
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', sku: 'SKU-U', itemCondition: 'https://schema.org/UsedCondition', offers: { '@type': 'Offer', price: 100, priceCurrency: 'EUR', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition' } })}</script>`,
    ]) {
      expect(extractHtmlOfferState(badConditionHtml, { merchant_sku: 'SKU-U', sale_price: 100, currency: 'EUR' })).toEqual({
        error: 'no-price',
      });
    }
    for (const [p1, p2] of [
      [99.98, 99.99],
      [99.99, 100.0],
    ]) {
      const centConflictHtml = `<script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        offers: [
          { '@type': 'Offer', sku: 'SKU-CENT', price: p1, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
          { '@type': 'Offer', sku: 'SKU-CENT', price: p2, priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
        ],
      })}</script>`;
      expect(
        extractHtmlOfferState(centConflictHtml, { merchant_sku: 'SKU-CENT', sale_price: 100, currency: 'EUR' }),
        `${p1} vs ${p2}`,
      ).toEqual({ error: 'no-price' });
    }

    // 8. Reconcile: secondary deals lookup 503 omits product_id, normalizeAwinTransaction verifies digest equality, and dp1 promo reconciliation joins per promotion
    const secondaryFailPayloads: Record<string, unknown>[] = [];
    let dealsCall = 0;
    await reconcileModule.upsertTransactionsResilient(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [{ transaction_id: 'tx-stale-503', product_id: 'awin:DE:adv19810:stale', network: 'awin', commission_earned: 8, status: 'approved' }],
      async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          secondaryFailPayloads.push(JSON.parse(String(init.body))[0]);
          return new Response(null, { status: 201 });
        }
        if (url.includes('/deals?')) {
          dealsCall++;
          if (dealsCall === 1) return new Response('[]', { status: 200 });
          return new Response('db unavailable', { status: 503 });
        }
        if (url.includes('/transactions?')) {
          return new Response(JSON.stringify([{ transaction_id: 'tx-stale-503', product_id: 'awin:DE:adv19810:valid' }]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      },
    );
    expect(secondaryFailPayloads[0] && 'product_id' in secondaryFailPayloads[0]).toBe(false);

    const longPid = `awin:DE:adv19810:${'z'.repeat(58)}`;
    const clickTok = 'abc123def456';
    const opaqueRef = new URL(
      decorateAffiliateUrl({ shopUrl: 'https://www.awin1.com/', source: 'awin', productId: longPid, clickId: clickTok }),
    ).searchParams.get('clickref2');
    const badLookupNorm = reconcileModule.normalizeAwinTransaction(
      { id: 9991, advertiserId: 19810, commissionStatus: 'approved', commissionAmount: { amount: 5, currency: 'EUR' }, clickRefs: { clickRef2: opaqueRef } },
      { productIdByClickId: new Map([[clickTok, 'awin:DE:adv19810:wrong-product']]) },
    );
    expect(badLookupNorm.product_id).toBeNull();

    const dp1Url1 = decorateAffiliateUrl({ shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810', source: 'awin', category: 'voucher', channel: 'voucher', clickId: 'promoClickOne123456' });
    const dp1Url2 = decorateAffiliateUrl({ shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810', source: 'awin', category: 'voucher', channel: 'voucher', clickId: 'promoClickTwo654321' });
    const dp1Ref1 = new URL(dp1Url1).searchParams.get('clickref2');
    const dp1Ref2 = new URL(dp1Url2).searchParams.get('clickref2');
    expect(dp1Ref1).toBe('dp1:promoClickOne123456');
    expect(dp1Ref2).toBe('dp1:promoClickTwo654321');
    const resolvedPromoTxs = await reconcileModule.resolveOpaqueTransactionReferences(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [
        { transaction_id: 'tx-p1', advertiser_id: '19810', clickref2: dp1Ref1, product_id: null, commission_earned: 10, currency: 'EUR', status: 'approved' },
        { transaction_id: 'tx-p2', advertiser_id: '19810', clickref2: dp1Ref2, product_id: null, commission_earned: 4, currency: 'EUR', status: 'pending' },
      ],
      async (url: string) => {
        if (url.includes('/outbound_clicks?')) {
          return new Response(
            JSON.stringify([
              { click_id: 'promoClickOne123456', product_id: null, slug: 'promo:p1', advertiser_id: '19810' },
              { click_id: 'promoClickTwo654321', product_id: null, slug: 'promo:p2', advertiser_id: '19810' },
            ]),
            { status: 200 },
          );
        }
        return new Response('[]', { status: 200 });
      },
    );
    expect(resolvedPromoTxs._promoIdByTxId.get('tx-p1')).toBe('p1');
    expect(resolvedPromoTxs._promoIdByTxId.get('tx-p2')).toBe('p2');
    const promoSummary = reconcileModule.summarizePromotionLedger(
      resolvedPromoTxs,
      resolvedPromoTxs._promoIdByTxId,
      new Map([['p1', 5], ['p2', 3]]),
    );
    expect(promoSummary).toEqual([
      { promotionId: 'p1', clicks: 5, pendingEur: 0, approvedEur: 10, declinedEur: 0, transactions: 1 },
      { promotionId: 'p2', clicks: 3, pendingEur: 4, approvedEur: 0, declinedEur: 0, transactions: 1 },
    ]);

    // 9. Solar PV / multi-word cable accessory bundles never double capacity
    expect(parseEnergyWh('Powerstation 1024Wh, 2er Set 400W Photovoltaikmodule')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Akku USB-C auf USB-C Ladekabel')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2 Stück Batteriemodule')).toBe(2048);

    // 10. Non-medical CO2 capsules and hair/chain/fragrance/vanilla/sewing oils preserve their real feed categories
    expect(classifyCategory({ categoryName: 'Kitchen & Dining', productName: 'CO2 Kapseln 120 Stück', advertiserName: 'Shop' })).toEqual({ slug: 'home-garden', defaulted: false });
    expect(classifyCategory({ categoryName: 'Home & Garden > Kitchen & Dining', productName: 'CO2 Kapseln 120 Stück', advertiserName: 'Shop' })).toEqual({ slug: 'home-garden', defaulted: false });
    expect(classifyCategory({ categoryName: '', productName: 'CO2 Kapseln 120 Stück', advertiserName: 'Shop' }).slug).not.toBe('health');
    expect(classifyCategory({ categoryName: 'Hair Care', productName: 'Haaröl Tropfen 50ml', advertiserName: 'Shop' })).toEqual({ slug: 'beauty', defaulted: false });
    expect(classifyCategory({ categoryName: 'Bicycle Accessories', productName: 'Kettenöl Tropfen 100ml', advertiserName: 'Shop' })).toEqual({ slug: 'sports', defaulted: false });
    expect(classifyCategory({ categoryName: 'Home Fragrance', productName: 'Duftöl Tropfen', advertiserName: 'Shop' })).toEqual({ slug: 'beauty', defaulted: false });
    expect(classifyCategory({ categoryName: 'Food', productName: 'Vanilleextrakt Pulver', advertiserName: 'Shop' })).toEqual({ slug: 'food-grocery', defaulted: false });
    expect(classifyCategory({ categoryName: 'Home & Garden', productName: 'Nähmaschinenöl Tropfen', advertiserName: 'Shop' })).toEqual({ slug: 'home-garden', defaulted: false });
  });

  it('keeps parenthesised caps after exclusions, bath/fragrance capsules in their feed category, and set/plus storage bundles accurate', () => {
    const deal2000 = makeDeal({ productId: 'awin:DE:adv19810:paren-2000', productName: 'E-Bike Trekking', merchantId: '19810', salePrice: 2000, originalPrice: 2000, discountPercent: 0, currency: 'EUR' });
    for (const title of [
      '10% Rabatt, ausgenommen Sale-Artikel (max. 50 € Ersparnis)',
      '10% Rabatt, nicht gültig für Zubehör (maximal 50 € Nachlass)',
    ]) {
      const promo = makePromo({ promotionId: `paren-${title.length}`, advertiserId: '19810', code: 'PAREN50', title, discountType: 'percentage', discountValue: 10, currency: 'EUR' });
      expect(resolveVerifiedOffer({ deal: deal2000, promotions: [promo], baseUrl: 'https://dealradar.me' }).effectivePrice, title).toBe(1950);
      expect(cjsPromoMatch.computeVoucherSavings(2000, promo, 'EUR'), title).toBe(50);
    }

    expect(classifyCategory({ categoryName: 'Beauty', productName: 'Badeöl Kapseln 20 Stück', advertiserName: 'Shop' })).toEqual({ slug: 'beauty', defaulted: false });
    expect(classifyCategory({ categoryName: 'Home & Garden', productName: 'Duftöl Kapseln 20 Stück', advertiserName: 'Shop' })).toEqual({ slug: 'home-garden', defaulted: false });
    expect(classifyCategory({ categoryName: '', productName: 'Badeöl Kapseln 20 Stück', advertiserName: 'Shop' }).slug).not.toBe('health');
    expect(classifyCategory({ categoryName: '', productName: 'Oreganoöl Kapseln 60 Stück', advertiserName: 'Shop' })).toEqual({ slug: 'health', defaulted: false });
    expect(classifyCategory({ categoryName: '', productName: 'Brokkoliextrakt Tabletten', advertiserName: 'Shop' })).toEqual({ slug: 'health', defaulted: false });

    expect(parseEnergyWh('2er Set EcoFlow Delta 2 Powerstation 1024Wh')).toBe(2048);
    expect(parseEnergyWh('Powerstation 1024Wh + 2er Set Erweiterungsakku 1024Wh')).toBe(3072);
    expect(parseEnergyWh('EcoFlow Delta 2 1024Wh + Extra Battery 1024Wh')).toBe(2048);
    expect(parseEnergyWh('2er Set Balkonkraftwerk 800W mit 1024Wh Speicher')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1024Wh, 2er Set 400W Photovoltaikmodule')).toBe(1024);
    expect(parseEnergyWh('Anker SOLIX Solarbank 1,6 kWh + 2 Stück Solarpanel')).toBe(1600);
  });
});
