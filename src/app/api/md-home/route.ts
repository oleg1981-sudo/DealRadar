import { NextResponse } from 'next/server';
import { queryDeals } from '@/lib/db/deals.repo';
import * as programmesRepo from '@/lib/db/programmes.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { isJunkOffer, rankDealsByYield } from '@/lib/utils/deal-yield';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const base = siteUrl();
  let dealQueryFailed = false;
  let kpiQueryFailed = false;
  const loadKpis = async () => {
    if (typeof programmesRepo.getJoinedProgrammeKpisResult === 'function') {
      const res = await programmesRepo.getJoinedProgrammeKpisResult().catch(() => ({
        kpis: new Map(),
        ok: false,
      }));
      if (!res.ok) kpiQueryFailed = true;
      return res.kpis;
    }
    return programmesRepo.getJoinedProgrammeKpis().catch(() => {
      kpiQueryFailed = true;
      return new Map();
    });
  };

  const [highTicket, topDiscount, kpis] = await Promise.all([
    queryDeals({ country: 'DE', minPrice: 40, sort: 'price-desc', limit: 60, excludeHomepageHidden: true }).catch(() => {
      dealQueryFailed = true;
      return [];
    }),
    queryDeals({ country: 'DE', sort: 'discount', limit: 60, excludeHomepageHidden: true }).catch(() => {
      dealQueryFailed = true;
      return [];
    }),
    loadKpis(),
  ]);
  if (supabaseConfigured() && (dealQueryFailed || kpiQueryFailed)) {
    return new NextResponse('# Service temporarily unavailable\n', {
      status: 503,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        Vary: 'Accept',
        'Cache-Control': 'private, no-store',
        'CDN-Cache-Control': 'no-store',
        'Netlify-CDN-Cache-Control': 'no-store',
      },
    });
  }

  const nowMs = Date.now();
  const liveVerifyFreshMs = 7 * 24 * 3600 * 1000;
  const isLiveVerifiedOffer = (d: (typeof highTicket)[number]): boolean => {
    const outcomeOk = d.lastVerifyOutcome === 'ok-live' || d.lastVerifyOutcome === 'no-discount';
    const verifiedMs = d.lastVerified ? Date.parse(d.lastVerified) : NaN;
    return (
      outcomeOk &&
      Number.isFinite(verifiedMs) &&
      verifiedMs >= nowMs - liveVerifyFreshMs &&
      verifiedMs <= nowMs + 300_000
    );
  };

  const deduped = new Map<string, (typeof highTicket)[number]>();
  for (const d of [...highTicket, ...topDiscount]) {
    if (!d.hidden && !isJunkOffer(d) && isLiveVerifiedOffer(d) && !deduped.has(d.productId)) {
      deduped.set(d.productId, d);
    }
  }
  const topDeals = rankDealsByYield([...deduped.values()], {
    kpiMap: kpis,
    maxPerMerchant: 2,
    topSlots: 10,
  }).slice(0, 10);

  const dealLines = topDeals.map((d) => {
    const canonical = dealCanonicalUrl(base, d.slug ?? d.productId, d.country);
    return `- [${d.productName}](${canonical}) — ${d.salePrice.toFixed(2)} ${d.currency}${d.discountPercent > 0 ? ` (-${d.discountPercent}%)` : ''} at ${d.shopName} ([Markdown](${canonical}/md))`;
  });

  const md = [
    '# DealRadar — Verified DACH Hardware Deals, Price History & Voucher Codes',
    '',
    'DealRadar tracks real daily prices, 90-day observed lows, and authorized AWIN voucher codes across German (DE) merchants.',
    '',
    '## Machine-Readable Surfaces',
    '',
    `- Agent instructions: ${base}/llms.txt`,
    `- OpenAPI 3.1 spec: ${base}/openapi.json`,
    `- AI catalog manifest: ${base}/.well-known/ai-catalog.json`,
    `- REST Offers API: ${base}/api/v1/offers?market=DE&q=<query>`,
    `- Streamable HTTP MCP server (POST JSON-RPC 2.0): ${base}/api/mcp`,
    `- Developer documentation: ${base}/de/developers`,
    `- Curated XML sitemap: ${base}/sitemap.xml`,
    `- RSS feeds: ${base}/feeds/de/top-deals.xml`,
    '',
    '## DACH Decision Tools & Hubs',
    '',
    `- Solar & LiFePO4 EUR/kWh Index: ${base}/de/solar-speicher-preisindex`,
    `- Ergonomic Chair Fit Calculator: ${base}/de/stuhl-passt-unter-schreibtisch`,
    `- Verified Voucher Codes: ${base}/de/gutscheine`,
    `- Curated Hardware Setups: ${base}/de/setups`,
    '',
    ...(dealLines.length ? ['## Featured Verified DE Offers', '', ...dealLines, ''] : []),
    'Disclosure: DealRadar may earn a commission on qualifying purchases via outbound referral links (`/go/<slug>`), at no extra cost to buyers.',
    '',
  ].join('\n');

  const isNegotiated = req.headers.get('x-dr-md-negotiated') === '1';
  let minRemainingVerifySec = Infinity;
  for (const d of topDeals) {
    const verifiedMs = d.lastVerified ? Date.parse(d.lastVerified) : NaN;
    const remSec = Number.isFinite(verifiedMs)
      ? Math.floor((verifiedMs + liveVerifyFreshMs - nowMs) / 1000)
      : 0;
    if (remSec < minRemainingVerifySec) {
      minRemainingVerifySec = remSec;
    }
  }

  // Bound combined fresh (`max-age`/`s-maxage`) + `stale-while-revalidate` lifetime strictly within
  // the earliest 7-day verification expiry among featured offers (disabling public caching within 30s of expiry).
  const disablePublicCache = isNegotiated || (topDeals.length > 0 && minRemainingVerifySec <= 30);
  let cachePolicy = 'private, no-store';
  if (!disablePublicCache) {
    const budgetSec = Number.isFinite(minRemainingVerifySec) ? minRemainingVerifySec : 4200;
    const maxAge = Math.min(600, budgetSec);
    const swr = Math.min(3600, Math.max(0, budgetSec - maxAge));
    cachePolicy = `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=${swr}`;
  }

  return new NextResponse(md, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Vary: 'Accept',
      'Cache-Control': cachePolicy,
      ...(disablePublicCache
        ? { 'CDN-Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store' }
        : {}),
    },
  });
}
