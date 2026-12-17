// Country names must follow the reader's locale — the surrounding copy is
// translated, so an English country name renders a hybrid heading
// ("Top-Angebote in Germany") on the homepage h1 in every non-English locale.
import { describe, it, expect } from 'vitest';
import {
  countryName,
  countryInfo,
  COUNTRIES,
  ACTIVE_COUNTRIES,
  SITEMAP_ACTIVE_COUNTRIES,
  isActiveCountry,
  resolveActiveCountry,
} from './countries';
// routing.ts is the shipped list (13) — lib/i18n/config.ts must re-export all 13.
import { LOCALES } from '../../i18n/routing';
import { LOCALES as CONFIG_LOCALES, DEFAULT_LOCALE } from '../i18n/config';

describe('countryName', () => {
  it('localises the country into the reader’s language', () => {
    expect(countryName('DE', 'de')).toBe('Deutschland');
    expect(countryName('DE', 'fr')).toBe('Allemagne');
    expect(countryName('DE', 'sv')).toBe('Tyskland');
    expect(countryName('DE', 'en')).toBe('Germany');
  });

  it('localises every supported country, not just the default market', () => {
    expect(countryName('SE', 'de')).toBe('Schweden');
    expect(countryName('NL', 'fr')).toBe('Pays-Bas');
    expect(countryName('GB', 'es')).toBe('Reino Unido');
  });

  it('returns a non-empty name for every country × locale pair', () => {
    for (const c of COUNTRIES) {
      for (const locale of LOCALES) {
        const name = countryName(c.code, locale);
        expect(name.length).toBeGreaterThan(0);
        // Never leak the raw ISO code to the UI.
        expect(name).not.toBe(c.code);
      }
    }
  });

  it('falls back to the English name for an unusable locale tag', () => {
    expect(countryName('DE', 'not-a-locale!!')).toBe(countryInfo('DE').name);
  });
});

describe('active market resolution', () => {
  it('exposes ACTIVE_COUNTRIES matching SITEMAP_ACTIVE_COUNTRIES', () => {
    expect(ACTIVE_COUNTRIES).toEqual(['DE']);
    expect(SITEMAP_ACTIVE_COUNTRIES).toEqual(ACTIVE_COUNTRIES);
  });

  it('recognizes active countries case-insensitively', () => {
    expect(isActiveCountry('DE')).toBe(true);
    expect(isActiveCountry('de')).toBe(true);
    expect(isActiveCountry('AT')).toBe(false);
    expect(isActiveCountry('US')).toBe(false);
    expect(isActiveCountry('')).toBe(false);
    expect(isActiveCountry(null)).toBe(false);
  });

  it('clamps inactive or unknown codes to DEFAULT_COUNTRY', () => {
    expect(resolveActiveCountry('DE')).toBe('DE');
    expect(resolveActiveCountry('de')).toBe('DE');
    expect(resolveActiveCountry('AT')).toBe('DE');
    expect(resolveActiveCountry('FR')).toBe('DE');
    expect(resolveActiveCountry('US')).toBe('DE');
    expect(resolveActiveCountry(undefined)).toBe('DE');
  });

  it('keeps @/lib/i18n/config LOCALES synchronized with all 13 locales in @/i18n/routing', () => {
    expect(CONFIG_LOCALES).toEqual(LOCALES);
    expect(CONFIG_LOCALES).toHaveLength(13);
    for (const nordic of ['da', 'fi', 'no']) {
      expect(CONFIG_LOCALES).toContain(nordic);
    }
    expect(DEFAULT_LOCALE).toBe('en');
  });
});
