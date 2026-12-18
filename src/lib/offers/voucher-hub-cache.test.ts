import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

const h = vi.hoisted(() => {
  const { AsyncLocalStorage: NodeAls } = process.getBuiltinModule('node:async_hooks');
  (globalThis as unknown as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = NodeAls;
  return {
    configured: true,
    dbOk: true,
    dbReadCount: 0,
    merchantDbReadCount: 0,
    rows: [] as MerchantPromotion[],
    merchantRowsOverride: null as MerchantPromotion[] | null,
    deals: [] as unknown[],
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
    h.merchantDbReadCount++;
    if (!h.dbOk) return { promotions: [], ok: false };
    const source = h.merchantRowsOverride ?? h.rows;
    return { promotions: source.filter((r) => r.advertiserId === aid), ok: true };
  },
}));
vi.mock('@/lib/db/deals.repo', () => ({
  distinctShopsResult: async () => ({ shops: ['SharkNinja DE'], ok: h.dbOk }),
  queryDeals: async () => h.deals,
}));
vi.mock('next-intl/server', () => ({
  setRequestLocale: () => {},
  getTranslations: async () => {
    const fn = (k: string, params?: Record<string, unknown>) =>
      params ? `${k}:${JSON.stringify(params)}` : k;
    (fn as unknown as { rich: typeof fn }).rich = (k: string) => k;
    return fn;
  },
}));

