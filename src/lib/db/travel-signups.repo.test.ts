import { describe, it, expect, vi, beforeEach } from 'vitest';

// Shared capture across the hoisted mocks.
const h = vi.hoisted(() => ({
  configured: true,
  rows: [] as any[],
  updates: [] as { id: unknown; vals: any }[],
  deletes: [] as { col: string; val: unknown }[],
  ranges: [] as [number, number][],
  emails: [] as any[],
  sendOk: true,
  updateError: null as { message: string } | null,
  updateEmpty: false,
  deleteError: null as { message: string } | null,
  claimedIds: new Set<string>(),
}));

vi.mock('../cache/redis', () => ({
  rateLimitAlerts: async () => ({ success: true }),
}));

vi.mock('server-only', () => ({}));

vi.mock('next-intl/server', () => ({
  // Deterministic, locale-tagged strings — enough to prove each recipient is
  // rendered in THEIR locale without pinning the test to real copy.
  getTranslations: async ({ locale, namespace }: { locale: string; namespace: string }) =>
    (key: string) => `${locale}/${namespace}.${key}`,
}));

vi.mock('../email/send', () => ({
  sendEmail: vi.fn(async (msg: any) => {
    h.emails.push(msg);
    return h.sendOk;
  }),
}));

vi.mock('./supabase', () => ({
  supabaseConfigured: () => h.configured,
  supabase: () => {
    const b: any = {
      _op: 'select',
      _vals: undefined,
      _range: null as [number, number] | null,
      _updatedId: null as unknown,
      _claimCutoffIso: null as string | null,
      select() { if (b._op !== 'update' && b._op !== 'insert') b._op = 'select'; return b; },
      update(vals: any) { b._op = 'update'; b._vals = vals; return b; },
      delete() { b._op = 'delete'; return b; },
      insert() { b._op = 'insert'; return b; },
      in() { return b; },
      or(expr: string) {
        const m = String(expr || '').match(/delivery_claimed_at\.lt\.(.+)$/);
        if (m && b._op === 'select') b._claimCutoffIso = m[1];
        return b;
      },
      order() { return b; },
      limit() { return b; },
      range(from: number, to: number) { b._range = [from, to]; h.ranges.push([from, to]); return b; },
      eq(col: string, val: unknown) {
        if (b._op === 'update' && col === 'id') {
          b._updatedId = val;
          h.updates.push({ id: val, vals: b._vals });
        }
        if (b._op === 'delete') h.deletes.push({ col, val });
        return b;
      },
      then(resolve: (r: any) => void) {
        if (b._op === 'select') {
          const eligible = b._claimCutoffIso
            ? h.rows.filter(
                (r) =>
                  r.delivery_claimed_at == null ||
                  Date.parse(String(r.delivery_claimed_at)) < Date.parse(String(b._claimCutoffIso)),
              )
            : h.rows;
          const slice = b._range ? eligible.slice(b._range[0], b._range[1] + 1) : eligible;
          resolve({ data: slice, error: null });
          return;
        }
        if (b._op === 'update') {
          const isClaim =
            b._vals &&
            Object.prototype.hasOwnProperty.call(b._vals, 'delivery_claimed_at') &&
            b._vals.delivery_claimed_at !== null &&
            !b._vals.notified;
          if (isClaim) {
            const idStr = String(b._updatedId);
            if (h.claimedIds.has(idStr)) {
              resolve({ data: [], error: null });
              return;
            }
            h.claimedIds.add(idStr);
            resolve({ data: [{ id: b._updatedId }], error: null });
            return;
          }
          if (h.updateError) {
            resolve({ data: null, error: h.updateError });
            return;
          }
          resolve({ data: h.updateEmpty ? [] : [{ id: b._updatedId }], error: null });
          return;
        }
        if (b._op === 'delete' && h.deleteError) {
          resolve({ error: h.deleteError });
          return;
        }
        resolve({ error: null });
      },
    };
    return { from: () => b };
  },
}));

import {
  notifyTravelLaunch,
  unsubscribeTravelSignup,
  unsubscribeTravelSignupWithOutcome,
  travelUnsubscribeUrl,
  TRAVEL_LAUNCH_SCOPE,
} from './travel-signups.repo';
import { POST as postTravelUnsubscribe } from '@/app/api/travel-notify/unsubscribe/route';
import { POST as postTravelNotify } from '@/app/api/travel-notify/route';
import { NextRequest } from 'next/server';
import { generateUnsubscribeToken } from '../utils/crypto';

function row(id: string, email: string, locale: string, sourceSlug: string | null = 'cruises') {
  return { id, email, locale, source_slug: sourceSlug };
}

