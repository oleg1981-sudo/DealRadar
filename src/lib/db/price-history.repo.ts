/**
 * Price-history repository — the only module that talks to the `price_history`
 * table. Rows are written by scripts/snapshot-prices.cjs (one per product per
 * UTC day, verified price winning the day); this reads them back for the
 * per-deal cardiogram.
 *
 * Dev-mode behaviour matches deals.repo: without Supabase configured there is
 * simply no history, and the UI falls back to its honest two-point line.
 */
import 'server-only';
import { supabase, supabaseConfigured } from './supabase';

export interface PricePoint {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  salePrice: number;
  originalPrice: number;
}

function cutoffDayIso(days: number): string {
  const safeDays = Math.max(1, Math.floor(days));
  return new Date(Date.now() - safeDays * 86_400_000).toISOString().slice(0, 10);
}

/** Recorded daily prices for one product, oldest → newest, within the last `days` calendar days. */
export async function queryPriceHistory(
  productId: string,
  days = 90,
  currency?: string,
): Promise<PricePoint[]> {
  if (!supabaseConfigured()) return [];
  let q = supabase()
    .from('price_history')
    .select('day, sale_price, original_price, currency')
    .eq('product_id', productId)
    .gte('day', cutoffDayIso(days))
    .order('day', { ascending: false })
    .limit(days);
  if (currency) {
    q = q.eq('currency', currency);
  }
  const { data, error } = await q;
  if (error) throw new Error(`[price-history.repo] query failed: ${error.message}`);
  return (data ?? [])
    .reverse()
    .map((r) => ({
      day: r.day as string,
      salePrice: Number(r.sale_price),
      originalPrice: Number(r.original_price),
    }));
}

/** Batch-load recorded daily prices for multiple products in a single round-trip. */
export async function queryPriceHistoryBatch(
  productIds: string[],
  days = 90,
): Promise<Map<string, PricePoint[]>> {
  const out = new Map<string, PricePoint[]>();
  const uniqueIds = [...new Set(productIds.filter(Boolean))];
  if (!supabaseConfigured() || uniqueIds.length === 0) return out;

  const { data, error } = await supabase()
    .from('price_history')
    .select('product_id, day, sale_price, original_price')
    .in('product_id', uniqueIds)
    .gte('day', cutoffDayIso(days))
    .order('day', { ascending: true })
    .limit(Math.min(5000, uniqueIds.length * (days + 2)));
  if (error) throw new Error(`[price-history.repo] batch query failed: ${error.message}`);

  for (const r of data ?? []) {
    const pid = String(r.product_id);
    const list = out.get(pid) ?? [];
    list.push({
      day: r.day as string,
      salePrice: Number(r.sale_price),
      originalPrice: Number(r.original_price),
    });
    out.set(pid, list);
  }
  return out;
}
