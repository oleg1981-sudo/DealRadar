// CDN cache-safety contract for the middleware.
//
// Deal pages are served from a CDN (see the cache headers in next.config.mjs).
// A cached response that carries Set-Cookie stores the FIRST visitor's cookies
// in the cache entry and replays them to everyone behind it — pinning later
// visitors to that visitor's detected country. These tests pin the invariant so
// a future middleware change can't silently reintroduce it.
import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import middleware from './middleware';

const req = (path: string, headers: Record<string, string> = {}, origin = 'https://dealradar.me') =>
  new NextRequest(`${origin}${path}`, { headers });

describe('middleware — canonical host redirect', () => {
  it('redirects trusted www.dealradar.me to apex host with 301 + no-store headers', () => {
    const res = middleware(req('/de/search?q=akku&page=2', { host: 'www.dealradar.me' }, 'https://www.dealradar.me'));
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('https://dealradar.me/de/search?q=akku&page=2');
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('ignores spoofed x-forwarded-host to prevent open redirect / cache poisoning', () => {
    const res = middleware(
      req('/de/deal/x-awin-1', { host: 'dealradar.me', 'x-forwarded-host': 'www.evil.tld' }, 'https://dealradar.me'),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('normalizes protocol-relative paths on www redirect so //evil.com cannot become an open redirect', () => {
    const res = middleware(req('//evil.com?x=1', { host: 'www.dealradar.me' }, 'https://www.dealradar.me'));
    expect(res.status).toBe(301);
    const location = res.headers.get('location') ?? '';
    expect(location.startsWith('https://dealradar.me/')).toBe(true);
    expect(new URL(location).hostname).toBe('dealradar.me');
  });
});

describe('middleware — CDN-cached paths ship cookie-free and hreflang-free', () => {
  it('strips Set-Cookie and Link headers on a deal page', () => {
    const res = middleware(req('/de/deal/seifenspender-gold-awin-40164107238'));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('link')).toBeNull();
  });

  it('strips Set-Cookie and Link headers on the /md deal variant and for every locale', () => {
    for (const path of [
      '/de/deal/x-awin-1/md',
      '/en/deal/x-awin-1',
      '/fr/deal/x-awin-1',
    ]) {
      const res = middleware(req(path));
      expect(res.headers.get('set-cookie'), path).toBeNull();
      expect(res.headers.get('link'), path).toBeNull();
    }
  });

  it('strips it even when the visitor presents a foreign geo header', () => {
    // The exact poisoning vector: an AT visitor must not seed `dr_location=AT`
    // into the shared cache entry for a /de/deal/… URL.
    const res = middleware(req('/de/deal/x-awin-1', { 'cf-ipcountry': 'AT' }));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('link')).toBeNull();
  });

  it('prevents Cloudflare RSC cache poisoning while leaving normal HTML cacheable', () => {
    const htmlRes = middleware(req('/de/deal/x-awin-1'));
    expect(htmlRes.headers.get('CDN-Cache-Control')).toBeNull();

    const rscRes = middleware(req('/de/deal/x-awin-1', { rsc: '1' }));
    expect(rscRes.headers.get('CDN-Cache-Control')).toBe('no-store');
    expect(rscRes.headers.get('Netlify-CDN-Cache-Control')).toBe('no-store');
    expect(rscRes.headers.get('Cache-Control')).toBe('private, no-store');

    const prefetchRes = middleware(req('/de/deal/x-awin-1', { 'next-router-prefetch': '1' }));
    expect(prefetchRes.headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  it('does not treat unsupported two-letter locale prefixes as CDN-cached deal paths', () => {
    const res = middleware(req('/us/deal/x-awin-1'));
    expect(res.status).toBe(307);
    expect(res.headers.get('set-cookie')).toContain('dr_location=');
  });
});

describe('middleware — uncached paths set cookies without HTTP Link header conflicts', () => {
  it('sets the location cookie and suppresses HTTP Link headers on home, category and search', () => {
    for (const path of ['/de', '/de/category/electronics', '/de/search?q=akku']) {
      const res = middleware(req(path));
      const cookie = res.headers.get('set-cookie') ?? '';
      expect(cookie, path).toContain('dr_location=');
      expect(res.headers.get('link'), path).toBeNull();
    }
  });

  it('sets DE when the Cloudflare geo header matches an active market', () => {
    const cookie = middleware(req('/de', { 'cf-ipcountry': 'DE' })).headers.get('set-cookie') ?? '';
    expect(cookie).toContain('dr_location=DE');
  });

  it('falls back to DE for inactive markets (AT) and unsupported countries (US)', () => {
    const atCookie = middleware(req('/de', { 'cf-ipcountry': 'AT' })).headers.get('set-cookie') ?? '';
    expect(atCookie).toContain('dr_location=DE');
    const usCookie = middleware(req('/de', { 'cf-ipcountry': 'US' })).headers.get('set-cookie') ?? '';
    expect(usCookie).toContain('dr_location=DE');
  });

  it('does not re-set the location cookie when the visitor already has one', () => {
    const r = req('/de');
    r.cookies.set('dr_location', 'AT|Wien');
    const cookie = middleware(r).headers.get('set-cookie') ?? '';
    expect(cookie).not.toContain('dr_location=');
  });

  it('excludes /go, /feeds, and /api from locale rewriting in middleware matcher', async () => {
    const { config } = await import('./middleware');
    const matcherRe = new RegExp(`^${config.matcher[0]}$`);
    expect(matcherRe.test('/go/some-deal-slug')).toBe(false);
    expect(matcherRe.test('/feeds/de/top-deals.xml')).toBe(false);
    expect(matcherRe.test('/api/mcp')).toBe(false);
    expect(matcherRe.test('/de/gutscheine')).toBe(true);
  });

  it('negotiates Accept: text/markdown on homepage, deal pages, and unknown 404 paths with Vary: Accept', () => {
    const homeMd = middleware(req('/', { accept: 'text/markdown' }));
    expect(homeMd.headers.get('x-middleware-rewrite')).toContain('/api/md-home');
    expect(homeMd.headers.get('vary')).toContain('Accept');

    const dealMd = middleware(req('/de/deal/renogy-200ah', { accept: 'text/markdown' }));
    expect(dealMd.headers.get('x-middleware-rewrite')).toContain('/de/deal/renogy-200ah/md');
    expect(dealMd.headers.get('vary')).toContain('Accept');
    expect(dealMd.headers.get('CDN-Cache-Control')).toBe('no-store');
    expect(dealMd.headers.get('Cache-Control')).toBe('private, no-store');

    // q=0 must NOT rewrite to Markdown
    const rejectMd = middleware(req('/de/deal/renogy-200ah', { accept: 'text/markdown;q=0, text/html;q=0.9' }));
    expect(rejectMd.headers.get('x-middleware-rewrite') ?? '').not.toContain('/md');
    expect(rejectMd.headers.get('CDN-Cache-Control')).toBeNull();
    const varyTokens = (rejectMd.headers.get('vary') ?? '').split(',').map((t) => t.trim().toLowerCase());
    expect(varyTokens).toContain('accept');

    const missingMd = middleware(req('/__probe-404-path', { accept: 'text/markdown' }));
    expect(missingMd.headers.get('x-middleware-rewrite')).toContain('/api/md-404?path=');
    expect(missingMd.headers.get('vary')).toContain('Accept');

    const homeHtml = middleware(req('/de', { accept: 'text/html' }));
    expect(homeHtml.headers.get('x-middleware-rewrite') ?? '').not.toContain('/api/md-home');
    expect(homeHtml.headers.get('x-middleware-rewrite') ?? '').not.toContain('/md');
    expect(homeHtml.headers.get('vary')).toContain('Accept');
  });
});
