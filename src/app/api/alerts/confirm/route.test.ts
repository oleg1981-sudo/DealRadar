import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { generateConfirmToken } from '@/lib/utils/crypto';

const h = vi.hoisted(() => ({
  confirmCalls: [] as { email: string; productId: string }[],
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/alerts.repo', () => ({
  confirmPriceAlert: vi.fn(async (email: string, productId: string) => {
    h.confirmCalls.push({ email, productId });
    return true;
  }),
}));

import { GET, POST } from './route';

beforeEach(() => {
  h.confirmCalls.length = 0;
});

describe('GET & POST /api/alerts/confirm', () => {
  it('renders localized confirmation form on GET without mutating DB (prefetch-safe)', async () => {
    const email = 'user@example.com';
    const productId = 'awin:DE:adv127459:1';
    const token = generateConfirmToken(email, productId);

    const locales = ['de', 'en', 'fr', 'pl', 'da', 'fi', 'no'] as const;
    const bodies = new Set<string>();

    for (const locale of locales) {
      const url = `https://dealradar.me/api/alerts/confirm?email=${encodeURIComponent(email)}&productId=${encodeURIComponent(productId)}&token=${token}&locale=${locale}`;
      const res = await GET(new NextRequest(url));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      const html = await res.text();
      expect(html).toContain(`<html lang="${locale}">`);
      expect(html.toLowerCase()).toContain('method="post"');
      bodies.add(html);
    }

    expect(bodies.size).toBe(locales.length);
    expect(h.confirmCalls).toHaveLength(0);
  });

  it('confirms the alert on POST and localizes success copy across all tested locales', async () => {
    const email = 'user@example.com';
    const productId = 'awin:DE:adv127459:1';
    const token = generateConfirmToken(email, productId);

    const locales = ['de', 'en', 'fr', 'pl', 'da', 'fi', 'no'] as const;
    const bodies = new Set<string>();

    for (const locale of locales) {
      const url = `https://dealradar.me/api/alerts/confirm?email=${encodeURIComponent(email)}&productId=${encodeURIComponent(productId)}&token=${token}&locale=${locale}`;
      const res = await POST(new NextRequest(url, { method: 'POST' }));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<html lang="${locale}">`);
      expect(html).not.toContain('method="post"');
      bodies.add(html);
    }

    expect(bodies.size).toBe(locales.length);
    expect(h.confirmCalls).toHaveLength(locales.length);
    expect(h.confirmCalls[0]).toEqual({ email, productId });
  });

  it('rejects invalid HMAC tokens with localized 400 HTML and zero DB mutation', async () => {
    const url = 'https://dealradar.me/api/alerts/confirm?email=user@example.com&productId=p1&token=badtoken&locale=fr';
    const getRes = await GET(new NextRequest(url));
    expect(getRes.status).toBe(400);
    expect(await getRes.text()).toContain('<html lang="fr">');

    const postRes = await POST(new NextRequest(url, { method: 'POST' }));
    expect(postRes.status).toBe(400);
    expect(h.confirmCalls).toHaveLength(0);
  });
});
