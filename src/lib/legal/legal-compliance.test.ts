import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { CompactHubPromotionSummary } from '@/lib/offers/voucher-hub-cache';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/deals.repo', () => ({ getAllDealSlugs: async () => [] }));
vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { getOperatorInfo, isOperatorIdentityConfigured } from './operator';
import { isEmailDeliveryConfigured } from '@/lib/email/config';
import { staticSitemap, vouchersSitemap, sitemapIndex } from '@/lib/seo/sitemaps';
import { buildVoucherHubDirectory } from '@/lib/offers/voucher-hub-directory';

const ROOT = path.resolve(__dirname, '../../..');
const COMPLETE_OPERATOR_ENV = {
  NODE_ENV: 'production',
  IMPRINT_COMPANY_NAME: 'Beispiel Medien GmbH',
  IMPRINT_ADDRESS_LINES: 'Musterstraße 1|10115 Berlin|Deutschland',
  IMPRINT_REPRESENTATIVE: 'Erika Mustermann',
  IMPRINT_EMAIL: 'kontakt@example.de',
} as unknown as NodeJS.ProcessEnv;

function compactPromo(over: Partial<CompactHubPromotionSummary>): CompactHubPromotionSummary {
  return {
    kind: 'compact_hub_summary',
    promotionId: 'p1',
    advertiserId: '19810',
    advertiserName: 'SharkNinja DE',
    code: 'SAVE10',
    title: '10% Rabatt',
    discountType: 'percentage',
    discountValue: 10,
    minSpend: null,
    currency: 'EUR',
    attributable: false,
    startsAt: null,
    endsAt: '2099-01-01T00:00:00Z',
    status: 'active',
    source: 'awin_api',
    ...over,
  } as CompactHubPromotionSummary;
}

