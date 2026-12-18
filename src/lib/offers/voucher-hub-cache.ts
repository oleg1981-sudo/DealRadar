import { revalidateTag, unstable_cache } from 'next/cache';
import {
  getAllActiveAndRevokedPromotionsResult,
  getPromotionsForMerchantResult,
  type MerchantPromotion,
} from '@/lib/db/promotions.repo';
import { distinctShopsResult, queryDeals } from '@/lib/db/deals.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import type { NormalizedDeal } from '@/lib/providers/types';
import {
  isPublisherInternalNotice,
  isShopperOfferPromotion,
  partitionMerchantVoucherPromotions,
} from '@/lib/offers/voucher-hub';
import { slugify } from '@/lib/utils/slug';

export const VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS = 180;
export const VOUCHER_HUB_SHOPS_REVALIDATE_SECONDS = 300;
export const PDP_PROMOS_REVALIDATE_SECONDS = 900;
export const MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS = VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS * 1000;
export const MAX_DISTINCT_SHOPS_SNAPSHOT_AGE_MS = VOUCHER_HUB_SHOPS_REVALIDATE_SECONDS * 1000;
export const MAX_PDP_PROMO_SNAPSHOT_AGE_MS = PDP_PROMOS_REVALIDATE_SECONDS * 1000;
const MAX_SAFE_INCREMENTAL_CACHE_BYTES = 1_800_000;

/**
 * Distinct directory summary DTO intentionally omitting `terms`, `description`, and `deeplink`
 * so stripped compact summaries can NEVER be passed to `resolveVerifiedOffer`, `isPromotionApplicableToDeal`,
 * or `computeVoucherSavings` as full `MerchantPromotion` records.
 */
export interface CompactHubPromotionSummary {
  readonly kind: 'compact_hub_summary';
  promotionId: string;
  advertiserId: string;
  advertiserName: string | null;
  code: string | null;
  title: string;
  discountType: string | null;
  discountValue: number | null;
  minSpend: number | null;
  currency: string;
  attributable: boolean;
  startsAt: string | null;
  endsAt: string | null;
  status: string;
  source: string;
}

export interface CachedCompactPromotionsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  promotions: CompactHubPromotionSummary[];
  allAdvertiserIds?: string[];
}

export interface CachedMerchantPromotionsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  promotions: MerchantPromotion[];
}

export interface CachedDistinctShopsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  shops: string[];
}

export interface CachedMerchantDealsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  deals: NormalizedDeal[];
}

class OversizedIncrementalCacheBypassError extends Error {
  readonly snapshot: CachedMerchantPromotionsSnapshot;
  constructor(snapshot: CachedMerchantPromotionsSnapshot) {
    super('merchant promotions snapshot exceeds incremental cache safety budget');
    this.snapshot = snapshot;
  }
}

let nextSnapshotSeq = 1;
let latestPromoRefreshTask: { id: number; promise: Promise<CachedCompactPromotionsSnapshot> } | null = null;
let latestShopsRefreshTask: { id: number; promise: Promise<CachedDistinctShopsSnapshot> } | null = null;
const MAX_TRACKED_TASK_KEYS = 512;
const latestHubMerchantPromoTasks = new Map<string, { id: number; promise: Promise<CachedMerchantPromotionsSnapshot> }>();
const latestPdpMerchantPromoTasks = new Map<string, { id: number; promise: Promise<CachedMerchantPromotionsSnapshot> }>();
const latestHubMerchantDealTasks = new Map<string, { id: number; promise: Promise<CachedMerchantDealsSnapshot> }>();

function setBoundedTask<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_TASK_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function clampCompactTitle(raw: string): string {
  const trimmed = (raw || '').trim();
  const maybeWellFormed = (trimmed as string & { toWellFormed?: () => string }).toWellFormed;
  const safe = typeof maybeWellFormed === 'function' ? maybeWellFormed.call(trimmed) : trimmed;
  if (safe.length <= 320) return safe;
  let end = 320;
  const last = safe.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return safe.slice(0, Math.max(0, end));
}

