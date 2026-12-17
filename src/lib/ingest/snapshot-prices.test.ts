import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  fetchSnapshotDeals,
  isFreshHiddenSnapshotCandidate,
  buildSnapshotRows,
} = require('../../../scripts/snapshot-prices.cjs');

describe('snapshot-prices full-catalog daily snapshotting (FR-1.5 / EC-4)', () => {
  it('snapshots all surviving visible and hidden rows in public.deals without hidden=eq.false filtering', async () => {
    const requestedUrls: string[] = [];
    const now = new Date('2026-12-17T06:00:00Z');

    const dbRows = [
      { product_id: 'awin:DE:adv127459:v1', sale_price: 449, original_price: 599, currency: 'EUR', merchant_id: '127459', hidden: false },
      { product_id: 'awin:DE:adv19810:h1', sale_price: 59, original_price: 59, currency: 'EUR', merchant_id: '19810', hidden: true },
      { product_id: 'awin:legacy-high', sale_price: 129, original_price: 129, currency: 'EUR', merchant_id: '9999', hidden: true },
      { product_id: 'awin:legacy-cheap', sale_price: 12, original_price: 12, currency: 'EUR', merchant_id: '9999', hidden: true },
    ];

    const fetchFn = async (url: string) => {
      requestedUrls.push(url);
      return new Response(JSON.stringify(dbRows), { status: 200 });
    };

    const res = await fetchSnapshotDeals({
      baseUrl: 'https://supa.example.co',
      key: 'test-key',
      fetchFn,
    });

    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).not.toContain('hidden=eq.false');
    expect(requestedUrls[0]).toContain('order=product_id.asc');

    expect(res.visibleCount).toBe(1);
    expect(res.hiddenCount).toBe(3);
    expect(res.totalScanned).toBe(4);
    expect(res.deals).toHaveLength(4);

    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:DE:adv1:x', sale_price: 15, merchant_id: '1' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 80, merchant_id: '999' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 15, merchant_id: '14179' })).toBe(true);
    expect(isFreshHiddenSnapshotCandidate({ product_id: 'awin:x', sale_price: 15, merchant_id: '999' })).toBe(false);

    const rows = buildSnapshotRows(res.deals, now);
    expect(rows).toHaveLength(4);
    expect(rows[0].day).toBe('2026-12-17');
  });
});
