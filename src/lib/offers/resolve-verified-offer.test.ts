import { describe, it, expect } from 'vitest';
import { resolveVerifiedOffer, isPromotionApplicableToDeal } from './resolve-verified-offer';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

function baseDeal(over: Partial<NormalizedDeal> = {}): NormalizedDeal {
  return {
    productId: 'awin:DE:adv19810:wd210',
    productName: 'Shark HydroVac WD210EU',
    shopName: 'SharkNinja DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
    shopLogoUrl: null,
    originalPrice: 199.99,
    salePrice: 149.99,
    discountPercent: 25,
    referencePriceBasis: 'uvp',
    currency: 'EUR',
    category: 'home-garden',
    brand: 'Shark',
    imageUrl: null,
    gallery: null,
    description: 'Hard floor cleaner.',
    merchantUrl: 'https://sharkclean.de/wd210',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-16T10:00:00.000Z',
    lastVerified: '2026-12-17T05:00:00.000Z',
    lastVerifyOutcome: 'ok-live',
    slug: 'shark-hydrovac-wd210eu-awin-1',
    eanCode: null,
    upcCode: null,
    mpn: 'WD210EU',
    modelNumber: null,
    historicalLowPrice: 149.99,
    merchantId: '19810',
    affiliateSubid: null,
    hidden: false,
    ...over,
  };
}

function makePromo(over: Partial<MerchantPromotion> = {}): MerchantPromotion {
  return {
    promotionId: 'p1',
    advertiserId: '19810',
    advertiserName: 'SharkNinja DE',
    code: 'LUFT129',
    title: '12% Extra-Rabatt',
    description: null,
    discountType: 'percentage',
    discountValue: 12,
    minSpend: 100,
    currency: 'EUR',
    attributable: true,
    deeplink: null,
    terms: 'Gültig bis 31.12.2026',
    startsAt: '2026-12-01T00:00:00Z',
    endsAt: '2026-12-31T23:59:59Z',
    status: 'active',
    source: 'awin_api',
    ...over,
  };
}