/**
 * Projects full 32 KB `MerchantPromotion` records into compact hub summary DTOs AFTER
 * evaluating full-text commercial eligibility (`isPublisherInternalNotice`, `isShopperOfferPromotion`,
 * foreign-market locks, newsletter/multi-buy gates, and oversized-terms markers).
 *
 * Omitting multi-kilobyte `terms`, `description`, and `deeplink` strings from the shared directory
 * cache keeps serialized snapshots orders of magnitude under Next.js's 2 MiB incremental-cache ceiling.
 */
export function projectCompactHubPromotions(rows: readonly MerchantPromotion[]): CompactHubPromotionSummary[] {
  const out: CompactHubPromotionSummary[] = [];
  for (const p of rows) {
    if (isPublisherInternalNotice(p)) continue;
    if (p.status === 'active') {
      if (!isShopperOfferPromotion(p)) continue;
      if ((p.currency || 'EUR').trim().toUpperCase() !== 'EUR') continue;
    } else if (p.status !== 'revoked') {
      continue;
    }
    out.push({
      kind: 'compact_hub_summary',
      promotionId: p.promotionId,
      advertiserId: p.advertiserId,
      advertiserName: p.advertiserName,
      code: p.code,
      title: clampCompactTitle(p.title),
      discountType: p.discountType,
      discountValue: p.discountValue,
      minSpend: p.minSpend,
      currency: (p.currency || 'EUR').trim().toUpperCase(),
      attributable: p.attributable,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      status: p.status,
      source: p.source,
    });
  }
  return out;
}

export function partitionCompactHubPromotions(
  rows: readonly CompactHubPromotionSummary[],
  nowMs: number,
): {
  active: CompactHubPromotionSummary[];
  revoked: CompactHubPromotionSummary[];
  revokedCodes: Set<string>;
} {
  const revokedCodes = new Set<string>();
  const revokedByKey = new Map<string, CompactHubPromotionSummary>();
  for (const p of rows) {
    if (p.status !== 'revoked') continue;
    const codeUpper = p.code?.trim().toUpperCase() || '';
    if (codeUpper) {
      const key = `${p.advertiserId || ''}:${codeUpper}`;
      revokedCodes.add(key);
      const prev = revokedByKey.get(key);
      const isTombstone = p.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(p.title || '');
      const prevIsTombstone =
        prev != null &&
        (prev.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(prev.title || ''));
      if (!prev || (prevIsTombstone && !isTombstone)) {
        const sanitized = isTombstone ? { ...p, title: codeUpper } : p;
        revokedByKey.set(key, sanitized);
      }
    } else {
      revokedByKey.set(`id:${p.promotionId}`, p);
    }
  }
  const revoked = [...revokedByKey.values()];
  const active = rows.filter(
    (p) =>
      p.status === 'active' &&
      (p.currency || 'EUR').trim().toUpperCase() === 'EUR' &&
      (!p.code || !revokedCodes.has(`${p.advertiserId || ''}:${p.code.trim().toUpperCase()}`)) &&
      (!p.startsAt || !Number.isFinite(Date.parse(p.startsAt)) || Date.parse(p.startsAt) <= nowMs) &&
      (!p.endsAt || !Number.isFinite(Date.parse(p.endsAt)) || Date.parse(p.endsAt) > nowMs),
  );
  active.sort((a, b) => Number(Boolean(b.code?.trim())) - Number(Boolean(a.code?.trim())));
  return { active, revoked, revokedCodes };
}

async function readCompactPromotionsSnapshotDirect(
  assignedId = nextSnapshotSeq++,
): Promise<CachedCompactPromotionsSnapshot> {
  const res = await getAllActiveAndRevokedPromotionsResult();
  if (!res.ok) {
    throw new Error('[vouchers-hub] promotions query failed');
  }
  return {
    snapshotId: assignedId,
    fetchedAtMs: Date.now(),
    promotions: projectCompactHubPromotions(res.promotions),
    allAdvertiserIds: [...new Set(res.promotions.map((p) => p.advertiserId.trim()).filter(Boolean))],
  };
}

async function readDistinctShopsSnapshotDirect(assignedId = nextSnapshotSeq++): Promise<CachedDistinctShopsSnapshot> {
  const res = await distinctShopsResult('DE');
  if (!res.ok) {
    throw new Error('[vouchers-hub] distinct_shops query failed');
  }
  return {
    snapshotId: assignedId,
    fetchedAtMs: Date.now(),
    shops: res.shops,
  };
}

