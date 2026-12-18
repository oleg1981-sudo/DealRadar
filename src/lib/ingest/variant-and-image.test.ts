import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { NormalizedDeal } from '@/lib/providers/types';

vi.mock('server-only', () => ({}));

import { collapseVariantFamilies } from '@/lib/db/deals.repo';
import { buildVoucherHubDirectory } from '@/lib/offers/voucher-hub-directory';
import type { CompactHubPromotionSummary } from '@/lib/offers/voucher-hub-cache';

const req = createRequire(import.meta.url);
const { VARIANT_SIZE_SUFFIX_SQL, variantFamilyKey } = req('../../../scripts/lib/variant-family.cjs');
const { imageProbeTarget, classifyImageProbe, isRootRedirect, probeImage } = req(
  '../../../scripts/lib/image-health.cjs',
);
const ROOT = path.resolve(__dirname, '../../..');

function makeDeal(over: Partial<NormalizedDeal>): NormalizedDeal {
  return {
    productId: 'awin:DE:adv1:a',
    productName: 'Thermoman 100 Herrenleggings | Farbe: Black',
    shopName: 'Glamory',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=1',
    shopLogoUrl: null,
    originalPrice: 40,
    salePrice: 30,
    discountPercent: 25,
    currency: 'EUR',
    category: 'fashion',
    brand: 'Glamory',
    imageUrl: 'https://img.example/a.jpg',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-18T00:00:00Z',
    ...over,
  };
}

describe('variant family deduplication', () => {
  it('shares the exact SQL pattern with deals.variant_family_key and reuses it in sitemap_deals', () => {
    const schema = fs.readFileSync(path.join(ROOT, 'supabase/schema.sql'), 'utf8');
    expect(schema).toContain(`'${VARIANT_SIZE_SUFFIX_SQL}'`);
    expect(schema).toContain('d.variant_family_key as family_key');
    expect(schema).toContain('and d.has_usable_image');
  });

  it('normalizes trailing size designations and falls back to product_id when empty', () => {
    expect(variantFamilyKey('Glamory Dream 20 Farbe: champagne Größe: 48/50', 'p1')).toBe(
      variantFamilyKey('Glamory Dream 20 Farbe: champagne Größe: 52/54', 'p2'),
    );
    expect(variantFamilyKey('Glamory Dream 20 Farbe: champagne Größe: 48/50', 'p1')).not.toBe(
      variantFamilyKey('Glamory Dream 20 Farbe: schwarz Größe: 48/50', 'p3'),
    );
    expect(variantFamilyKey('Size: XL', 'p-empty')).toBe('p-empty');
  });

  it('collapses same-family rows to the deepest discount, then lowest price, then productId', () => {
    const s = makeDeal({ productId: 'awin:DE:adv1:s', salePrice: 30, discountPercent: 25 });
    const m = makeDeal({ productId: 'awin:DE:adv1:m', salePrice: 28, discountPercent: 30 });
    const l = makeDeal({ productId: 'awin:DE:adv1:l', salePrice: 28, discountPercent: 30 });
    const otherColor = makeDeal({
      productId: 'awin:DE:adv1:grey',
      productName: 'Thermoman 100 Herrenleggings | Farbe: Grau',
    });
    const out = collapseVariantFamilies([s, m, l, otherColor]);
    expect(out.map((d) => d.productId)).toEqual(['awin:DE:adv1:l', 'awin:DE:adv1:grey']);
  });

  it('keeps listings filtered to usable images and primary variants while allowing explicit variant lookups', () => {
    const repo = fs.readFileSync(path.join(ROOT, 'src/lib/db/deals.repo.ts'), 'utf8');
    expect(repo).toContain("q = q.eq('has_usable_image', true);");
    expect(repo).toContain("if (!filters.includeVariants) q = q.eq('variant_primary', true);");
    expect(repo).toContain(".eq('has_usable_image', true)\n    .eq('variant_primary', true)");
    expect(repo).toContain("const deadImage = r.has_usable_image === false ? ((r.image_url as string) ?? null) : null;");
    const gtin = fs.readFileSync(path.join(ROOT, 'src/lib/db/gtin.ts'), 'utf8');
    expect(gtin).toContain('includeVariants: true');
  });
});

