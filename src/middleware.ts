import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';
import { DEFAULT_COUNTRY, isActiveCountry } from './lib/geo/countries';
import { siteUrl } from './lib/utils/site-url';

const handleIntl = createMiddleware(routing);

const LOCALE_GROUP = routing.locales.join('|');
const CDN_CACHED_PATH = new RegExp(`^/(?:${LOCALE_GROUP})/deal/`);
const DEAL_HTML_PATH = new RegExp(`^/(${LOCALE_GROUP})/deal/([^/]+)/?$`);
const HOME_PATH = new RegExp(`^/(?:(?:${LOCALE_GROUP})/?)?$`);
const DE_ONLY_DACH_PATH = new RegExp(
  `^/(?:${LOCALE_GROUP})/(?:gutscheine|solar-speicher-preisindex|stuhl-passt-unter-schreibtisch|setups|developers)(?:/|$)`,
);
const KNOWN_ROOT_SEGMENTS = new Set<string>([
  ...routing.locales,
  'api',
  'go',
  'feeds',
  'sitemaps',
  'sitemap.xml',
  'robots.txt',
  'llms.txt',
  'openapi.json',
  '.well-known',
  'manifest.webmanifest',
  'icon.png',
  'apple-icon.png',
  'favicon.ico',
]);
const KNOWN_LOCALE_SEGMENTS = new Set<string>([
  'category',
  'deal',
  'developers',
  'gutscheine',
  'imprint',
  'privacy',
  'search',
  'setups',
  'solar-speicher-preisindex',
  'stuhl-passt-unter-schreibtisch',
  'terms',
  'traveldeal',
]);

function parseAcceptQuality(accept: string, targetMime: string): { q: number; index: number } | null {
  const parts = accept.split(',');
  let best: { q: number; index: number } | null = null;
  for (let i = 0; i < parts.length; i++) {
    const segments = parts[i].trim().split(';').map((s) => s.trim());
    const mime = (segments[0] || '').toLowerCase();
    if (mime !== targetMime) continue;
    let q = 1;
    for (let j = 1; j < segments.length; j++) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segments[j]);
      if (m) {
        const parsed = Number(m[1]);
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (!best || q > best.q) {
      best = { q, index: i };
    }
  }
  return best;
}

function wantsMarkdown(req: NextRequest): boolean {
  const accept = req.headers.get('accept') || '';
  if (!accept) return false;
  const md = parseAcceptQuality(accept, 'text/markdown');
  if (!md || md.q <= 0) return false;
  const html = parseAcceptQuality(accept, 'text/html');
  if (!html || html.q <= 0) return true;
  if (md.q !== html.q) return md.q > html.q;
  return md.index < html.index;
}

function appendVaryAccept(res: NextResponse): void {
  const current = res.headers.get('vary');
  if (!current) {
    res.headers.set('Vary', 'Accept');
    return;
  }
  const tokens = current
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.includes('accept') && !tokens.includes('*')) {
    res.headers.set('Vary', `${current}, Accept`);
  }
}

function setNoStoreCdn(res: NextResponse): void {
  res.headers.set('CDN-Cache-Control', 'no-store');
  res.headers.set('Netlify-CDN-Cache-Control', 'no-store');
  res.headers.set('Cache-Control', 'private, no-store');
}

