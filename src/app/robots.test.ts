import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import robots from './robots';

type Rule = { userAgent: string; allow?: string; disallow?: string | string[] };
const rules = robots().rules as Rule[];
const asList = (d: Rule['disallow']) => (Array.isArray(d) ? d : d ? [d] : []);

describe('robots', () => {
  it('blocks Next.js RSC payloads and seed crawl traps for every crawler it lets in', () => {
    // A robots.txt group does not inherit from `*`, so a rule missing from any
    // ALLOW group is a rule that crawler never sees.
    const allowGroups = rules.filter((r) => r.allow === '/');
    expect(allowGroups.length).toBeGreaterThan(1);
    for (const r of allowGroups) {
      expect(asList(r.disallow), r.userAgent).toContain('/*?*_rsc=');
      expect(asList(r.disallow), r.userAgent).toContain('/*?*seed=');
    }
  });

  it('still lets Googlebot crawl paginated and faceted pages so noindex/canonical are seen', () => {
    const star = rules.find((r) => r.userAgent === '*')!;
    expect(star.allow).toBe('/');
    // `?page=` and facet params must stay crawlable (facets use `noindex, follow` + canonical).
    expect(asList(star.disallow).some((d) => d.includes('page='))).toBe(false);
    expect(asList(star.disallow).some((d) => d.includes('brand='))).toBe(false);
    expect(asList(star.disallow).some((d) => d.includes('shop='))).toBe(false);
  });

  it('keeps training crawlers blocked outright', () => {
    const gpt = rules.find((r) => r.userAgent === 'GPTBot')!;
    expect(gpt.disallow).toBe('/');
  });

  it('keeps public /api/v1/offers and /api/mcp crawlable while blocking /go/ and internal APIs', () => {
    const star = rules.find((r) => r.userAgent === '*')!;
    const dis = asList(star.disallow);
    expect(dis).toContain('/go/');
    expect(dis).toContain('/api/postbacks');
    expect(dis).not.toContain('/api/');
    expect(dis).not.toContain('/api/v1/offers');
    expect(dis).not.toContain('/api/mcp');
  });
});
