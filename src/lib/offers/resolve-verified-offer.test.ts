import { describe, it, expect } from 'vitest';
import { resolveVerifiedOffer } from './resolve-verified-offer';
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
});
