/**
 * GET /api/price-history?productId=awin:12345
 * Recorded daily prices for one deal (oldest → newest), for the cardiogram.
 * History only grows once a day, so the 30-min Redis TTL is comfortably fresh.
 */
import { NextRequest, NextResponse } from 'next/server';
import * as priceHistoryRepo from '@/lib/db/price-history.repo';
import { cacheGet, cacheKey, cacheSet, rateLimitPublicApi } from '@/lib/cache/redis';
import { clientIp } from '@/lib/utils/request-ip';
import { isValidCanonicalProductId } from '@/lib/utils/product-id';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const { success } = await rateLimitPublicApi(clientIp(req));
  if (!success) {
    return NextResponse.json(
      { error: 'rate_limit_exceeded' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }

  const productId = req.nextUrl.searchParams.get('productId') ?? '';
  // provider-prefixed ids like "awin:12345", "awin:DE:adv127459:46139558297731", or "awin:DE:adv19810:X/1"
  if (!isValidCanonicalProductId(productId)) {
    return NextResponse.json({ error: 'bad_product_id' }, { status: 400 });
  }

  const rawCurrency = (req.nextUrl.searchParams.get('currency') ?? '').trim().toUpperCase();
  if (rawCurrency && !/^[A-Z]{3}$/.test(rawCurrency)) {
    return NextResponse.json({ error: 'bad_currency' }, { status: 400 });
  }

  let currency = rawCurrency || undefined;
  if (!currency) {
    let hasStateResolver = false;
    try {
      hasStateResolver = typeof priceHistoryRepo.resolveProductCurrencyState === 'function';
    } catch {
      hasStateResolver = false;
    }

    if (hasStateResolver) {
      let state: Awaited<ReturnType<typeof priceHistoryRepo.resolveProductCurrencyState>>;
      try {
        state = await priceHistoryRepo.resolveProductCurrencyState(productId);
      } catch (err) {
        state = { status: 'error', message: err instanceof Error ? err.message : String(err) };
      }
      if (state.status === 'found') {
        currency = state.currency;
      } else if (state.status === 'error') {
        return NextResponse.json(
          { error: 'currency_lookup_failed' },
          { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
        );
      } else {
        // Missing product or unconfigured local dev DB: never run an unscoped mixed-currency query or cache empty ambiguity.
        return NextResponse.json(
          { points: [], cached: false },
          { status: 200, headers: { 'Cache-Control': 'private, no-store' } },
        );
      }
    } else {
      try {
        currency = await priceHistoryRepo.resolveProductCurrency(productId);
      } catch {
        return NextResponse.json(
          { error: 'currency_lookup_failed' },
          { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
        );
      }
      if (!currency) {
        return NextResponse.json(
          { points: [], cached: false },
          { status: 200, headers: { 'Cache-Control': 'private, no-store' } },
        );
      }
    }
  }

  const key = cacheKey('price-history', { productId, currency });
  const cached = await cacheGet<unknown[]>(key);
  if (cached) {
    return NextResponse.json({ points: cached, ...(currency ? { currency } : {}), cached: true });
  }

  try {
    const points = await priceHistoryRepo.queryPriceHistory(productId, 90, currency);
    await cacheSet(key, points);
    return NextResponse.json({ points, ...(currency ? { currency } : {}), cached: false });
  } catch (e) {
    console.error('[api/price-history]', e);
    return NextResponse.json(
      { error: 'internal' },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
