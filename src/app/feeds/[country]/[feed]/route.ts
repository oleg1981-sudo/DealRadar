import { NextResponse } from 'next/server';
import { queryDeals } from '@/lib/db/deals.repo';
import * as programmesRepo from '@/lib/db/programmes.repo';
import * as promotionsRepo from '@/lib/db/promotions.repo';
import { isActiveCountry } from '@/lib/geo/countries';

async function loadMerchantPromosForFeed(merchantId: string): Promise<{
  promotions: promotionsRepo.MerchantPromotion[];
  ok: boolean;
}> {
  let hasResultFn = false;
  try {
    hasResultFn = typeof promotionsRepo.getPromotionsForMerchantResult === 'function';
  } catch {
    hasResultFn = false;
  }
  if (hasResultFn) {
    try {
      return await promotionsRepo.getPromotionsForMerchantResult(merchantId);
    } catch {
      return { promotions: [], ok: false };
    }
  }
  try {
    return { promotions: await promotionsRepo.getPromotionsForMerchant(merchantId), ok: true };
  } catch {
    return { promotions: [], ok: false };
  }
}
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { isJunkOffer, rankDealsByYield } from '@/lib/utils/deal-yield';
import type { CountryCode } from '@/lib/providers/types';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const DISCLOSURE =
  'Anzeige / Affiliate-Hinweis: DealRadar erhält bei Qualifikationskäufen über Weiterleitungen eine Provision ohne Mehrkosten.';

const xmlEscape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

const LIVE_VERIFICATION_FRESHNESS_MS = 7 * 24 * 3600 * 1000;

function remainingLiveVerifySeconds(
  deal: { lastVerified?: string | null; lastVerifyOutcome?: string | null },
  nowMs: number,
): number | null {
  const outcome = deal.lastVerifyOutcome ?? null;
  if (outcome !== 'ok-live' && outcome !== 'no-discount') return null;
  if (!deal.lastVerified) return null;
  const verifiedMs = Date.parse(deal.lastVerified);
  if (!Number.isFinite(verifiedMs)) return null;
  const ageMs = nowMs - verifiedMs;
  if (ageMs < -300_000 || ageMs > LIVE_VERIFICATION_FRESHNESS_MS) return null;
  return Math.max(0, Math.floor((LIVE_VERIFICATION_FRESHNESS_MS - Math.max(0, ageMs)) / 1000));
}

