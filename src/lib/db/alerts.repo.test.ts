import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NormalizedDeal } from '../providers/types';

// Shared capture across the hoisted mocks.
const h = vi.hoisted(() => ({
  rows: [] as any[],
  upserts: [] as any[],
  updates: [] as { id: unknown; vals: any; eqs: [string, unknown][] }[],
  eqCalls: [] as [string, unknown][],
  emails: [] as any[],
  dealsByIdsCalls: [] as string[][],
  pendingRanges: [] as [number, number][],
  subscriberRanges: [] as [number, number][],
  canonicalDealsOverride: null as NormalizedDeal[] | null,
  emailOk: true,
  failFinalize: false,
  strictRowEqMatch: false,
  onBeforeUpdate: null as (() => void) | null,
  mutationAffectedRows: [{ id: 'ok' }] as any[],
}));

vi.mock('server-only', () => ({}));
vi.mock('./deals.repo', () => ({
  dealsByIds: vi.fn(async (ids: string[]) => {
    h.dealsByIdsCalls.push(ids);
    if (h.canonicalDealsOverride !== null) return h.canonicalDealsOverride;
    return ids.map((id) => ({
      productId: id,
      productName: id === 'awin:DE:adv127459:1' ? 'Renogy LiFePO4 200Ah' : `Test Item ${id}`,
      shopName: 'TestShop',
      shopUrl: 'https://shop.example/p',
      shopLogoUrl: null,
      originalPrice: 599,
      salePrice: 499,
      discountPercent: 17,
      currency: 'EUR',
      category: 'electronics',
      brand: null,
      imageUrl: null,
      gallery: null,
      description: null,
      merchantUrl: null,
      country: 'DE',
      city: null,
      isSponsored: false,
      source: 'awin',
      lastUpdated: '2026-12-17T00:00:00.000Z',
      slug: `product-${id}`,
    }));
  }),
}));
vi.mock('../email/send', () => ({
  sendEmail: vi.fn(async (msg: any) => {
    if (!h.emailOk) return false;
    h.emails.push(msg);
    return true;
  }),
}));
vi.mock('./supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => {
    // Minimal chainable builder: select-chains resolve to { data: rows }, and an
    // update-chain ending in .eq('id', …) records the notified flip.
    const b: any = {
      _op: 'select',
      _cols: '',
      _vals: undefined,
      _range: null as [number, number] | null,
      select(cols?: string) {
        if (b._op !== 'update' && b._op !== 'upsert') {
          b._op = 'select';
          b._cols = cols || '';
          b._eqs = [];
        }
        return b;
      },
      upsert(vals: any) {
        h.upserts.push(vals);
        b._op = 'upsert';
        return b;
      },
      update(vals: any) { b._op = 'update'; b._vals = vals; b._eqs = []; return b; },
      in() { return b; },
      or() { return b; },
      order() { return b; },
      range(from: number, to: number) {
        b._range = [from, to];
        if (b._cols === 'product_id') h.pendingRanges.push([from, to]);
        else h.subscriberRanges.push([from, to]);
        return b;
      },
      eq(col: string, val: unknown) {
        h.eqCalls.push([col, val]);
        b._eqs = b._eqs || [];
        b._eqs.push([col, val]);
        if (b._op === 'update' && col === 'id') h.updates.push({ id: val, vals: b._vals, eqs: b._eqs });
        return b;
      },
      then(resolve: (r: any) => void) {
        if (b._op === 'select') {
          const slice = b._range ? h.rows.slice(b._range[0], b._range[1] + 1) : h.rows;
          resolve({ data: slice, error: null });
        } else if (b._op === 'update' && h.failFinalize && b._vals?.notified === true) {
          resolve({ data: null, error: { message: 'db connection reset during finalize' } });
        } else if (b._op === 'update' && h.strictRowEqMatch) {
          if (h.onBeforeUpdate) {
            const fn = h.onBeforeUpdate;
            h.onBeforeUpdate = null;
            fn();
          }
          const matched = h.rows.filter((r) =>
            (b._eqs || []).every(([col, val]: [string, unknown]) => r[col] === val),
          );
          for (const r of matched) Object.assign(r, b._vals);
          resolve({ data: matched, error: null });
        } else {
          resolve({ data: h.mutationAffectedRows, error: null });
        }
      },
    };
    return { from: () => b };
  },
}));

