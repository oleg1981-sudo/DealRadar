import { NextRequest, NextResponse } from 'next/server';
import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';
import { DEFAULT_COUNTRY, isActiveCountry } from './lib/geo/countries';
import { siteUrl } from './lib/utils/site-url';

const handleIntl = createMiddleware(routing);

/** Paths served from the CDN cache — must match the cache-header sources in
 *  next.config.mjs (`/:locale/deal/:slug` and its `/md` variant). */
const CDN_CACHED_PATH = new RegExp(`^/(?:${routing.locales.join('|')})/deal/`);

export default function middleware(req: NextRequest) {
  // Canonical host consolidation: only redirect exact `www.<trusted-apex>`
  // derived from Host + siteUrl() (never x-forwarded-host) to a fixed origin,
  // normalizing leading slashes so protocol-relative paths (`//evil.com`) never
  // turn into open redirects, and mark no-store.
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

  const res = handleIntl(req);

  // A CDN-cached response must NEVER carry a per-visitor Set-Cookie: the first
  // visitor's cookie would be stored in the cache entry and replayed to every
  // later visitor behind it — pinning them to that visitor's detected country.
  // Also strip next-intl's HTTP `Link: ... rel="alternate"; hreflang="..."`
  // header on deal pages (and /md): deal pages canonicalise to one
  // content-language URL (commit baf8c50), and emitting 13 hreflang alternates
  // alongside a cross-locale canonical sends contradictory search signals.
  if (CDN_CACHED_PATH.test(req.nextUrl.pathname)) {
    res.headers.delete('set-cookie');
    res.headers.delete('link');
    // Cloudflare Free ignores `Vary: RSC`: if an unparameterized cold request
    // arrives with `RSC: 1` or `Next-Router-Prefetch: 1`, prevent the CDN from
    // storing a React Flight payload under the public HTML URL.
    if (req.headers.has('rsc') || req.headers.has('next-router-prefetch')) {
      res.headers.set('CDN-Cache-Control', 'no-store');
      res.headers.set('Netlify-CDN-Cache-Control', 'no-store');
      res.headers.set('Cache-Control', 'private, no-store');
    }
    return res;
  }

  // If geo cookie isn't set yet, extract platform edge geo headers and clamp to
  // currently active markets so visitors in unlaunched regions still browse deals.
  if (!req.cookies.has('dr_location')) {
    const headerCountry = (
      req.headers.get('x-nf-country') ||
      req.headers.get('x-vercel-ip-country') ||
      req.headers.get('cf-ipcountry') ||
      DEFAULT_COUNTRY
    ).toUpperCase();

    const matchedCountry = isActiveCountry(headerCountry)
      ? headerCountry
      : DEFAULT_COUNTRY;

    res.cookies.set('dr_location', `${matchedCountry}|`, {
      path: '/',
      maxAge: 30 * 24 * 60 * 60, // 30 days
      sameSite: 'lax',
    });
  }

  return res;
}

export const config = {
  // Skip API routes, outbound /go redirector, RSS feeds, Next internals, and static files.
  matcher: ['/((?!api|go|feeds|_next|_vercel|.*\\..*).*)'],
};
