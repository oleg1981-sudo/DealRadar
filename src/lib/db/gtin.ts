import 'server-only';
import { getDealBySlug, queryDeals } from './deals.repo';
import { supabase, supabaseConfigured } from './supabase';
import type { CountryCode, NormalizedDeal } from '@/lib/providers/types';

export async function lookupDealsByGtin(gtin: string, market: CountryCode): Promise<NormalizedDeal[]> {
  const clean = gtin.replace(/[^\d]/g, '');
  if (clean.length < 8 || clean.length > 14) return [];

  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[gtin] Supabase is required in production');
    }
    const pool = await queryDeals({ country: market, limit: 200, includeLowTicket: true, includeVariants: true });
    return pool.filter((d) => d.eanCode === clean || d.upcCode === clean);
  }

  const { data, error } = await supabase()
    .from('deals')
    .select('slug')
    .eq('country', market)
    .eq('hidden', false)
    .or(`ean_code.eq.${clean},upc_code.eq.${clean}`)
    .limit(10);
  if (error) {
    throw new Error(`[gtin] lookup failed: ${error.message}`);
  }
  if (!data?.length) return [];

  const slugs = data.map((r: { slug?: string }) => r.slug).filter(Boolean) as string[];
  // Propagate hydration failures rather than swallowing them to `null`, so `/api/v1/offers?gtin=...`
  // never caches a false empty `200 count: 0` response during transient database timeouts.
  const resolved = await Promise.all(slugs.map((s) => getDealBySlug(s, market)));
  return resolved.filter((d): d is NormalizedDeal => d !== null);
}