import {
  createPriceAlert,
  confirmPriceAlert,
  notifyPendingAlerts,
  notifyPriceDrops,
  notifyPriceDropsWithStats,
} from './alerts.repo';

function deal(productId: string, salePrice: number): NormalizedDeal {
  return {
    productId,
    productName: `Product ${productId}`,
    shopName: 'TestShop',
    shopUrl: 'https://shop.example/p',
    shopLogoUrl: null,
    originalPrice: 200,
    salePrice,
    discountPercent: 10,
    currency: 'EUR',
    category: 'electronics',
    brand: null,
    imageUrl: null,
    gallery: null,
    description: null,
    merchantUrl: null,
    country: 'DE',
    city: null,
    isSponsored: false,
    source: 'awin',
    lastUpdated: '2026-07-10T00:00:00.000Z',
    slug: `product-${productId}`,
    eanCode: null,
    upcCode: null,
    mpn: null,
    modelNumber: null,
    historicalLowPrice: null,
    merchantId: null,
    affiliateSubid: null,
  } as NormalizedDeal;
}

beforeEach(() => {
  h.rows.length = 0;
  h.upserts.length = 0;
  h.updates.length = 0;
  h.eqCalls.length = 0;
  h.emails.length = 0;
  h.dealsByIdsCalls.length = 0;
  h.pendingRanges.length = 0;
  h.subscriberRanges.length = 0;
  h.canonicalDealsOverride = null;
  h.emailOk = true;
  h.failFinalize = false;
  h.mutationAffectedRows = [{ id: 'ok' }];
});

describe('notifyPriceDrops', () => {
  it('acquires a delivery_claimed_at lease before emailing and finalizes notified=true only after successful send', async () => {
    h.rows.push({ id: 'a1', email: 'a@example.com', target_price: 100, product_id: 'p1', locale: 'de' });
    const sent = await notifyPriceDrops([deal('p1', 80)]); // 80 < 100 → qualifies
    expect(sent).toBe(1);
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].to).toBe('a@example.com');
    expect(h.emails[0].subject).toContain('Product p1');
    expect(h.updates).toHaveLength(2);
    expect(h.updates[0].id).toBe('a1');
    expect(typeof h.updates[0].vals.delivery_claimed_at).toBe('string');
    expect(h.updates[0].vals.notified).toBeUndefined();
    expect(h.updates[1].id).toBe('a1');
    expect(h.updates[1].vals.notified).toBe(true);
    expect(h.updates[1].vals.delivery_claimed_at).toBeNull();
  });

  it('releases delivery_claimed_at without touching notified when sendEmail fails', async () => {
    h.emailOk = false;
    h.rows.push({ id: 'a-fail', email: 'a@example.com', target_price: 100, product_id: 'p1', locale: 'de' });
    const sent = await notifyPriceDrops([deal('p1', 80)]);
    expect(sent).toBe(0);
    expect(h.updates).toHaveLength(2);
    expect(typeof h.updates[0].vals.delivery_claimed_at).toBe('string');
    expect(h.updates[1].vals).toEqual({ delivery_claimed_at: null });
  });

  it('does NOT email when the sale price is at or above the target (strict threshold)', async () => {
    h.rows.push({ id: 'b1', email: 'b@example.com', target_price: 100, product_id: 'p2', locale: 'en' });
    const sent = await notifyPriceDrops([deal('p2', 100)]); // 100 is NOT < 100
    expect(sent).toBe(0);
    expect(h.emails).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('builds the unsubscribe link on the real prod host, never the dead dealradar.eu fallback', async () => {
    h.rows.push({ id: 'c1', email: 'c@example.com', target_price: 100, product_id: 'p3', locale: 'de' });
    await notifyPriceDrops([deal('p3', 50)]);
    const listUnsub = h.emails[0].headers['List-Unsubscribe'] as string;
    expect(listUnsub).toContain('dealradar.me');
    expect(h.emails[0].html).not.toContain('dealradar.eu');
    expect(listUnsub).not.toContain('dealradar.eu');
  });

  it('is a no-op for an empty deal set', async () => {
    const sent = await notifyPriceDrops([]);
    expect(sent).toBe(0);
    expect(h.emails).toHaveLength(0);
  });
});

