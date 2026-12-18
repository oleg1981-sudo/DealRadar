import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

const h = vi.hoisted(() => ({
  failRevoked: false,
  failListPage: false,
}));

vi.mock('./supabase', () => ({
  supabaseConfigured: () => true,
  supabase: () => {
    const makeBuilder = () => {
      let statusFilter = '';
      const b: any = {
        select: () => b,
        eq: (col: string, val: string) => {
          if (col === 'status') statusFilter = val;
          return b;
        },
        in: () => b,
        order: () => b,
        limit: () => b,
        range: () => b,
        then: (resolve: (r: any) => void) => {
          if (statusFilter === 'revoked' && h.failRevoked) {
            resolve({ data: null, error: { message: 'db timeout on revocations' } });
            return;
          }
          if (!statusFilter && h.failListPage) {
            resolve({ data: null, error: { message: 'db timeout on list page' } });
            return;
          }
          if (statusFilter === 'active') {
            resolve({
              data: [
                {
                  promotion_id: 'act-1',
                  advertiser_id: '19810',
                  advertiser_name: 'SharkNinja DE',
                  code: 'XMAS12',
                  title: '12% Rabatt',
                  discount_type: 'percentage',
                  discount_value: 12,
                  status: 'active',
                  source: 'awin_api',
                },
              ],
              error: null,
            });
            return;
          }
          resolve({ data: [], error: null });
        },
      };
      return b;
    };
    return { from: () => makeBuilder() };
  },
}));

import { getPromotionsForMerchant, getAllActiveAndRevokedPromotions } from './promotions.repo';

beforeEach(() => {
  h.failRevoked = false;
  h.failListPage = false;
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
});
