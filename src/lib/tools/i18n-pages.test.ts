import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createTranslator } from 'next-intl';
import { LOCALES } from '@/i18n/routing';

vi.mock('server-only', () => ({}));

import { CURATED_SETUPS } from '@/lib/tools/setups';
import { CHAIR_SPECS } from '@/lib/tools/chair-specs';

const ROOT = process.cwd();

function loadMessages(locale: string) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, `src/messages/${locale}.json`), 'utf8'));
}

describe('13-locale pages, metadata & message parity', () => {
  it('ensures all 13 message files have DOI alert.success and distinct localized namespaces', () => {
    expect(LOCALES).toHaveLength(13);
    const en = loadMessages('en');
    const de = loadMessages('de');

    const requiredNamespaces = [
      'site',
      'alertEmail',
      'alertConfirm',
      'developersPage',
      'vouchersHub',
      'solarIndex',
      'chairFit',
      'setupsHub',
    ] as const;

    for (const loc of LOCALES) {
      const msg = loadMessages(loc);
      expect(typeof msg.alert?.success).toBe('string');
      expect(msg.alert.success.trim().length).toBeGreaterThan(15);
      // Guard against stale pre-DOI English fallback copy in non-EN locales.
      if (loc !== 'en') {
        expect(msg.alert.success).not.toBe("Done! We'll email you when the price drops.");
        expect(msg.alert.success).not.toBe(en.alert.success);
      }

      for (const ns of requiredNamespaces) {
        expect(msg[ns], `${loc}.${ns} missing`).toBeDefined();
      }

      if (loc !== 'en' && loc !== 'de') {
        expect(msg.site.title, `${loc}.site.title should not equal en`).not.toBe(en.site.title);
        expect(msg.developersPage.title, `${loc}.developersPage.title should not equal en`).not.toBe(en.developersPage.title);
        expect(msg.vouchersHub.title, `${loc}.vouchersHub.title should not equal de`).not.toBe(de.vouchersHub.title);
        expect(msg.solarIndex.title, `${loc}.solarIndex.title should not equal de`).not.toBe(de.solarIndex.title);
        expect(msg.chairFit.title, `${loc}.chairFit.title should not equal de`).not.toBe(de.chairFit.title);
        expect(msg.setupsHub.title, `${loc}.setupsHub.title should not equal de`).not.toBe(de.setupsHub.title);
      }
    }
  });

  it('wires getTranslations/useTranslations across layout, tool/hub pages, and ChairFitCalculator without static metadata', () => {
    const layoutCode = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/layout.tsx'), 'utf8');
    expect(layoutCode).not.toMatch(/export\s+const\s+metadata\b/);
    expect(layoutCode).toContain('generateMetadata');
    expect(layoutCode).toContain("getTranslations({ locale, namespace: 'site' })");
    // Organization contact details come only from the shared fail-closed operator identity module.
    expect(layoutCode).toContain('getOperatorInfo()');
    expect(layoutCode).not.toContain('process.env.IMPRINT_');
    const operatorCode = fs.readFileSync(path.join(ROOT, 'src/lib/legal/operator.ts'), 'utf8');
    expect(operatorCode).toContain('IMPRINT_ADDRESS_LINES');

    const serverPages = [
      { rel: 'src/app/[locale]/developers/page.tsx', ns: 'developersPage' },
      { rel: 'src/app/[locale]/gutscheine/page.tsx', ns: 'vouchersHub' },
      { rel: 'src/app/[locale]/gutscheine/[merchant]/page.tsx', ns: 'vouchersHub' },
      { rel: 'src/app/[locale]/solar-speicher-preisindex/page.tsx', ns: 'solarIndex' },
      { rel: 'src/app/[locale]/stuhl-passt-unter-schreibtisch/page.tsx', ns: 'chairFit' },
      { rel: 'src/app/[locale]/setups/page.tsx', ns: 'setupsHub' },
      { rel: 'src/app/[locale]/setups/[slug]/page.tsx', ns: 'setupsHub' },
    ];
    for (const { rel, ns } of serverPages) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(code, `${rel} must call getTranslations`).toContain('getTranslations');
      expect(code, `${rel} must scope namespace ${ns}`).toContain(`namespace: '${ns}'`);
      expect(code, `${rel} must export generateMetadata`).toContain('generateMetadata');
    }

    const calcCode = fs.readFileSync(path.join(ROOT, 'src/components/tools/ChairFitCalculator.tsx'), 'utf8');
    expect(calcCode).toContain("useTranslations('chairFit')");

    const hubCacheCode = fs.readFileSync(path.join(ROOT, 'src/lib/offers/voucher-hub-cache.ts'), 'utf8');
    const hubDirCode = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/gutscheine/page.tsx'), 'utf8');
    const hubMerchCode = fs.readFileSync(path.join(ROOT, 'src/app/[locale]/gutscheine/[merchant]/page.tsx'), 'utf8');
    expect(hubCacheCode).toContain('unstable_cache');
    expect(hubCacheCode).toContain('if (!res.ok)');
    expect(hubCacheCode).toContain('MAX_VOUCHER_HUB_SNAPSHOT_AGE_MS');
    expect(hubDirCode).toContain('loadFreshHubPromotions');
    expect(hubMerchCode).toContain('loadFreshHubPromotions');
  });

  it('resolves distinct localized metadata and dynamic setup/chair keys across all 13 locales via createTranslator', () => {
    const siteTitles = new Set<string>();
    const devTitles = new Set<string>();
    const devDescs = new Set<string>();
    const voucherTitles = new Set<string>();
    const solarTitles = new Set<string>();
    const chairTitles = new Set<string>();
    const setupsTitles = new Set<string>();

    for (const locale of LOCALES) {
      const messages = loadMessages(locale);

      const tSite = createTranslator({ locale, messages, namespace: 'site' });
      const tDev = createTranslator({ locale, messages, namespace: 'developersPage' });
      const tVouch = createTranslator({ locale, messages, namespace: 'vouchersHub' });
      const tSolar = createTranslator({ locale, messages, namespace: 'solarIndex' });
      const tChair = createTranslator({ locale, messages, namespace: 'chairFit' });
      const tSetups = createTranslator({ locale, messages, namespace: 'setupsHub' });

      expect(tSite('title')).toBeTruthy();
      expect(tSite('description')).toBeTruthy();
      siteTitles.add(tSite('title'));

      expect(tDev('metaTitle')).toBeTruthy();
      expect(tDev('metaDescription')).toBeTruthy();
      devTitles.add(tDev('metaTitle'));
      devDescs.add(tDev('metaDescription'));

      expect(tVouch('metaTitle')).toBeTruthy();
      expect(tVouch('merchantMetaTitle', { merchant: 'Renogy DE' })).toContain('Renogy DE');
      voucherTitles.add(tVouch('metaTitle'));

      expect(tSolar('metaTitle')).toBeTruthy();
      expect(tSolar('metaDescription')).toBeTruthy();
      solarTitles.add(tSolar('metaTitle'));

      expect(tChair('metaTitle')).toBeTruthy();
      chairTitles.add(tChair('metaTitle'));
      for (const spec of CHAIR_SPECS) {
        expect(tChair(`notes.${spec.id}`), `${locale} chair note ${spec.id}`).toBeTruthy();
      }

      expect(tSetups('metaTitle')).toBeTruthy();
      setupsTitles.add(tSetups('metaTitle'));
      for (const setup of CURATED_SETUPS) {
        expect(tSetups(`items.${setup.slug}.title`), `${locale} setup ${setup.slug}`).toBeTruthy();
        expect(tSetups(`items.${setup.slug}.summary`)).toBeTruthy();
        for (let i = 0; i < setup.slots.length; i++) {
          expect(tSetups(`items.${setup.slug}.slot${i}`)).toBeTruthy();
        }
      }
    }

    expect(siteTitles.size).toBe(LOCALES.length);
    expect(devTitles.size).toBeGreaterThanOrEqual(LOCALES.length - 1);
    expect(devDescs.size).toBe(LOCALES.length);
    expect(voucherTitles.size).toBe(LOCALES.length);
    expect(solarTitles.size).toBe(LOCALES.length);
    expect(chairTitles.size).toBe(LOCALES.length);
    expect(setupsTitles.size).toBe(LOCALES.length);
  });
});