describe('product image health probes', () => {
  it('unwraps AWIN productserve proxy URLs to the merchant origin asset', () => {
    expect(
      imageProbeTarget(
        'https://images2.productserve.com/?w=200&h=200&url=ssl%3Awww.sportspar.de%2Fmedia%2Fimage%2Fa.jpg&k=abc',
      ),
    ).toBe('https://www.sportspar.de/media/image/a.jpg');
    expect(
      imageProbeTarget('https://images2.productserve.com/?url=nossl%3Ashop.example%2Fa.jpg'),
    ).toBe('http://shop.example/a.jpg');
    expect(imageProbeTarget('https://cdn.example/photo.webp')).toBe('https://cdn.example/photo.webp');
    expect(imageProbeTarget('javascript:alert(1)')).toBeNull();
  });

  it('classifies HTTP responses conservatively so only definite dead assets hide', () => {
    expect(classifyImageProbe({ status: 200, contentType: 'image/jpeg', error: null })).toBe(true);
    expect(classifyImageProbe({ status: 404, contentType: 'text/html', error: null })).toBe(false);
    expect(classifyImageProbe({ status: 410, contentType: 'text/plain', error: null })).toBe(false);
    expect(classifyImageProbe({ status: 200, contentType: 'text/html; charset=utf-8', error: null })).toBe(false);
    expect(classifyImageProbe({ status: 403, contentType: 'text/html', error: null })).toBeNull();
    expect(classifyImageProbe({ status: 500, contentType: 'text/plain', error: null })).toBeNull();
    expect(classifyImageProbe({ status: null, contentType: null, error: 'timeout' })).toBeNull();
    expect(isRootRedirect('https://www.sportspar.de/')).toBe(true);
    expect(isRootRedirect('https://www.sportspar.de/media/a.jpg')).toBe(false);
  });

  it('treats a redirect to the shop homepage as dead without fetching the homepage', async () => {
    const calls: string[] = [];
    const verdict = await probeImage('https://www.sportspar.de/media/image/old.jpg', async (url: string) => {
      calls.push(url);
      return { res: null, url: 'https://www.sportspar.de/', error: 'too-many-redirects' };
    });
    expect(verdict).toBe(false);
    expect(calls).toEqual(['https://www.sportspar.de/media/image/old.jpg']);
  });

  it('follows redirects to a working CDN image and stays inconclusive on loops', async () => {
    const okVerdict = await probeImage('https://shop.example/old.jpg', async (url: string) => {
      if (url === 'https://shop.example/old.jpg') {
        return { res: null, url: 'https://cdn.example/new.jpg', error: 'too-many-redirects' };
      }
      return {
        res: new Response(null, { status: 200, headers: { 'content-type': 'image/webp' } }),
        url,
        error: null,
      };
    });
    expect(okVerdict).toBe(true);

    const loopVerdict = await probeImage('https://shop.example/a.jpg', async () => ({
      res: null,
      url: 'https://shop.example/b.jpg',
      error: 'too-many-redirects',
    }));
    expect(loopVerdict).toBeNull();
  });

  it('wires the image checker into the ingest workflow and guards record_deal_image_checks against URL races', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/ingest-awin.yml'), 'utf8');
    expect(wf).toContain('scripts/check-deal-images.cjs --apply');
    const schema = fs.readFileSync(path.join(ROOT, 'supabase/schema.sql'), 'utf8');
    expect(schema).toContain('and d.image_url is not distinct from i.image_url');
  });
});

describe('voucher hub directory copy and brand consistency', () => {
  it('prefers a descriptive active promotion title over a raw coupon code', () => {
    const nowMs = Date.parse('2026-12-18T12:00:00Z');
    const mk = (over: Partial<CompactHubPromotionSummary>): CompactHubPromotionSummary => ({
      kind: 'compact_hub_summary',
      promotionId: '1',
      advertiserId: '128645',
      advertiserName: 'SIRUI Optical GmbH (DE)',
      code: 'AFF5OFF',
      title: 'AFF5OFF',
      discountType: 'percentage',
      discountValue: 5,
      minSpend: null,
      currency: 'EUR',
      attributable: true,
      status: 'active',
      startsAt: null,
      endsAt: '2026-12-31T23:59:59Z',
      source: 'awin_api',
      ...over,
    });
    const entries = buildVoucherHubDirectory(
      [mk({ promotionId: '1' }), mk({ promotionId: '2', code: 'WINTER5', title: '5% Rabatt auf Objektive' })],
      nowMs,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].bestTitle).toBe('5% Rabatt auf Objektive');
  });

  it('uses the branded AA-safe accent CTA token on voucher boxes and merchant hubs', () => {
    const box = fs.readFileSync(path.join(ROOT, 'src/components/deals/VoucherBox.tsx'), 'utf8');
    const hub = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/gutscheine/[merchant]/page.tsx'), 'utf8');
    expect(box).not.toContain('bg-amber-700');
    expect(hub).not.toContain('bg-amber-700');
    expect(box).toContain('bg-accent-hover');
    expect(hub).toContain('bg-accent-hover');
    expect(hub).toContain('<SponsoredBadge className="shrink-0" />');
  });
});