async function readMerchantPromotionsSnapshotDirect(
  advertiserId: string,
  assignedId = nextSnapshotSeq++,
  guardIncrementalSize = false,
): Promise<CachedMerchantPromotionsSnapshot> {
  const res = await getPromotionsForMerchantResult(advertiserId);
  if (!res.ok) {
    throw new Error(`[merchant-promotions-cache] merchant promotions query failed for ${advertiserId}`);
  }
  const snap: CachedMerchantPromotionsSnapshot = {
    snapshotId: assignedId,
    fetchedAtMs: Date.now(),
    promotions: res.promotions,
  };
  if (guardIncrementalSize && Buffer.byteLength(JSON.stringify(snap), 'utf8') > MAX_SAFE_INCREMENTAL_CACHE_BYTES) {
    throw new OversizedIncrementalCacheBypassError(snap);
  }
  return snap;
}

async function readMerchantDealsSnapshotDirect(
  mode: 'aid' | 'shop',
  value: string,
  assignedId = nextSnapshotSeq++,
): Promise<CachedMerchantDealsSnapshot> {
  const list =
    mode === 'aid'
      ? await queryDeals({ country: 'DE', merchantId: value, limit: 24, sort: 'discount' })
      : await queryDeals({ country: 'DE', shop: value, limit: 24, sort: 'discount' });
  const filtered = mode === 'aid' ? list.filter((d) => d.merchantId === value) : list;
  return {
    snapshotId: assignedId,
    fetchedAtMs: Date.now(),
    deals: filtered,
  };
}

const getCachedCompactPromotionsSnapshot = unstable_cache(
  () => {
    const id = nextSnapshotSeq++;
    const promise = readCompactPromotionsSnapshotDirect(id);
    latestPromoRefreshTask = { id, promise };
    return promise;
  },
  ['vouchers-hub-compact-promotions-v3'],
  { revalidate: VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS, tags: ['promotions'] },
);

const getCachedDistinctShopsSnapshot = unstable_cache(
  () => {
    const id = nextSnapshotSeq++;
    const promise = readDistinctShopsSnapshotDirect(id);
    latestShopsRefreshTask = { id, promise };
    return promise;
  },
  ['vouchers-hub-distinct-shops-de-v2'],
  { revalidate: VOUCHER_HUB_SHOPS_REVALIDATE_SECONDS, tags: ['deals'] },
);

const getCachedHubMerchantPromotionsSnapshot = unstable_cache(
  (advertiserId: string) => {
    const id = nextSnapshotSeq++;
    const promise = readMerchantPromotionsSnapshotDirect(advertiserId, id, true);
    setBoundedTask(latestHubMerchantPromoTasks, advertiserId, { id, promise });
    return promise;
  },
  ['vouchers-hub-merchant-promotions-v2'],
  { revalidate: VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS, tags: ['promotions'] },
);

const getCachedPdpMerchantPromotionsSnapshot = unstable_cache(
  (advertiserId: string) => {
    const id = nextSnapshotSeq++;
    const promise = readMerchantPromotionsSnapshotDirect(advertiserId, id, true);
    setBoundedTask(latestPdpMerchantPromoTasks, advertiserId, { id, promise });
    return promise;
  },
  ['pdp-merchant-promotions-v2'],
  { revalidate: PDP_PROMOS_REVALIDATE_SECONDS, tags: ['promotions'] },
);

const getCachedHubMerchantDealsSnapshot = unstable_cache(
  (mode: 'aid' | 'shop', value: string) => {
    const id = nextSnapshotSeq++;
    const promise = readMerchantDealsSnapshotDirect(mode, value, id);
    setBoundedTask(latestHubMerchantDealTasks, `${mode}:${value}`, { id, promise });
    return promise;
  },
  ['vouchers-hub-merchant-deals-v2'],
  { revalidate: VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS, tags: ['deals'] },
);

function tryRevalidateTag(tag: string): void {
  try {
    revalidateTag(tag);
  } catch {
    // Ignore when invoked during a Server Component render or outside a Next.js request/action store.
  }
}

