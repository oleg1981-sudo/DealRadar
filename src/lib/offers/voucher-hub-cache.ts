import { revalidateTag, unstable_cache } from 'next/cache';
import {
  getAllActiveAndRevokedPromotionsResult,
  getPromotionsForMerchantResult,
  type MerchantPromotion,
} from '@/lib/db/promotions.repo';
import { distinctShopsResult } from '@/lib/db/deals.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { isPublisherInternalNotice, isShopperOfferPromotion } from '@/lib/offers/voucher-hub';

export const VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS = 180;
export const VOUCHER_HUB_SHOPS_REVALIDATE_SECONDS = 300;
export const MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS = VOUCHER_HUB_PROMOS_REVALIDATE_SECONDS * 1000;
export const MAX_DISTINCT_SHOPS_SNAPSHOT_AGE_MS = VOUCHER_HUB_SHOPS_REVALIDATE_SECONDS * 1000;

export interface CachedPromotionsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  promotions: MerchantPromotion[];
}

export interface CachedDistinctShopsSnapshot {
  snapshotId: number;
  fetchedAtMs: number;
  shops: string[];
}

let nextSnapshotSeq = 1;
let latestPromoRefreshTask: { id: number; promise: Promise<CachedPromotionsSnapshot> } | null = null;
let latestShopsRefreshTask: { id: number; promise: Promise<CachedDistinctShopsSnapshot> } | null = null;

function clampCompactTitle(raw: string): string {
  const trimmed = (raw || '').trim();
  return trimmed.length <= 320 ? trimmed : trimmed.slice(0, 320);
}

/**
 * Projects full 32 KB `MerchantPromotion` records into compact hub summary DTOs AFTER
 * evaluating full-text commercial eligibility (`isPublisherInternalNotice`, `isShopperOfferPromotion`,
 * foreign-market locks, newsletter/multi-buy gates, and oversized-terms markers).
 *
 * Omitting multi-kilobyte `terms`, `description`, and `deeplink` strings from the shared directory
 * cache keeps serialized snapshots orders of magnitude under Next.js's 2 MiB incremental-cache ceiling.
 */
export function projectCompactHubPromotions(rows: readonly MerchantPromotion[]): MerchantPromotion[] {
  const out: MerchantPromotion[] = [];
  for (const p of rows) {
    if (isPublisherInternalNotice(p)) continue;
    if (p.status === 'active') {
      if (!isShopperOfferPromotion(p)) continue;
      if ((p.currency || 'EUR').trim().toUpperCase() !== 'EUR') continue;
    } else if (p.status !== 'revoked') {
      continue;
    }
    out.push({
      promotionId: p.promotionId,
      advertiserId: p.advertiserId,
      advertiserName: p.advertiserName,
      code: p.code,
      title: clampCompactTitle(p.title),
      description: null,
      discountType: p.discountType,
      discountValue: p.discountValue,
      minSpend: p.minSpend,
      currency: (p.currency || 'EUR').trim().toUpperCase(),
      attributable: p.attributable,
      deeplink: null,
      terms: null,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      status: p.status,
      source: p.source,
    });
  }
  return out;
}

async function readCompactPromotionsSnapshotDirect(assignedId = nextSnapshotSeq++): Promise<CachedPromotionsSnapshot> {
  const res = await getAllActiveAndRevokedPromotionsResult();
  if (!res.ok) {
    throw new Error('[vouchers-hub] promotions query failed');
  }
  return {
    snapshotId: assignedId,
    fetchedAtMs: Date.now(),
    promotions: projectCompactHubPromotions(res.promotions),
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

const getCachedCompactPromotionsSnapshot = unstable_cache(
  () => {
    const id = nextSnapshotSeq++;
    const promise = readCompactPromotionsSnapshotDirect(id);
    latestPromoRefreshTask = { id, promise };
    return promise;
  },
  ['vouchers-hub-compact-promotions-v2'],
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

function tryRevalidateTag(tag: string): void {
  try {
    revalidateTag(tag);
  } catch {
    // Ignore when invoked outside a Next.js request/action store in isolated unit tests.
  }
}

/**
 * Loads compact hub promotions with a strict maximum snapshot age (`180s`).
 *
 * Next.js 14 `unstable_cache` normally serves stale entries during background SWR and swallows
 * background refresh errors. By tracking whether a background refresh task was spawned during
 * `getCachedCompactPromotionsSnapshot()` AND enforcing `nowMs - fetchedAtMs <= MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS`,
 * expired snapshots never mask database failures or serve revoked codes beyond the freshness window.
 */
export async function loadFreshHubPromotions(nowMs = Date.now()): Promise<MerchantPromotion[]> {
  if (!supabaseConfigured()) {
    const res = await getAllActiveAndRevokedPromotionsResult();
    return projectCompactHubPromotions(res.promotions);
  }

  const prevTaskId = latestPromoRefreshTask?.id ?? 0;
  let snap: CachedPromotionsSnapshot;
  try {
    snap = await getCachedCompactPromotionsSnapshot();
  } catch (err) {
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      return (await readCompactPromotionsSnapshotDirect()).promotions;
    }
    throw err;
  }

  const spawnedBackgroundRefresh =
    latestPromoRefreshTask !== null &&
    latestPromoRefreshTask.id !== prevTaskId &&
    // When `getCachedCompactPromotionsSnapshot()` missed cold, `snap` IS the awaited result of `latestPromoRefreshTask.promise`.
    // When `isStale` triggered background SWR, `snap` is an older snapshot (`fetchedAtMs` / `snapshotId` predates the new task).
    snap.snapshotId < latestPromoRefreshTask.id;

  if (spawnedBackgroundRefresh && latestPromoRefreshTask) {
    const fresh = await latestPromoRefreshTask.promise;
    // Allow Next.js's `.then(cacheNewResult)` microtask chain to commit the refreshed entry to `incrementalCache`
    // before returning so an immediately following request hits the updated cache entry cleanly.
    await Promise.resolve();
    await Promise.resolve();
    return fresh.promotions;
  }

  if (!Number.isFinite(snap.fetchedAtMs) || nowMs - snap.fetchedAtMs > MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS) {
    const fresh = await readCompactPromotionsSnapshotDirect();
    tryRevalidateTag('promotions');
    return fresh.promotions;
  }

  return snap.promotions;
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

export async function loadFullPromotionsForAdvertisers(advertiserIds: readonly string[]): Promise<MerchantPromotion[]> {
  const uniqueIds = [...new Set(advertiserIds.map((s) => s.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const lists = await Promise.all(
    uniqueIds.map(async (aid) => {
      const res = await getPromotionsForMerchantResult(aid);
      if (supabaseConfigured() && !res.ok) {
        throw new Error(`[merchant-voucher-hub] merchant promotions query failed for ${aid}`);
      }
      return res.promotions;
    }),
  );
  return lists.flat();
}
