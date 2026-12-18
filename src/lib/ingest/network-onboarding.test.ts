import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { decorateAffiliateUrl } from '@/lib/utils/affiliate';

const require = createRequire(import.meta.url);
const {
  isBlockedProgramme,
  verifyInvitations,
  acceptInvitations,
  runMain,
} = require('../../../scripts/awin-programmes-sync.cjs');
const {
  TARGET_NETWORKS,
  evaluateNetworkReadiness,
} = require('../../../scripts/network-onboarding.cjs');
const {
  ANTI_SPAM_POLICY,
  selectPublishableDeals,
  formatAlertMessage,
} = require('../../../scripts/publish-deal-alerts.cjs');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AWIN invitation filtering, multi-network onboarding & alert broadcast caps', () => {
  it('blocks Blimburn Seeds DE and Ugovaper while keeping benign German Samen garden/pet programmes', () => {
    expect(isBlockedProgramme({ programme_id: 117497, name: 'Blimburn Seeds DE' })).toBe(true);
    expect(isBlockedProgramme({ programme_id: 129591, name: 'Ugovaper' })).toBe(true);
    expect(isBlockedProgramme({ programme_id: 1, name: 'Cannabis Seeds Shop' })).toBe(true);
    expect(isBlockedProgramme({ programme_id: 2, name: 'E-Zigarette24' })).toBe(true);

    // Must not false-positive on benign garden/pet Samen/Seed programmes
    expect(isBlockedProgramme({ programme_id: 501, name: 'Garten Samen Shop DE', description: 'Blumensamen & Gemüsesamen' })).toBe(false);
    expect(isBlockedProgramme({ programme_id: 502, name: 'Vogelfutter & Saaten DE', description: 'Natural seeds for wild birds' })).toBe(false);
  });

  it('runs --verify-invitations early without Supabase upsert and filters blocked invitations', async () => {
    const calledUrls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calledUrls.push(`${init?.method || 'GET'} ${url}`);
      if (url.includes('partnershipStatus=INVITE_PENDING')) {
        return new Response(
          JSON.stringify({
            results: [
              { id: 117497, name: 'Blimburn Seeds DE', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' },
              { id: 129591, name: 'Ugovaper', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' },
              { id: 14366, name: 'Sportspar DE', description: 'Sportswear & outdoor deals', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR', displayUrl: 'https://sportspar.de' },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('programmedetails')) {
        return new Response(
          JSON.stringify({ commissionRange: [{ min: 5, max: 8, type: 'percentage' }], kpi: { averageOrderValue: 85, approvalPercentage: 88 } }),
          { status: 200 },
        );
      }
      if (init?.method === 'OPTIONS' && url.includes('accept-invitation')) {
        return new Response(null, { status: 204, headers: { allow: 'POST, OPTIONS' } });
      }
      return new Response('{}', { status: 404 });
    });

    const res = await verifyInvitations({ token: 'fake-token', fetchImpl });
    expect(res.total).toBe(3);
    expect(res.blocked.map((b: { id: number }) => b.id)).toEqual([117497, 129591]);
    expect(res.shortlist.map((s: { id: number }) => s.id)).toEqual([14366]);
    expect(res.endpointProbe?.status).toBe(204);
    expect(calledUrls.some((u) => u.includes('supabase'))).toBe(false);
    expect(calledUrls.some((u) => u.startsWith('POST '))).toBe(false);

    // Also verify runMain dispatches --verify-invitations early before Supabase/21k programme sync
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    try {
      vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);
      const origArgv = process.argv;
      process.argv = ['node', 'scripts/awin-programmes-sync.cjs', '--verify-invitations'];
      // Note: TOKEN is read at module load, so when unset verifyInvitations throws AWIN_API_TOKEN error
      // before touching Supabase or exit(1) from the 21k-programme path.
      await expect(runMain(['node', 'scripts/awin-programmes-sync.cjs', '--verify-invitations'])).rejects.toThrow(
        'AWIN_API_TOKEN is required for --verify-invitations',
      );
      process.argv = origArgv;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('validates Adcell, Belboon, FinanceAds, Impact.com, and CJ onboarding readiness and Sub-ID decoration', () => {
    expect(TARGET_NETWORKS.map((n: { id: string }) => n.id)).toEqual([
      'adcell',
      'belboon',
      'financeads',
      'impact',
      'cj',
    ]);

    const blockedReport = evaluateNetworkReadiness({});
    expect(blockedReport.imprint.ready).toBe(false);
    expect(blockedReport.networks.every((n: { status: string }) => n.status === 'blocked_imprint')).toBe(true);

    const partialReady = evaluateNetworkReadiness({
      IMPRINT_COMPANY_NAME: 'Example GmbH',
      IMPRINT_ADDRESS_LINES: 'Musterstr. 1|10115 Berlin|Germany',
      IMPRINT_REPRESENTATIVE: 'Max Mustermann',
      IMPRINT_EMAIL: 'legal@example.de',
      WEBHOOK_SECRET: 'whsec-test',
      ADCELL_API_TOKEN: 'adcell-tok',
      IMPACT_ACCOUNT_SID: 'sid-1',
      IMPACT_AUTH_TOKEN: 'auth-1',
    });
    expect(partialReady.imprint.ready).toBe(true);
    expect(partialReady.summary.readyCount).toBe(2);
    expect(partialReady.networks.find((n: { id: string }) => n.id === 'adcell')?.status).toBe('ready');
    expect(partialReady.networks.find((n: { id: string }) => n.id === 'impact')?.status).toBe('ready');
    expect(partialReady.networks.find((n: { id: string }) => n.id === 'cj')?.status).toBe('awaiting_network_credentials');

    // Outbound URL Sub-ID decoration matches exact network parameter contracts
    expect(new URL(decorateAffiliateUrl({
      shopUrl: 'https://t.adcell.com/p/click',
      source: 'adcell',
      country: 'DE',
      category: 'electronics',
      productId: 'adcell:1',
      gaSubId: 'ga1|sess1',
    })).searchParams.get('subid')).toContain('dealradar_DE_electronics_');

    const impactUrl = new URL(decorateAffiliateUrl({
      shopUrl: 'https://goto.impact.com/c/123',
      source: 'impact',
      country: 'DE',
      category: 'electronics',
      productId: 'impact:1',
      gaSubId: 'ga1|sess1',
    }));
    expect(impactUrl.searchParams.get('subId1')).toContain('dealradar_DE_electronics_');
    expect(impactUrl.searchParams.get('subId3')).toBe('ga1_sess1');

    const cjUrl = new URL(decorateAffiliateUrl({
      shopUrl: 'https://www.anrdoezrs.net/click-1',
      source: 'cj',
      country: 'DE',
      category: 'electronics',
      productId: 'cj:1',
      gaSubId: 'ga1|sess1',
    }));
    expect(cjUrl.searchParams.get('sid')).toContain('dealradar_DE_electronics_');
    expect(cjUrl.searchParams.get('subid3')).toBe('ga1_sess1');
  });

  it('enforces publish-deal-alerts <= 3/run, <= 1/merchant diversity, [Anzeige], and no community spam', () => {
    expect(ANTI_SPAM_POLICY.prohibitedCommunities).toEqual(['mydealz.de', 'reddit']);

    const freshVerified = new Date().toISOString();
    const deals = [
      { product_id: 'm1-a', merchant_id: '100', shop_name: 'Shop A', product_name: 'Item A1', slug: 'a1', sale_price: 299, discount_percent: 40, currency: 'EUR', hidden: false, last_verify_outcome: 'ok-live', last_verified: freshVerified },
      { product_id: 'm1-b', merchant_id: '100', shop_name: 'Shop A', product_name: 'Item A2', slug: 'a2', sale_price: 399, discount_percent: 35, currency: 'EUR', hidden: false, last_verify_outcome: 'ok-live', last_verified: freshVerified },
      { product_id: 'm2-a', merchant_id: '200', shop_name: 'Shop B', product_name: 'Item B1', slug: 'b1', sale_price: 199, discount_percent: 30, currency: 'EUR', hidden: false, last_verify_outcome: 'ok-live', last_verified: freshVerified },
      { product_id: 'm3-a', merchant_id: '300', shop_name: 'Shop C', product_name: 'Item C1', slug: 'c1', sale_price: 149, discount_percent: 25, currency: 'EUR', hidden: false, last_verify_outcome: 'ok-live', last_verified: freshVerified },
      { product_id: 'm4-a', merchant_id: '400', shop_name: 'Shop D', product_name: 'Item D1', slug: 'd1', sale_price: 129, discount_percent: 20, currency: 'EUR', hidden: false, last_verify_outcome: 'ok-live', last_verified: freshVerified },
    ];

    const selected = selectPublishableDeals(deals, new Set(), new Map(), 10);
    expect(selected).toHaveLength(3);
    const merchantIds = selected.map((s: { deal: { merchant_id: string } }) => s.deal.merchant_id);
    expect(new Set(merchantIds).size).toBe(3);
    expect(merchantIds).toEqual(['100', '200', '300']);

    const msg = formatAlertMessage(selected[0]);
    expect(msg).toContain('[Anzeige]');
    expect(msg).toContain('/go/a1?c=alert');
  });

  it('enforces explicit approvedIds, brand-safety blocklist, and INVITE_PENDING gating in acceptInvitations', async () => {
    await expect(
      acceptInvitations({ token: 'fake-token', approvedIds: [], dryRun: false }),
    ).rejects.toThrow('AWIN Publisher Terms §3.7.4');

    let failDetails = false;
    const postCalls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postCalls.push(url);
        return new Response(JSON.stringify({ accepted: true }), { status: 200 });
      }
      if (url.includes('programmedetails')) {
        if (failDetails) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            commissionRange: [{ min: 5, max: 8, type: 'percentage' }],
            kpi: { averageOrderValue: 85, approvalPercentage: 88 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            { id: 117497, name: 'Blimburn Seeds DE', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' },
            { id: 14366, name: 'Sportspar DE', primaryRegion: { countryCode: 'DE' }, currencyCode: 'EUR' },
            { id: 77777, name: 'Unknown Terms Inv' },
          ],
        }),
        { status: 200 },
      );
    });

    // Dry-run executes zero POST calls and rejects invitations missing region/currency
    const dryRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [117497, 14366, 77777, 999999],
      dryRun: true,
      fetchImpl,
    });
    expect(dryRes).toMatchObject([
      { id: 117497, status: 'rejected', reason: 'blocked_programme' },
      { id: 14366, status: 'dry-run' },
      { id: 77777, status: 'rejected', reason: 'economic_gate_failed' },
      { id: 999999, status: 'skipped', reason: 'not_in_invite_pending' },
    ]);
    expect(postCalls).toHaveLength(0);

    // HTTP 503 on programmedetails fails closed (never defaults to DE/EUR consider)
    failDetails = true;
    const outageRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [14366],
      dryRun: true,
      fetchImpl,
    });
    expect(outageRes).toMatchObject([
      { id: 14366, status: 'rejected', reason: 'details_unavailable', httpStatus: 503 },
    ]);
    failDetails = false;

    // Live apply executes POST strictly for approved, brand-safe INVITE_PENDING IDs with verified terms
    const liveRes = await acceptInvitations({
      token: 'fake-token',
      approvedIds: [117497, 14366, 999999],
      dryRun: false,
      fetchImpl,
    });
    expect(liveRes).toMatchObject([
      { id: 117497, status: 'rejected', reason: 'blocked_programme' },
      { id: 14366, status: 'accepted', httpStatus: 200 },
      { id: 999999, status: 'skipped', reason: 'not_in_invite_pending' },
    ]);
    expect(postCalls).toEqual([
      'https://api.awin.com/public/v1/publishers/2951525/advertisers/14366/accept-invitation',
    ]);
  });
});