beforeEach(() => {
  h.configured = true;
  h.rows = [];
  h.updates = [];
  h.deletes = [];
  h.ranges = [];
  h.emails = [];
  h.sendOk = true;
  h.updateError = null;
  h.updateEmpty = false;
  h.deleteError = null;
  h.claimedIds.clear();
});

describe('notifyTravelLaunch — dry run', () => {
  it('sends nothing and flips nothing', async () => {
    h.rows = [row('1', 'a@example.com', 'de'), row('2', 'b@example.com', 'fr')];

    const res = await notifyTravelLaunch({ dryRun: true });

    expect(res.dryRun).toBe(true);
    expect(res.recipients).toBe(2);
    expect(res.sent).toBe(0);
    expect(h.emails).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('returns one rendered sample per locale, not per recipient', async () => {
    h.rows = [
      row('1', 'a@example.com', 'de'),
      row('2', 'b@example.com', 'de'),
      row('3', 'c@example.com', 'sv'),
    ];

    const res = await notifyTravelLaunch({ dryRun: true });

    expect(res.byLocale).toEqual({ de: 2, sv: 1 });
    expect(res.samples.map((s) => s.locale)).toEqual(['de', 'sv']);
    // Each sample is rendered in its own locale — the defect CLAUDE.md §2 warns
    // about would show every sample rendered in one language.
    expect(res.samples[0].subject).toBe('de/travelLaunchEmail.subject');
    expect(res.samples[1].subject).toBe('sv/travelLaunchEmail.subject');
  });
});

describe('notifyTravelLaunch — real send', () => {
  it('sends, then flips notified with a timestamp', async () => {
    h.rows = [row('1', 'a@example.com', 'de')];

    const res = await notifyTravelLaunch({ dryRun: false });

    expect(res.sent).toBe(1);
    expect(res.failed).toBe(0);
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].to).toBe('a@example.com');
    expect(h.emails[0].idempotencyKey).toBe('travel-launch:1');
    expect(h.updates).toHaveLength(2);
    expect(typeof h.updates[0].vals.delivery_claimed_at).toBe('string');
    expect(h.updates[1].id).toBe('1');
    expect(h.updates[1].vals.notified).toBe(true);
    expect(h.updates[1].vals.delivery_claimed_at).toBeNull();
    expect(typeof h.updates[1].vals.notified_at).toBe('string');
  });

  it('carries the RFC 8058 one-click unsubscribe headers', async () => {
    h.rows = [row('1', 'a@example.com', 'de')];

    await notifyTravelLaunch({ dryRun: false });

    const headers = h.emails[0].headers;
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(headers['List-Unsubscribe']).toMatch(/^<https?:\/\/.+\/api\/travel-notify\/unsubscribe\?.+>$/);
  });

  it('leaves the row pending when the send fails, so nobody is silently dropped', async () => {
    h.rows = [row('1', 'a@example.com', 'de')];
    h.sendOk = false;

    const res = await notifyTravelLaunch({ dryRun: false });

    expect(res.sent).toBe(0);
    expect(res.failed).toBe(1);
    expect(h.updates.some((u) => u.vals.notified === true)).toBe(false);
    expect(h.updates[h.updates.length - 1].vals.delivery_claimed_at).toBeNull();
  });

  it('falls back to a valid slug when the stored source_slug is not a real one', async () => {
    h.rows = [row('1', 'a@example.com', 'de', 'not-a-real-slug')];

    await notifyTravelLaunch({ dryRun: false });

    expect(h.emails[0].html).toContain('/de/traveldeal/cruises');
    expect(h.emails[0].html).not.toContain('not-a-real-slug');
  });

  it('pages pending signups in 900-row chunks past PostgREST max-rows and counts post-send DB update failures', async () => {
    h.rows = Array.from({ length: 1205 }, (_, i) => row(String(i + 1), `u${i + 1}@example.com`, 'de'));
    const dryRes = await notifyTravelLaunch({ dryRun: true, limit: 1205 });
    expect(dryRes.recipients).toBe(1205);
    expect(h.ranges).toEqual([
      [0, 899],
      [900, 1204],
    ]);

    h.rows = [row('1', 'a@example.com', 'de')];
    h.updateEmpty = true;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const zeroAffected = await notifyTravelLaunch({ dryRun: false });
      expect(zeroAffected.sent).toBe(0);
      expect(zeroAffected.failed).toBe(1);
    } finally {
      errSpy.mockRestore();
    }

    // Two concurrent dispatchers against one pending recipient: atomic lease prevents double-send
    h.updateEmpty = false;
    h.claimedIds.clear();
    h.emails = [];
    h.rows = [row('99', 'once@example.com', 'de')];
    const [firstBatch, secondBatch] = await Promise.all([
      notifyTravelLaunch({ dryRun: false }),
      notifyTravelLaunch({ dryRun: false }),
    ]);
    expect(firstBatch.sent + secondBatch.sent).toBe(1);
    expect(firstBatch.failed + secondBatch.failed).toBe(0);
    expect(h.emails).toHaveLength(1);

    // An older quarantined row never starves a subsequent eligible subscriber when limit = 1
    h.claimedIds.clear();
    h.emails = [];
    const futureQuarantine = new Date(Date.now() + 20 * 86_400_000).toISOString();
    h.rows = [
      { ...row('quar-1', 'quarantined@example.com', 'de'), delivery_claimed_at: futureQuarantine },
      row('elig-2', 'eligible@example.com', 'de'),
    ];
    const unstarved = await notifyTravelLaunch({ dryRun: false, limit: 1 });
    expect(unstarved.sent).toBe(1);
    expect(h.emails).toHaveLength(1);
    expect(h.emails[0].to).toBe('eligible@example.com');
  });

  it('returns 503 service_unavailable in production when Supabase storage is unconfigured instead of reporting false signup success', async () => {
    h.configured = false;
    vi.stubEnv('NODE_ENV', 'production');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const signupReq = new NextRequest('https://dealradar.me/api/travel-notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'visitor@example.de', locale: 'de', sourceSlug: 'cruises' }),
      });
      const res = await postTravelNotify(signupReq);
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'service_unavailable' });
    } finally {
      vi.unstubAllEnvs();
      errSpy.mockRestore();
    }
  });
});