describe('notifyPendingAlerts', () => {
  it('pages past 1000 pending alerts instead of silently truncating', async () => {
    for (let i = 0; i < 1205; i++) {
      h.rows.push({ id: `a${i}`, product_id: `p${i}` });
    }
    await notifyPendingAlerts();
    expect(h.pendingRanges).toEqual([
      [0, 899],
      [900, 1799],
    ]);
    expect(h.dealsByIdsCalls).toHaveLength(1);
    expect(h.dealsByIdsCalls[0]).toHaveLength(1205);
    expect(h.eqCalls).toContainEqual(['confirmed', true]);
  });

  it('requires German Double-Opt-In confirmation before alerting and uses /go/[slug]?c=alert CTA', async () => {
    await createPriceAlert({
      email: 'Kunde@Example.DE',
      productId: 'awin:DE:adv127459:1',
      productName: 'Renogy LiFePO4 200Ah',
      targetPrice: 499,
      currency: 'EUR',
      locale: 'de',
    });
    expect(h.upserts[0]).toMatchObject({
      email: 'kunde@example.de',
      confirmed: false,
      confirmed_at: null,
    });
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].subject).toContain('bestätige deinen Preisalarm');
    expect(h.emails[0].html).toContain('/api/alerts/confirm?');

    await confirmPriceAlert('Kunde@Example.DE', 'awin:DE:adv127459:1');
    expect(h.eqCalls).toContainEqual(['email', 'kunde@example.de']);

    h.emails.length = 0;
    h.rows.push({ id: 'a-doi', email: 'kunde@example.de', target_price: 499, product_id: 'awin:DE:adv127459:1', locale: 'de' });
    const sent = await notifyPriceDrops([deal('awin:DE:adv127459:1', 399)]);
    expect(sent).toBe(1);
    expect(h.eqCalls).toContainEqual(['confirmed', true]);
    expect(h.emails[0].html).toContain('/go/product-awin%3ADE%3Aadv127459%3A1?c=alert');
  });

  it('localizes DOI confirmation and price-drop emails into de, en, fr, pl, da, fi, no via createTranslator fallback', async () => {
    const testLocales = ['de', 'en', 'fr', 'pl', 'da', 'fi', 'no'] as const;
    const confirmSubjects = new Set<string>();
    const dropSubjects = new Set<string>();

    for (const loc of testLocales) {
      h.emails.length = 0;
      await createPriceAlert({
        email: `user-${loc}@example.com`,
        productId: `p-${loc}`,
        productName: 'Test Item',
        targetPrice: 199,
        currency: 'EUR',
        locale: loc,
      });
      expect(h.emails).toHaveLength(1);
      expect(h.emails[0].subject).toContain('Test Item');
      expect(h.emails[0].html).toContain(`locale=${loc}`);
      confirmSubjects.add(h.emails[0].subject);

      h.emails.length = 0;
      h.rows.length = 0;
      h.rows.push({
        id: `id-${loc}`,
        email: `user-${loc}@example.com`,
        target_price: 199,
        product_id: `p-${loc}`,
        locale: loc,
      });
      const sent = await notifyPriceDrops([deal(`p-${loc}`, 149)]);
      expect(sent).toBe(1);
      expect(h.emails).toHaveLength(1);
      expect(h.emails[0].subject).toContain(`Product p-${loc}`);
      dropSubjects.add(h.emails[0].subject);
    }

    expect(confirmSubjects.size).toBe(testLocales.length);
    expect(dropSubjects.size).toBe(testLocales.length);
  });

  it('rejects unknown productIds (stopping open email relay) and preserves already-confirmed subscribers untouched', async () => {
    h.canonicalDealsOverride = [];
    await expect(
      createPriceAlert({
        email: 'victim@example.de',
        productId: 'nonexistent:1',
        productName: 'PHISHING SUBJECT CLICK HERE',
        targetPrice: 100,
        currency: 'EUR',
      }),
    ).rejects.toThrow('invalid_product');
    expect(h.emails).toHaveLength(0);
    expect(h.upserts).toHaveLength(0);

    // Already-confirmed subscriber: unauthenticated re-submit with valid currency must NOT upsert or send another email,
    // while a mismatched currency submission must still be rejected with `currency_mismatch`.
    h.canonicalDealsOverride = null;
    h.rows.push({ confirmed: true, confirmed_at: '2026-12-10T00:00:00Z' });
    await expect(
      createPriceAlert({
        email: 'confirmed@example.de',
        productId: 'awin:DE:adv127459:1',
        productName: 'Ignored Client Name',
        targetPrice: 1,
        currency: 'CHF',
      }),
    ).rejects.toThrow('currency_mismatch');
    await createPriceAlert({
      email: 'confirmed@example.de',
      productId: 'awin:DE:adv127459:1',
      productName: 'Ignored Client Name',
      targetPrice: 1,
      currency: 'EUR',
    });
    expect(h.upserts).toHaveLength(0);
    expect(h.emails).toHaveLength(0);

    // Previously-notified confirmed subscriber CAN re-arm via fresh Double-Opt-In
    h.rows.length = 0;
    h.rows.push({ id: 'fired-1', confirmed: true, confirmed_at: '2026-12-01T00:00:00Z', notified: true });
    await createPriceAlert({
      email: 'confirmed@example.de',
      productId: 'awin:DE:adv127459:1',
      productName: 'Renogy',
      targetPrice: 420,
      currency: 'EUR',
    });
    expect(h.emails).toHaveLength(1);

    // Currency mismatch (EUR subscription vs USD deal) must NOT fire a false price-drop email
    h.emails.length = 0;
    h.rows.length = 0;
    h.rows.push({
      id: 'cur-1',
      email: 'confirmed@example.de',
      target_price: 100,
      currency: 'EUR',
      product_id: 'p-usd',
      locale: 'de',
    });
    const usdDeal = { ...deal('p-usd', 90), currency: 'USD' };
    expect(await notifyPriceDrops([usdDeal])).toBe(0);
    expect(h.emails).toHaveLength(0);
  });

  it('counts post-send finalization failures as failed, quarantines the lease, and updates pending target_price on currency change', async () => {
    h.failFinalize = true;
    h.rows.push({ id: 'a-fin-err', email: 'a@example.com', target_price: 100, product_id: 'p1', locale: 'de' });
    const stats = await notifyPriceDropsWithStats([deal('p1', 80)]);
    expect(stats).toEqual({ sent: 0, failed: 1 });
    // Claim + 3 finalize attempts + 1 long quarantine lease extension
    const quarantineUpdate = h.updates[h.updates.length - 1];
    expect(quarantineUpdate.id).toBe('a-fin-err');
    expect(Date.parse(quarantineUpdate.vals.delivery_claimed_at)).toBeGreaterThan(Date.now() + 20 * 86_400_000);

    h.failFinalize = false;
    h.updates.length = 0;
    h.emails.length = 0;
    h.rows.length = 0;
    h.rows.push({
      id: 'pend-chf',
      email: 'pending@example.de',
      confirmed: false,
      notified: false,
      target_price: 300,
      currency: 'CHF',
    });
    await createPriceAlert({
      email: 'pending@example.de',
      productId: 'awin:DE:adv127459:1',
      productName: 'Renogy',
      targetPrice: 250,
      currency: 'EUR',
      locale: 'de',
    });
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].html).toContain('250');

    // Reject stale submitted foreign currency (e.g. CHF 80 submitted against an EUR deal)
    await expect(
      createPriceAlert({
        email: 'pending@example.de',
        productId: 'awin:DE:adv127459:1',
        productName: 'Renogy',
        targetPrice: 80,
        currency: 'CHF',
        locale: 'de',
      }),
    ).rejects.toThrow('currency_mismatch');

    // Prevent stale worker from consuming a subscription rearmed at a lower target_price between select and claim
    h.strictRowEqMatch = true;
    h.emails.length = 0;
    h.rows.length = 0;
    const liveRow: Record<string, unknown> = {
      id: 'rearmed-1',
      email: 'rearm@example.de',
      confirmed: true,
      notified: false,
      target_price: 150,
      currency: 'EUR',
      product_id: 'p-rearm',
      locale: 'de',
      created_at: '2026-12-01T00:00:00Z',
    };
    h.rows.push(liveRow);
    h.onBeforeUpdate = () => {
      liveRow.target_price = 40;
      liveRow.created_at = '2026-12-18T00:00:00Z';
    };
    try {
      const rearmStats = await notifyPriceDropsWithStats([deal('p-rearm', 120)]);
      expect(rearmStats).toEqual({ sent: 0, failed: 0 });
      expect(h.emails).toHaveLength(0);
      expect(liveRow.notified).toBe(false);
    } finally {
      h.strictRowEqMatch = false;
      h.onBeforeUpdate = null;
    }
  });
});