export default function middleware(req: NextRequest) {
  // Canonical host consolidation: only redirect exact `www.<trusted-apex>`
  // derived from Host + siteUrl() (never x-forwarded-host) to a fixed origin.
  const trustedOrigin = new URL(siteUrl());
  const requestHost = (req.headers.get('host') || req.nextUrl.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  if (requestHost === `www.${trustedOrigin.hostname.toLowerCase()}`) {
    const apexUrl = new URL(trustedOrigin.origin);
    apexUrl.pathname = req.nextUrl.pathname.replace(/^\/+/, '/');
    apexUrl.search = req.nextUrl.search;
    return NextResponse.redirect(apexUrl, {
      status: 301,
      headers: {
        'Cache-Control': 'private, no-store',
        'CDN-Cache-Control': 'no-store',
        'Netlify-CDN-Cache-Control': 'no-store',
      },
    });
  }

  const pathname = req.nextUrl.pathname;

  // Content negotiation for AI/agent clients sending Accept: text/markdown.
  // Prevent negotiated Markdown responses on HTML URLs from poisoning shared CDN HTML cache slots
  // (e.g. Cloudflare default cache keys without Custom Cache Key on Accept); direct `/.../md` URLs stay CDN-cacheable.
  if (wantsMarkdown(req)) {
    if (HOME_PATH.test(pathname)) {
      const requestHeaders = new Headers(req.headers);
      requestHeaders.set('x-dr-md-negotiated', '1');
      const res = NextResponse.rewrite(new URL('/api/md-home', req.url), {
        request: { headers: requestHeaders },
      });
      appendVaryAccept(res);
      setNoStoreCdn(res);
      return res;
    }
    const dealMatch = pathname.match(DEAL_HTML_PATH);
    if (dealMatch) {
      const requestHeaders = new Headers(req.headers);
      requestHeaders.set('x-dr-md-negotiated', '1');
      const res = NextResponse.rewrite(new URL(`/${dealMatch[1]}/deal/${dealMatch[2]}/md`, req.url), {
        request: { headers: requestHeaders },
      });
      appendVaryAccept(res);
      setNoStoreCdn(res);
      return res;
    }
    const segments = pathname.split('/').filter(Boolean);
    const firstSegment = segments[0] || '';
    const secondSegment = segments[1] || '';
    const isUnknownRoot = Boolean(firstSegment && !KNOWN_ROOT_SEGMENTS.has(firstSegment));
    const isUnknownLocalized =
      Boolean(firstSegment && (routing.locales as readonly string[]).includes(firstSegment)) &&
      Boolean(secondSegment && !KNOWN_LOCALE_SEGMENTS.has(secondSegment));
    if (isUnknownRoot || isUnknownLocalized) {
      const requestHeaders = new Headers(req.headers);
      requestHeaders.set('x-dr-md-negotiated', '1');
      requestHeaders.set('x-dr-original-path', pathname);
      const res = NextResponse.rewrite(
        new URL(`/api/md-404?path=${encodeURIComponent(pathname)}`, req.url),
        { request: { headers: requestHeaders } },
      );
      appendVaryAccept(res);
      setNoStoreCdn(res);
      return res;
    }
  }

  const res = handleIntl(req);

  if (HOME_PATH.test(pathname)) {
    appendVaryAccept(res);
  }

  // Strip next-intl HTTP Link hreflang headers on single-canonical DE-only DACH pages.
  if (DE_ONLY_DACH_PATH.test(pathname)) {
    res.headers.delete('link');
  }

  // A CDN-cached response must NEVER carry a per-visitor Set-Cookie or conflicting hreflang Link header.
  if (CDN_CACHED_PATH.test(pathname)) {
    res.headers.delete('set-cookie');
    res.headers.delete('link');
    appendVaryAccept(res);
    if (req.headers.has('rsc') || req.headers.has('next-router-prefetch')) {
      res.headers.set('CDN-Cache-Control', 'no-store');
      res.headers.set('Netlify-CDN-Cache-Control', 'no-store');
      res.headers.set('Cache-Control', 'private, no-store');
    }
    return res;
  }

  // If geo cookie isn't set yet, extract platform edge geo headers and clamp to active markets.
  if (!req.cookies.has('dr_location')) {
    const headerCountry = (
      req.headers.get('x-nf-country') ||
      req.headers.get('x-vercel-ip-country') ||
      req.headers.get('cf-ipcountry') ||
      DEFAULT_COUNTRY
    ).toUpperCase();

    const matchedCountry = isActiveCountry(headerCountry) ? headerCountry : DEFAULT_COUNTRY;

    res.cookies.set('dr_location', `${matchedCountry}|`, {
      path: '/',
      maxAge: 30 * 24 * 60 * 60,
      sameSite: 'lax',
    });
  }

  return res;
}

export const config = {
  // Skip API routes, outbound /go redirector, RSS feeds, Next internals, and static files.
  matcher: ['/((?!api|go|feeds|_next|_vercel|.*\\..*).*)'],
};