describe('unsubscribeTravelSignup', () => {
  it('rejects a bad token and touches nothing', async () => {
    expect(await unsubscribeTravelSignup('a@example.com', 'deadbeef')).toBe(false);
    expect(h.deletes).toHaveLength(0);
  });

  it('accepts a valid token and deletes the row', async () => {
    const token = generateUnsubscribeToken('a@example.com', TRAVEL_LAUNCH_SCOPE);

    expect(await unsubscribeTravelSignup('a@example.com', token)).toBe(true);
    expect(h.deletes).toEqual([{ col: 'email', val: 'a@example.com' }]);
  });

  it('will not accept a token minted for the price-alert list', async () => {
    // Scope isolation: the same email signed up to both lists must not have one
    // unsubscribe link silently clear the other.
    const alertToken = generateUnsubscribeToken('a@example.com', 'some-product-id');

    expect(await unsubscribeTravelSignup('a@example.com', alertToken)).toBe(false);
    expect(h.deletes).toHaveLength(0);
  });

  it('fails closed with db_error and HTTP 500 when Supabase deletion fails instead of falsely confirming removal', async () => {
    const token = generateUnsubscribeToken('a@example.com', TRAVEL_LAUNCH_SCOPE);
    h.deleteError = { message: 'connection refused' };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await unsubscribeTravelSignupWithOutcome('a@example.com', token)).toBe('db_error');
      expect(await unsubscribeTravelSignup('a@example.com', token)).toBe(false);

      const req = new NextRequest(
        `https://dealradar.me/api/travel-notify/unsubscribe?email=a%40example.com&token=${encodeURIComponent(token)}`,
        { method: 'POST', body: 'List-Unsubscribe=One-Click' },
      );
      const res = await postTravelUnsubscribe(req);
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.text()).toBe('temporary error');

      // Browser form submission renders localized temporary-error copy + POST retry button rather than blaming the visitor's token
      const browserReq = new NextRequest(
        `https://dealradar.me/api/travel-notify/unsubscribe?email=a%40example.com&token=${encodeURIComponent(token)}&locale=de`,
        { method: 'POST' },
      );
      const browserRes = await postTravelUnsubscribe(browserReq);
      expect(browserRes.status).toBe(500);
      expect(browserRes.headers.get('cache-control')).toBe('private, no-store');
      const html = await browserRes.text();
      expect(html).toContain('de/error.title');
      expect(html).toContain('de/error.retry');
      expect(html).not.toContain('de/unsubscribe.errorTitle');
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('travelUnsubscribeUrl', () => {
  it('round-trips with the verifier', async () => {
    const url = new URL(travelUnsubscribeUrl('Mixed.Case@Example.com', 'de'));
    const email = url.searchParams.get('email')!;
    const token = url.searchParams.get('token')!;

    expect(url.pathname).toBe('/api/travel-notify/unsubscribe');
    expect(url.searchParams.get('locale')).toBe('de');
    expect(await unsubscribeTravelSignup(email, token)).toBe(true);
  });
});
