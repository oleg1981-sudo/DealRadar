import { NextResponse } from 'next/server';
import { queryDeals } from '@/lib/db/deals.repo';
import { getJoinedProgrammeKpis } from '@/lib/db/programmes.repo';
import { getPromotionsForMerchant } from '@/lib/db/promotions.repo';
import { isActiveCountry } from '@/lib/geo/countries';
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

export async function GET(
  _req: Request,
  { params }: { params: { country: string; feed: string } },
) {
  const country = (params.country || '').toUpperCase();
  const feed = (params.feed || '').toLowerCase();
  if (!isActiveCountry(country) || !['top-deals.xml', 'vouchers.xml', 'high-ticket.xml'].includes(feed)) {
    return new NextResponse('Not Found', { status: 404 });
  }

  const base = siteUrl();
  const selfUrl = `${base}/feeds/${country.toLowerCase()}/${feed}`;
  const [rawDeals, kpis] = await Promise.all([
    queryDeals({
      country: country as CountryCode,
      minPrice: feed === 'high-ticket.xml' ? 100 : 20,
      sort: 'price-desc',
      limit: 80,
    }).catch(() => []),
    getJoinedProgrammeKpis().catch(() => new Map()),
  ]);

  const cleanDeals = rawDeals.filter((d) => !isJunkOffer(d) && d.discountPercent <= 85);
  const rankedDeals = rankDealsByYield(cleanDeals, {
    kpiMap: kpis,
    maxPerMerchant: 2,
    topSlots: 25,
  });

  const merchantIds = [...new Set(rankedDeals.map((d) => d.merchantId).filter((m): m is string => Boolean(m)))];
  const promoEntries = await Promise.all(
    merchantIds.map(async (mid) => [mid, await getPromotionsForMerchant(mid).catch(() => [])] as const),
  );
  const promoMap = new Map(promoEntries);

  const items = rankedDeals
    .map((deal) => {
      const promos = deal.merchantId ? promoMap.get(deal.merchantId) ?? [] : [];
      const offer = resolveVerifiedOffer({ deal, promotions: promos, baseUrl: base });
      return { deal, offer };
    })
    .filter(({ offer }) => (feed === 'vouchers.xml' ? Boolean(offer.bestVoucher) : true))
    .slice(0, 25);

  const xmlItems = items
    .map(({ deal, offer }) => {
      const canonical = dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country);
      const go = offer.goUrl('alert');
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

  return new NextResponse(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'public, s-maxage=1800, stale-while-revalidate=3600',
    },
  });
}
