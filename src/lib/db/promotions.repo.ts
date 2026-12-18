import 'server-only';
import { supabase, supabaseConfigured } from './supabase';

export interface MerchantPromotion {
  promotionId: string;
  advertiserId: string;
  advertiserName: string | null;
  code: string | null;
  title: string;
  description: string | null;
  discountType: string | null;
  discountValue: number | null;
  minSpend: number | null;
  currency: string;
  attributable: boolean;
  deeplink: string | null;
  terms: string | null;
  startsAt: string | null;
  endsAt: string | null;
  status: string;
  source: string;
}

function fromPromoRow(r: Record<string, unknown>): MerchantPromotion {
  return {
    promotionId: String(r.promotion_id),
    advertiserId: String(r.advertiser_id),
    advertiserName: (r.advertiser_name as string) ?? null,
    code: (r.code as string) ?? null,
    title: String(r.title ?? ''),
    description: (r.description as string) ?? null,
    discountType: (r.discount_type as string) ?? null,
    discountValue: r.discount_value == null ? null : Number(r.discount_value),
    minSpend: r.min_spend == null ? null : Number(r.min_spend),
    currency: String(r.currency ?? 'EUR'),
    attributable: Boolean(r.attributable),
    deeplink: (r.deeplink as string) ?? null,
    terms: (r.terms as string) ?? null,
    startsAt: (r.starts_at as string) ?? null,
    endsAt: (r.ends_at as string) ?? null,
    status: String(r.status ?? 'active'),
    source: String(r.source ?? 'awin_api'),
  };
}

const REST_PAGE = 900;
const MAX_PROMOTION_ROWS = 50_000;

const BACKFILL_CHUNK = 400;

async function backfillAdvertiserNames(
  promos: MerchantPromotion[],
): Promise<{ promotions: MerchantPromotion[]; ok: boolean }> {
  if (promos.length === 0) return { promotions: promos, ok: true };
  const nameById = new Map<string, string>();
  for (const p of promos) {
    if (p.advertiserId && p.advertiserName && !nameById.has(p.advertiserId)) {
      nameById.set(p.advertiserId, p.advertiserName);
    }
  }
  const missingIds = [
    ...new Set(
      promos
        .filter((p) => p.advertiserId && !p.advertiserName && !nameById.has(p.advertiserId))
        .map((p) => p.advertiserId),
    ),
  ];
  if (missingIds.length > 0 && supabaseConfigured()) {
    try {
      for (let i = 0; i < missingIds.length; i += BACKFILL_CHUNK) {
        const chunk = missingIds.slice(i, i + BACKFILL_CHUNK);
        const { data, error } = await supabase()
          .from('affiliate_programmes')
          .select('programme_id, name')
          .in('programme_id', chunk);
        if (error) {
          console.warn('[promotions.repo] affiliate_programmes backfill failed (failing closed):', error.message);
          return { promotions: [], ok: false };
        }
        for (const row of (data ?? []) as { programme_id?: unknown; name?: unknown }[]) {
          const pid = row.programme_id != null ? String(row.programme_id).trim() : '';
          const name = typeof row.name === 'string' ? row.name.trim() : '';
          if (pid && name) nameById.set(pid, name);
        }
      }
    } catch (err) {
      console.warn(
        '[promotions.repo] affiliate_programmes backfill threw (failing closed):',
        err instanceof Error ? err.message : String(err),
      );
      return { promotions: [], ok: false };
    }
  }
  return {
    promotions: promos.map((p) =>
      !p.advertiserName && nameById.has(p.advertiserId)
        ? { ...p, advertiserName: nameById.get(p.advertiserId) ?? null }
        : p,
    ),
    ok: true,
  };
}

export interface PromotionsReadResult {
  promotions: MerchantPromotion[];
  ok: boolean;
}

async function fetchPagedMerchantStatus(idStr: string, status: 'active' | 'revoked'): Promise<Record<string, unknown>[] | null> {
  const out: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += REST_PAGE) {
    const remaining = MAX_PROMOTION_ROWS - out.length;
    const pageLimit = Math.min(REST_PAGE, Math.max(1, remaining));
    let q = supabase()
      .from('merchant_promotions')
      .select('*')
      .eq('advertiser_id', idStr)
      .eq('status', status)
      .order('promotion_id', { ascending: true });
    const hasRange = typeof (q as { range?: unknown }).range === 'function';
    q = hasRange ? q.range(offset, offset + REST_PAGE - 1) : q.limit(pageLimit);
    const { data, error } = await q;
    if (error) {
      console.warn(`[promotions.repo] merchant ${status} query failed:`, error.message);
      return null;
    }
    const page = (data ?? []) as Record<string, unknown>[];
    out.push(...page);
    if (out.length >= MAX_PROMOTION_ROWS) {
      console.warn(
        `[promotions.repo] merchant ${status} query reached ${MAX_PROMOTION_ROWS}-row safety ceiling; failing closed`,
      );
      return null;
    }
    if (!hasRange || page.length < REST_PAGE) break;
  }
  return out;
}

