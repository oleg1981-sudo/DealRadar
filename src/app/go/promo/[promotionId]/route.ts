import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { rateLimitOutboundClick } from '@/lib/cache/redis';
import { getPromotionById, getPromotionsForMerchantResult } from '@/lib/db/promotions.repo';
import { supabase, supabaseConfigured } from '@/lib/db/supabase';
import { isShopperOfferPromotion } from '@/lib/offers/voucher-hub';
import { decorateAffiliateUrl } from '@/lib/utils/affiliate';
import { isAutomatedBotUserAgent } from '@/lib/utils/bot-ua';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';
import { slugify } from '@/lib/utils/slug';

export const runtime = 'nodejs';

const ALLOWED_CHANNELS = new Set(['voucher', 'web', 'card', 'mcp', 'md', 'alert', 'tool', 'widget', 'setup', 'rss', 'api']);

// Explicit AWIN affiliate tracking hosts allowed for promotion-level redirects (prevents open redirects).
const ALLOWED_AWIN_HOSTS = new Set(['www.awin1.com', 'awin1.com']);

const VALID_AWIN_ADVERTISER_ID_RE = /^[1-9]\d{0,9}$/;
const DEFAULT_AWIN_PUBLISHER_ID = '2951525';

const SAFE_RESPONSE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'CDN-Cache-Control': 'no-store',
  'Netlify-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function isPromoTimeActive(
  promo: { startsAt: string | null; endsAt: string | null },
  nowMs: number,
): boolean {
  const startsMs = promo.startsAt ? Date.parse(promo.startsAt) : NaN;
  const endsMs = promo.endsAt ? Date.parse(promo.endsAt) : NaN;
  return (!Number.isFinite(startsMs) || startsMs <= nowMs) && (!Number.isFinite(endsMs) || endsMs > nowMs);
}

function resolveSafeAwinPromoUrl(deeplink: string | null | undefined, advertiserId: string): string | null {
  const pubId = (process.env.AWIN_PUBLISHER_ID || DEFAULT_AWIN_PUBLISHER_ID).trim() || DEFAULT_AWIN_PUBLISHER_ID;
  const cleanAdvId = (advertiserId || '').trim();
  const raw = (deeplink || '').trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (parsed.protocol === 'https:' && ALLOWED_AWIN_HOSTS.has(host)) {
        // Pin publisher ID and enforce merchant ID alignment on every supported AWIN redirect endpoint.
        if (parsed.pathname === '/cread.php') {
          const urlAdv = (parsed.searchParams.get('awinmid') || '').trim();
          if (!urlAdv || !cleanAdvId || urlAdv === cleanAdvId) {
            if (!urlAdv && VALID_AWIN_ADVERTISER_ID_RE.test(cleanAdvId)) {
              parsed.searchParams.set('awinmid', cleanAdvId);
            }
            parsed.searchParams.set('awinaffid', pubId);
            return parsed.toString();
          }
        } else if (parsed.pathname === '/awclick.php') {
          const urlAdv = (parsed.searchParams.get('mid') || '').trim();
          if (!urlAdv || !cleanAdvId || urlAdv === cleanAdvId) {
            if (!urlAdv && VALID_AWIN_ADVERTISER_ID_RE.test(cleanAdvId)) {
              parsed.searchParams.set('mid', cleanAdvId);
            }
            parsed.searchParams.set('id', pubId);
            return parsed.toString();
          }
        } else if (parsed.pathname === '/pclick.php') {
          const urlAdv = (parsed.searchParams.get('m') || '').trim();
          if (!urlAdv || !cleanAdvId || urlAdv === cleanAdvId) {
            if (!urlAdv && VALID_AWIN_ADVERTISER_ID_RE.test(cleanAdvId)) {
              parsed.searchParams.set('m', cleanAdvId);
            }
            parsed.searchParams.set('a', pubId);
            return parsed.toString();
          }
        }
      }
    } catch {
      // Fall back to canonical AWIN tracking link below when advertiserId is valid.
    }
  }
  if (VALID_AWIN_ADVERTISER_ID_RE.test(cleanAdvId)) {
    return `https://www.awin1.com/cread.php?awinmid=${encodeURIComponent(cleanAdvId)}&awinaffid=${encodeURIComponent(pubId)}`;
  }
  return null;
}

