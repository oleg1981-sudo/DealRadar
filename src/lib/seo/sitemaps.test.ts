import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { SitemapDeal } from '@/lib/db/deals.repo';

const h = vi.hoisted(() => ({ deals: [] as SitemapDeal[] }));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/deals.repo', () => ({ getAllDealSlugs: async () => h.deals }));
vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { dealsSitemap, sitemapIndex, staticSitemap } from './sitemaps';

beforeEach(() => {
  h.deals = [];
});

describe('dealsSitemap', () => {
  it('lists each deal once, at its content-language URL', () => {
    const xml = dealsSitemap([
      { slug: 'seifenspender-awin-1', country: 'DE', lastmod: '2026-10-01T08:00:00Z' },
      { slug: 'bastelwachs-awin-2', country: 'AT', lastmod: '2026-10-02T08:00:00Z' },
    ]);
    expect(xml).toContain('<loc>https://dealradar.me/de/deal/seifenspender-awin-1</loc>');
    expect(xml).toContain('<loc>https://dealradar.me/de/deal/bastelwachs-awin-2</loc>');
    // The /en/ copies Google rejected must no longer be submitted.
    expect(xml).not.toContain('/en/deal/');
    expect(xml.match(/<url>/g)).toHaveLength(2);
  });

  it('emits no hreflang alternates for deals', () => {
    // hreflang declares translations; these copies share one German text, and
    // the page canonicalises to a single locale, so alternates would contradict it.
    const xml = dealsSitemap([{ slug: 'a-awin-1', country: 'DE', lastmod: '2026-10-01T08:00:00Z' }]);
    expect(xml).not.toContain('xhtml:link');
    expect(xml).not.toContain('hreflang');
  });

  it('uses the content-change time as lastmod, and omits it when unknown', () => {
    const xml = dealsSitemap([
      { slug: 'a-awin-1', country: 'DE', lastmod: '2026-09-14T10:30:00Z' },
      { slug: 'b-awin-2', country: 'DE', lastmod: null },
      { slug: 'c-awin-3', country: 'DE', lastmod: 'not-a-date' },
    ]);
    expect(xml).toContain('<lastmod>2026-09-14T10:30:00.000Z</lastmod>');
    expect(xml.match(/<lastmod>/g)).toHaveLength(1);
  });
});

describe('sitemapIndex', () => {
  it("stamps each chunk with its newest deal's content change", async () => {
    h.deals = [
      { slug: 'a-awin-1', country: 'DE', lastmod: '2026-09-01T00:00:00Z' },
      { slug: 'b-awin-2', country: 'DE', lastmod: '2026-09-20T00:00:00Z' },
    ];
    const xml = await sitemapIndex();
    expect(xml).toContain('<loc>https://dealradar.me/sitemaps/deals-1.xml</loc><lastmod>2026-09-20T00:00:00.000Z</lastmod>');
  });

  it('leaves a chunk undated rather than inventing "now"', async () => {
    h.deals = [{ slug: 'a-awin-1', country: 'DE', lastmod: null }];
    const xml = await sitemapIndex();
    expect(xml).toContain('<sitemap><loc>https://dealradar.me/sitemaps/deals-1.xml</loc></sitemap>');
  });
});

describe('staticSitemap', () => {
  it('keeps hreflang for translated pages and emits single /de/ canonicals without hreflang for DE-only DACH pages', () => {
    const xml = staticSitemap();
    expect(xml).toContain('hreflang="de"');
    expect(xml).toContain('hreflang="x-default"');
    expect(xml).toContain('<url><loc>https://dealradar.me/de/gutscheine</loc></url>');
    expect(xml).toContain('<url><loc>https://dealradar.me/de/solar-speicher-preisindex</loc></url>');
    expect(xml).toContain('<url><loc>https://dealradar.me/de/stuhl-passt-unter-schreibtisch</loc></url>');
    expect(xml).toContain('<url><loc>https://dealradar.me/de/setups/ugreen-nas-home-server</loc></url>');
    expect(xml).toContain('<url><loc>https://dealradar.me/de/developers</loc></url>');
    expect(xml).not.toContain('/en/solar-speicher-preisindex');
    expect(xml).not.toContain('/fi/gutscheine');
  });
});