import {
  loadFreshHubPromotions,
  loadFreshMerchantPromotionsForHub,
  loadFreshMerchantPromotionsForPdp,
  partitionCompactHubPromotions,
  projectCompactHubPromotions,
  resolveMerchantVoucherHubData,
  type CompactHubPromotionSummary,
} from './voucher-hub-cache';
import { resolveVerifiedOffer } from './resolve-verified-offer';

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
    h.merchantDbReadCount = 0;
    h.rows = [];
    h.merchantRowsOverride = null;
    h.deals = [];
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
    expect(partitionCompactHubPromotions(req1, fakeNowMs).active).toHaveLength(1);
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
    expect(partitionCompactHubPromotions(req4, fakeNowMs).active).toHaveLength(0);
    expect(partitionCompactHubPromotions(req4, fakeNowMs).revoked).toHaveLength(1);
    expect(h.dbReadCount).toBe(readsBeforeRecovery + 1);

    // 5. Following request within freshness window -> served from cache with 0 extra DB reads
    const readsBeforeFollowup = h.dbReadCount;
    const req5 = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs + 5_000));
    expect(partitionCompactHubPromotions(req5, fakeNowMs + 5_000).active).toHaveLength(0);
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

  it('prevents CompactHubPromotionSummary from resurrecting withdrawn promotions without exclusion terms and enforces fail-closed PDP/merchant caches', async () => {
    let fakeNowMs = Date.parse('2026-12-18T10:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);
    const sim = createSimulatedIncrementalCache(() => fakeNowMs);

    const deal260 = {
      productId: 'awin:DE:adv19810:item-260',
      slug: 'shark-260',
      productName: 'Shark Staubsauger 260',
      shopName: 'SharkNinja DE',
      shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
      shopLogoUrl: null,
      originalPrice: 260,
      salePrice: 260,
      discountPercent: 0,
      currency: 'EUR',
      category: 'home-garden' as const,
      brand: 'Shark',
      imageUrl: null,
      gallery: null,
      description: 'Sauger',
      merchantUrl: 'https://sharkclean.de/products/s260',
      country: 'DE' as const,
      city: null,
      isSponsored: false,
      source: 'awin',
      merchantId: '19810',
      lastUpdated: '2026-12-18T09:00:00Z',
      lastVerified: '2026-12-18T09:00:00Z',
      lastVerifyOutcome: 'no-discount',
      hidden: false,
    };
    h.deals = [deal260];

    const excludedPromo = sampleHubPromo({
      promotionId: 'excl-250',
      advertiserId: '19810',
      code: 'SAVE10',
      title: '10% Rabatt',
      terms: 'Produkte ab 250€ sind ausgeschlossen',
      discountType: 'percentage',
      discountValue: 10,
      status: 'active',
    });

    // Compile-time type safety: CompactHubPromotionSummary is statically unassignable to MerchantPromotion
    const compactSummary: CompactHubPromotionSummary = projectCompactHubPromotions([excludedPromo])[0];
    expect(compactSummary.kind).toBe('compact_hub_summary');
    expect('terms' in compactSummary).toBe(false);
    if (Boolean(false)) {
      // @ts-expect-error CompactHubPromotionSummary intentionally omits terms/description and cannot enter resolveVerifiedOffer
      resolveVerifiedOffer({ deal: deal260, promotions: [compactSummary], baseUrl: 'https://dealradar.me' });
    }

    // Populate compact directory snapshot while promotion is active in global cache,
    // then simulate promotion expiring in DB (`getPromotionsForMerchantResult` returns authoritative `[]`).
    h.rows = [excludedPromo];
    const cachedCompact = await runWithNextIncrementalCache(sim.cache, () => loadFreshHubPromotions(fakeNowMs));
    expect(cachedCompact).toHaveLength(1);
    h.merchantRowsOverride = [];

    const resolvedHub = await runWithNextIncrementalCache(sim.cache, () =>
      resolveMerchantVoucherHubData({
        merchantSlug: 'sharkninja-de',
        compactPromos: cachedCompact,
        shops: ['SharkNinja DE'],
        nowMs: fakeNowMs,
      }),
    );
    expect(resolvedHub.notFound).toBe(false);
    expect(resolvedHub.activePromos).toEqual([]);
    expect(resolvedHub.revokedPromos).toEqual([]);
    expect(resolvedHub.pricingPool).toEqual([]);
    const renderedDealOffer = resolveVerifiedOffer({
      deal: resolvedHub.scopedDeals[0],
      promotions: resolvedHub.pricingPool,
      baseUrl: 'https://dealradar.me',
    });
    expect(renderedDealOffer.bestVoucher).toBeNull();
    expect(renderedDealOffer.effectivePrice).toBe(260);

    // Per-merchant hub cache (180s) & PDP cache (900s) fail closed when stale and DB read fails, then recover cleanly
    h.merchantRowsOverride = [excludedPromo];
    const pdpSim = createSimulatedIncrementalCache(() => fakeNowMs);
    const pdpInitial = await runWithNextIncrementalCache(pdpSim.cache, () =>
      loadFreshMerchantPromotionsForPdp('19810', fakeNowMs),
    );
    expect(pdpInitial).toHaveLength(1);
    const hubInitial = await runWithNextIncrementalCache(pdpSim.cache, () =>
      loadFreshMerchantPromotionsForHub('19810', fakeNowMs),
    );
    expect(hubInitial).toHaveLength(1);

    fakeNowMs += 1000_000;
    for (const e of pdpSim.entries.values()) e.forceStale = true;
    h.dbOk = false;

    await expect(
      runWithNextIncrementalCache(pdpSim.cache, () => loadFreshMerchantPromotionsForPdp('19810', fakeNowMs)),
    ).rejects.toThrow('merchant promotions query failed');
    await expect(
      runWithNextIncrementalCache(pdpSim.cache, () => loadFreshMerchantPromotionsForHub('19810', fakeNowMs)),
    ).rejects.toThrow('merchant promotions query failed');

    h.dbOk = true;
    h.merchantRowsOverride = [{ ...excludedPromo, status: 'revoked' }];
    const pdpRecovered = await runWithNextIncrementalCache(pdpSim.cache, () =>
      loadFreshMerchantPromotionsForPdp('19810', fakeNowMs),
    );
    expect(pdpRecovered[0]?.status).toBe('revoked');

    // Unknown numeric merchant slugs short-circuit before triggering any per-merchant DB/cache reads
    const fullPromoSpy = vi.fn(async () => []);
    const dealsSpy = vi.fn(async () => []);
    const unknownNumeric = await resolveMerchantVoucherHubData({
      merchantSlug: '987654321',
      compactPromos: cachedCompact,
      shops: ['SharkNinja DE'],
      knownAdvertiserIds: new Set(['19810']),
      nowMs: fakeNowMs,
      loadFullPromosFn: fullPromoSpy,
      loadDealsFn: dealsSpy,
    });
    expect(unknownNumeric.notFound).toBe(true);
    expect(fullPromoSpy).not.toHaveBeenCalled();
    expect(dealsSpy).not.toHaveBeenCalled();

    // Known joined numeric advertiser IDs still resolve cleanly
    const knownNumeric = await resolveMerchantVoucherHubData({
      merchantSlug: '19810',
      compactPromos: [],
      shops: [],
      knownAdvertiserIds: new Set(['19810']),
      nowMs: fakeNowMs,
      loadFullPromosFn: async () => [],
      loadDealsFn: async () => [deal260],
    });
    expect(knownNumeric.notFound).toBe(false);
    expect(knownNumeric.scopedDeals).toHaveLength(1);

    // During programme KPI degradation (`ok: false`), unknown numeric slugs fail closed without uncached scoped DB reads,
    // while known numeric advertiser IDs from the promotion snapshot still resolve cleanly.
    const degradedPromoSpy = vi.fn(async () => []);
    const degradedDealsSpy = vi.fn(async () => []);
    await expect(
      resolveMerchantVoucherHubData({
        merchantSlug: '987654321',
        compactPromos: [],
        shops: ['SharkNinja DE'],
        knownPromoAdvertiserIds: new Set(['19810']),
        joinedProgrammesResult: { kpis: new Map(), ok: false },
        nowMs: fakeNowMs,
        loadFullPromosFn: degradedPromoSpy,
        loadDealsFn: degradedDealsSpy,
      }),
    ).rejects.toThrow('programme KPI read is degraded');
    expect(degradedPromoSpy).not.toHaveBeenCalled();
    expect(degradedDealsSpy).not.toHaveBeenCalled();

    const knownFromSnapshotDuringDegradedKpi = await resolveMerchantVoucherHubData({
      merchantSlug: '19810',
      compactPromos: [],
      shops: [],
      knownPromoAdvertiserIds: new Set(['19810']),
      joinedProgrammesResult: { kpis: new Map(), ok: false },
      nowMs: fakeNowMs,
      loadFullPromosFn: async () => [],
      loadDealsFn: async () => [deal260],
    });
    expect(knownFromSnapshotDuringDegradedKpi.notFound).toBe(false);
    expect(knownFromSnapshotDuringDegradedKpi.scopedDeals).toHaveLength(1);

    // Compact title clamping preserves UTF-16 surrogate pairs, contradictory fixed-vs-cap rows stay excluded after DB round-trip,
    // and vouchers expiring mid-I/O during per-merchant loads are excluded from activePromos.
    const emojiTitle = `${'x'.repeat(319)}💡`;
    const compactEmoji = projectCompactHubPromotions([
      sampleHubPromo({ promotionId: 'emoji-title', title: emojiTitle }),
    ]);
    expect(compactEmoji).toHaveLength(1);
    expect(compactEmoji[0].title.isWellFormed()).toBe(true);

    const contraPersisted = sampleHubPromo({
      promotionId: 'contra-cap-persisted',
      code: 'CAPRT',
      title: '20 € Rabatt',
      terms: 'Maximaler Rabatt: €10',
      discountType: null,
      discountValue: null,
    });
    expect(projectCompactHubPromotions([contraPersisted])).toHaveLength(0);
    expect(
      projectCompactHubPromotions([
        sampleHubPromo({
          promotionId: 'contra-struct-rt',
          code: 'CSTRUCT',
          title: 'Aktion',
          terms: 'Maximaler Rabatt: €10\n[UNVERIFIED_CONTRADICTORY_DISCOUNT]',
          discountType: null,
          discountValue: null,
        }),
        sampleHubPromo({
          promotionId: 'contra-cotton-rt',
          code: 'CCOTTON',
          title: '20 € Rabatt',
          terms: 'Maximaler Rabatt: €10. 100% Baumwolle.',
          discountType: null,
          discountValue: null,
        }),
      ]),
    ).toHaveLength(0);

    const expiringMidIo = sampleHubPromo({
      promotionId: 'exp-mid-io',
      code: 'MIDIO',
      endsAt: new Date(fakeNowMs + 500).toISOString(),
    });
    const postIoHub = await resolveMerchantVoucherHubData({
      merchantSlug: '19810',
      compactPromos: [],
      shops: [],
      knownPromoAdvertiserIds: new Set(['19810']),
      nowMs: fakeNowMs,
      loadFullPromosFn: async () => [expiringMidIo],
      loadDealsFn: async () => {
        fakeNowMs += 1000;
        return [deal260];
      },
    });
    expect(postIoHub.activePromos).toHaveLength(0);
  });
});