export async function getPromotionsForMerchantResult(
  advertiserId: string | null | undefined,
): Promise<PromotionsReadResult> {
  if (!advertiserId) return { promotions: [], ok: true };
  if (!supabaseConfigured()) {
    return { promotions: [], ok: process.env.NODE_ENV !== 'production' };
  }
  try {
    const idStr = String(advertiserId);
    const [activeRows, revokedRows] = await Promise.all([
      fetchPagedMerchantStatus(idStr, 'active'),
      fetchPagedMerchantStatus(idStr, 'revoked'),
    ]);
    // Fail closed if either active or revoked read failed so a revoked code can never surface as eligible.
    if (activeRows === null || revokedRows === null) {
      return { promotions: [], ok: false };
    }
    const merged = [...activeRows, ...revokedRows].map((r) => fromPromoRow(r));
    const backfilled = await backfillAdvertiserNames(merged);
    if (!backfilled.ok) {
      return { promotions: [], ok: false };
    }
    return { promotions: backfilled.promotions, ok: true };
  } catch (err) {
    console.warn('[promotions.repo] merchant query failed:', err instanceof Error ? err.message : String(err));
    return { promotions: [], ok: false };
  }
}

export async function getPromotionsForMerchant(advertiserId: string | null | undefined): Promise<MerchantPromotion[]> {
  return (await getPromotionsForMerchantResult(advertiserId)).promotions;
}

export async function getAllActiveAndRevokedPromotionsResult(): Promise<PromotionsReadResult> {
  if (!supabaseConfigured()) {
    return { promotions: [], ok: process.env.NODE_ENV !== 'production' };
  }
  try {
    const all: MerchantPromotion[] = [];
    for (let offset = 0; ; offset += REST_PAGE) {
      const { data, error } = await supabase()
        .from('merchant_promotions')
        .select('*')
        .in('status', ['active', 'revoked'])
        .order('promotion_id', { ascending: true })
        .range(offset, offset + REST_PAGE - 1);
      if (error) {
        console.warn('[promotions.repo] list query failed (failing closed):', error.message);
        return { promotions: [], ok: false };
      }
      const rows = (data ?? []).map((r) => fromPromoRow(r as Record<string, unknown>));
      all.push(...rows);
      if (all.length >= MAX_PROMOTION_ROWS) {
        console.warn(
          `[promotions.repo] global promotions query reached ${MAX_PROMOTION_ROWS}-row safety ceiling; failing closed`,
        );
        return { promotions: [], ok: false };
      }
      if (rows.length < REST_PAGE) break;
    }
    const backfilled = await backfillAdvertiserNames(all);
    if (!backfilled.ok) {
      return { promotions: [], ok: false };
    }
    return { promotions: backfilled.promotions, ok: true };
  } catch (err) {
    console.warn('[promotions.repo] list query failed:', err instanceof Error ? err.message : String(err));
    return { promotions: [], ok: false };
  }
}

export async function getAllActiveAndRevokedPromotions(): Promise<MerchantPromotion[]> {
  return (await getAllActiveAndRevokedPromotionsResult()).promotions;
}

export async function getPromotionById(promotionId: string): Promise<MerchantPromotion | null> {
  const cleanId = (promotionId || '').trim();
  if (!cleanId || cleanId.length > 160 || !supabaseConfigured()) return null;
  try {
    const { data, error } = await supabase()
      .from('merchant_promotions')
      .select('*')
      .eq('promotion_id', cleanId)
      .maybeSingle();
    if (error || !data) return null;
    const row = fromPromoRow(data as Record<string, unknown>);
    const backfilled = await backfillAdvertiserNames([row]);
    if (!backfilled.ok) return row;
    return backfilled.promotions[0] ?? row;
  } catch (err) {
    console.warn('[promotions.repo] getPromotionById failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}
