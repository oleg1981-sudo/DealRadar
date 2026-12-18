/**
 * Agent-readable markdown surface [FR-5.2, docs/specs/pdp-full-content]:
 * GET /<locale>/deal/<slug>/md — the same verified facts the PDP renders, as
 * text/markdown with PINNED field labels (the acceptance harness EC-18 parses
 * them; change labels only with a spec amendment). Discovery: /llms.txt names
 * this surface; every sitemap deal URL + `/md` is the corresponding document.
 * Hidden deals follow Q-1: reachable (200) but X-Robots-Tag: noindex.
 */
import { getDealBySlug } from '@/lib/db/deals.repo';
import { queryPriceHistory } from '@/lib/db/price-history.repo';
import * as promotionsRepo from '@/lib/db/promotions.repo';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { unproxyImage } from '@/lib/utils/product-details';
import { renderableAttrs } from '@/lib/utils/renderable-attrs';
import { siteUrl } from '@/lib/utils/site-url';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { extractAdvertiserId } from '@/lib/utils/deal-yield';
import { hasIndexableContent } from '@/lib/utils/indexable';
import { routing } from '@/i18n/routing';

export const dynamic = 'force-dynamic';

const DISCLOSURE =
  'DealRadar may earn a commission when you buy through links on this site — at no extra cost to you.';

const BERLIN_ISO_DAY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function formatVoucherExpiryDayBerlin(endsAt: string): string {
  const ms = Date.parse(endsAt);
  if (!Number.isFinite(ms)) return endsAt.slice(0, 10);
  try {
    return BERLIN_ISO_DAY_FMT.format(new Date(ms));
  } catch {
    return endsAt.slice(0, 10);
  }
}

export async function GET(req: Request, { params }: { params: { locale: string; slug: string } }) {
  // Route handlers bypass the locale layout's notFound() AND the middleware
  // matcher (dotted paths) — validate here or /en.%0A…/md reflects attacker
  // text into the pinned-label surface [review wf_0a8eb867].
  const NOT_FOUND_HEADERS = {
    'Content-Type': 'text/plain; charset=utf-8',
    Vary: 'Accept',
    'Cache-Control': 'private, no-store',
    'CDN-Cache-Control': 'no-store',
    'Netlify-CDN-Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (!(routing.locales as readonly string[]).includes(params.locale)) {
    return new Response('not found', { status: 404, headers: NOT_FOUND_HEADERS });
  }
  const deal = await getDealBySlug(params.slug);
  if (!deal) return new Response('not found', { status: 404, headers: NOT_FOUND_HEADERS });

  const base = siteUrl();
  const canonicalUrl = dealCanonicalUrl(base, params.slug, deal.country);
  const advId = deal.merchantId || extractAdvertiserId(deal);
  let secondaryReadFailed = false;
  const loadPromos = async (): Promise<promotionsRepo.MerchantPromotion[]> => {
    if (!advId) return [];
    let hasResultFn = false;
    try {
      hasResultFn = typeof promotionsRepo.getPromotionsForMerchantResult === 'function';
    } catch {
      hasResultFn = false;
    }
    if (hasResultFn) {
      try {
        const res = await promotionsRepo.getPromotionsForMerchantResult(advId);
        if (!res.ok) secondaryReadFailed = true;
        return res.promotions;
      } catch {
        secondaryReadFailed = true;
        return [];
      }
    }
    try {
      return await promotionsRepo.getPromotionsForMerchant(advId);
    } catch {
      secondaryReadFailed = true;
      return [];
    }
  };
  const [history, promotions] = await Promise.all([
    queryPriceHistory(deal.productId, 90, deal.currency).catch(() => {
      secondaryReadFailed = true;
      return [];
    }),
    loadPromos(),
  ]);
  const offer = resolveVerifiedOffer({ deal, history, promotions, baseUrl: base });
  const gallery = [...new Set((deal.gallery?.length ? deal.gallery : [deal.imageUrl]).filter(Boolean).map((u) => unproxyImage(u as string)))];
  const attrs = Object.entries(renderableAttrs(deal.feedAttrs));
  const lines = [
    `# ${deal.productName}`,
    '',
    `Price: ${deal.salePrice.toFixed(2)} ${deal.currency}`,
    ...(deal.discountPercent > 0
      ? [`Was: ${deal.originalPrice.toFixed(2)} ${deal.currency} (-${deal.discountPercent}%)`]
      : []),
    ...(offer.referenceBasis ? [`Reference-Basis: ${offer.referenceBasis}`] : []),
    `Observed-Days: ${offer.observedDays}`,
    `Verified-90d-Low: ${offer.isVerifiedHistoricalLow ? 'true' : 'false'}`,
    `Checked-At: ${offer.checkedAt}`,
    ...(offer.verifiedAt ? [`Verified-At: ${offer.verifiedAt}`] : []),
    ...(offer.bestVoucher
      ? [
          `Voucher: ${offer.bestVoucher.code} (${offer.bestVoucher.title}${offer.bestVoucher.endsAt ? `, valid until ${formatVoucherExpiryDayBerlin(offer.bestVoucher.endsAt)}` : ''})`,
          `Effective-Price: ${offer.effectivePrice.toFixed(2)} ${deal.currency}`,
        ]
      : []),
    `Availability: ${deal.hidden ? 'unavailable' : 'in_stock'}`,
    `Shop: ${deal.shopName}`,
    ...(deal.brand ? [`Brand: ${deal.brand}`] : []),
    ...(deal.eanCode ? [`GTIN: ${deal.eanCode}`] : []),
    ...(deal.mpn || deal.modelNumber ? [`MPN: ${deal.mpn || deal.modelNumber}`] : []),
    `Page: ${canonicalUrl}`,
    ...(!deal.hidden ? [`Go: ${offer.goUrl('md')}`] : []),
    '',
    ...(deal.description ? ['## Description', '', deal.description, ''] : []),
    ...(attrs.length
      ? ['## Attributes', '', ...attrs.map(([k, v]) => `- ${k}: ${v}`), '']
      : []),
    ...(gallery.length ? ['## Images', '', ...gallery.map((u) => `- ${u}`), ''] : []),
    ...(deal.ratingSource && deal.ratingValue != null
      ? [`Rating: ${deal.ratingValue.toFixed(1)}${deal.ratingCount != null ? ` (${deal.ratingCount})` : ''} — source: ${deal.ratingSource}`, '']
      : []),
    `Disclosure: ${DISCLOSURE}`,
    '',
  ];

  const isNegotiatedRewrite = req.headers.get('x-dr-md-negotiated') === '1';
  const transition = offer.nextTransitionSeconds;
  const rawTtl = transition ?? offer.cacheTtlSeconds;
  const noStore = deal.hidden || isNegotiatedRewrite || secondaryReadFailed || rawTtl <= 0;
  const ttl = noStore ? 0 : Math.min(900, rawTtl);
  const swr = noStore ? 0 : (transition !== null ? Math.max(0, Math.min(300, transition - ttl)) : Math.min(ttl, 300));
  const cachePolicy = noStore
    ? 'private, no-store'
    : `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=${swr}`;

  return new Response(lines.join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Vary: 'Accept',
      'Cache-Control': cachePolicy,
      'CDN-Cache-Control': noStore ? 'no-store' : cachePolicy,
      'Netlify-CDN-Cache-Control': noStore ? 'no-store' : cachePolicy,
      // Keep X-Robots-Tag aligned with page.tsx robots metadata.
      ...(deal.hidden || !hasIndexableContent(deal) ? { 'X-Robots-Tag': 'noindex' } : {}),
    },
  });
}
