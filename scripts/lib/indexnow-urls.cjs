// Pure IndexNow URL selection & canonical locale mapping (shared with unit tests).
// Follows IndexNow official protocol + commit baf8c50:
//   - Submit ONLY canonical URLs (contentLocale(country), never hardcoded /en/)
//   - Never submit non-indexable (`noindex`) visible pages
//   - Submit delisted-once pages (hidden && first_published_at != null) so engines drop them
'use strict';

// Must stay in sync with COUNTRIES and ACTIVE_COUNTRIES in src/lib/geo/countries.ts
// (enforced by src/lib/ingest/indexnow-urls.test.ts).
const LOCALE_BY_COUNTRY = {
  DE: 'de', AT: 'de', CH: 'de',
  FR: 'fr', ES: 'es', IT: 'it', PL: 'pl',
  NL: 'nl', BE: 'nl', PT: 'pt', SE: 'sv',
  RO: 'ro', GB: 'en', DK: 'da', FI: 'fi', NO: 'no',
};

const ACTIVE_MARKETS = new Set(['DE']);
const MIN_DESCRIPTION_CHARS = 50;

function contentLocaleForCountry(country) {
  const code = String(country || '').trim().toUpperCase();
  return LOCALE_BY_COUNTRY[code] || 'de';
}

function hasIndexableContentRow(row) {
  if (typeof row.is_indexable === 'boolean') return row.is_indexable;
  if (row.description_html && String(row.description_html).trim().length > 0) return true;
  if (typeof row.description === 'string') return row.description.trim().length >= MIN_DESCRIPTION_CHARS;
  // When neither flag nor description columns were present in fallback query, keep row.
  return !('description' in row) && !('description_html' in row);
}

function buildIndexNowUrls({ rows, site, hasFirstPublished = true }) {
  const base = String(site || 'https://dealradar.me').replace(/\/+$/, '');
  const urls = [];
  let excludedNeverPublished = 0;
  let excludedNoindexVisible = 0;
  let excludedInactiveMarket = 0;
  let activeMarketChanges = 0;

  for (const r of rows) {
    if (r.country && !ACTIVE_MARKETS.has(String(r.country).trim().toUpperCase())) {
      excludedInactiveMarket++;
      continue;
    }
    activeMarketChanges++;

    if (r.hidden) {
      if (hasFirstPublished && r.first_published_at != null) {
        urls.push(`${base}/${contentLocaleForCountry(r.country)}/deal/${r.slug}`);
      } else {
        excludedNeverPublished++;
      }
      continue;
    }

    if (!hasIndexableContentRow(r)) {
      excludedNoindexVisible++;
      continue;
    }
    urls.push(`${base}/${contentLocaleForCountry(r.country)}/deal/${r.slug}`);
  }

  // Homepage reflects the active market's canonical locale (`de`), not `/en`.
  if (activeMarketChanges > 0) {
    urls.push(`${base}/${contentLocaleForCountry([...ACTIVE_MARKETS][0])}`);
  }

  return {
    urls,
    activeMarketChanges,
    excludedNeverPublished,
    excludedNoindexVisible,
    excludedInactiveMarket,
  };
}

module.exports = {
  ACTIVE_MARKETS,
  LOCALE_BY_COUNTRY,
  contentLocaleForCountry,
  hasIndexableContentRow,
  buildIndexNowUrls,
};
