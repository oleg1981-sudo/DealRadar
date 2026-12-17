import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_BATCH_LIMIT,
  MAX_BATCH_LIMIT,
  parseArgs,
  runBatchLoop,
  pruneStaleDeals,
} = require('../../../scripts/prune-stale-deals.cjs');

describe('prune-stale-deals bounded RPC loop & wall-clock guard', () => {
  it('defaults to dry-run and clamps batchLimit <= MAX_BATCH_LIMIT', () => {
    expect(DEFAULT_BATCH_LIMIT).toBe(5000);
    expect(parseArgs([])).toMatchObject({
      apply: false,
      staleDays: 7,
      retainDays: 90,
      batchLimit: 5000,
      maxSeconds: 45,
    });
    expect(parseArgs(['--apply', '--batch-limit=999999'])).toMatchObject({
      apply: true,
      batchLimit: MAX_BATCH_LIMIT,
    });
  });

  it('loops bounded purge_stale_orphan_deals and purge_orphan_price_history calls until 0 rows remain', async () => {
    const rpcCalls: { fn: string; params: Record<string, number> }[] = [];
    const dealBatches = [5000, 1200, 0];
    const historyBatches = [5000, 0];

    const res = await pruneStaleDeals({
      apply: true,
      staleDays: 7,
      retainDays: 90,
      batchLimit: 5000,
      maxSeconds: 45,
      callRpc: async (fn: string, params: Record<string, number>) => {
        rpcCalls.push({ fn, params });
        if (fn === 'purge_stale_orphan_deals') return dealBatches.shift() ?? 0;
        if (fn === 'purge_orphan_price_history') return historyBatches.shift() ?? 0;
        return 0;
      },
    });

    expect(res.dryRun).toBe(false);
    expect(res.deals).toEqual({
      label: 'purge_stale_orphan_deals',
      deleted: 6200,
      batches: 3,
      stoppedByGuard: false,
    });
    expect(res.priceHistory).toEqual({
      label: 'purge_orphan_price_history',
      deleted: 5000,
      batches: 2,
      stoppedByGuard: false,
    });
    expect(rpcCalls.every((c) => c.params.p_batch_limit <= 5000)).toBe(true);
  });

  it('stops cleanly when the wall-clock guard expires without exceeding statement budget', async () => {
    let clock = 1000;
    const nowFn = () => clock;

    const loopRes = await runBatchLoop({
      label: 'purge_orphan_price_history',
      batchLimit: 5000,
      maxSeconds: 45,
      startedAtMs: 1000,
      nowFn,
      invokeBatch: async (limit: number) => {
        expect(limit).toBe(5000);
        clock += 25000;
        return 5000;
      },
    });

    expect(loopRes.stoppedByGuard).toBe(true);
    expect(loopRes.batches).toBe(2);
    expect(loopRes.deleted).toBe(10000);
  });
});