describe('supabase/schema.sql sitemap & migration safety invariants', () => {
  const schemaPath = path.resolve(process.cwd(), 'supabase/schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  it('keeps a single 3-arg sitemap_deals definition and zero duplicate functions/triggers (matching db-migrate.yml)', () => {
    const defMatches = [...schemaSql.matchAll(/create or replace function public\.([a-z_]+)|^create trigger ([a-z_]+)/gim)]
      .map((m) => (m[1] || m[2]).toLowerCase());
    const counts = new Map<string, number>();
    for (const name of defMatches) counts.set(name, (counts.get(name) ?? 0) + 1);
    const dups = [...counts.entries()].filter(([, n]) => n > 1);
    expect(dups).toEqual([]);

    expect(counts.get('sitemap_deals')).toBe(1);
    expect(counts.get('purge_stale_orphan_deals')).toBe(1);
    expect(counts.get('purge_orphan_price_history')).toBe(1);
    expect(counts.get('ops_metrics_guard_monotonic_revision')).toBe(1);
    expect(counts.get('trigger_ops_metrics_monotonic_revision')).toBe(1);
  });

  it('upgrades sitemap_deals with PostgreSQL-safe MHD regex (no \\b/\\s), guarded make_date, KPI join, SKU dedupe, and 150/merchant cap', () => {
    const start = schemaSql.indexOf('create or replace function public.sitemap_deals(');
    const end = schemaSql.indexOf('$$;', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = schemaSql.slice(start, end);

    // Exact 3-arg signature
    expect(body).toContain('p_limit int default 1000');
    expect(body).toContain("p_countries text[] default array['DE']");
    expect(body).toContain('p_offset int default 0');

    // PostgreSQL-safe POSIX word boundary & space class — never PCRE \b or \s
    expect(body).toContain('\\y(?:mhd|mindesthaltbarkeitsdatum)');
    expect(body).not.toContain('\\b');
    expect(body).not.toContain('\\s');

    // Guarded make_date (1..12) so malformed mhd-99-2026 cannot crash sitemap generation
    expect(body).toContain('between 1 and 12');
    expect(body).toContain('make_date(');

    // SKU deduplication (including merchant_sku) + real affiliate_programmes KPIs + voucher/AOV boost + low-EPC cap <= 25
    expect(body).toContain('d.merchant_sku');
    expect(body).toContain("regexp_replace(d.slug, '-awin-.*$', '')");
    expect(body).toContain('left join public.affiliate_programmes ap');
    expect(body).toContain('active_promo_advs');
    expect(body).toContain('public.merchant_promotions');
    expect(body).toContain('has_active_promo');
    expect(body).toContain('e.sale_price');
    expect(body).toContain('commission_max_pct');
    expect(body).toContain('approval_rate');
    expect(body).toContain('epc_eur');
    expect(body).toContain('merchant_rn <= 150');
    expect(body).toContain('coalesce(r.epc_eur, 0.25) >= 0.15 or r.merchant_rn <= 25');
    expect(body).toContain('order by r.rn asc, r.score desc, r.slug asc');
  });

  it('orders DDL dependencies ahead of sitemap_deals, never auto-confirms DOI alerts, and protects published URLs in purge_stale_orphan_deals', () => {
    const sitemapIdx = schemaSql.indexOf('create or replace function public.sitemap_deals(');
    const promosIdx = schemaSql.indexOf('create table if not exists public.merchant_promotions');
    const progKpiIdx = schemaSql.indexOf('add column if not exists epc_eur');
    expect(promosIdx).toBeGreaterThan(-1);
    expect(progKpiIdx).toBeGreaterThan(-1);
    expect(promosIdx).toBeLessThan(sitemapIdx);
    expect(progKpiIdx).toBeLessThan(sitemapIdx);

    // Recurring schema apply must never auto-confirm pending DOI price alerts
    expect(schemaSql).not.toMatch(/update\s+public\.price_alerts\s+set\s+confirmed\s*=\s*true/i);

    // Orphan purge must never delete previously published deals (first_published_at IS NOT NULL)
    const purgeStart = schemaSql.indexOf('create or replace function public.purge_stale_orphan_deals(');
    const purgeEnd = schemaSql.indexOf('$$;', purgeStart);
    const purgeBody = schemaSql.slice(purgeStart, purgeEnd);
    expect(purgeBody).toContain('d.first_published_at is null');
  });
});
