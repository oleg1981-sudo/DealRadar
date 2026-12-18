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

const REST_PAGE = 1000;

async function backfillAdvertiserNames(promos: MerchantPromotion[]): Promise<MerchantPromotion[]> {
  if (promos.length === 0) return promos;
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
      const { data } = await supabase()
        .from('affiliate_programmes')
        .select('programme_id, name')
        .in('programme_id', missingIds);
      for (const row of (data ?? []) as { programme_id?: unknown; name?: unknown }[]) {
        const pid = row.programme_id != null ? String(row.programme_id).trim() : '';
        const name = typeof row.name === 'string' ? row.name.trim() : '';
        if (pid && name) nameById.set(pid, name);
      }
    } catch {
      // Non-fatal enrichment fallback.
    }
  }
  return promos.map((p) =>
    !p.advertiserName && nameById.has(p.advertiserId)
      ? { ...p, advertiserName: nameById.get(p.advertiserId) ?? null }
      : p,
  );
}

export async function getPromotionsForMerchant(advertiserId: string | null | undefined): Promise<MerchantPromotion[]> {
  if (!advertiserId || !supabaseConfigured()) return [];
  try {
    const idStr = String(advertiserId);
    const [activeRes, revokedRes] = await Promise.all([
      supabase()
        .from('merchant_promotions')
        .select('*')
        .eq('advertiser_id', idStr)
        .eq('status', 'active')
        .order('updated_at', { ascending: false })
        .limit(100),
      supabase()
        .from('merchant_promotions')
        .select('*')
        .eq('advertiser_id', idStr)
        .eq('status', 'revoked')
        .order('updated_at', { ascending: false })
        .limit(200),
    ]);
    if (activeRes.error) {
      console.warn('[promotions.repo] merchant active query warning:', activeRes.error.message);
    }
    if (revokedRes.error) {
      console.warn('[promotions.repo] merchant revoked query warning:', revokedRes.error.message);
    }
    const merged = [...(activeRes.data ?? []), ...(revokedRes.data ?? [])].map((r) =>
      fromPromoRow(r as Record<string, unknown>),
    );
    return backfillAdvertiserNames(merged);
  } catch (err) {
    console.warn('[promotions.repo] merchant query failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
}

export async function getAllActiveAndRevokedPromotions(): Promise<MerchantPromotion[]> {
  if (!supabaseConfigured()) return [];
  try {
    const all: MerchantPromotion[] = [];
    for (let offset = 0; offset < 5000; offset += REST_PAGE) {
      const { data, error } = await supabase()
        .from('merchant_promotions')
        .select('*')
        .in('status', ['active', 'revoked'])
        .order('updated_at', { ascending: false })
        .order('promotion_id', { ascending: true })
        .range(offset, offset + REST_PAGE - 1);
      if (error) {
        console.warn('[promotions.repo] list query warning:', error.message);
        break;
      }
      const rows = (data ?? []).map((r) => fromPromoRow(r as Record<string, unknown>));
      all.push(...rows);
      if (rows.length < REST_PAGE) break;
    }
    return backfillAdvertiserNames(all);
  } catch (err) {
    console.warn('[promotions.repo] list query failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
}
