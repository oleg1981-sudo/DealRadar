import 'server-only';
import { getDealBySlug, queryDeals } from './deals.repo';
import { supabase, supabaseConfigured } from './supabase';
import type { CountryCode, NormalizedDeal } from '@/lib/providers/types';

export async function lookupDealsByGtin(gtin: string, market: CountryCode): Promise<NormalizedDeal[]> {
  const clean = gtin.replace(/[^\d]/g, '');
  if (clean.length < 8 || clean.length > 14) return [];

  if (supabaseConfigured()) {
    const { data, error } = await supabase()
      .from('deals')
      .select('slug')
      .eq('country', market)
      .eq('hidden', false)
      .or(`ean_code.eq.${clean},upc_code.eq.${clean}`)
      .limit(10);
    if (!error && data?.length) {
      const slugs = data.map((r: { slug?: string }) => r.slug).filter(Boolean) as string[];
      const resolved = await Promise.all(slugs.map((s) => getDealBySlug(s, market).catch(() => null)));
      return resolved.filter((d): d is NormalizedDeal => d !== null);
    }
  }

  const pool = await queryDeals({ country: market, limit: 200, includeLowTicket: true });
  return pool.filter((d) => d.eanCode === clean || d.upcCode === clean);
}
