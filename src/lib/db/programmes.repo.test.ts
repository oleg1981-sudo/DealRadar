import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  pages: [] as Record<string, unknown>[][],
  error: null as { message: string } | null,
  fromCalls: 0,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => {
      h.fromCalls++;
      let rangeStart = 0;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        range: (from: number) => {
          rangeStart = from;
          return builder;
        },
        then: (resolve: (res: { data: Record<string, unknown>[] | null; error: { message: string } | null }) => void) => {
          if (h.error) {
            resolve({ data: null, error: h.error });
            return;
          }
          const pageIdx = Math.floor(rangeStart / 900);
          resolve({ data: h.pages[pageIdx] ?? [], error: null });
        },
      };
      return builder;
    }),
  })),
}));

import { getJoinedProgrammeKpis, getJoinedProgrammeKpisResult, resetProgrammeKpisCache } from './programmes.repo';

const origUrl = process.env.SUPABASE_URL;
const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

beforeEach(() => {
  resetProgrammeKpisCache();
  h.pages = [];
  h.error = null;
  h.fromCalls = 0;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

afterEach(() => {
  if (origUrl === undefined) delete process.env.SUPABASE_URL;
  else process.env.SUPABASE_URL = origUrl;
  if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
});

describe('programmes.repo', () => {
  it('returns an empty Map gracefully when Supabase env vars are unconfigured', async () => {
    const map = await getJoinedProgrammeKpis();
    expect(map).toBeInstanceOf(Map);
    expect(map.size).toBe(0);
    expect(h.fromCalls).toBe(0);
  });

  it('parses commission_min_pct, commission_max_pct, approval_rate, and epc_eur accurately and caches within TTL', async () => {
    process.env.SUPABASE_URL = 'https://supa.example.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    h.pages = [
      [
        {
          programme_id: 127459,
          commission_min_pct: '5.5',
          commission_max_pct: 10,
          approval_rate: 92.5,
          epc_eur: 0.84,
        },
        {
          programme_id: '127701',
          commission_min_pct: 2,
          commission_max_pct: null,
          approval_rate: '',
          epc_eur: 0.02,
        },
        {
          programme_id: '',
          commission_min_pct: 4,
          commission_max_pct: 4,
          approval_rate: 80,
          epc_eur: 0.1,
        },
      ],
    ];

    const map = await getJoinedProgrammeKpis();
    expect(map.size).toBe(2);
    expect(map.get('127459')).toEqual({
      programmeId: '127459',
      commissionMinPct: 5.5,
      commissionMaxPct: 10,
      approvalRate: 92.5,
      epcEur: 0.84,
    });
    expect(map.get('127701')).toEqual({
      programmeId: '127701',
      commissionMinPct: 2,
      commissionMaxPct: null,
      approvalRate: null,
      epcEur: 0.02,
    });

    // Second call uses the 1h in-memory cache without re-querying Supabase.
    const cached = await getJoinedProgrammeKpis();
    expect(cached).toBe(map);
    expect(h.fromCalls).toBe(1);
  });

  it('returns empty Map gracefully on query error when cache is cold and reports ok: false via getJoinedProgrammeKpisResult', async () => {
    process.env.SUPABASE_URL = 'supa.example.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
    h.error = { message: 'timeout' };
    const statusRes = await getJoinedProgrammeKpisResult();
    expect(statusRes.ok).toBe(false);
    expect(statusRes.kpis.size).toBe(0);
    const map = await getJoinedProgrammeKpis();
    expect(map.size).toBe(0);
  });
});
