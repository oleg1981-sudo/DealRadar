import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  fetchSnapshotDeals,
  isFreshHiddenSnapshotCandidate,
  buildSnapshotRows,
} = require('../../../scripts/snapshot-prices.cjs');

describe('snapshot-prices two-query selective snapshotting', () => {
  it('issues two flat queries (visible + fresh hidden >= 7d) and skips stale hidden orphans while keeping promote-price-drops candidates', async () => {
    const requestedUrls: string[] = [];
    const now = new Date('2026-12-17T06:00:00Z');
    const expectedCutoff = encodeURIComponent('2026-12-10T06:00:00.000Z');

    const visibleRows = [
      { product_id: 'awin:DE:adv127459:v1', sale_price: 449, original_price: 599, currency: 'EUR', merchant_id: '127459' },
    ];
    const freshHiddenRows = [
      // Enhanced Google feed row (:adv) -> KEEP for promote-price-drops
      { product_id: 'awin:DE:adv19810:h1', sale_price: 59, original_price: 59, currency: 'EUR', merchant_id: '19810' },
      // High-EV >= 80 EUR row -> KEEP
      { product_id: 'awin:legacy-high', sale_price: 129, original_price: 129, currency: 'EUR', merchant_id: '9999' },
      // Low-price non-allowlisted non-adv hidden row -> SKIP
      { product_id: 'awin:legacy-cheap', sale_price: 12, original_price: 12, currency: 'EUR', merchant_id: '9999' },
    ];

    const fetchFn = async (url: string) => {
      requestedUrls.push(url);
      if (url.includes('hidden=eq.false')) {
        return new Response(JSON.stringify(visibleRows), { status: 200 });
      }
      if (url.includes('hidden=eq.true')) {
        return new Response(JSON.stringify(freshHiddenRows), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    };

    const res = await fetchSnapshotDeals({
      baseUrl: 'https://supa.example.co',
      key: 'test-key',
      fetchFn,
      now,
    });

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('hidden=eq.false');
    expect(requestedUrls[0]).not.toContain('or=(');
    expect(requestedUrls[1]).toContain(`hidden=eq.true&last_updated=gte.${expectedCutoff}`);
    expect(requestedUrls[1]).not.toContain('or=(');

    expect(res.visibleCount).toBe(1);
    expect(res.freshHiddenScanned).toBe(3);
    expect(res.freshHiddenKept).toBe(2);
    expect(res.deals.map((d: { product_id: string }) => d.product_id)).toEqual([
      'awin:DE:adv127459:v1',
      'awin:DE:adv19810:h1',
      'awin:legacy-high',
    ]);

    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:DE:adv1:x', sale_price: 15, merchant_id: '1' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 80, merchant_id: '999' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 15, merchant_id: '14179' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 15, merchant_id: '999' })).toBe(false);

    const rows = buildSnapshotRows(res.deals, now);
    expect(rows).toHaveLength(3);
    expect(rows[0].day).toBe('2026-12-17');
  });
});