export async function GET(req: NextRequest, context: { params: { promotionId: string } }) {
  const promotionId = (context.params?.promotionId ?? '').trim();
  const base = siteUrl();
  const vouchersIndexUrl = `${base}/de/gutscheine`;

  if (!promotionId || promotionId.length > 160) {
    return NextResponse.json({ error: 'invalid_promotion_id' }, { status: 400, headers: SAFE_RESPONSE_HEADERS });
  }

  const { success } = await rateLimitOutboundClick(clientIp(req));
  if (!success) {
    return NextResponse.redirect(vouchersIndexUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  let promo: Awaited<ReturnType<typeof getPromotionById>>;
  try {
    promo = await getPromotionById(promotionId);
  } catch (err) {
    console.error('[go/promo] lookup failed:', err instanceof Error ? err.message : String(err));
    return NextResponse.redirect(vouchersIndexUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }
  if (!promo) {
    return NextResponse.redirect(vouchersIndexUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  const merchantSlug = promo.advertiserName ? slugify(promo.advertiserName) : slugify(promo.advertiserId || '');
  const merchantHubUrl = merchantSlug ? `${base}/de/gutscheine/${encodeURIComponent(merchantSlug)}` : vouchersIndexUrl;

  const ua = req.headers.get('user-agent') ?? '';
  const purpose = (
    req.headers.get('sec-purpose') ??
    req.headers.get('purpose') ??
    req.headers.get('x-purpose') ??
    ''
  ).toLowerCase();

  if (isAutomatedBotUserAgent(ua) || purpose.includes('prefetch') || purpose.includes('preview')) {
    return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  const currencyOk = (promo.currency || 'EUR').trim().toUpperCase() === 'EUR';

  if (promo.status !== 'active' || !isPromoTimeActive(promo, Date.now()) || !currencyOk || !isShopperOfferPromotion(promo)) {
    return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  // Cross-check merchant-scoped revocations so a code tombstoned on another promotion_id never redirects.
  if (promo.code && promo.advertiserId) {
    const merchantRes = await getPromotionsForMerchantResult(promo.advertiserId);
    if (!merchantRes.ok) {
      return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
    }
    const targetCodeUpper = promo.code.trim().toUpperCase();
    const isCodeRevoked = merchantRes.promotions.some(
      (row) => row.status === 'revoked' && (row.code || '').trim().toUpperCase() === targetCodeUpper,
    );
    if (isCodeRevoked) {
      return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
    }
    // Re-evaluate expiry after the merchant-revocation await before logging any click or redirecting.
    if (!isPromoTimeActive(promo, Date.now())) {
      return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
    }
  }

  const safeBaseUrl = resolveSafeAwinPromoUrl(promo.deeplink, promo.advertiserId);
  if (!safeBaseUrl) {
    return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  const rawChannel = (req.nextUrl.searchParams.get('c') ?? 'voucher').trim().toLowerCase();
  const channel = ALLOWED_CHANNELS.has(rawChannel) ? rawChannel : 'voucher';
  const gaSubId =
    req.nextUrl.searchParams.get('clickref3') ||
    req.nextUrl.searchParams.get('custom3') ||
    req.nextUrl.searchParams.get('epi3') ||
    req.nextUrl.searchParams.get('subid3') ||
    undefined;
  const clickId = crypto.randomUUID().replace(/-/g, '').slice(0, 24);

  const target = decorateAffiliateUrl({
    shopUrl: safeBaseUrl,
    source: 'awin',
    country: 'DE',
    category: 'voucher',
    channel,
    gaSubId,
    clickId,
  });

  if (supabaseConfigured()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const insertPromise = Promise.resolve(
        supabase().from('outbound_clicks').insert({
          click_id: clickId,
          product_id: null,
          slug: `promo:${promo.promotionId.slice(0, 120)}`,
          advertiser_id: promo.advertiserId || null,
          channel,
        }),
      );
      const timeoutPromise = new Promise<{ error: { message: string } }>((resolve) => {
        timer = setTimeout(() => resolve({ error: { message: 'click_log_timeout' } }), 1200);
      });
      const res = await Promise.race([insertPromise, timeoutPromise]);
      if (res?.error) {
        console.warn('[go/promo] click log insert warning:', res.error.message);
      }
    } catch (err) {
      console.warn('[go/promo] click log failed:', err instanceof Error ? err.message : String(err));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Re-evaluate expiry immediately before returning the outbound 302 so a slow click insert
  // never redirects a shopper to a merchant with an already-expired voucher.
  if (!isPromoTimeActive(promo, Date.now())) {
    return NextResponse.redirect(merchantHubUrl, { status: 302, headers: SAFE_RESPONSE_HEADERS });
  }

  return NextResponse.redirect(target, {
    status: 302,
    headers: {
      ...SAFE_RESPONSE_HEADERS,
      'Referrer-Policy': 'origin-when-cross-origin',
    },
  });
}