describe('resolveVerifiedOffer', () => {
  it('suppresses revoked codes (e.g. XMAS12) while applying valid active vouchers and bounding cache TTL', () => {
    const soon = new Date('2026-12-17T00:20:00Z');
    const summary = resolveVerifiedOffer({
      deal: baseDeal(),
      history: Array.from({ length: 10 }, (_, i) => ({ day: `2026-12-${String(i + 1).padStart(2, '0')}`, salePrice: 149.99 })),
      promotions: [
        makePromo({ promotionId: 'rev', code: 'XMAS12', discountValue: 20, status: 'revoked' }),
        makePromo({ promotionId: 'stale-dup', code: 'XMAS12', discountValue: 20, status: 'active' }),
        makePromo({ promotionId: 'ok', code: 'LUFT129', discountValue: 10, endsAt: '2026-12-17T00:35:00Z' }),
      ],
      baseUrl: 'https://dealradar.me',
      now: soon,
    });

    expect(summary.referenceBasis).toBe('uvp');
    expect(summary.isVerifiedHistoricalLow).toBe(false); // 10 observed days < 21 required
    expect(summary.bestVoucher?.code).toBe('LUFT129');
    expect(summary.effectivePrice).toBe(134.99);
    expect(summary.cacheTtlSeconds).toBe(900); // 15 minutes until voucher expiry
    expect(summary.checkedAt).toBe('2026-12-17T05:00:00.000Z');
    expect(summary.goUrl('mcp')).toBe('https://dealradar.me/go/shark-hydrovac-wd210eu-awin-1?c=mcp');
  });

  it('unlocks verified 90-day low status only once >= 21 distinct observed days exist AND actual price movement occurred', () => {
    const history21Moved = Array.from({ length: 21 }, (_, i) => ({
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      salePrice: i === 0 ? 179.99 : 149.99,
    }));
    const summary = resolveVerifiedOffer({
      deal: baseDeal(),
      history: history21Moved,
      promotions: [],
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-18T12:00:00Z'),
    });
    expect(summary.observedDays).toBe(21);
    expect(summary.isVerifiedHistoricalLow).toBe(true);

    // Flat 21-day price with zero observed price movement must NOT claim a verified 90-day low under PAngV § 11.
    const flatHistory21 = Array.from({ length: 21 }, (_, i) => ({
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      salePrice: 149.99,
    }));
    const flatSummary = resolveVerifiedOffer({
      deal: baseDeal(),
      history: flatHistory21,
      promotions: [],
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-18T12:00:00Z'),
    });
    expect(flatSummary.observedDays).toBe(21);
    expect(flatSummary.isVerifiedHistoricalLow).toBe(false);
  });

  it('scopes SKU/model-specific and bundle vouchers accurately so unrelated products never show false discounts', () => {
    const hydrovac = baseDeal({
      productName: 'Shark HydroVac kabelloser 3-in-1 Nass- und Trockensauger WD210EU',
      salePrice: 299.99,
      originalPrice: 349.99,
      mpn: 'WD210EU',
    });
    const wrongSkuPromo = makePromo({
      promotionId: 'sv2002',
      code: 'SAUBER99',
      title: '100€ Rabatt auf Shark Freestyle Max SV2002EU',
      description: 'Für nur 99,99€: Shark Freestyle Max SV2002EU',
      discountType: 'fixed',
      discountValue: 100,
      minSpend: null,
    });
    const matchingSkuPromo = makePromo({
      promotionId: 'wd210',
      code: 'XMAS149',
      title: '150€ Rabatt auf Shark HydroVac kabelloser 3-in-1 Nass- und Trockensauger WD210EU',
      description: 'Für nur 149,99: Shark HydroVac kabelloser 3-in-1 Nass- und Trockensauger WD210EU',
      discountType: 'fixed',
      discountValue: 150,
      minSpend: null,
    });
    const bundlePromo = makePromo({
      promotionId: 'bundle3',
      code: 'SOMMERFIT25',
      title: 'Kaufe 3 - spare 25%',
      description: 'Beim Kauf von 3 Produkten aus der Kategorie Energie & Fokus',
      discountType: 'percentage',
      discountValue: 25,
      minSpend: null,
    });

    expect(isPromotionApplicableToDeal(hydrovac, wrongSkuPromo)).toBe(false);
    expect(isPromotionApplicableToDeal(hydrovac, matchingSkuPromo)).toBe(true);
    expect(isPromotionApplicableToDeal(hydrovac, bundlePromo)).toBe(false);

    const renogySolar2400 = baseDeal({
      productId: 'awin:DE:adv127459:1',
      productName: 'Renogy Plug-In Solar 2400 Balkonkraftwerk Batteriespeicher 2.4kWh',
      shopName: 'Renogy DE',
      brand: 'Renogy',
      merchantId: '127459',
      salePrice: 1299,
      originalPrice: 1499,
      mpn: null,
      slug: 'renogy-plug-in-solar-2400-balkonkraftwerk',
    });
    const renogyOtherBattery = baseDeal({
      productId: 'awin:DE:adv127459:2',
      productName: 'Renogy 12V 100Ah Core Mini LiFePO4 Batterie',
      shopName: 'Renogy DE',
      brand: 'Renogy',
      merchantId: '127459',
      salePrice: 349,
      originalPrice: 399,
      mpn: null,
      slug: 'renogy-12v-100ah-core-mini-lifepo4',
    });
    const solar2400Promo = makePromo({
      promotionId: 'r1',
      advertiserId: '127459',
      code: 'AFFSolar2400',
      title: 'Get 6% OFF on Renogy plug in 2400 balkonkraftwerk batteriespeicher',
      discountType: 'percentage',
      discountValue: 6,
      minSpend: null,
    });
    const sitewideRenogy = makePromo({
      promotionId: 'r2',
      advertiserId: '127459',
      code: 'AFFRNGAWDE',
      title: '5 % auf alle Produkte im Renogy mit dem',
      discountType: 'percentage',
      discountValue: 5,
      minSpend: null,
    });
    const reserveMiniPromo = makePromo({
      promotionId: 'r3',
      advertiserId: '127459',
      code: 'AFFRMS',
      title: 'Get Extra 15% OFF on Selected Renogy Reserve Mini Smart 3214Ah/200Ah LiFePO4 Battery',
      discountType: 'percentage',
      discountValue: 15,
      minSpend: null,
    });
    const spotCleanerPromo = makePromo({
      promotionId: 'spot10',
      advertiserId: '19810',
      code: 'SPOT10',
      title: '10% Rabatt auf alle Teppich- und Fleckenreiniger',
      discountType: 'percentage',
      discountValue: 10,
      minSpend: null,
    });

    expect(isPromotionApplicableToDeal(hydrovac, spotCleanerPromo)).toBe(false);
    expect(isPromotionApplicableToDeal(renogyOtherBattery, reserveMiniPromo)).toBe(false);

    const solarRes = resolveVerifiedOffer({
      deal: renogySolar2400,
      promotions: [solar2400Promo, reserveMiniPromo, sitewideRenogy],
      baseUrl: 'https://dealradar.me',
    });
    expect(solarRes.bestVoucher?.code).toBe('AFFSolar2400');

    const otherRes = resolveVerifiedOffer({
      deal: renogyOtherBattery,
      promotions: [solar2400Promo, reserveMiniPromo, sitewideRenogy],
      baseUrl: 'https://dealradar.me',
    });
    expect(otherRes.bestVoucher?.code).toBe('AFFRNGAWDE');
  });

  it('prevents cross-tier and cross-generation voucher bleed (Pro vs Ultra, Gen 1 vs Gen 2, 2. Generation vs 3rd)', () => {
    const artistUltra16 = baseDeal({
      productId: 'awin:DE:adv44051:ultra16',
      productName: 'Artist Ultra 16 Grafikdisplay',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 699,
      originalPrice: 799,
      mpn: null,
      slug: 'xppen-artist-ultra-16-grafikdisplay',
    });
    const artistPro16Gen1 = baseDeal({
      productId: 'awin:DE:adv44051:pro16g1',
      productName: 'XPPen Artist Pro 16 Zeichenpad',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 399,
      originalPrice: 449,
      mpn: null,
      slug: 'xppen-artist-pro-16',
    });
    const artistPro16Gen2 = baseDeal({
      productId: 'awin:DE:adv44051:pro16g2',
      productName: 'Artist Pro 16 (Gen 2) 16K Display',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 499,
      originalPrice: 599,
      mpn: null,
      slug: 'xppen-artist-pro-16-gen-2',
    });
    const artistPro14Gen2 = baseDeal({
      productId: 'awin:DE:adv44051:pro14g2',
      productName: 'Artist Pro 14 (Gen 2) Grafikdisplay',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 359,
      originalPrice: 419,
      mpn: null,
      slug: 'xppen-artist-pro-14-gen-2',
    });
    const artist16Gen2 = baseDeal({
      productId: 'awin:DE:adv44051:a16g2',
      productName: 'Artist 16 (2. Generation) Zeichenmonitor',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 279,
      originalPrice: 329,
      mpn: null,
      slug: 'xppen-artist-16-2-generation',
    });
    const artist16Gen3 = baseDeal({
      productId: 'awin:DE:adv44051:a16g3',
      productName: 'Artist 16 3rd Grafiktablett',
      shopName: 'XPPen DE',
      brand: 'XPPen',
      merchantId: '44051',
      salePrice: 319,
      originalPrice: 369,
      mpn: null,
      slug: 'xppen-artist-16-3rd',
    });

    const pro16Gen2Promo = makePromo({
      promotionId: 'xp1',
      advertiserId: '44051',
      code: 'AWAP16G23P',
      title: '16€ Rabatt auf Artist Pro 16 Gen 2 mit dem Code AWAP16G23P',
      discountType: 'fixed',
      discountValue: 16,
      minSpend: null,
    });
    const ultra16Promo = makePromo({
      promotionId: 'xp2',
      advertiserId: '44051',
      code: 'AWAU1618P',
      title: '18€ Rabatt auf Artist Ultra 16 mit dem Code AWAU1618P',
      discountType: 'fixed',
      discountValue: 18,
      minSpend: null,
    });
    const ultra14Promo = makePromo({
      promotionId: 'xp3',
      advertiserId: '44051',
      code: 'AWAU1420P',
      title: '20€ Rabatt auf Artist Ultra 14 mit dem Code AWAU1420P',
      discountType: 'fixed',
      discountValue: 20,
      minSpend: null,
    });
    const a16Gen3Promo = makePromo({
      promotionId: 'xp4',
      advertiserId: '44051',
      code: 'AWA16X20',
      title: '20€ Rabatt auf Artist 16 3rd mit dem Code AWA16X20',
      discountType: 'fixed',
      discountValue: 20,
      minSpend: null,
    });

    expect(isPromotionApplicableToDeal(artistUltra16, pro16Gen2Promo)).toBe(false);
    expect(isPromotionApplicableToDeal(artistPro16Gen1, pro16Gen2Promo)).toBe(false);
    expect(isPromotionApplicableToDeal(artistPro16Gen2, pro16Gen2Promo)).toBe(true);
    expect(isPromotionApplicableToDeal(artistPro14Gen2, ultra14Promo)).toBe(false);
    expect(isPromotionApplicableToDeal(artist16Gen2, a16Gen3Promo)).toBe(false);
    expect(isPromotionApplicableToDeal(artist16Gen3, a16Gen3Promo)).toBe(true);

    const ultraResolved = resolveVerifiedOffer({
      deal: artistUltra16,
      promotions: [pro16Gen2Promo, ultra16Promo],
      baseUrl: 'https://dealradar.me',
    });
    expect(ultraResolved.bestVoucher?.code).toBe('AWAU1618P');
  });

  it('withholds conditional new-customer codes, enforces terms exclusions/caps, and never fabricates price provenance', () => {
    const petrus = baseDeal({
      productId: 'awin:h-petrus',
      productName: '2018 Château Petrus Pomerol 0,75L',
      shopName: 'Hawesko DE',
      brand: 'Château Petrus',
      merchantId: '14179',
      salePrice: 12828,
      originalPrice: 12828,
      discountPercent: 0,
      referencePriceBasis: null,
      lastVerified: null,
    });
    const nk3371 = makePromo({
      promotionId: 'nk3371',
      advertiserId: '14179',
      code: 'NK3371',
      title: '40€ für die erste Bestellung',
      terms: 'Der Gutschein ist nur für Neukunden ab einem Warenkorb von 180€ gültig. Nicht einlösbar auf: - Champagner - Spirituosen - Flaschen über 50,- EUR',
      discountType: 'fixed',
      discountValue: 40,
      minSpend: 180,
      endsAt: '2099-12-31T23:59:59Z',
    });
    const rockbrosNewCustomer = makePromo({
      promotionId: 'rb5',
      advertiserId: '14179',
      code: 'ROCKBROSEU5',
      title: '5% off sitewide',
      terms: 'New customers only.',
      discountType: 'percentage',
      discountValue: 5,
      minSpend: null,
      endsAt: '2099-12-31T23:59:59Z',
    });

    const petrusSummary = resolveVerifiedOffer({
      deal: petrus,
      promotions: [nk3371, rockbrosNewCustomer],
      baseUrl: 'https://dealradar.me',
    });
    expect(petrusSummary.bestVoucher).toBeNull();
    expect(petrusSummary.effectivePrice).toBe(12828);
    expect(petrusSummary.isLiveVerified).toBe(false);
    expect(petrusSummary.verifiedAt).toBeNull();

    // Unspecified referencePriceBasis must never fabricate 'observed_history' or 'merchant_previous'
    const unverifiedBasisDeal = baseDeal({
      referencePriceBasis: null,
      salePrice: 149.99,
      originalPrice: 199.99,
      discountPercent: 25,
    });
    const history25WithLowerPoint = Array.from({ length: 25 }, (_, i) => ({
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      salePrice: i === 5 ? 129.99 : 149.99,
    }));
    const basisSummary = resolveVerifiedOffer({
      deal: unverifiedBasisDeal,
      history: history25WithLowerPoint,
      promotions: [],
      baseUrl: 'https://dealradar.me',
    });
    expect(basisSummary.referenceBasis).toBeNull();
    expect(basisSummary.isVerifiedHistoricalLow).toBe(false);
  });

  it('rejects Round 2 adversarial model mismatches, terms-only scopes, compound/postfix exclusions, hidden deals, and stale verifications', () => {
    const larkM2S = baseDeal({
      productId: 'awin:DE:adv126458:m2s',
      productName: 'Hollyland Lark M2S Mikrofon',
      shopName: 'Hollyland DE',
      brand: 'Hollyland',
      merchantId: '126458',
      salePrice: 100,
      originalPrice: 125,
      discountPercent: 20,
      mpn: null,
      slug: 'hollyland-lark-m2s-mikrofon',
    });

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({ code: 'M2A', title: '10% auf Lark M2 Mikrofon', discountType: 'percentage', discountValue: 10, minSpend: null }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({ code: 'M2B', title: '10% auf alles', terms: 'Nur gültig für Lark M2.', discountType: 'percentage', discountValue: 10, minSpend: null }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({
          code: 'M2C',
          title: '10% auf alles',
          terms: 'Nicht gültig auf Geschenkgutscheine und Lark M2S.',
          discountType: 'percentage',
          discountValue: 10,
          minSpend: null,
        }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({
          code: 'SALE1',
          title: '10% Rabatt',
          terms: 'Gilt nicht auf reduzierte Artikel (z.B. Bundles ab 1.200 Euro).',
          discountType: 'percentage',
          discountValue: 10,
          minSpend: null,
        }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({
          code: 'SALE2',
          title: '10% Rabatt',
          terms: 'Sale-Artikel sind von der Aktion ausgeschlossen.',
          discountType: 'percentage',
          discountValue: 10,
          minSpend: null,
        }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({
          code: 'POST1',
          title: '10% Rabatt',
          terms: 'Hollyland Produkte sind ausgeschlossen.',
          discountType: 'percentage',
          discountValue: 10,
          minSpend: null,
        }),
      ),
    ).toBe(false);

    expect(
      isPromotionApplicableToDeal(
        larkM2S,
        makePromo({
          code: 'NEW1',
          title: '10% Neukundenaktion',
          terms: 'Nur für Erstbesteller bei Ihrer ersten Bestellung.',
          discountType: 'percentage',
          discountValue: 10,
          minSpend: null,
        }),
      ),
    ).toBe(false);

    // Hidden deal must never compute a discounted effectivePrice or bestVoucher
    const hiddenResolved = resolveVerifiedOffer({
      deal: { ...larkM2S, hidden: true },
      promotions: [makePromo({ code: 'HALLO', title: '10% auf alles', discountType: 'percentage', discountValue: 10, minSpend: null })],
      baseUrl: 'https://dealradar.me',
    });
    expect(hiddenResolved.bestVoucher).toBeNull();
    expect(hiddenResolved.effectivePrice).toBe(100);

    // Stale or failed verification must not claim isLiveVerified: true
    const failedVerify = resolveVerifiedOffer({
      deal: baseDeal({ lastVerified: '2026-12-17T10:00:00Z', lastVerifyOutcome: 'fetch-error' }),
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00Z'),
    });
    expect(failedVerify.isLiveVerified).toBe(false);
    expect(failedVerify.verifiedAt).toBeNull();

    const oldVerify = resolveVerifiedOffer({
      deal: baseDeal({ lastVerified: '2025-01-10T10:00:00Z', lastVerifyOutcome: 'ok-live' }),
      baseUrl: 'https://dealradar.me',
      now: new Date('2026-12-17T12:00:00Z'),
    });
    expect(oldVerify.isLiveVerified).toBe(false);
  });
});
