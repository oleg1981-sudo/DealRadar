import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { ProgrammeKpis } from '@/lib/db/programmes.repo';

const h = vi.hoisted(() => ({
  configured: true,
  failDeals: false,
  kpiOk: true,
  deals: [] as NormalizedDeal[],
  kpis: new Map<string, ProgrammeKpis>(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/supabase', () => ({
  supabaseConfigured: () => h.configured,
}));
vi.mock('@/lib/db/deals.repo', () => ({
  queryDeals: async () => {
    if (h.failDeals) throw new Error('deals db timeout');
    return h.deals;
  },
}));
vi.mock('@/lib/db/programmes.repo', () => ({
  getJoinedProgrammeKpisResult: async () => ({
    kpis: h.kpis,
    ok: h.kpiOk,
  }),
  getJoinedProgrammeKpis: async () => h.kpis,
}));
vi.mock('@/lib/utils/site-url', () => ({
  siteUrl: () => 'https://dealradar.me',
}));

import { GET } from './route';

function sampleDeal(): NormalizedDeal {
  return {
    productId: 'awin:DE:adv19810:1',
    slug: 'shark-detect-pro-awin-1',
    productName: 'Shark Detect Pro Akku-Staubsauger',
    shopName: 'SharkNinja DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=19810',
    shopLogoUrl: null,
    originalPrice: 299,
    salePrice: 199,
    discountPercent: 33,
    referencePriceBasis: 'uvp',
    currency: 'EUR',
    category: 'home-garden',
    brand: 'Shark',
    imageUrl: null,
    gallery: null,
    description: 'Kabelloser Staubsauger.',
    merchantUrl: 'https://sharkclean.de/products/shark-detect-pro',
    country: 'DE',
    city: null,
    isSponsored: false,
    source: 'awin',
    merchantId: '19810',
    lastUpdated: '2026-12-18T06:00:00Z',
  };
}

describe('GET /api/md-home', () => {
  beforeEach(() => {
    h.configured = true;
    h.failDeals = false;
    h.kpiOk = true;
    h.deals = [sampleDeal()];
    h.kpis = new Map([
      [
        '19810',
        {
          programmeId: '19810',
          commissionMinPct: 4,
          commissionMaxPct: 8,
          approvalRate: 90,
          epcEur: 0.65,
        },
      ],
    ]);
  });

  it('returns uncacheable 503 when Supabase is configured and programme KPI read fails', async () => {
    h.kpiOk = false;
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  it('returns uncacheable 503 when Supabase is configured and deal query fails', async () => {
    h.failDeals = true;
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('renders ranked markdown offers with public cache policy when both reads succeed', async () => {
    const res = await GET(new Request('https://dealradar.me/api/md-home'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('public, max-age=600');
    const body = await res.text();
    expect(body).toContain('Shark Detect Pro Akku-Staubsauger');
    expect(body).toContain('https://dealradar.me/de/deal/shark-detect-pro-awin-1');
  });
});