export async function GET(
  _req: Request,
  { params }: { params: { country: string; feed: string } },
) {
  const country = (params.country || '').toUpperCase();
  const feed = (params.feed || '').toLowerCase();
  if (!isActiveCountry(country) || !['top-deals.xml', 'vouchers.xml', 'high-ticket.xml'].includes(feed)) {
    return new NextResponse('Not Found', { status: 404 });
  }

  const now = new Date();
  const nowMs = now.getTime();
  const base = siteUrl();
  const selfUrl = `${base}/feeds/${country.toLowerCase()}/${feed}`;
  const minPrice = feed === 'high-ticket.xml' ? 100 : 20;
  let dbFailed = false;
  const loadKpisForFeed = async () => {
    let hasResultFn = false;
    try {
      hasResultFn = typeof programmesRepo.getJoinedProgrammeKpisResult === 'function';
    } catch {
      hasResultFn = false;
    }
    if (hasResultFn) {
      try {
        const res = await programmesRepo.getJoinedProgrammeKpisResult();
        if (!res.ok) dbFailed = true;
        return res.kpis;
      } catch {
        dbFailed = true;
        return new Map();
      }
    }
    try {
      return await programmesRepo.getJoinedProgrammeKpis();
    } catch {
      dbFailed = true;
      return new Map();
    }
  };
  const [highTicketDeals, topDiscountDeals, kpis] = await Promise.all([
    queryDeals({
      country: country as CountryCode,
      minPrice,
      sort: 'price-desc',
      limit: 60,
    }).catch(() => {
      dbFailed = true;
      return [];
    }),
    queryDeals({
      country: country as CountryCode,
      minPrice,
      sort: 'discount',
      limit: 60,
    }).catch(() => {
      dbFailed = true;
      return [];
    }),
    loadKpisForFeed(),
  ]);

  const rawById = new Map<string, (typeof highTicketDeals)[number]>();
  for (const d of [...topDiscountDeals, ...highTicketDeals]) {
    if (!rawById.has(d.productId)) rawById.set(d.productId, d);
  }
  // Verified RSS feeds ("Verifizierte DACH Hardware-Preise und Gutscheine") MUST exclude failed-verification
  // (`fetch-error`) or unverified/stale offers before yield ranking.
  const cleanDeals = [...rawById.values()].filter(
    (d) => !isJunkOffer(d) && d.discountPercent <= 85 && remainingLiveVerifySeconds(d, nowMs) !== null,
  );
  const rankedDeals = rankDealsByYield(cleanDeals, {
    kpiMap: kpis,
    maxPerMerchant: 2,
    topSlots: 25,
  });

  const merchantIds = [...new Set(rankedDeals.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoEntries = await Promise.all(
    merchantIds.map(async (mid) => {
      const res = await loadMerchantPromosForFeed(mid);
      if (!res.ok) dbFailed = true;
      return [mid, res.promotions] as const;
    }),
  );
  const promoMap = new Map(promoEntries);

  // Sample the evaluation clock AFTER all DB and promotion awaits so slow upstream I/O
  // can never admit an offer whose 7-day verification expired during the request or overshoot max-age.
  const evalNow = new Date();
  const evalNowMs = evalNow.getTime();

  const rankedOffers = rankedDeals
    .map((deal) => {
      const promos = deal.merchantId ? promoMap.get(deal.merchantId) ?? [] : [];
      const offer = resolveVerifiedOffer({ deal, promotions: promos, baseUrl: base, now: evalNow });
      return { deal, offer };
    })
    .filter(({ deal, offer }) => offer.isLiveVerified && remainingLiveVerifySeconds(deal, evalNowMs) !== null);

  // Compute earliest promotion transition (including future startsAt) BEFORE filtering vouchers.xml
  // so an empty or pre-transition voucher feed never caches across an upcoming promotion start.
  let minTransition: number | null = null;
  for (const { offer } of rankedOffers) {
    if (
      offer.nextTransitionSeconds !== null &&
      (minTransition === null || offer.nextTransitionSeconds < minTransition)
    ) {
      minTransition = offer.nextTransitionSeconds;
    }
  }
  const minTtl = rankedOffers.reduce((acc, i) => Math.min(acc, i.offer.cacheTtlSeconds), 1800);

  const items = rankedOffers
    .filter(({ offer }) => (feed === 'vouchers.xml' ? Boolean(offer.bestVoucher) : true))
    .slice(0, 25);

  let minVerifyRemaining: number | null = null;
  for (const { deal } of items) {
    const rem = remainingLiveVerifySeconds(deal, evalNowMs);
    if (rem !== null && (minVerifyRemaining === null || rem < minVerifyRemaining)) {
      minVerifyRemaining = rem;
    }
  }

  const xmlItems = items
    .map(({ deal, offer }) => {
      const canonical = dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country);
      const go = offer.goUrl('rss');
      const voucherLine = offer.bestVoucher ? ` | Gutschein: ${offer.bestVoucher.code}` : '';
      const summary = `${deal.shopName} · ${offer.effectivePrice.toFixed(2)} ${deal.currency}${
        offer.effectiveDiscountPercent > 0 ? ` (-${offer.effectiveDiscountPercent}%)` : ''
      }${voucherLine} · Zum Angebot: ${go} · ${DISCLOSURE}`;
      return `  <item>
    <title>${xmlEscape(`${deal.productName} (${offer.effectivePrice.toFixed(2)} ${deal.currency})`)}</title>
    <link>${xmlEscape(canonical)}</link>
    <guid isPermaLink="false">${xmlEscape(deal.productId)}</guid>
    <pubDate>${new Date(offer.checkedAt).toUTCString()}</pubDate>
    <description>${xmlEscape(summary)}</description>
  </item>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>${xmlEscape(`DealRadar ${country} — ${feed.replace('.xml', '')}`)}</title>
  <link>${xmlEscape(`${base}/${country.toLowerCase()}`)}</link>
  <atom:link href="${xmlEscape(selfUrl)}" rel="self" type="application/rss+xml" />
  <description>${xmlEscape('Verifizierte DACH Hardware-Preise und Gutscheine · ' + DISCLOSURE)}</description>
${xmlItems}
</channel>
</rss>\n`;

  const hardExpiryBound =
    minTransition !== null && minVerifyRemaining !== null
      ? Math.min(minTransition, minVerifyRemaining)
      : (minTransition ?? minVerifyRemaining);
  const effectiveTtl = hardExpiryBound !== null ? Math.min(minTtl, hardExpiryBound) : minTtl;
  const headers: Record<string, string> = {
    'Content-Type': 'application/rss+xml; charset=utf-8',
  };
  if (
    dbFailed ||
    rankedOffers.length === 0 ||
    effectiveTtl <= 0 ||
    (minVerifyRemaining !== null && minVerifyRemaining <= 30)
  ) {
    headers['Cache-Control'] = 'private, no-store';
    headers['CDN-Cache-Control'] = 'no-store';
  } else {
    const ttl = Math.min(1800, effectiveTtl);
    const swr =
      hardExpiryBound !== null ? Math.max(0, Math.min(600, hardExpiryBound - ttl)) : Math.min(ttl, 600);
    headers['Cache-Control'] = `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=${swr}`;
  }

  return new NextResponse(xml, {
    status: 200,
    headers,
  });
}
