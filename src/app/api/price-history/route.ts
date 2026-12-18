/**
 * GET /api/price-history?productId=awin:12345
 * Recorded daily prices for one deal (oldest → newest), for the cardiogram.
 * History only grows once a day, so the 30-min Redis TTL is comfortably fresh.
 */
import { NextRequest, NextResponse } from 'next/server';
import * as priceHistoryRepo from '@/lib/db/price-history.repo';
import { cacheGet, cacheKey, cacheSet, rateLimitPublicApi } from '@/lib/cache/redis';
import { clientIp } from '@/lib/utils/request-ip';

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
  // provider-prefixed ids like "awin:12345" or "awin:DE:adv127459:46139558297731"
  if (!/^[a-z0-9]+:[a-z0-9:._-]{1,120}$/i.test(productId)) {
    return NextResponse.json({ error: 'bad_product_id' }, { status: 400 });
  }

  const rawCurrency = (req.nextUrl.searchParams.get('currency') ?? '').trim().toUpperCase();
  if (rawCurrency && !/^[A-Z]{3}$/.test(rawCurrency)) {
    return NextResponse.json({ error: 'bad_currency' }, { status: 400 });
  }

  let currency = rawCurrency || undefined;
  if (!currency) {
    try {
      if (typeof priceHistoryRepo.resolveProductCurrency === 'function') {
        currency = await priceHistoryRepo.resolveProductCurrency(productId);
      }
    } catch {
      currency = undefined;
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
    return NextResponse.json({ error: 'internal' }, { status: 500 });
  }
}
