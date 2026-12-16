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

export async function getPromotionsForMerchant(advertiserId: string | null | undefined): Promise<MerchantPromotion[]> {
  if (!advertiserId || !supabaseConfigured()) return [];
  try {
    const { data, error } = await supabase()
      .from('merchant_promotions')
      .select('*')
      .eq('advertiser_id', String(advertiserId))
      .in('status', ['active', 'revoked'])
      .order('updated_at', { ascending: false })
      .limit(40);
    if (error) {
      console.warn('[promotions.repo] merchant query warning:', error.message);
      return [];
    }
    return (data ?? []).map((r) => fromPromoRow(r as Record<string, unknown>));
  } catch (err) {
    console.warn('[promotions.repo] merchant query failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
}

export async function getAllActiveAndRevokedPromotions(): Promise<MerchantPromotion[]> {
  if (!supabaseConfigured()) return [];
  try {
    const { data, error } = await supabase()
      .from('merchant_promotions')
      .select('*')
      .in('status', ['active', 'revoked'])
      .order('updated_at', { ascending: false })
      .limit(500);
    if (error) {
      console.warn('[promotions.repo] list query warning:', error.message);
      return [];
    }
    return (data ?? []).map((r) => fromPromoRow(r as Record<string, unknown>));
  } catch (err) {
    console.warn('[promotions.repo] list query failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
}
