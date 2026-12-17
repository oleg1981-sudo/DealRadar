import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizePromotion,
  inferDiscount,
  inferMinSpend,
  parseRevokeArgs,
  mergeWithRevocations,
} = require('../../../scripts/sync-awin-promotions.cjs');
const {
  splitDateWindows,
  normalizeAwinTransaction,
  summarizeLedger,
  extractCommissionBounds,
} = require('../../../scripts/awin-reconcile.cjs');

describe('sync-awin-promotions & revocation tombstones', () => {
  it('normalizes active AWIN voucher promotions and extracts discount values', () => {
    const promo = normalizePromotion(
      {
        promotionId: '777',
        advertiser: { id: 19810, name: 'SharkNinja DE' },
        voucher: { code: 'LUFT129', exclusive: true },
        title: '12% Rabatt auf Luftreiniger',
        endDate: '2026-12-31T23:59:59Z',
      },
      '2026-12-17T00:00:00Z',
    );
    expect(promo).toMatchObject({
      promotion_id: '777',
      advertiser_id: '19810',
      code: 'LUFT129',
      discount_type: 'percentage',
      discount_value: 12,
      attributable: true,
      status: 'active',
    });

    // Also accept flat Retrieve Offers response fields (voucherCode, advertiserName, exclusive).
    const flatPromo = normalizePromotion(
      {
        id: 987654321,
        advertiserId: 127459,
        advertiserName: 'Renogy DE',
        title: '10% Solar Code',
        type: 'voucher',
        voucherCode: 'RENOGY10',
        exclusive: true,
        url: 'https://www.awin1.com/cread.php?awinmid=127459',
        endDate: '2026-12-31T23:59:59Z',
      },
      '2026-12-17T00:00:00Z',
    );
    expect(flatPromo).toMatchObject({
      promotion_id: '987654321',
      advertiser_id: '127459',
      advertiser_name: 'Renogy DE',
      code: 'RENOGY10',
      attributable: true,
      discount_type: 'percentage',
      discount_value: 10,
      status: 'active',
    });
  });

  it('prevents cancelled codes like XMAS12 from ever reverting back to active', () => {
    const revocations = parseRevokeArgs(['--revoke-codes=19810:xmas12']);
    const incoming = [
      normalizePromotion(
        {
          promotionId: '999',
          advertiser: { id: 19810, name: 'SharkNinja DE' },
          voucher: { code: 'XMAS12', exclusive: false },
          title: '12% Festtagsrabatt',
          endDate: '2026-12-31T23:59:59Z',
        },
        '2026-12-17T00:00:00Z',
      ),
      normalizePromotion(
        {
          promotionId: '1000',
          advertiser: { id: 19810, name: 'SharkNinja DE' },
          voucher: { code: 'BU159', exclusive: false },
          title: 'Bodenpflege Angebot Code BU159 (10€)',
          endDate: '2026-12-31T23:59:59Z',
        },
        '2026-12-17T00:00:00Z',
      ),
    ];

    const merged = mergeWithRevocations(incoming, [], revocations, '2026-12-17T01:00:00Z');
    const xmas = merged.find((p: { code: string }) => p.code === 'XMAS12');
    const bu = merged.find((p: { code: string }) => p.code === 'BU159');
    expect(xmas.status).toBe('revoked');
    expect(bu.status).toBe('active');
  });

  it('extracts code-specific discounts, minSpend thresholds, and strips placeholder terms from live AWIN copy', () => {
    expect(
      inferDiscount('Black Friday Ansturm: Bis zu 800 € Rabatt + Exklusiver -15 € Code: BLACK15AF!'),
    ).toEqual({ type: 'fixed', value: 15 });
    expect(inferMinSpend('Neukunden-Gutschein 40€ ab 180€ MBW')).toBe(180);
    expect(inferMinSpend('5% Rabatt auf das gesamte Sortiment ab 35,00 € Bestellwert')).toBe(35);

    const promo = normalizePromotion(
      {
        promotionId: 4212299,
        advertiser: { id: 19810, name: 'SharkNinja DE' },
        title: '100€ Rabatt auf Shark Freestyle Max SV2002EU',
        description: 'Für nur 99,99€: Shark Freestyle Max SV2002EU',
        terms: 'x',
        voucher: { code: 'SAUBER99', exclusive: false, attributable: false },
        endDate: '2026-12-31T22:59:00+00:00',
      },
      '2026-12-17T12:00:00Z',
    );
    expect(promo.discount_type).toBe('fixed');
    expect(promo.discount_value).toBe(100);
    expect(promo.terms).toBeNull();
  });
});

describe('awin-reconcile helpers', () => {
  it('extracts percentage bounds from programmedetails.commissionRange with commissiongroups fallback', () => {
    expect(
      extractCommissionBounds(
        { commissionRange: [{ min: 1, max: 3, type: 'percentage' }] },
        null,
      ),
    ).toEqual({ minPct: 1, maxPct: 3 });

    expect(
      extractCommissionBounds(
        { commissionRange: [{ min: 5, max: 10, type: 'amount' }] },
        { commissionGroups: [{ percentage: 4 }, { percentage: 8 }] },
      ),
    ).toEqual({ minPct: 4, maxPct: 8 });
  });
  it('splits 180 days into <= 31-day windows and computes advertiser P&L summary', () => {
    const windows = splitDateWindows('2026-06-20T00:00:00Z', '2026-12-17T00:00:00Z', 31);
    expect(windows.length).toBe(6);

    const tx = normalizeAwinTransaction({
      id: 9001,
      advertiserId: 127459,
      commissionStatus: 'approved',
      commissionAmount: { amount: 36.5, currency: 'EUR' },
      saleAmount: { amount: 456.25, currency: 'EUR' },
      clickRefs: { clickRef: 'dealradar_DE_electronics_aa', clickRef2: 'awin:DE:adv127459:1', clickRef4: 'mcp' },
    });
    expect(tx.commission_earned).toBe(36.5);
    expect(tx.clickref4).toBe('mcp');
    expect(tx.product_id).toBe('awin:DE:adv127459:1');

    const summary = summarizeLedger([tx], new Map([['127459', 25]]));
    expect(summary[0]).toMatchObject({
      advertiserId: '127459',
      clicks: 25,
      approvedEur: 36.5,
      epcEur: 1.46,
    });
  });
});

describe('awin-programmes-sync brand safety & economics policy', () => {
  const { policy } = require('../../../scripts/awin-programmes-sync.cjs');

  it('hard-blocks adult, CBD, and gambling programmes', () => {
    expect(policy({ programme_id: 19024, name: 'Sedusia CH', country_code: 'DE', currency_code: 'EUR' }).verdict).toBe('skip');
    expect(policy({ programme_id: 131962, name: 'Magic Farmers DE', country_code: 'DE', currency_code: 'EUR' }).verdict).toBe('skip');
    expect(policy({ programme_id: 99999, name: 'Online Casino DE', country_code: 'DE', currency_code: 'EUR' }).score).toBe(0);
  });

  it('scores high-EV DE hardware programmes for immediate application', () => {
    const res = policy({
      programme_id: 127459,
      name: 'Renogy DE LiFePO4 Solar',
      description: 'Solar batteries and inverters for camper vans.',
      country_code: 'DE',
      currency_code: 'EUR',
      display_url: 'https://de.renogy.com',
      commission_max_pct: 8,
      est_aov: 500,
    });
    expect(res.verdict).toBe('apply');
    expect(res.score).toBeGreaterThanOrEqual(80);
  });
});
