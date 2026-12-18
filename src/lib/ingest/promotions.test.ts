import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizePromotion,
  inferDiscount,
  inferMinSpend,
  parseGermanAmount,
  parseRevokeArgs,
  mergeWithRevocations,
} = require('../../../scripts/sync-awin-promotions.cjs');
const {
  mapStatus,
  splitDateWindows,
  normalizeAwinTransaction,
  summarizeLedger,
  extractCommissionBounds,
  upsertTransactionsResilient,
} = require('../../../scripts/awin-reconcile.cjs');
const {
  evaluateAllowlistLifecycle,
  isPromotionApplicableToDeal,
  computeVoucherSavings,
  matchAndUnlockAllowlistDeals,
} = require('../../../scripts/lib/promo-match.cjs');

describe('sync-awin-promotions & revocation tombstones', () => {
  it('normalizes active AWIN voucher promotions, separates exclusive from attributable, and extracts discount values', () => {
    const promo = normalizePromotion(
      {
        promotionId: '777',
        advertiser: { id: 19810, name: 'SharkNinja DE' },
        voucher: { code: 'LUFT129', exclusive: true, attributable: false },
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
      attributable: false,
      status: 'active',
    });

    // Also accept flat Retrieve Offers response fields (voucherCode, advertiserName, attributable).
    const flatPromo = normalizePromotion(
      {
        id: 987654321,
        advertiserId: 127459,
        advertiserName: 'Renogy DE',
        title: '10% Solar Code',
        type: 'voucher',
        voucherCode: 'RENOGY10',
        exclusive: true,
        attributable: true,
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

  it('repairs Windows-1252 / mojibake characters across advertiser_name, title, description, and terms', () => {
    const promo = normalizePromotion(
      {
        promotionId: '555',
        advertiser: { id: 14179, name: 'Nature\x92s Way DE' },
        voucher: { code: 'WINE10' },
        title: '10\x80 Rabatt \x96 Gr\u00fcner Veltliner',
        description: 'F\u00fcr Weinliebhaber \x93exklusiv\x94',
        terms: 'G\u00fcltig bis Ende Monat\x85',
        endDate: '2026-12-31T23:59:59Z',
      },
      '2026-12-17T00:00:00Z',
    );
    expect(promo.advertiser_name).toBe('Nature’s Way DE');
    expect(promo.title).toBe('10€ Rabatt – Grüner Veltliner');
    expect(promo.description).toBe('Für Weinliebhaber “exklusiv”');
    expect(promo.terms).toBe('Gültig bis Ende Monat…');
  });
});

describe('promo-match allowlist unlock & expiry lifecycle', () => {
  it('unlocks fresh allowlisted rows matching active promos, blocks stale feeds until verified, and re-hides expired/revoked promos', async () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const deals = [
      // Fresh SharkNinja DE (#19810) hidden row matching active promo -> UNLOCK
      {
        product_id: 'awin:DE:adv19810:hydrovac',
        product_name: 'Shark HydroVac WD210EU',
        shop_name: 'SharkNinja DE',
        merchant_id: '19810',
        sale_price: 149.99,
        original_price: 149.99,
        discount_percent: 0,
        hidden: true,
        description: 'Wet & dry cleaner.',
        last_verified: null,
        last_verify_outcome: null,
      },
      // Stale XPPen DE (#44051) without fresh verification -> SKIP (stays hidden)
      {
        product_id: 'awin:DE:adv44051:artist-stale',
        product_name: 'XPPen Artist Display 13.3 Pro',
        shop_name: 'XPPen DE',
        merchant_id: '44051',
        sale_price: 249,
        original_price: 249,
        discount_percent: 0,
        hidden: true,
        description: 'Pen display.',
        last_verified: '2026-12-01T00:00:00Z',
        last_verify_outcome: 'ok-live',
      },
      // Stale XPPen DE (#44051) freshly verified (<48h) with ok-live -> UNLOCK
      {
        product_id: 'awin:DE:adv44051:artist-fresh',
        product_name: 'XPPen Artist Display 16 Pro',
        shop_name: 'XPPen DE',
        merchant_id: '44051',
        sale_price: 349,
        original_price: 349,
        discount_percent: 0,
        hidden: true,
        description: '16-inch pen display.',
        last_verified: '2026-12-17T08:00:00Z',
        last_verify_outcome: 'no-discount',
      },
      // Previously unlocked Imou DE (#125816) whose promo expired/revoked -> RE-HIDE
      {
        product_id: 'awin:DE:adv125816:ranger-2c',
        product_name: 'Imou Ranger 2C Kamera',
        shop_name: 'Imou DE',
        merchant_id: '125816',
        sale_price: 99,
        original_price: 99,
        discount_percent: 0,
        hidden: false,
        description: 'Smart indoor camera.',
      },
    ];

    const promotions = [
      {
        promotion_id: 'p-shark',
        advertiser_id: '19810',
        code: 'SHARK10',
        title: '10% auf das gesamte Sortiment',
        discount_type: 'percentage',
        discount_value: 10,
        status: 'active',
        ends_at: '2026-12-31T23:59:59Z',
      },
      {
        promotion_id: 'p-xppen',
        advertiser_id: '44051',
        code: 'XP15',
        title: '15 EUR Rabatt auf Artist Display',
        discount_type: 'fixed',
        discount_value: 15,
        status: 'active',
        ends_at: '2026-12-31T23:59:59Z',
      },
      {
        promotion_id: 'p-imou-revoked',
        advertiser_id: '125816',
        code: 'IMOU10',
        title: '10% auf alle Kameras',
        discount_type: 'percentage',
        discount_value: 10,
        status: 'revoked',
        ends_at: '2026-12-31T23:59:59Z',
      },
    ];

    const lifecycle = evaluateAllowlistLifecycle(deals, promotions, {
      staleFeedAdvIds: new Set(['44051']),
      now,
    });
    expect(lifecycle.unlockIds).toEqual([
      'awin:DE:adv19810:hydrovac',
      'awin:DE:adv44051:artist-fresh',
    ]);
    expect(lifecycle.skippedStale).toBe(1);
    expect(lifecycle.rehideIds).toEqual(['awin:DE:adv125816:ranger-2c']);

    // Also test end-to-end matchAndUnlockAllowlistDeals PostgREST PATCHes with mock fetch
    const patches: { url: string; body: unknown }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        patches.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(null, { status: 204 });
      }
      if (url.includes('ops_metrics')) {
        return new Response(
          JSON.stringify([{ recorded_at: '2026-12-17T10:00:00Z', meta: { advertiserIds: ['44051'] } }]),
          { status: 200 },
        );
      }
      if (url.includes('merchant_promotions')) {
        return new Response(JSON.stringify(promotions), { status: 200 });
      }
      return new Response(JSON.stringify(deals), { status: 200 });
    };

    const summary = await matchAndUnlockAllowlistDeals({
      supabaseUrl: 'https://supa.example.co',
      serviceRoleKey: 'test-key',
      now,
      fetchFn,
    });
    expect(summary).toMatchObject({
      checked: 4,
      unlocked: 2,
      skippedStale: 1,
      rehidden: 1,
    });
    expect(patches).toHaveLength(2);
    expect(patches[0].body).toMatchObject({ hidden: false });
    expect(patches[1].body).toMatchObject({ hidden: true });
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

describe('revoked code sanitization and promo-match qualifier parity', () => {
  it('rewrites lingering revoked coupon codes inside active replacement promo copy', () => {
    const incoming = [
      {
        promotion_id: '4212824',
        advertiser_id: '19810',
        code: 'XMAS15',
        title: '15% Rabatt mit dem Code XMAS12',
        description: 'Gültig mit Code XMAS12 auf alle Shark Produkte.',
        status: 'active',
      },
      {
        promotion_id: '4210000',
        advertiser_id: '19810',
        code: 'XMAS12',
        title: '12% Rabatt XMAS12',
        description: 'Alter Code XMAS12',
        status: 'active',
      },
    ];
    const merged = mergeWithRevocations(
      incoming,
      [{ promotion_id: '4210000', advertiser_id: '19810', code: 'XMAS12', status: 'revoked' }],
      new Map([['19810:XMAS12', true]]),
      '2026-12-17T18:00:00Z',
    );
    const active = merged.find((m: { promotion_id: string }) => m.promotion_id === '4212824');
    const revoked = merged.find((m: { promotion_id: string }) => m.promotion_id === '4210000');
    expect(active.status).toBe('active');
    expect(active.title).toBe('15% Rabatt mit dem Code XMAS15');
    expect(active.description).toBe('Gültig mit Code XMAS15 auf alle Shark Produkte.');
    expect(revoked.status).toBe('revoked');
    expect(revoked.title).toBe('12% Rabatt XMAS12');
  });

  it('enforces model qualifiers and generation parity in CJS allowlist promo-match', () => {
    const ultra16 = { product_name: 'Artist Ultra 16', shop_name: 'XPPen DE', brand: 'XPPen', sale_price: 699 };
    const pro16Gen1 = { product_name: 'Artist Pro 16', shop_name: 'XPPen DE', brand: 'XPPen', sale_price: 399 };
    const pro16Gen2 = { product_name: 'Artist Pro 16 (Gen 2)', shop_name: 'XPPen DE', brand: 'XPPen', sale_price: 499 };
    const pro14Gen2 = { product_name: 'Artist Pro 14 Gen 2', shop_name: 'XPPen DE', brand: 'XPPen', sale_price: 359 };
    const artist16Gen2 = { product_name: 'Artist 16 (2. Generation)', shop_name: 'XPPen DE', brand: 'XPPen', sale_price: 279 };

    expect(isPromotionApplicableToDeal(ultra16, { title: '16€ Rabatt auf Artist Pro 16 Gen 2', code: 'AWAP16G23P', discount_type: 'fixed', discount_value: 16 })).toBe(false);
    expect(isPromotionApplicableToDeal(pro16Gen1, { title: '16€ Rabatt auf Artist Pro 16 Gen 2', code: 'AWAP16G23P', discount_type: 'fixed', discount_value: 16 })).toBe(false);
    expect(isPromotionApplicableToDeal(pro16Gen2, { title: '16€ Rabatt auf Artist Pro 16 Gen 2', code: 'AWAP16G23P', discount_type: 'fixed', discount_value: 16 })).toBe(true);
    expect(isPromotionApplicableToDeal(pro14Gen2, { title: '20€ Rabatt auf Artist Ultra 14', code: 'AWAU1420P', discount_type: 'fixed', discount_value: 20 })).toBe(false);
    expect(isPromotionApplicableToDeal(artist16Gen2, { title: '20€ Rabatt auf Artist 16 3rd', code: 'AWA16X20', discount_type: 'fixed', discount_value: 20 })).toBe(false);

    // German thousands, price ranges, terms minSpend, new-customer exclusions, negative exclusions, whole-token SKUs, and OOS unlock guard
    expect(parseGermanAmount('1.200,50')).toBe(1200.5);
    expect(parseGermanAmount('50,-')).toBe(50);
    expect(inferDiscount('1.200 € Rabatt auf Solarpaket', '')).toEqual({ type: 'fixed', value: 1200 });
    expect(inferDiscount('20% Rabatt auf alles, 10-15 € sparen', '')).toEqual({ type: 'percentage', value: 20 });
    expect(inferMinSpend('15€ Rabatt ab einem Bestellwert von 150€', '')).toBe(150);
    expect(inferMinSpend('5% Rabatt ab 1.000 €', '')).toBe(1000);
    expect(
      normalizePromotion({
        promotionId: 'nk1',
        advertiserId: 14179,
        advertiserName: 'Hawesko DE',
        voucherCode: 'NK3371',
        title: '40€ für die erste Bestellung',
        terms: 'Der Gutschein ist nur für Neukunden ab einem Warenkorb von 180€ gültig.',
      }).min_spend,
    ).toBe(180);

    expect(
      isPromotionApplicableToDeal(
        { product_name: 'Château Petrus', shop_name: 'Hawesko DE', sale_price: 12828 },
        { title: '40€ für die erste Bestellung', terms: 'Nur für Neukunden ab einem Warenkorb von 180€. Nicht einlösbar auf: - Champagner - Flaschen über 50,- EUR', code: 'NK3371', discount_type: 'fixed', discount_value: 40, min_spend: 180 },
      ),
    ).toBe(false);
    expect(
      isPromotionApplicableToDeal(
        { product_name: 'Hollyland Lark M2S Combo', shop_name: 'Hollyland DE', brand: 'Hollyland', sale_price: 159 },
        { title: '10% Rabatt auf Lark M2', code: 'LARKM2', discount_type: 'percentage', discount_value: 10 },
      ),
    ).toBe(false);
    expect(
      isPromotionApplicableToDeal(
        { product_name: 'Shark HydroVac WD210EU', shop_name: 'SharkNinja DE', brand: 'Shark', sale_price: 199 },
        { title: '10% Rabatt auf alles außer HydroVac', code: 'SHARK10', discount_type: 'percentage', discount_value: 10 },
      ),
    ).toBe(false);
    expect(
      isPromotionApplicableToDeal(
        { product_name: 'Shark Freestyle Max SV2002EUX', mpn: 'SV2002EUX', sale_price: 199 },
        { title: '30€ Rabatt auf Shark SV2002EU', code: 'SV30', discount_type: 'fixed', discount_value: 30 },
      ),
    ).toBe(false);
    expect(
      isPromotionApplicableToDeal(
        { product_name: 'Shark Freestyle Max SV2002EU', mpn: 'SV2002EU', sale_price: 99.99 },
        { title: '100€ Rabatt auf Shark SV2002EU', code: 'SV100', discount_type: 'fixed', discount_value: 100 },
      ),
    ).toBe(false);
    expect(computeVoucherSavings(99.99, { code: 'SV100', discount_type: 'fixed', discount_value: 100 })).toBe(0);

    // Out-of-stock / gone rows and unavailable stale metadata must never unlock
    const oosEval = evaluateAllowlistLifecycle(
      [
        {
          product_id: 'awin:DE:adv19810:oos',
          product_name: 'Shark Luftreiniger',
          merchant_id: '19810',
          sale_price: 199,
          original_price: 199,
          discount_percent: 0,
          hidden: true,
          description: 'Air purifier',
          last_verify_outcome: 'out-of-stock',
        },
      ],
      [{ promotion_id: 'p1', advertiser_id: '19810', code: 'SHARK10', title: '10% auf alles', discount_type: 'percentage', discount_value: 10, status: 'active' }],
    );
    expect(oosEval.unlockIds).toEqual([]);
  });

  it('maps declined AWIN transactions to DB-valid "declined" and retries orphan product_id on 23503 FK violation', async () => {
    expect(mapStatus('declined')).toBe('declined');
    expect(mapStatus('deleted')).toBe('declined');

    const declinedTx = normalizeAwinTransaction({
      id: 9002,
      advertiserId: 127459,
      commissionStatus: 'declined',
      commissionAmount: { amount: 12, currency: 'EUR' },
      saleAmount: { amount: 150, currency: 'EUR' },
    });
    expect(declinedTx.status).toBe('declined');

    const usdTx = normalizeAwinTransaction({
      id: 9003,
      advertiserId: 127459,
      commissionStatus: 'approved',
      commissionAmount: { amount: 50, currency: 'USD' },
      saleAmount: { amount: 500, currency: 'USD' },
    });
    const summary = summarizeLedger([declinedTx, usdTx], new Map([['127459', 10]]));
    expect(summary[0]).toMatchObject({
      declinedEur: 12,
      approvedEur: 0,
      nonEurCount: 1,
    });

    const postedBodies: unknown[] = [];
    const fetchMock = async (url: string, init?: RequestInit) => {
      if (url.includes('/rest/v1/deals?')) {
        return new Response(JSON.stringify([{ product_id: 'awin:DE:adv127459:deleted-race' }]), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body || '[]'));
      postedBodies.push(parsed);
      if (parsed[0]?.product_id != null) {
        return new Response('{"code":"23503","message":"foreign key violation"}', { status: 409 });
      }
      return new Response('', { status: 201 });
    };

    const res = await upsertTransactionsResilient(
      'https://supa.example.co',
      { apikey: 'k', Authorization: 'Bearer k' },
      [{ ...declinedTx, product_id: 'awin:DE:adv127459:deleted-race' }],
      fetchMock,
    );
    expect(res).toEqual({ committed: 1, isolatedErrors: 0 });
    const retryRow = (postedBodies[postedBodies.length - 1] as Record<string, unknown>[])[0];
    expect('product_id' in retryRow).toBe(false);
  });

  it('prevents free-shipping minSpend or banner copy from turning into fabricated fixed discounts and fails closed on missing stale-feed metrics', async () => {
    // R2-07: "Gratisversand bei 50 € Bestellwert" must extract minSpend=50 and free_shipping (0), never fixed 50
    expect(inferMinSpend('Gratisversand bei 50 € Bestellwert', '')).toBe(50);
    expect(inferDiscount('Gratisversand bei 50 € Bestellwert', '')).toEqual({
      type: 'free_shipping',
      value: 0,
    });
    const freeShipPromo = normalizePromotion({
      promotionId: 'ship-50',
      advertiserId: 19810,
      advertiserName: 'SharkNinja DE',
      voucherCode: 'FREESHIP',
      title: 'Gratisversand bei 50 € Bestellwert',
    });
    expect(freeShipPromo.min_spend).toBe(50);
    expect(freeShipPromo.discount_type).toBe('free_shipping');
    expect(computeVoucherSavings(100, freeShipPromo)).toBe(0);

    // R-6 & R-7: Euro variants, ceiling/comparison banners, and 19% MwSt math
    expect(inferMinSpend('10% Rabatt ab 100 Euro Bestellwert', '')).toBe(100);
    expect(inferMinSpend('Gutschein', 'Mindestumsatz 150€ · Warenwert von 150 Euro')).toBe(150);
    expect(inferDiscount('Bis zu -50% im Winter Sale + 10% extra mit Code WINTER10', '')).toEqual({
      type: 'percentage',
      value: 10,
    });
    expect(inferDiscount('Jetzt nur 1.299 € statt 1.499 €', '')).toEqual({
      type: null,
      value: null,
    });
    expect(inferDiscount('19% MwSt geschenkt auf TV & Audio', '')).toEqual({
      type: 'percentage',
      value: 15.97,
    });
    expect(computeVoucherSavings(200, { code: 'ERR95', discount_type: 'percentage', discount_value: 95 })).toBe(0);

    // R2-02: empty ops_metrics fails closed (treats unverified row as stale and refuses unlock)
    const unverifiedHollyland = [
      {
        product_id: 'awin:DE:adv128051:lark',
        product_name: 'Hollyland Lark M2S',
        shop_name: 'Hollyland DE',
        merchant_id: '128051',
        sale_price: 100,
        original_price: 100,
        discount_percent: 0,
        hidden: true,
        description: 'Wireless microphone',
        last_verified: null,
        last_verify_outcome: null,
      },
    ];
    const promos = [
      {
        promotion_id: 'hl-10',
        advertiser_id: '128051',
        code: 'HOLLY10',
        title: '10% auf alles',
        discount_type: 'percentage',
        discount_value: 10,
        status: 'active',
        ends_at: '2026-12-31T23:59:59Z',
      },
    ];
    const closedSummary = await matchAndUnlockAllowlistDeals({
      supabaseUrl: 'https://supa.example.co',
      serviceRoleKey: 'test-key',
      now: new Date('2026-12-17T12:00:00Z'),
      fetchFn: async (url: string) => {
        if (url.includes('ops_metrics')) return new Response('[]', { status: 200 });
        if (url.includes('merchant_promotions')) return new Response(JSON.stringify(promos), { status: 200 });
        return new Response(JSON.stringify(unverifiedHollyland), { status: 200 });
      },
    });
    expect(closedSummary.unlocked).toBe(0);
    expect(closedSummary.skippedStale).toBe(1);
  });
});
