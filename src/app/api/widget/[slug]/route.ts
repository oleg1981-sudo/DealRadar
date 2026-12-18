import { NextRequest, NextResponse } from 'next/server';
import { CURATED_SETUPS, resolveSetupItems } from '@/lib/tools/setups';
import { escapeHtml } from '@/lib/utils/escape-html';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: { slug: string } }) {
  const setup = CURATED_SETUPS.find((s) => s.slug === params.slug);
  if (!setup) {
    return NextResponse.json(
      { error: 'setup_not_found' },
      { status: 404, headers: { 'Cache-Control': 'private, no-store', 'CDN-Cache-Control': 'no-store' } },
    );
  }

  const base = siteUrl();
  const items = await resolveSetupItems(setup, base, 'widget');
  let minTransition: number | null = null;
  let minTtl = 1800;
  for (const item of items) {
    if (typeof item.cacheTtlSeconds === 'number' && item.cacheTtlSeconds < minTtl) {
      minTtl = item.cacheTtlSeconds;
    }
    if (
      item.nextTransitionSeconds != null &&
      (minTransition === null || item.nextTransitionSeconds < minTransition)
    ) {
      minTransition = item.nextTransitionSeconds;
    }
  }
  const hasPopulatedDeal = items.some((i) => i.deal !== null);
  const hadSlotError = items.some((i) => i.hadError);
  const rawTtl = minTransition !== null ? Math.min(minTtl, minTransition) : minTtl;
  const headers: Record<string, string> = {
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (hadSlotError || !hasPopulatedDeal || rawTtl <= 0) {
    headers['Cache-Control'] = 'private, no-store';
    headers['CDN-Cache-Control'] = 'no-store';
  } else {
    const ttl = Math.min(1800, rawTtl);
    const swr = minTransition !== null ? Math.max(0, Math.min(600, minTransition - ttl)) : Math.min(ttl, 600);
    headers['Cache-Control'] = `public, max-age=${ttl}, s-maxage=${ttl}, stale-while-revalidate=${swr}`;
  }

  if (req.nextUrl.searchParams.get('format') === 'json') {
    return NextResponse.json(
      {
        slug: setup.slug,
        title: setup.title,
        items: items.map((i) => ({
          role: i.role,
          title: i.deal?.productName ?? null,
          shop: i.deal?.shopName ?? null,
          effective_price: i.effectivePrice,
          currency: i.deal?.currency ?? 'EUR',
          voucher_code: i.voucherCode,
          go_url: i.goUrl,
        })),
      },
      { status: 200, headers },
    );
  }

  const rowsHtml = items
    .filter((i) => i.deal)
    .map((i) => {
      const title = escapeHtml(i.deal!.productName);
      const role = escapeHtml(i.role);
      const price = `${(i.effectivePrice ?? i.deal!.salePrice).toFixed(2)} ${escapeHtml(i.deal!.currency)}`;
      const codeBadge = i.voucherCode
        ? `<div style="font-size:11px;color:#b45309;font-weight:600">mit Code <code>${escapeHtml(i.voucherCode)}</code></div>`
        : '';
      const goHref = escapeHtml(i.goUrl || `${base}/de/setups/${setup.slug}`);
      return `<li style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #f4f4f5;gap:12px">
        <div><div style="font-size:11px;color:#71717a">${role}</div><div style="font-size:13px;font-weight:600;color:#18181b">${title}</div>${codeBadge}</div>
        <a href="${goHref}" target="_blank" rel="noopener noreferrer nofollow sponsored" style="white-space:nowrap;background:#EA580C;color:#fff;padding:6px 12px;border-radius:6px;text-decoration:none;font-size:12px;font-weight:600">${price}</a>
      </li>`;
    })
    .join('');

  const html = `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"></head>
<body style="margin:0;padding:12px;font-family:system-ui,-apple-system,sans-serif;background:#fff;color:#18181b">
  <div style="border:1px solid #e4e4e7;border-radius:12px;padding:14px">
    <div style="font-size:14px;font-weight:700;margin-bottom:6px">${escapeHtml(setup.title)}</div>
    <ul style="list-style:none;padding:0;margin:0">${rowsHtml || '<li style="font-size:12px;color:#71717a">Aktuell keine aktiven Angebote.</li>'}</ul>
    <div style="margin-top:8px;font-size:11px;color:#71717a">Anzeige · Live-Preis-Widget via <a href="${escapeHtml(`${base}/de/setups/${setup.slug}`)}" target="_top" style="color:#71717a">DealRadar</a></div>
  </div>
</body></html>`;

  return new NextResponse(html, {
    status: 200,
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
    },
  });
}
