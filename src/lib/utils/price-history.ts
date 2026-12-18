/**
 * Price-window/series derivation for the per-deal cardiogram.
 *
 * We only show prices we actually know. Without recorded history, a provider
 * gives a current `salePrice` and a reference `originalPrice` — so the graph is
 * an HONEST straight line from the regular price down to today's price, NOT a
 * fabricated walk. Once the daily snapshot job has recorded real prices
 * (`price_history` table, served by /api/price-history), pass those recorded
 * sale prices in and the same line becomes a genuine curve.
 */
import type { NormalizedDeal } from '../providers/types';

/** The only price fields the window/series derivation reads (works for full rows and card projections). */
type PricedDeal = Pick<NormalizedDeal, 'salePrice' | 'originalPrice'> & { historicalLowPrice?: number | null };

export interface PriceWindow {
  low: number;
  high: number;
  current: number;
  /** Today's position in the window, 0 (= low) … 1 (= high). */
  position: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * @param history recorded daily sale prices, oldest → newest (may be empty).
 * The window spans everything we know: recorded lows may sit BELOW today's
 * price, so "low" is no longer always the current price. Besides the passed-in
 * series, `deal.historicalLowPrice` (maintained on the row by the
 * update_historical_lows_batch RPC from the same recorded data) counts too —
 * it's what lets deal CARDS show the true low without a per-card history query.
 */
export function priceWindow(deal: PricedDeal, history: number[] = []): PriceWindow {
  const current = round2(deal.salePrice);
  const recordedLow = deal.historicalLowPrice != null && deal.historicalLowPrice > 0 ? [deal.historicalLowPrice] : [];
  const high = round2(Math.max(deal.originalPrice, current, ...history));
  const low = round2(Math.min(current, ...recordedLow, ...history));
  const span = high - low;
  const position = span > 0 ? Math.min(1, Math.max(0, (current - low) / span)) : 0;
  return { low, high, current, position };
}

export interface PriceSeries {
  /** Chronological prices (oldest → newest), always ending at today's. */
  points: number[];
  /** True when no recorded rows back the line — the two points are only the
   *  compare-at → today RANGE, not measured prices. Consumers must present a
   *  synthetic series as a price range, never as history [FR-4.4,
   *  docs/specs/pdp-full-content]. */
  synthetic: boolean;
}

/**
 * The known prices as a chronological series (oldest → newest), always ending
 * at today's price. With recorded rows this is the real recorded curve;
 * otherwise it degrades to the regular price then today's price — a straight
 * line (two equal points when there's no discount) flagged `synthetic`.
 */
export function priceSeries(deal: PricedDeal, history: number[] = []): PriceSeries {
  const current = round2(deal.salePrice);
  const pts = history.map(round2);
  if (pts.length === 0 || pts[pts.length - 1] !== current) pts.push(current);
  if (pts.length >= 2) return { points: pts, synthetic: false };
  const high = round2(Math.max(deal.originalPrice, current));
  return { points: high > current ? [high, current] : [current, current], synthetic: true };
}