/**
 * Loads compact hub promotion summaries with a strict maximum snapshot age (`180s`).
 *
 * Next.js 14 `unstable_cache` normally serves stale entries during background SWR and swallows
 * background refresh errors. By tracking whether a background refresh task was spawned during
 * `getCachedCompactPromotionsSnapshot()` AND enforcing `nowMs - fetchedAtMs <= MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS`,
 * expired snapshots never mask database failures or serve revoked codes beyond the freshness window.
 */
export async function loadFreshHubPromotionSnapshot(nowMs = Date.now()): Promise<{
  promotions: CompactHubPromotionSummary[];
  allAdvertiserIds: string[];
}> {
  if (!supabaseConfigured()) {
    const res = await getAllActiveAndRevokedPromotionsResult();
    return {
      promotions: projectCompactHubPromotions(res.promotions),
      allAdvertiserIds: [...new Set(res.promotions.map((p) => p.advertiserId.trim()).filter(Boolean))],
    };
  }

  const prevTaskId = latestPromoRefreshTask?.id ?? 0;
  let snap: CachedCompactPromotionsSnapshot;
  try {
    snap = await getCachedCompactPromotionsSnapshot();
  } catch (err) {
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      const direct = await readCompactPromotionsSnapshotDirect();
      return {
        promotions: direct.promotions,
        allAdvertiserIds: direct.allAdvertiserIds ?? [],
      };
    }
    throw err;
  }

  const spawnedBackgroundRefresh =
    latestPromoRefreshTask !== null &&
    latestPromoRefreshTask.id !== prevTaskId &&
    snap.snapshotId < latestPromoRefreshTask.id;

  if (spawnedBackgroundRefresh && latestPromoRefreshTask) {
    const fresh = await latestPromoRefreshTask.promise;
    await Promise.resolve();
    await Promise.resolve();
    return {
      promotions: fresh.promotions,
      allAdvertiserIds: fresh.allAdvertiserIds ?? [],
    };
  }

  if (!Number.isFinite(snap.fetchedAtMs) || nowMs - snap.fetchedAtMs > MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS) {
    const fresh = await readCompactPromotionsSnapshotDirect();
    tryRevalidateTag('promotions');
    return {
      promotions: fresh.promotions,
      allAdvertiserIds: fresh.allAdvertiserIds ?? [],
    };
  }

  return {
    promotions: snap.promotions,
    allAdvertiserIds:
      snap.allAdvertiserIds ?? [...new Set(snap.promotions.map((p) => p.advertiserId.trim()).filter(Boolean))],
  };
}

export async function loadFreshHubPromotions(nowMs = Date.now()): Promise<CompactHubPromotionSummary[]> {
  return (await loadFreshHubPromotionSnapshot(nowMs)).promotions;
}

export async function loadFreshDistinctShops(nowMs = Date.now()): Promise<string[]> {
  if (!supabaseConfigured()) {
    return (await distinctShopsResult('DE')).shops;
  }

  const prevTaskId = latestShopsRefreshTask?.id ?? 0;
  let snap: CachedDistinctShopsSnapshot;
  try {
    snap = await getCachedDistinctShopsSnapshot();
  } catch (err) {
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      return (await readDistinctShopsSnapshotDirect()).shops;
    }
    throw err;
  }

  const spawnedBackgroundRefresh =
    latestShopsRefreshTask !== null &&
    latestShopsRefreshTask.id !== prevTaskId &&
    snap.snapshotId < latestShopsRefreshTask.id;

  if (spawnedBackgroundRefresh && latestShopsRefreshTask) {
    const fresh = await latestShopsRefreshTask.promise;
    await Promise.resolve();
    await Promise.resolve();
    return fresh.shops;
  }

  if (!Number.isFinite(snap.fetchedAtMs) || nowMs - snap.fetchedAtMs > MAX_DISTINCT_SHOPS_SNAPSHOT_AGE_MS) {
    const fresh = await readDistinctShopsSnapshotDirect();
    tryRevalidateTag('deals');
    return fresh.shops;
  }

  return snap.shops;
}

