import { describe, it, expect } from 'vitest';
import {
  computeExpectedYieldScore,
  diversifyByMerchant,
  extractAdvertiserId,
  isJunkOffer,
  rankDealsByYield,
} from './deal-yield';
import type { ProgrammeKpis } from '@/lib/db/programmes.repo';

describe('deal-yield scoring & diversity', () => {
  it('quarantines sub-2 EUR items and unverified >85% discounts', () => {
    expect(isJunkOffer({ salePrice: 0.49, discountPercent: 50 })).toBe(true);
    expect(isJunkOffer({ salePrice: 99, discountPercent: 95, lastVerified: null, referencePriceBasis: null })).toBe(true);
    expect(isJunkOffer({ salePrice: 449, discountPercent: 25, lastVerified: '2026-12-16T00:00:00Z' })).toBe(false);
  });

  it('preserves numeric commissionPct overload and ranks €450 hardware above €12 spare parts', () => {
    const nas = computeExpectedYieldScore({ salePrice: 449, discountPercent: 20 }, 8);
    const spare = computeExpectedYieldScore({ salePrice: 12, discountPercent: 60 }, 8);
    expect(nas).toBeGreaterThan(20);
    expect(spare).toBeLessThan(0.5);
    expect(nas).toBeGreaterThan(spare * 20);
  });

  it('ranks high-EPC/high-commission ProgrammeKpis deals above low-EPC GSMnet-class deals', () => {
    const highEpcKpi: ProgrammeKpis = {
      programmeId: '127459',
      commissionMinPct: 6,
      commissionMaxPct: 10,
      approvalRate: 95,
      epcEur: 1.2,
    };
    const lowEpcKpi: ProgrammeKpis = {
      programmeId: '127701',
      commissionMinPct: 3,
      commissionMaxPct: 4,
      approvalRate: 70,
      epcEur: 0.02, // < 0.05 triggers lowEpcPenalty (0.35)
    };

    const renogyDeal = {
      productId: 'awin:DE:adv127459:battery-200ah',
      merchantId: null,
      shopName: 'Renogy DE',
      salePrice: 200,
      discountPercent: 20,
    };
    const gsmnetDeal = {
      productId: 'awin:DE:adv127701:flexcable-99',
      merchantId: '127701',
      shopName: 'GSMnet DE',
      salePrice: 200,
      discountPercent: 20,
    };

    expect(extractAdvertiserId(renogyDeal)).toBe('127459');
    expect(extractAdvertiserId(gsmnetDeal)).toBe('127701');

    const renogyScore = computeExpectedYieldScore(renogyDeal, highEpcKpi);
    const gsmScore = computeExpectedYieldScore(gsmnetDeal, lowEpcKpi);
    expect(renogyScore).toBeGreaterThan(gsmScore * 5);

    const kpiMap = new Map<string, ProgrammeKpis>([
      ['127459', highEpcKpi],
      ['127701', lowEpcKpi],
    ]);
    const ranked = rankDealsByYield([gsmnetDeal, renogyDeal], { kpiMap });
    expect(ranked[0].productId).toBe(renogyDeal.productId);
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
