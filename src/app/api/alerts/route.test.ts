import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

const h = vi.hoisted(() => ({
  countValue: 0,
  shouldThrowLimit: false,
  missingDeal: false,
  created: [] as any[],
}));

vi.mock('@/lib/db/deals.repo', () => ({
  dealsByIds: vi.fn(async (ids: string[]) =>
    h.missingDeal
      ? []
      : [
          {
            productId: ids[0],
            productName: 'Canonical Deal Item',
            salePrice: 100,
            originalPrice: 120,
            currency: 'EUR',
          },
        ],
  ),
}));

vi.mock('@/lib/email/send', () => ({
  sendEmail: vi.fn(async () => true),
}));

vi.mock('@/lib/db/supabase', () => {
  const queryBuilder = {
    select: () => queryBuilder,
    eq: () => queryBuilder,
    in: () => queryBuilder,
    upsert: (row: any) => {
      if (h.shouldThrowLimit) {
        return Promise.resolve({ error: { message: 'Limit of 50 active alerts exceeded', code: 'P0001' } });
      }
      h.created.push(row);
      return Promise.resolve({ error: null });
    },
    then: (resolve: any) => {
      resolve({ count: h.countValue, data: [], error: null });
    }
  };

  return {
    supabaseConfigured: () => true,
    supabase: () => ({
      from: () => queryBuilder,
    }),
  };
});

vi.mock('@/lib/cache/redis', () => ({
  rateLimitAlerts: async () => ({ success: true }),
}));

import { NextRequest } from 'next/server';
import { POST } from './route';

beforeEach(() => {
  h.countValue = 0;
  h.shouldThrowLimit = false;
  h.missingDeal = false;
  h.created.length = 0;
});

function createReq(body: any) {
  return new NextRequest('https://dealradar.me/api/alerts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/alerts', () => {
  it('creates an alert successfully when under limits', async () => {
    const res = await POST(createReq({
      email: 'test@example.com',
      productId: 'kelkoo:123',
      productName: 'Cool Item',
      price: 100,
      currency: 'EUR',
      locale: 'en',
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.created).toHaveLength(1);
  });

  it('rejects with 429 when check count is over limit', async () => {
    h.countValue = 50;
    const res = await POST(createReq({
      email: 'test@example.com',
      productId: 'kelkoo:123',
      productName: 'Cool Item',
      price: 100,
      currency: 'EUR',
      locale: 'en',
    }));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'too_many_alerts' });
    expect(h.created).toHaveLength(0);
  });

  it('rejects with 429 when db throws limit exception due to concurrent race', async () => {
    h.countValue = 10; // count check passes
    h.shouldThrowLimit = true; // but concurrent insert triggers the exception
    const res = await POST(createReq({
      email: 'test@example.com',
      productId: 'kelkoo:123',
      productName: 'Cool Item',
      price: 100,
      currency: 'EUR',
      locale: 'en',
    }));

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'too_many_alerts' });
    expect(h.created).toHaveLength(0);
  });

  it('rejects unknown productIds with 400 invalid_product and ignores attacker-supplied productName', async () => {
    h.missingDeal = true;
    const badRes = await POST(createReq({
      email: 'test@example.com',
      productId: 'fake:999',
      productName: 'Attacker Phishing Text',
      price: 100,
      currency: 'USD',
      locale: 'de',
    }));
    expect(badRes.status).toBe(400);
    expect(await badRes.json()).toEqual({ error: 'invalid_product' });
    expect(h.created).toHaveLength(0);
  });

  it('accepts printable merchant productIds containing slashes while rejecting C1 control characters', async () => {
    const okRes = await POST(createReq({
      email: 'test@example.com',
      productId: 'awin:DE:adv19810:X/1',
      productName: 'Shark Handstaubsauger',
      price: 100,
      currency: 'EUR',
      locale: 'de',
    }));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
    expect(h.created).toHaveLength(1);

    const c1Res = await POST(createReq({
      email: 'test@example.com',
      productId: 'awin:DE:adv19810:X\u00811',
      productName: 'Bad Control Char',
      price: 100,
      currency: 'EUR',
      locale: 'de',
    }));
    expect(c1Res.status).toBe(400);
    expect(await c1Res.json()).toEqual({ error: 'invalid_product' });
  });

  it.each([
    'junk","awin:DE:adv127459:1',
    'awin:123,awin:456',
    'awin:(123)',
    'no-colon',
  ])('rejects PostgREST .in() list-injection productId %j before touching DB', async (injectedPid) => {
    const res = await POST(createReq({
      email: 'victim@example.com',
      productId: injectedPid,
      productName: 'Test',
      price: 100,
      currency: 'EUR',
      locale: 'de',
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_product' });
    expect(h.created).toHaveLength(0);
  });
});
