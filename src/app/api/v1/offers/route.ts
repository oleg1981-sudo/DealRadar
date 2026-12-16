import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getDealBySlug, queryDeals } from '@/lib/db/deals.repo';
import { queryPriceHistory } from '@/lib/db/price-history.repo';
import { getPromotionsForMerchant, type MerchantPromotion } from '@/lib/db/promotions.repo';
import { supabase, supabaseConfigured } from '@/lib/db/supabase';
import { rateLimitDeals } from '@/lib/cache/redis';
import { isActiveCountry } from '@/lib/geo/countries';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode, type NormalizedDeal } from '@/lib/providers/types';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const DISCLOSURE =
  'DealRadar may earn a commission when you buy through outbound links (/go/<slug>), at no extra cost to you.';

async function lookupByGtin(gtin: string, market: CountryCode): Promise<NormalizedDeal[]> {
  const clean = gtin.replace(/[^\d]/g, '');
  if (clean.length < 8 || clean.length > 14) return [];
  if (supabaseConfigured()) {
    const { data, error } = await supabase()
      .from('deals')
      .select('*')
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

export async function GET(req: NextRequest) {
  const { success } = await rateLimitDeals(clientIp(req));
  if (!success) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  }

  const sp = req.nextUrl.searchParams;
  const rawMarket = (sp.get('market') ?? 'DE').trim().toUpperCase();
  if (!isActiveCountry(rawMarket)) {
    return NextResponse.json({ error: 'unsupported_market', supported: ['DE'] }, { status: 400 });
  }
  const market = rawMarket as CountryCode;

  const slug = sp.get('slug')?.trim() || '';
  const gtin = sp.get('gtin')?.trim() || '';
  const q = sp.get('q')?.trim() || '';
  const merchant = sp.get('merchant')?.trim() || '';
  const category = sp.get('category')?.trim() || '';
  if (category && !CATEGORY_SLUGS.includes(category as CategorySlug)) {
    return NextResponse.json({ error: 'unknown_category' }, { status: 400 });
  }

  const rawLimit = Number.parseInt(sp.get('limit') ?? '10', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(25, Math.max(1, rawLimit)) : 10;

  let deals: NormalizedDeal[] = [];
  if (slug) {
    const one = await getDealBySlug(slug, market);
    if (one) deals = [one];
  } else if (gtin) {
    deals = await lookupByGtin(gtin, market);
  } else {
    deals = await queryDeals({
      country: market,
      q: q || undefined,
      shop: merchant || undefined,
      category: (category as CategorySlug) || undefined,
      limit,
      sort: 'price-desc',
    });
  }

  const slice = deals.slice(0, limit);
  const merchantIds = [...new Set(slice.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoEntries = await Promise.all(
    merchantIds.map(async (mid) => [mid, await getPromotionsForMerchant(mid).catch(() => [])] as const),
  );
  const promoMap = new Map<string, MerchantPromotion[]>(promoEntries.map(([k, v]) => [k, [...v]]));

  const histories = slice.length <= 5
    ? await Promise.all(slice.map((d) => queryPriceHistory(d.productId).catch(() => [])))
    : slice.map(() => []);

  const base = siteUrl();
  let minTtl = 3600;
  const offers = slice.map((deal, idx) => {
    const promos = deal.merchantId ? promoMap.get(deal.merchantId) ?? [] : [];
    const offer = resolveVerifiedOffer({ deal, history: histories[idx], promotions: promos, baseUrl: base });
    if (offer.cacheTtlSeconds < minTtl) minTtl = offer.cacheTtlSeconds;
    const canonical = dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country);
    return {
      product_id: deal.productId,
      slug: deal.slug,
      title: deal.productName,
      brand: deal.brand,
      gtin: deal.eanCode || deal.upcCode || null,
      mpn: deal.mpn || deal.modelNumber || null,
      shop_name: deal.shopName,
      market: deal.country,
      currency: deal.currency,
      availability: deal.hidden ? 'out_of_stock' : 'in_stock',
      sale_price: deal.salePrice,
      original_price: deal.discountPercent > 0 ? deal.originalPrice : null,
      discount_percent: deal.discountPercent > 0 ? deal.discountPercent : 0,
      effective_price: offer.effectivePrice,
      effective_discount_percent: offer.effectiveDiscountPercent,
      reference_basis: offer.referenceBasis,
      observed_days: offer.observedDays,
      is_verified_historical_low: offer.isVerifiedHistoricalLow,
      historical_low_price: offer.observedDays >= 21 ? deal.historicalLowPrice ?? null : null,
      checked_at: offer.checkedAt,
      voucher: offer.bestVoucher
        ? {
            code: offer.bestVoucher.code,
            title: offer.bestVoucher.title,
            savings_eur: offer.bestVoucher.savingsEur,
            ends_at: offer.bestVoucher.endsAt,
            attributable: offer.bestVoucher.attributable,
          }
        : null,
      canonical_url: canonical,
      markdown_url: `${canonical}/md`,
      go_url: offer.goUrl('api'),
      disclosure: DISCLOSURE,
    };
  });

  const payload = {
    market,
    count: offers.length,
    disclosure: DISCLOSURE,
    offers,
  };
  const bodyStr = JSON.stringify(payload);
  const etag = `W/"${crypto.createHash('sha256').update(bodyStr).digest('hex').slice(0, 16)}"`;
  const ifNoneMatch = req.headers.get('if-none-match');
  const maxAge = Math.max(60, Math.min(300, minTtl));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ETag: etag,
    'Cache-Control': `public, s-maxage=${maxAge}, stale-while-revalidate=600`,
  };

  if (ifNoneMatch === etag) {
    return new NextResponse(null, { status: 304, headers });
  }

  return new NextResponse(bodyStr, { status: 200, headers });
}