async function loadFreshScopedMerchantPromotions(
  advertiserId: string,
  cacheGetter: (aid: string) => Promise<CachedMerchantPromotionsSnapshot>,
  taskMap: Map<string, { id: number; promise: Promise<CachedMerchantPromotionsSnapshot> }>,
  maxAgeMs: number,
  nowMs: number,
): Promise<MerchantPromotion[]> {
  const cleanId = advertiserId.trim();
  if (!cleanId) return [];
  if (!supabaseConfigured()) {
    return (await getPromotionsForMerchantResult(cleanId)).promotions;
  }

  const prevTaskId = taskMap.get(cleanId)?.id ?? 0;
  let snap: CachedMerchantPromotionsSnapshot;
  try {
    snap = await cacheGetter(cleanId);
  } catch (err) {
    if (err instanceof OversizedIncrementalCacheBypassError) {
      return err.snapshot.promotions;
    }
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      return (await readMerchantPromotionsSnapshotDirect(cleanId)).promotions;
    }
    throw err;
  }

  const currentTask = taskMap.get(cleanId) ?? null;
  const spawnedBackgroundRefresh =
    currentTask !== null && currentTask.id !== prevTaskId && snap.snapshotId < currentTask.id;

  if (spawnedBackgroundRefresh && currentTask) {
    try {
      const fresh = await currentTask.promise;
      await Promise.resolve();
      await Promise.resolve();
      return fresh.promotions;
    } catch (err) {
      if (err instanceof OversizedIncrementalCacheBypassError) {
        return err.snapshot.promotions;
      }
      throw err;
    }
  }

  if (!Number.isFinite(snap.fetchedAtMs) || nowMs - snap.fetchedAtMs > maxAgeMs) {
    const fresh = await readMerchantPromotionsSnapshotDirect(cleanId);
    tryRevalidateTag('promotions');
    return fresh.promotions;
  }

  return snap.promotions;
}

export async function loadFreshMerchantPromotionsForHub(
  advertiserId: string,
  nowMs = Date.now(),
): Promise<MerchantPromotion[]> {
  return loadFreshScopedMerchantPromotions(
    advertiserId,
    getCachedHubMerchantPromotionsSnapshot,
    latestHubMerchantPromoTasks,
    MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS,
    nowMs,
  );
}

export async function loadFreshMerchantPromotionsForPdp(
  advertiserId: string,
  nowMs = Date.now(),
): Promise<MerchantPromotion[]> {
  return loadFreshScopedMerchantPromotions(
    advertiserId,
    getCachedPdpMerchantPromotionsSnapshot,
    latestPdpMerchantPromoTasks,
    MAX_PDP_PROMO_SNAPSHOT_AGE_MS,
    nowMs,
  );
}

