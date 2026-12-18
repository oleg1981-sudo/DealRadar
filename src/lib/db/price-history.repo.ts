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
  currency?: string;
}

function cutoffDayIso(days: number): string {
  const safeDays = Math.max(1, Math.floor(days));
  // Inclusive `day >= cutoff` over `safeDays` calendar days (today + safeDays - 1 prior days = at most safeDays days).
  return new Date(Date.now() - (safeDays - 1) * 86_400_000).toISOString().slice(0, 10);
}

export type ProductCurrencyResolution =
  | { status: 'found'; currency: string }
  | { status: 'not_found' }
  | { status: 'unconfigured' }
  | { status: 'error'; message: string };

/** Resolve canonical currency state distinguishing missing products from database lookup errors. */
export async function resolveProductCurrencyState(productId: string): Promise<ProductCurrencyResolution> {
  if (!productId) return { status: 'not_found' };
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      return { status: 'error', message: 'Supabase is required in production' };
    }
    return { status: 'unconfigured' };
  }
  try {
    const { data, error } = await supabase()
      .from('deals')
      .select('currency')
      .eq('product_id', productId)
      .maybeSingle();
    if (error) return { status: 'error', message: error.message };
    const cur = typeof data?.currency === 'string' ? data.currency.trim().toUpperCase() : '';
    if (!/^[A-Z]{3}$/.test(cur)) return { status: 'not_found' };
    return { status: 'found', currency: cur };
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Resolve the canonical currency of a deal by product_id (undefined when unconfigured or absent). */
export async function resolveProductCurrency(productId: string): Promise<string | undefined> {
  const res = await resolveProductCurrencyState(productId);
  return res.status === 'found' ? res.currency : undefined;
}

/** Recorded daily prices for one product, oldest → newest, within the last `days` calendar days. */
export async function queryPriceHistory(
  productId: string,
  days = 90,
  currency?: string,
): Promise<PricePoint[]> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[price-history.repo] Supabase is required in production');
    }
    return [];
  }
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
      ...(r.currency ? { currency: String(r.currency) } : {}),
    }));
}

/** Batch-load recorded daily prices for multiple products with PostgREST pagination (<1,000 rows/page) and per-product 90-day caps. */
export async function queryPriceHistoryBatch(
  productIds: string[],
  days = 90,
  currencyByProduct?: Map<string, string>,
): Promise<Map<string, PricePoint[]>> {
  const out = new Map<string, PricePoint[]>();
  const uniqueIds = [...new Set(productIds.filter(Boolean))];
  if (uniqueIds.length === 0) return out;
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[price-history.repo] Supabase is required in production');
    }
    return out;
  }

  const safeDays = Math.max(1, Math.floor(days));
  const cutoff = cutoffDayIso(safeDays);
  const PAGE = 900;
  const ID_CHUNK = 80;
  const descByProduct = new Map<string, PricePoint[]>();

  for (let c = 0; c < uniqueIds.length; c += ID_CHUNK) {
    const idSlice = uniqueIds.slice(c, c + ID_CHUNK);
    for (let from = 0; ; from += PAGE) {
      let q = supabase()
        .from('price_history')
        .select('product_id, day, sale_price, original_price, currency')
        .in('product_id', idSlice)
        .gte('day', cutoff)
        .order('product_id', { ascending: true })
        .order('day', { ascending: false });
      q = typeof (q as { range?: unknown }).range === 'function'
        ? q.range(from, from + PAGE - 1)
        : q.limit(PAGE);
      const { data, error } = await q;
      if (error) throw new Error(`[price-history.repo] batch query failed: ${error.message}`);
      const rows = data ?? [];
      for (const r of rows) {
        const pid = String(r.product_id);
        const expectedCur = currencyByProduct?.get(pid);
        if (expectedCur && r.currency && String(r.currency).toUpperCase() !== expectedCur.toUpperCase()) {
          continue;
        }
        const list = descByProduct.get(pid) ?? [];
        if (list.length < safeDays) {
          list.push({
            day: r.day as string,
            salePrice: Number(r.sale_price),
            originalPrice: Number(r.original_price),
          });
          descByProduct.set(pid, list);
        }
      }
      if (rows.length < PAGE || typeof (q as { range?: unknown }).range !== 'function') break;
    }
  }

  for (const [pid, list] of descByProduct.entries()) {
    out.set(pid, [...list].reverse());
  }
  return out;
}