describe('operator identity, email readiness, and the surfaces that depend on them', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('fails closed on missing, placeholder, or malformed operator identity and accepts a complete one', () => {
    expect(getOperatorInfo({ NODE_ENV: 'production' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(getOperatorInfo({ ...COMPLETE_OPERATOR_ENV, IMPRINT_COMPANY_NAME: 'DealRadar Europe Ltd.' })).toBeNull();
    expect(getOperatorInfo({ ...COMPLETE_OPERATOR_ENV, IMPRINT_VAT_ID: 'BE 0123.456.789' })).toBeNull();
    expect(getOperatorInfo({ ...COMPLETE_OPERATOR_ENV, IMPRINT_EMAIL: 'not-an-email' })).toBeNull();
    expect(getOperatorInfo({ ...COMPLETE_OPERATOR_ENV, IMPRINT_ADDRESS_LINES: ' | ' })).toBeNull();
    expect(getOperatorInfo(COMPLETE_OPERATOR_ENV)).toMatchObject({
      name: 'Beispiel Medien GmbH',
      address: ['Musterstraße 1', '10115 Berlin', 'Deutschland'],
      email: 'kontakt@example.de',
    });
    expect(isOperatorIdentityConfigured(COMPLETE_OPERATOR_ENV)).toBe(true);
  });

  it('requires a real email sender in production while keeping the logged dev sender outside production', () => {
    expect(isEmailDeliveryConfigured({ NODE_ENV: 'production' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(isEmailDeliveryConfigured({ NODE_ENV: 'production', RESEND_API_KEY: '  ' } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(isEmailDeliveryConfigured({ NODE_ENV: 'production', RESEND_API_KEY: 're_x' } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(isEmailDeliveryConfigured({ NODE_ENV: 'development' } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it('lists /imprint in the static sitemap only while it is indexable', () => {
    expect(staticSitemap(undefined, { imprintIndexable: false })).not.toContain('/imprint');
    expect(staticSitemap(undefined, { imprintIndexable: true })).toContain('<loc>https://dealradar.me/en/imprint</loc>');
  });

  it('publishes every indexable merchant voucher hub in vouchers.xml from the same directory the hub index renders', async () => {
    const nowMs = Date.parse('2026-12-18T12:00:00Z');
    const hubs = buildVoucherHubDirectory(
      [
        compactPromo({ promotionId: 'a', advertiserId: '19810', advertiserName: 'SharkNinja DE' }),
        compactPromo({ promotionId: 'b', advertiserId: '127459', advertiserName: 'Renogy DE' }),
        compactPromo({ promotionId: 'c', advertiserId: '555', advertiserName: 'Expired Shop', endsAt: '2026-01-01T00:00:00Z' }),
        compactPromo({ promotionId: 'd', advertiserId: '777', advertiserName: 'Revoked Only', status: 'revoked' }),
      ],
      nowMs,
    );
    expect(hubs.map((h) => h.slug).sort()).toEqual(['renogy-de', 'revoked-only', 'sharkninja-de']);
    const xml = vouchersSitemap(hubs.map((h) => h.slug));
    expect(xml).toContain('<loc>https://dealradar.me/de/gutscheine/sharkninja-de</loc>');
    expect(xml).toContain('<loc>https://dealradar.me/de/gutscheine/renogy-de</loc>');
    expect(xml).not.toContain('expired-shop');
    expect(await sitemapIndex()).toContain('<loc>https://dealradar.me/sitemaps/vouchers.xml</loc>');
  });

  it('serves 503 from the readiness probe until operator identity and email delivery are configured', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('RESEND_API_KEY', '');
    vi.stubEnv('IMPRINT_COMPANY_NAME', '');
    const { GET } = await import('@/app/api/health/readiness/route');
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, checks: { operatorIdentity: false, emailDelivery: false } });
  });

  it('keeps every locale legally complete and translated (no English fallbacks in compliance copy)', () => {
    const dir = path.join(ROOT, 'src/messages');
    const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'));
    const required: Array<[string, string]> = [
      ['footer', 'affiliateDisclosure'],
      ['footer', 'imprint'],
      ['footer', 'privacy'],
      ['footer', 'vouchers'],
      ['deal', 'priceNote'],
      ['deal', 'voucherEffectivePrice'],
      ['deal', 'voucherCopyAndGo'],
      ['deal', 'voucherCopied'],
      ['imprint', 'title'],
      ['imprint', 'infoLine'],
      ['imprint', 'contactLabel'],
      ['imprint', 'pendingNotice'],
      ['imprint', 'disputeTitle'],
      ['imprint', 'disputeBody'],
      ['privacy', 'title'],
      ['privacy', 'intro'],
      ...(['s1', 's2', 's3', 's4', 's5', 's6', 's7'] as const).flatMap(
        (s) => [['privacy', `${s}Title`], ['privacy', `${s}Body`]] as Array<[string, string]>,
      ),
    ];
    const mustDifferFromEnglish: Array<[string, string]> = [
      ['footer', 'affiliateDisclosure'],
      ['deal', 'priceNote'],
      ['imprint', 'pendingNotice'],
      ['imprint', 'disputeBody'],
      ['privacy', 'intro'],
      ['privacy', 's1Body'],
    ];
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const locale = file.replace('.json', '');
      const msg = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      for (const [ns, key] of required) {
        const value = msg[ns]?.[key];
        expect(typeof value === 'string' && value.trim().length > 0, `${locale}.${ns}.${key} missing`).toBe(true);
      }
      if (locale === 'en') continue;
      for (const [ns, key] of mustDifferFromEnglish) {
        expect(msg[ns][key], `${locale}.${ns}.${key} is untranslated English`).not.toBe(en[ns][key]);
      }
    }
  });

  it('wires every legal surface to the single operator identity module and every email form to delivery readiness', () => {
    const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rel of ['src/app/[locale]/imprint/page.tsx', 'src/app/[locale]/privacy/page.tsx', 'src/app/[locale]/layout.tsx']) {
      const code = read(rel);
      expect(code, rel).toContain("from '@/lib/legal/operator'");
      expect(code, rel).not.toContain('process.env.IMPRINT_');
    }
    expect(read('src/app/[locale]/privacy/page.tsx')).toContain("export const dynamic = 'force-dynamic'");
    expect(read('src/app/api/alerts/route.ts')).toContain('isEmailDeliveryConfigured()');
    expect(read('src/app/api/travel-notify/route.ts')).toContain('isEmailDeliveryConfigured()');
    expect(read('src/components/layout/Header.tsx')).toContain('href="/gutscheine"');
  });
});