export async function loadFullPromotionsForAdvertisers(
  advertiserIds: readonly string[],
  nowMs = Date.now(),
): Promise<MerchantPromotion[]> {
  const uniqueIds = [...new Set(advertiserIds.map((s) => s.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const lists = await Promise.all(uniqueIds.map((aid) => loadFreshMerchantPromotionsForHub(aid, nowMs)));
  return lists.flat();
}

export async function loadFreshMerchantHubDeals(
  opts: { advertiserId?: string; shop?: string },
  nowMs = Date.now(),
): Promise<NormalizedDeal[]> {
  const mode = opts.advertiserId ? 'aid' : 'shop';
  const value = (opts.advertiserId ?? opts.shop ?? '').trim();
  if (!value) return [];
  if (!supabaseConfigured()) {
    return readMerchantDealsSnapshotDirect(mode, value)
      .then((r) => r.deals)
      .catch(() => []);
  }

  const taskKey = `${mode}:${value}`;
  const prevTaskId = latestHubMerchantDealTasks.get(taskKey)?.id ?? 0;
  let snap: CachedMerchantDealsSnapshot;
  try {
    snap = await getCachedHubMerchantDealsSnapshot(mode, value);
  } catch (err) {
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      return (await readMerchantDealsSnapshotDirect(mode, value)).deals;
    }
    throw err;
  }

  const currentTask = latestHubMerchantDealTasks.get(taskKey) ?? null;
  const spawnedBackgroundRefresh =
    currentTask !== null && currentTask.id !== prevTaskId && snap.snapshotId < currentTask.id;

  if (spawnedBackgroundRefresh && currentTask) {
    const fresh = await currentTask.promise;
    await Promise.resolve();
    await Promise.resolve();
    return fresh.deals;
  }

  if (!Number.isFinite(snap.fetchedAtMs) || nowMs - snap.fetchedAtMs > MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS) {
    const fresh = await readMerchantDealsSnapshotDirect(mode, value);
    tryRevalidateTag('deals');
    return fresh.deals;
  }

  return snap.deals;
}

const VALID_NUMERIC_ADVERTISER_ID_RE = /^[1-9]\d{0,9}$/;

export function matchCompactMerchantPromos(
  promos: readonly CompactHubPromotionSummary[],
  merchantSlug: string,
): CompactHubPromotionSummary[] {
  const direct = promos.filter((p) => {
    const candidate = slugify(p.advertiserName || p.advertiserId);
    return candidate === merchantSlug || slugify(p.advertiserId) === merchantSlug;
  });
  const advIds = new Set(direct.map((p) => p.advertiserId).filter(Boolean));
  if (advIds.size === 0) return direct;
  return promos.filter((p) => advIds.has(p.advertiserId));
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface ResolvedMerchantVoucherHubData {
  notFound: boolean;
  merchantName: string;
  advertiserIds: string[];
  activePromos: MerchantPromotion[];
  revokedPromos: MerchantPromotion[];
  pricingPool: MerchantPromotion[];
  dealsByAdvertiser: Map<string, NormalizedDeal[]>;
  scopedDeals: NormalizedDeal[];
}

export async function resolveMerchantVoucherHubData(input: {
  merchantSlug: string;
  compactPromos: readonly CompactHubPromotionSummary[];
  shops: readonly string[];
  knownAdvertiserIds?: ReadonlySet<string> | null;
  knownPromoAdvertiserIds?: ReadonlySet<string> | null;
  joinedProgrammesResult?: { kpis: ReadonlyMap<string, unknown>; ok: boolean } | null;
  nowMs?: number;
  horizonMs?: number;
  loadFullPromosFn?: (advertiserIds: readonly string[], nowMs: number) => Promise<MerchantPromotion[]>;
  loadDealsFn?: (opts: { advertiserId?: string; shop?: string }, nowMs: number) => Promise<NormalizedDeal[]>;
}): Promise<ResolvedMerchantVoucherHubData> {
  const {
    merchantSlug,
    compactPromos,
    shops,
    knownAdvertiserIds = null,
    knownPromoAdvertiserIds = null,
    joinedProgrammesResult = null,
    nowMs = Date.now(),
    horizonMs = 0,
    loadFullPromosFn = loadFullPromotionsForAdvertisers,
    loadDealsFn = loadFreshMerchantHubDeals,
  } = input;
  const startWallMs = Date.now();

  const emptyResult: ResolvedMerchantVoucherHubData = {
    notFound: true,
    merchantName: '',
    advertiserIds: [],
    activePromos: [],
    revokedPromos: [],
    pricingPool: [],
    dealsByAdvertiser: new Map(),
    scopedDeals: [],
  };

  if (/^\d+$/.test(merchantSlug) && !VALID_NUMERIC_ADVERTISER_ID_RE.test(merchantSlug)) {
    return emptyResult;
  }

  const compactMatched = matchCompactMerchantPromos(compactPromos, merchantSlug);
  const matchedShopName = shops.find((s) => slugify(s) === merchantSlug) ?? null;
  const compactAdvIds = [...new Set(compactMatched.map((p) => p.advertiserId).filter(Boolean))];

  let canResolveNumericAdvertiserId = false;
  if (compactAdvIds.length === 0 && !matchedShopName && VALID_NUMERIC_ADVERTISER_ID_RE.test(merchantSlug)) {
    const inExplicitSet = knownAdvertiserIds != null && knownAdvertiserIds.has(merchantSlug);
    const inPromoSnapshot = knownPromoAdvertiserIds != null && knownPromoAdvertiserIds.has(merchantSlug);
    const inJoinedKpis = joinedProgrammesResult != null && joinedProgrammesResult.kpis.has(merchantSlug);

    if (inExplicitSet || inPromoSnapshot || inJoinedKpis) {
      canResolveNumericAdvertiserId = true;
    } else if (joinedProgrammesResult != null && !joinedProgrammesResult.ok) {
      // Preserve known promotion-snapshot & cached KPI advertiser IDs independently of fresh KPI success,
      // and fail closed without uncached scoped DB queries when an unresolved numeric ID arrives during KPI degradation.
      throw new Error(
        '[merchant-voucher-hub] cannot verify numeric advertiser directory while programme KPI read is degraded',
      );
    } else if (knownAdvertiserIds == null && knownPromoAdvertiserIds == null && joinedProgrammesResult == null) {
      canResolveNumericAdvertiserId = true;
    }
  }

  const advertiserIds =
    compactAdvIds.length > 0
      ? compactAdvIds
      : canResolveNumericAdvertiserId
        ? [merchantSlug]
        : [];

  if (compactMatched.length === 0 && !matchedShopName && advertiserIds.length === 0) {
    return emptyResult;
  }

  // Treat the full merchant-scoped promotions result (including authoritative `[]` when a promotion has expired)
  // as the sole source of truth for commercial pricing. Never fall back to stripped compact summaries.
  const matched: MerchantPromotion[] = advertiserIds.length > 0 ? await loadFullPromosFn(advertiserIds, nowMs) : [];
  const namedPromo = matched.find((p) => p.advertiserName) ?? compactMatched.find((p) => p.advertiserName);

  const dealsByAdvertiser = new Map<string, NormalizedDeal[]>();
  let scopedDeals: NormalizedDeal[] = [];
  if (advertiserIds.length > 0) {
    const dealEntries = await mapConcurrent(advertiserIds, 6, async (aid) => {
      const list = supabaseConfigured()
        ? await loadDealsFn({ advertiserId: aid }, nowMs)
        : await loadDealsFn({ advertiserId: aid }, nowMs).catch(() => []);
      return [aid, list.filter((d) => d.merchantId === aid)] as const;
    });
    for (const [aid, list] of dealEntries) {
      dealsByAdvertiser.set(aid, list);
    }
    const seenDealIds = new Set<string>();
    const maxLen = Math.max(0, ...dealEntries.map(([, l]) => l.length));
    for (let idx = 0; idx < maxLen && scopedDeals.length < 24; idx++) {
      for (const [, list] of dealEntries) {
        if (idx >= list.length) continue;
        const d = list[idx];
        if (!seenDealIds.has(d.productId)) {
          seenDealIds.add(d.productId);
          scopedDeals.push(d);
          if (scopedDeals.length >= 24) break;
        }
      }
    }
  } else {
    const shopLabel = namedPromo?.advertiserName || matchedShopName || '';
    scopedDeals = shopLabel
      ? supabaseConfigured()
        ? await loadDealsFn({ shop: shopLabel }, nowMs)
        : await loadDealsFn({ shop: shopLabel }, nowMs).catch(() => [])
      : [];
  }

  if (matched.length === 0 && scopedDeals.length === 0) {
    return emptyResult;
  }

  const merchantName =
    namedPromo?.advertiserName || matchedShopName || scopedDeals[0]?.shopName || merchantSlug.replace(/-/g, ' ');
  // Advance the evaluation clock by elapsed async I/O duration so a voucher expiring while
  // per-merchant promotions or deals are loading is never partitioned as active.
  const elapsedIoMs = Math.max(0, Date.now() - startWallMs);
  const postIoNowMs = nowMs + elapsedIoMs;
  const horizonFiltered = matched.filter((p) => {
    if (p.status !== 'active') return true;
    if (p.endsAt && Number.isFinite(Date.parse(p.endsAt)) && Date.parse(p.endsAt) - postIoNowMs <= horizonMs) {
      return false;
    }
    return true;
  });
  const { active: activePromos, revoked: revokedPromos } = partitionMerchantVoucherPromotions(
    horizonFiltered,
    postIoNowMs,
  );
  const pricingPool = [...activePromos, ...revokedPromos];

  return {
    notFound: false,
    merchantName,
    advertiserIds,
    activePromos,
    revokedPromos,
    pricingPool,
    dealsByAdvertiser,
    scopedDeals,
  };
}
