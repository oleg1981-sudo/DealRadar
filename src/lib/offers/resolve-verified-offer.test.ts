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

  it('unlocks verified 90-day low status only once >= 21 distinct observed days exist', () => {
    const history21 = Array.from({ length: 21 }, (_, i) => ({
      day: `2026-11-${String(i + 1).padStart(2, '0')}`,
      salePrice: 149.99,
    }));
    const summary = resolveVerifiedOffer({
      deal: baseDeal(),
      history: history21,
      promotions: [],
      baseUrl: 'https://dealradar.me',
    });
    expect(summary.observedDays).toBe(21);
    expect(summary.isVerifiedHistoricalLow).toBe(true);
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
});
