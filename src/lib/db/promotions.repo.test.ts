import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

const h = vi.hoisted(() => ({
  failRevoked: false,
  failListPage: false,
  failBackfill: false,
  activeNameless: false,
  revokedRowsOverride: null as Record<string, unknown>[] | null,
}));

vi.mock('./supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => {
    const makeBuilder = (tableName: string) => {
      let statusFilter = '';
      let rangeSlice: [number, number] | null = null;
      const b: any = {
        select: () => b,
        eq: (col: string, val: string) => {
          if (col === 'status') statusFilter = val;
          return b;
        },
        in: () => b,
        order: () => b,
        limit: () => b,
        range: (from: number, to: number) => {
          rangeSlice = [from, to];
          return b;
        },
        then: (resolve: (r: any) => void) => {
          if (tableName === 'affiliate_programmes') {
            if (h.failBackfill) {
              resolve({ data: null, error: { message: 'db timeout on affiliate_programmes' } });
              return;
            }
            resolve({ data: [{ programme_id: '19810', name: 'SharkNinja DE' }], error: null });
            return;
          }
          if (statusFilter === 'revoked' && h.failRevoked) {
            resolve({ data: null, error: { message: 'db timeout on revocations' } });
            return;
          }
          if (statusFilter === 'revoked' && h.revokedRowsOverride) {
            const slice = rangeSlice
              ? h.revokedRowsOverride.slice(rangeSlice[0], rangeSlice[1] + 1)
              : h.revokedRowsOverride;
            resolve({ data: slice, error: null });
            return;
          }
          if (!statusFilter && h.failListPage) {
            resolve({ data: null, error: { message: 'db timeout on list page' } });
            return;
          }
          if (!statusFilter && h.activeNameless) {
            const listRows = [
              {
                promotion_id: 'act-nameless-1',
                advertiser_id: '19810',
                advertiser_name: null,
                code: 'XMAS12',
                title: '12% Rabatt',
                discount_type: 'percentage',
                discount_value: 12,
                status: 'active',
                source: 'awin_api',
              },
            ];
            const slice = rangeSlice ? listRows.slice(rangeSlice[0], rangeSlice[1] + 1) : listRows;
            resolve({ data: slice, error: null });
            return;
          }
          if (statusFilter === 'active') {
            const activeRows = [
              {
                promotion_id: 'act-1',
                advertiser_id: '19810',
                advertiser_name: h.activeNameless ? null : 'SharkNinja DE',
                code: 'XMAS12',
                title: '12% Rabatt',
                discount_type: 'percentage',
                discount_value: 12,
                status: 'active',
                source: 'awin_api',
              },
            ];
            const slice = rangeSlice ? activeRows.slice(rangeSlice[0], rangeSlice[1] + 1) : activeRows;
            resolve({ data: slice, error: null });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return b;
    };
    return { from: (tableName: string) => makeBuilder(tableName) };
  },
}));

import {
  getPromotionsForMerchant,
  getPromotionsForMerchantResult,
  getAllActiveAndRevokedPromotions,
  getAllActiveAndRevokedPromotionsResult,
} from './promotions.repo';

beforeEach(() => {
  h.failRevoked = false;
  h.failListPage = false;
  h.failBackfill = false;
  h.activeNameless = false;
  h.revokedRowsOverride = null;
});

describe('promotions.repo fail-closed revocation safety', () => {
  it('returns active promotions normally when both active and revoked reads succeed', async () => {
    const promos = await getPromotionsForMerchant('19810');
    expect(promos).toHaveLength(1);
    expect(promos[0].code).toBe('XMAS12');
  });

  it('fails closed (returns []) when the revoked query fails so a revoked voucher never surfaces as eligible', async () => {
    h.failRevoked = true;
    const promos = await getPromotionsForMerchant('19810');
    expect(promos).toEqual([]);
  });

  it('fails closed (returns []) when getAllActiveAndRevokedPromotions hits a mid-scan page error', async () => {
    h.failListPage = true;
    const promos = await getAllActiveAndRevokedPromotions();
    expect(promos).toEqual([]);
  });

  it('pages past 4,500 revocations without dropping trailing revocation tombstones', async () => {
    h.revokedRowsOverride = Array.from({ length: 4501 }, (_, i) => ({
      promotion_id: `rev-${String(i).padStart(5, '0')}`,
      advertiser_id: '19810',
      advertiser_name: 'SharkNinja DE',
      code: i === 4500 ? 'XMAS12' : `OLD${i}`,
      title: 'Revoked',
      status: 'revoked',
      source: 'gmail_awin',
    }));
    const promos = await getPromotionsForMerchant('19810');
    expect(promos).toHaveLength(4502);
    expect(promos.some((p) => p.status === 'revoked' && p.code === 'XMAS12')).toBe(true);
  });

  it('fails closed when reaching the 50,000-row safety ceiling even on a short final page', async () => {
    h.revokedRowsOverride = Array.from({ length: 50_000 }, (_, i) => ({
      promotion_id: `rev-cap-${i}`,
      advertiser_id: '19810',
      code: `C${i}`,
      title: 'Revoked',
      status: 'revoked',
    }));
    const res = await getPromotionsForMerchantResult('19810');
    expect(res).toEqual({ promotions: [], ok: false });
  });

  it('fails closed when affiliate_programmes name backfill errors so nameless merchant slugs never degrade into ID routes', async () => {
    h.activeNameless = true;
    h.failBackfill = true;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await getPromotionsForMerchantResult('19810')).toEqual({ promotions: [], ok: false });
      expect(await getAllActiveAndRevokedPromotionsResult()).toEqual({ promotions: [], ok: false });
    } finally {
      warnSpy.mockRestore();
    }
  });
});
