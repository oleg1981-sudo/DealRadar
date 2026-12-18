import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

const h = vi.hoisted(() => {
  const { AsyncLocalStorage: NodeAls } = process.getBuiltinModule('node:async_hooks');
  (globalThis as unknown as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = NodeAls;
  return {
    configured: true,
    dbOk: true,
    dbReadCount: 0,
    rows: [] as MerchantPromotion[],
  };
});

import { staticGenerationAsyncStorage } from 'next/dist/client/components/static-generation-async-storage.external';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => h.configured,
}));
vi.mock('@/lib/db/promotions.repo', () => ({
  getAllActiveAndRevokedPromotionsResult: async () => {
    h.dbReadCount++;
    if (!h.dbOk) return { promotions: [], ok: false };
    return { promotions: h.rows, ok: true };
  },
  getPromotionsForMerchantResult: async (aid: string) => {
    if (!h.dbOk) return { promotions: [], ok: false };
    return { promotions: h.rows.filter((r) => r.advertiserId === aid), ok: true };
  },
}));
vi.mock('@/lib/db/deals.repo', () => ({
  distinctShopsResult: async () => ({ shops: ['SharkNinja DE'], ok: h.dbOk }),
}));

import { loadFreshHubPromotions, projectCompactHubPromotions } from './voucher-hub-cache';
import { partitionMerchantVoucherPromotions } from './voucher-hub';

interface SimulatedCacheEntry {
  body: string;
  storedAtMs: number;
  revalidateSec: number;
  forceStale: boolean;
}

function createSimulatedIncrementalCache(getNowMs: () => number) {
  const entries = new Map<string, SimulatedCacheEntry>();
  const MAX_NEXT_CACHE_BYTES = 2 * 1024 * 1024; // 2,097,152 bytes (Next.js 14 incremental-cache limit)
  return {
    entries,
    cache: {
      isOnDemandRevalidate: false,
      async fetchCacheKey(url: string) {
        return url;
      },
      async get(key: string) {
        const entry = entries.get(key);
        if (!entry) return null;
        const ageMs = getNowMs() - entry.storedAtMs;
        const isStale = entry.forceStale || ageMs > entry.revalidateSec * 1000;
        return {
          isStale,
          value: {
            kind: 'FETCH',
            data: { body: entry.body, headers: {}, url: key },
            revalidate: entry.revalidateSec,
          },
        };
      },
      async set(key: string, data: { kind: string; data?: { body?: string } }, ctx?: { revalidate?: number }) {
        const body = data?.data?.body ?? '';
        // Mirror Next.js 14 `node_modules/next/dist/server/lib/incremental-cache/index.js:382-390` (>2 MiB skip)
        if (body.length > MAX_NEXT_CACHE_BYTES) {
          return;
        }
        entries.set(key, {
          body,
          storedAtMs: getNowMs(),
          revalidateSec: Number(ctx?.revalidate ?? 180),
          forceStale: false,
        });
      },
    },
  };
}

function runWithNextIncrementalCache<T>(incrementalCache: unknown, fn: () => Promise<T>): Promise<T> {
  const store = {
    isStaticGeneration: false,
    urlPathname: '/de/gutscheine',
    pagePath: '/[locale]/gutscheine/page',
    incrementalCache,
    isRevalidate: false,
    isPrerendering: false,
    hasReadableDataStream: false,
    isUnstableCacheCallback: false,
    nextExport: false,
  };
  return staticGenerationAsyncStorage.run(store as never, fn);
}

function sampleHubPromo(over: Partial<MerchantPromotion> = {}): MerchantPromotion {
  return {
    promotionId: 'promo-1',
    advertiserId: '19810',
    advertiserName: 'SharkNinja DE',
    code: 'SAVE10',
    title: '10% Rabatt auf alles',
    description: 'Aktionsbeschreibung',
    discountType: 'percentage',
    discountValue: 10,
    minSpend: null,
    currency: 'EUR',
    attributable: true,
    deeplink: 'https://www.awin1.com/cread.php?awinmid=19810',
    terms: 'Standardbedingungen.',
    startsAt: null,
    endsAt: null,
    status: 'active',
    source: 'awin_api',
    ...over,
  };
}

describe('voucher-hub-cache freshness, fail-closed revocation safety, and <2 MiB compact projection', () => {
  beforeEach(() => {
    h.configured = true;
    h.dbOk = true;
    h.dbReadCount = 0;
    h.rows = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('never serves a stale active voucher across failed refreshes after revocation and reflects revocation on the first healthy refresh', async () => {
    let fakeNowMs = Date.parse('2026-12-18T08:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);
    const sim = createSimulatedIncrementalCache(() => fakeNowMs);

    // 1. Initial request: 1 active non-expiring voucher
    h.rows = [sampleHubPromo({ promotionId: 'p-rev-test', code: 'WINTER10', status: 'active', endsAt: null })];
    const req1 = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs));
    expect(partitionMerchantVoucherPromotions(req1, fakeNowMs).active).toHaveLength(1);
    expect(h.dbReadCount).toBe(1);

    // 2. Snapshot aged 1 hour, voucher revoked in DB, refresh fails -> MUST fail closed (never render stale active=1)
    fakeNowMs += 3600_000;
    for (const e of sim.entries.values()) e.forceStale = true;
    h.rows = [sampleHubPromo({ promotionId: 'p-rev-test', code: 'WINTER10', status: 'revoked', endsAt: null })];
    h.dbOk = false;

    await expect(
      runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs)),
    ).rejects.toThrow('promotions query failed');

    // 3. Second failed refresh -> still fails closed
    await expect(
      runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs)),
    ).rejects.toThrow('promotions query failed');

    // 4. First successful refresh -> immediately reflects revoked status (active count = 0, never 1)
    h.dbOk = true;
    const readsBeforeRecovery = h.dbReadCount;
    const req4 = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs));
    expect(partitionMerchantVoucherPromotions(req4, fakeNowMs).active).toHaveLength(0);
    expect(partitionMerchantVoucherPromotions(req4, fakeNowMs).revoked).toHaveLength(1);
    expect(h.dbReadCount).toBe(readsBeforeRecovery + 1);

    // 5. Following request within freshness window -> served from cache with 0 extra DB reads
    const readsBeforeFollowup = h.dbReadCount;
    const req5 = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs + 5_000));
    expect(partitionMerchantVoucherPromotions(req5, fakeNowMs + 5_000).active).toHaveLength(0);
    expect(h.dbReadCount).toBe(readsBeforeFollowup);
  });

  it('projects 70 promotions with 32,000-char terms well below Next.js 2 MiB cache limit so repeated requests hit cache', async () => {
    let fakeNowMs = Date.parse('2026-12-18T09:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);
    const sim = createSimulatedIncrementalCache(() => fakeNowMs);
    const hugeTerms = 'A'.repeat(31_950) + ' Standardhinweis.';

    h.rows = Array.from({ length: 70 }, (_, idx) =>
      sampleHubPromo({
        promotionId: `heavy-${idx + 1}`,
        advertiserId: String(19810 + (idx % 5)),
        code: `SAVE${idx + 1}`,
        terms: hugeTerms,
      }),
    );

    const compact = projectCompactHubPromotions(h.rows);
    expect(JSON.stringify(compact).length).toBeLessThan(100_000);

    const first = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs));
    fakeNowMs += 1_000;
    const second = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs));

    expect(first).toHaveLength(70);
    expect(second).toHaveLength(70);
    expect(sim.entries.size).toBe(1);
    expect(h.dbReadCount).toBe(1);
  });
});
