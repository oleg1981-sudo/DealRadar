import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CuratedSetup, ResolvedSetupItem } from '@/lib/tools/setups';

const h = vi.hoisted(() => ({
  configured: true,
  resolver: (_setup: CuratedSetup): ResolvedSetupItem[] => [],
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => h.configured,
}));
vi.mock('@/lib/db/deals.repo', () => ({
  getAllDealSlugs: async () => [],
  getAllDealSlugsWithStatus: async () => ({ deals: [], complete: true }),
}));
vi.mock('@/lib/utils/site-url', () => ({
  siteUrl: () => 'https://dealradar.me',
}));
vi.mock('@/lib/tools/setups', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tools/setups')>('@/lib/tools/setups');
  return {
    ...actual,
    resolveSetupItems: async (setup: CuratedSetup) => h.resolver(setup),
  };
});

import { GET } from './route';

describe('GET /sitemaps/[file]', () => {
  beforeEach(() => {
    h.configured = true;
    h.resolver = (setup) =>
      setup.slots.map((slot) => ({
        slot,
        role: slot.role,
        deal: null,
        effectivePrice: null,
        voucherCode: null,
        cacheTtlSeconds: 3600,
        nextTransitionSeconds: null,
        goUrl: null,
        hadError: false,
      }));
  });

  it('omits all noindex setup detail URLs from static.xml when configured setup queries succeed with zero matching deals', async () => {
    const res = await GET(new Request('https://dealradar.me/sitemaps/static.xml'), {
      params: { file: 'static.xml' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).not.toBe('private, no-store');
    const xml = await res.text();
    expect(xml).toContain('<loc>https://dealradar.me/de/setups</loc>');
    expect(xml).not.toContain('/de/setups/ugreen-nas-home-server');
    expect(xml).not.toContain('/de/setups/hollyland-creator-audio');
    expect(xml).not.toContain('/de/setups/renogy-camper-lifepo4');
    expect(xml).not.toContain('/de/setups/home-office-ergonomie');
  });

  it('includes only populated setup detail URLs when healthy queries match inventory', async () => {
    h.resolver = (setup) =>
      setup.slots.map((slot, idx) => ({
        slot,
        role: slot.role,
        deal:
          setup.slug === 'ugreen-nas-home-server' && idx === 0
            ? ({ productId: 'awin:DE:adv1:1', productName: 'UGREEN NASync', salePrice: 499 } as never)
            : null,
        effectivePrice: setup.slug === 'ugreen-nas-home-server' && idx === 0 ? 499 : null,
        voucherCode: null,
        cacheTtlSeconds: 3600,
        nextTransitionSeconds: null,
        goUrl: setup.slug === 'ugreen-nas-home-server' && idx === 0 ? 'https://dealradar.me/go/nas' : null,
        hadError: false,
      }));

    const res = await GET(new Request('https://dealradar.me/sitemaps/static.xml'), {
      params: { file: 'static.xml' },
    });
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain('<loc>https://dealradar.me/de/setups/ugreen-nas-home-server</loc>');
    expect(xml).not.toContain('/de/setups/hollyland-creator-audio');
  });

  it('falls back to uncacheable no-store static.xml when a setup database lookup reports an error', async () => {
    h.resolver = (setup) =>
      setup.slots.map((slot) => ({
        slot,
        role: slot.role,
        deal: null,
        effectivePrice: null,
        voucherCode: null,
        cacheTtlSeconds: 3600,
        nextTransitionSeconds: null,
        goUrl: null,
        hadError: true,
      }));

    const res = await GET(new Request('https://dealradar.me/sitemaps/static.xml'), {
      params: { file: 'static.xml' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store');
  });
});
