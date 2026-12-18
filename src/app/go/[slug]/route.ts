import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { rateLimitOutboundClick } from '@/lib/cache/redis';
import { getDealBySlug } from '@/lib/db/deals.repo';
import { supabase, supabaseConfigured } from '@/lib/db/supabase';
import { decorateAffiliateUrl } from '@/lib/utils/affiliate';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const ALLOWED_CHANNELS = new Set([
  'web',
  'card',
  'voucher',
  'mcp',
  'md',
  'alert',
  'tool',
  'widget',
  'setup',
  'rss',
  'api',
]);

const SAFE_RESPONSE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'CDN-Cache-Control': 'no-store',
  'Netlify-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

export async function GET(req: NextRequest, context: { params: { slug: string } }) {
  const slug = context.params?.slug ?? '';
  if (!slug || slug.length > 512) {
    return NextResponse.json({ error: 'invalid_slug' }, { status: 400, headers: SAFE_RESPONSE_HEADERS });
  }

  const { success } = await rateLimitOutboundClick(clientIp(req));
  if (!success) {
    // Gracefully redirect to the canonical PDP rather than stranding a shopper on a JSON 429 error screen.
    const fallbackPdp = dealCanonicalUrl(siteUrl(), slug, 'DE');
    return NextResponse.redirect(fallbackPdp, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  let deal: Awaited<ReturnType<typeof getDealBySlug>>;
  try {
    deal = await getDealBySlug(slug);
  } catch (err) {
    console.error('[go] getDealBySlug failed — falling back to canonical PDP:', err instanceof Error ? err.message : String(err));
    const fallbackPdp = dealCanonicalUrl(siteUrl(), slug, 'DE');
    return NextResponse.redirect(fallbackPdp, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }
  if (!deal) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: SAFE_RESPONSE_HEADERS });
  }

  const resolvedSlug = deal.slug || slug;
  const canonicalUrl = dealCanonicalUrl(siteUrl(), resolvedSlug, deal.country);
  const ua = req.headers.get('user-agent') ?? '';
  const purpose = (
    req.headers.get('sec-purpose') ??
    req.headers.get('purpose') ??
    req.headers.get('x-purpose') ??
    ''
  ).toLowerCase();

  // Never send automated crawlers, preview bots, or unavailable offers to merchant affiliate links.
  if (
    deal.hidden ||
    isAutomatedBotUserAgent(ua) ||
    purpose.includes('prefetch') ||
    purpose.includes('preview')
  ) {
    return NextResponse.redirect(canonicalUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  const rawChannel = (req.nextUrl.searchParams.get('c') ?? 'web').trim().toLowerCase();
  const channel = ALLOWED_CHANNELS.has(rawChannel) ? rawChannel : 'web';

  const gaSubId =
    req.nextUrl.searchParams.get('clickref3') ||
    req.nextUrl.searchParams.get('custom3') ||
    req.nextUrl.searchParams.get('epi3') ||
    req.nextUrl.searchParams.get('subid3') ||
    undefined;

  const clickId = crypto.randomUUID().replace(/-/g, '').slice(0, 24);

  const target = decorateAffiliateUrl({
    shopUrl: deal.shopUrl,
    source: deal.source,
    country: deal.country,
    category: deal.category,
    productId: deal.productId,
    channel,
    gaSubId,
    clickId,
  });

  try {
    const parsed = new URL(target);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return NextResponse.redirect(canonicalUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
    }
  } catch {
    return NextResponse.redirect(canonicalUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  if (supabaseConfigured()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const insertPromise = Promise.resolve(
        supabase().from('outbound_clicks').insert({
          click_id: clickId,
          product_id: deal.productId,
          slug: resolvedSlug,
          advertiser_id: deal.merchantId ?? null,
          channel,
        }),
      );
      const timeoutPromise = new Promise<{ error: { message: string } }>((resolve) => {
        timer = setTimeout(() => resolve({ error: { message: 'click_log_timeout' } }), 1200);
      });
      const res = await Promise.race([insertPromise, timeoutPromise]);
      if (res?.error) {
        console.warn('[go] click log insert warning:', res.error.message);
      }
    } catch (err) {
      console.warn('[go] click log failed:', err instanceof Error ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return NextResponse.redirect(target, {
    status: 302,
    headers: {
      ...SAFE_RESPONSE_HEADERS,
      'Referrer-Policy': 'origin-when-cross-origin',
    },
  });
}
