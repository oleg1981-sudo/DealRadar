import { describe, it, expect } from 'vitest';
import { computeExpectedYieldScore, diversifyByMerchant, isJunkOffer } from './deal-yield';

describe('deal-yield scoring & diversity', () => {
  it('quarantines sub-2 EUR items and unverified >85% discounts', () => {
    expect(isJunkOffer({ salePrice: 0.49, discountPercent: 50 })).toBe(true);
    expect(isJunkOffer({ salePrice: 99, discountPercent: 95, lastVerified: null, referencePriceBasis: null })).toBe(true);
    expect(isJunkOffer({ salePrice: 449, discountPercent: 25, lastVerified: '2026-12-16T00:00:00Z' })).toBe(false);
  });

  it('ranks €450 hardware substantially above €12 spare parts', () => {
    const nas = computeExpectedYieldScore({ salePrice: 449, discountPercent: 20 }, 8);
    const spare = computeExpectedYieldScore({ salePrice: 12, discountPercent: 60 }, 8);
    expect(nas).toBeGreaterThan(20);
    expect(spare).toBeLessThan(0.5);
    expect(nas).toBeGreaterThan(spare * 20);
  });

  it('caps any single merchant at maxPerMerchant within the top slots without dropping deals', () => {
    const items = Array.from({ length: 16 }, (_, i) => ({
      id: i,
      merchantId: i < 10 ? 'gsmnet' : `m-${i}`,
      shopName: i < 10 ? 'GSMnet' : `Shop ${i}`,
    }));
    const diversified = diversifyByMerchant(items, { maxPerMerchant: 2, topSlots: 8 });
    expect(diversified).toHaveLength(16);
    const top8Gsm = diversified.slice(0, 8).filter((x) => x.merchantId === 'gsmnet');
    expect(top8Gsm).toHaveLength(2);
  });
});
