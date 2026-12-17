import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { generateConfirmToken } from '@/lib/utils/crypto';

const h = vi.hoisted(() => ({
  confirmed: [] as [string, string][],
}));

vi.mock('@/lib/db/alerts.repo', () => ({
  confirmPriceAlert: vi.fn(async (email: string, productId: string) => {
    h.confirmed.push([email, productId]);
    return true;
  }),
}));

import { GET, POST } from './route';

beforeEach(() => {
  h.confirmed.length = 0;
});

describe('/api/alerts/confirm (prefetch-safe German UWG § 7 DOI)', () => {
  it('renders a POST form on GET without mutating alert confirmation state', async () => {
    const email = 'kunde@example.de';
    const productId = 'awin:DE:adv127459:1';
    const token = generateConfirmToken(email, productId);
    const url = `https://dealradar.me/api/alerts/confirm?email=${encodeURIComponent(email)}&productId=${encodeURIComponent(productId)}&token=${token}&locale=de`;

    const res = await GET(new NextRequest(url, { method: 'GET' }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="POST">');
    expect(html).toContain('Preisalarm jetzt aktivieren');
    expect(h.confirmed).toHaveLength(0);
  });

  it('commits confirmation on POST with valid token and rejects invalid tokens with 400', async () => {
    const email = 'kunde@example.de';
    const productId = 'awin:DE:adv127459:1';
    const token = generateConfirmToken(email, productId);
    const url = `https://dealradar.me/api/alerts/confirm?email=${encodeURIComponent(email)}&productId=${encodeURIComponent(productId)}&token=${token}&locale=de`;

    const okRes = await POST(new NextRequest(url, { method: 'POST' }));
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain('Preisalarm bestätigt');
    expect(h.confirmed).toEqual([[email, productId]]);

    const badRes = await POST(
      new NextRequest(
        `https://dealradar.me/api/alerts/confirm?email=${encodeURIComponent(email)}&productId=${encodeURIComponent(productId)}&token=deadbeef&locale=de`,
        { method: 'POST' },
      ),
    );
    expect(badRes.status).toBe(400);
  });
});
