import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ACTIVE_COUNTRIES, COUNTRIES, contentLocale } from '../geo/countries';

const req = createRequire(import.meta.url);
const {
  ACTIVE_MARKETS,
  LOCALE_BY_COUNTRY,
  buildIndexNowUrls,
  contentLocaleForCountry,
} = req('../../../scripts/lib/indexnow-urls.cjs');

describe('IndexNow canonical URL builder', () => {
  it('stays in sync with countries.ts active markets and contentLocale()', () => {
    expect([...ACTIVE_MARKETS].sort()).toEqual([...ACTIVE_COUNTRIES].sort());
    for (const c of COUNTRIES) {
      expect(LOCALE_BY_COUNTRY[c.code]).toBe(contentLocale(c.code));
      expect(contentLocaleForCountry(c.code)).toBe(contentLocale(c.code));
    }
  });

  it('submits canonical /de/deal/ URLs, honors server-computed is_indexable, excludes noindex/never-published, and skips inactive markets', () => {
    const out = buildIndexNowUrls({
      site: 'https://dealradar.me',
      hasFirstPublished: true,
      rows: [
        {
          slug: 'good-deal',
          country: 'DE',
          hidden: false,
          first_published_at: '2026-10-01T00:00:00Z',
          is_indexable: true,
        },
        {
          slug: 'html-only-deal',
          country: 'DE',
          hidden: false,
          first_published_at: '2026-10-01T00:00:00Z',
          description: null,
          description_html: '<p>Full HTML description</p>',
        },
        {
          slug: 'thin-noindex-deal',
          country: 'DE',
          hidden: false,
          first_published_at: '2026-10-01T00:00:00Z',
          is_indexable: false,
        },
        {
          slug: 'delisted-once-deal',
          country: 'DE',
          hidden: true,
          first_published_at: '2026-10-01T00:00:00Z',
          is_indexable: true,
        },
        {
          slug: 'never-published-deal',
          country: 'DE',
          hidden: true,
          first_published_at: null,
          is_indexable: false,
        },
        {
          slug: 'inactive-market-deal',
          country: 'AT',
          hidden: false,
          first_published_at: '2026-10-01T00:00:00Z',
          is_indexable: true,
        },
      ],
    });

    expect(out.urls).toEqual([
      'https://dealradar.me/de/deal/good-deal',
      'https://dealradar.me/de/deal/html-only-deal',
      'https://dealradar.me/de/deal/delisted-once-deal',
      'https://dealradar.me/de',
    ]);
    expect(out.excludedNoindexVisible).toBe(1);
    expect(out.excludedNeverPublished).toBe(1);
    expect(out.excludedInactiveMarket).toBe(1);
  });

  it('executes scripts/indexnow-submit.cjs through live submit logging without runtime errors', () => {
    const script = `
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes('/rest/v1/deals?select=first_published_at')) {
          return new Response(JSON.stringify([{ first_published_at: '2026-10-01T00:00:00Z' }]), { status: 200 });
        }
        if (u.includes('/rest/v1/rpc/indexnow_changed_deals')) {
          return new Response(JSON.stringify([
            { slug: 'good-deal', country: 'DE', hidden: false, first_published_at: '2026-10-01T00:00:00Z', is_indexable: true },
            { slug: 'hidden-deal', country: 'DE', hidden: true, first_published_at: null, is_indexable: false }
          ]), { status: 200 });
        }
        if (u === 'https://api.indexnow.org/indexnow') {
          const payload = JSON.parse(init.body);
          if (!payload.urlList.includes('https://dealradar.me/de/deal/good-deal')) throw new Error('missing canonical URL');
          return new Response('', { status: 200 });
        }
        throw new Error('Unexpected fetch URL: ' + u);
      };
      require('./scripts/indexnow-submit.cjs');
    `;
    const stdout = execFileSync(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, SUPABASE_URL: 'https://sb.test', SUPABASE_SERVICE_ROLE_KEY: 'srk-test' },
      encoding: 'utf8',
    });
    expect(stdout).toContain('DONE — submitted=2 excluded_never_published=1');
  });
});
