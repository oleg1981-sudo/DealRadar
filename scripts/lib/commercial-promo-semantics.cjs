// Unified, dependency-free O(N) commercial promotion semantics shared across:
// - scripts/sync-awin-promotions.cjs (ingestion & normalization)
// - scripts/lib/promo-match.cjs (0%-discount allowlist lifecycle unlock/rehide)
// - src/lib/offers/resolve-verified-offer.ts (PDP, Voucher Hub, REST API, RSS & MCP)
'use strict';

const UNVERIFIED_OVERSIZED_TERMS_MARKER = '[UNVERIFIED_OVERSIZED_TERMS]';
const MAX_STORED_PROMO_TEXT_CHARS = 32000;

const AMT_TOKEN =
  '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?';
const CUR_TOKEN = '(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))';
const FOREIGN_CUR_TOKEN = '(?:£|\\$|(?<![A-Za-zÄÖÜäöüß])(?:GBP|CHF|USD|PLN)(?![A-Za-zÄÖÜäöüß]))';
const NUM_END = '(?!\\d|[.,]\\d)';

const SPEND_NOUN =
  '(?:Mindestbestellwert|Mindestbestellsumme|Mindestbestellbetrag|Mindestkaufbetrag|Mindestwarenkorbwert|Mindesteinkaufswert|Mindestumsatz|Mindestwarenwert|Bestellwert|Bestellsumme|Bestellbetrag|Warenkorb(?:wert|summe)?|Warenwert|Einkaufswert|Einkaufssumme|Kaufpreis|Umsatz|MBW|MOV|min\\.?\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|minimum\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|(?:order|basket|purchase|cart)\\s+(?:value|amount|total))';

const HORIZONTAL_WS_RUN_RE = /[\t\f\v \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]{2,}/g;

function collapsePromoWhitespace(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\r\n?/g, '\n')
    .replace(HORIZONTAL_WS_RUN_RE, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

function ensureWellFormedUnicode(str) {
  const s = String(str ?? '');
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += s[i];
    }
  }
  return out;
}

function sliceWellFormedHead(str, maxUnits) {
  if (maxUnits <= 0) return '';
  const s = ensureWellFormedUnicode(str);
  if (s.length <= maxUnits) return s;
  let end = maxUnits;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return s.slice(0, Math.max(0, end));
}

function sliceWellFormedTail(str, maxUnits) {
  if (maxUnits <= 0) return '';
  const s = ensureWellFormedUnicode(str);
  if (s.length <= maxUnits) return s;
  let start = s.length - maxUnits;
  const first = s.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) {
    start += 1;
  }
  return s.slice(start);
}

function boundPromoTextPreservingTail(raw) {
  const s = ensureWellFormedUnicode(raw);
  if (s.length <= MAX_STORED_PROMO_TEXT_CHARS) return s;
  const suffix = `\n${UNVERIFIED_OVERSIZED_TERMS_MARKER}`;
  const tailBudget = 3900;
  const headBudget = MAX_STORED_PROMO_TEXT_CHARS - tailBudget - suffix.length - 1;
  const head = sliceWellFormedHead(s, headBudget);
  const tail = sliceWellFormedTail(s, tailBudget);
  return `${head}\n${tail}${suffix}`;
}

function stampOversizedTermsMarker(cleanedTerms) {
  if (!cleanedTerms) return UNVERIFIED_OVERSIZED_TERMS_MARKER;
  const s = ensureWellFormedUnicode(cleanedTerms);
  if (s.includes(UNVERIFIED_OVERSIZED_TERMS_MARKER)) {
    return s.length <= MAX_STORED_PROMO_TEXT_CHARS ? s : boundPromoTextPreservingTail(s);
  }
  const suffix = `\n${UNVERIFIED_OVERSIZED_TERMS_MARKER}`;
  if (s.length + suffix.length <= MAX_STORED_PROMO_TEXT_CHARS) {
    return `${s}${suffix}`;
  }
  const tailBudget = Math.min(3900, Math.floor(s.length / 2));
  const headBudget = MAX_STORED_PROMO_TEXT_CHARS - tailBudget - suffix.length - 1;
  const head = sliceWellFormedHead(s, headBudget);
  const tail = sliceWellFormedTail(s, tailBudget);
  return `${head}\n${tail}${suffix}`;
}

const LOCALIZED_NUMBER_TOKEN_RE =
  /(?<!\d[.,]|\d)(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{1,2})(?!(?:\d|[.,]\d))/g;

function normalizeLocalizedNumericTokens(text) {
  return collapsePromoWhitespace(text).replace(LOCALIZED_NUMBER_TOKEN_RE, (tok) => {
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(tok)) {
      return tok.replace(/\./g, '');
    }
    if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(tok)) {
      return tok.replace(/,/g, '').replace('.', ',');
    }
    return tok.replace('.', ',');
  });
}

function parseGermanAmount(raw) {
  let s = String(raw || '').trim().replace(/,-$/, '');
  if (!s) return NaN;
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(s)) {
    s = s.replace(/,/g, '');
  } else {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function toCents(amount) {
  return Math.round(Number(amount) * 100);
}

const FOREIGN_COUNTRY_WORDS =
  '(?:[öo]sterreich\\w*|oesterreich\\w*|austria\\w*|schweiz\\w*|switzerland|suisse|svizzera|frankreich|france|italien|italy|spanien|spain|niederlande|netherlands|holland|belgien|belgium|luxemburg|luxembourg|polen|poland|tschechien|czechia|d[äa]nemark|daenemark|denmark|schweden|sweden|norwegen|norway|finnland|finland|portugal|irland|ireland|ungarn|hungary|rum[äa]nien|romania|griechenland|greece|gro[ßs]britannien|grossbritannien|united\\s+kingdom|great\\s+britain|england|u\\.?k\\.?|usa|u\\.s\\.a\\.|united\\s+states|kanada|canada|australien|australia)';
const FOREIGN_COUNTRY_CODES = '(?:AT|CH|FR|IT|ES|NL|BE|LU|PL|CZ|DK|SE|NO|FI|PT|IE|HU|RO|GR|UK|GB|US|CA|AU)';

// Strip negated foreign-market exclusions ("ausgenommen Österreich", "außer in Österreich", "nicht für AT",
// "ohne Österreich", "excluding Austria") so excluding a non-DE market never marks a DE-valid voucher foreign-only.
const NEGATED_FOREIGN_LIST_WORD_RE = new RegExp(
  `\\b(?:ausgenommen|ausgeschlossen|au[ßs]er(?:halb)?(?:\\s+(?:in|f[üu]r|von))?|ausser(?:halb)?(?:\\s+(?:in|f[üu]r|fuer|von))?|ohne|nicht(?:\\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?\\s+(?:in|f[üu]r|fuer|nach)|gilt\\s+nicht\\s+(?:in|f[üu]r|fuer)|not(?:\\s+(?:valid|redeemable|applicable|available))?\\s+(?:in|for)|exkl(?:usive|\\.)?|exclud(?:es?|ed|ing)|except(?:\\s+(?:for|in))?)\\b(?:\\s*[:,-])?\\s*(?:(?:der|die|das|den|dem)\\s+)?${FOREIGN_COUNTRY_WORDS}(?:\\s*(?:,|\\/|&|\\bund\\b|\\band\\b|\\boder\\b|\\bor\\b)\\s*(?:(?:der|die|das|den|dem)\\s+)?${FOREIGN_COUNTRY_WORDS})*`,
  'gi',
);
const NEGATED_FOREIGN_LIST_CODE_RE = new RegExp(
  `\\b(?:[Aa][Uu][Ss][Gg][Ee][Nn][Oo][Mm][Mm][Ee][Nn]|[Aa][Uu][Ss][Gg][Ee][Ss][Cc][Hh][Ll][Oo][Ss][Ss][Ee][Nn]|[Aa][Uu](?:[ßs]|[Ss][Ss])[Ee][Rr](?:[Hh][Aa][Ll][Bb])?(?:\\s+(?:[Ii][Nn]|[Ff][ÜüUu][Rr]|[Ff][Uu][Ee][Rr]|[Vv][Oo][Nn]))?|[Oo][Hh][Nn][Ee]|[Nn][Ii][Cc][Hh][Tt](?:\\s+(?:[Gg][ÜüUu][Ll][Tt][Ii][Gg]|[Ee][Ii][Nn][Ll][ÖöOo][Ss][Bb][Aa][Rr]))?\\s+(?:[Ii][Nn]|[Ff][ÜüUu][Rr]|[Ff][Uu][Ee][Rr]|[Nn][Aa][Cc][Hh])|[Gg][Ii][Ll][Tt]\\s+[Nn][Ii][Cc][Hh][Tt]\\s+(?:[Ii][Nn]|[Ff][ÜüUu][Rr]|[Ff][Uu][Ee][Rr])|[Nn][Oo][Tt](?:\\s+(?:[Vv][Aa][Ll][Ii][Dd]|[Aa][Pp][Pp][Ll][Ii][Cc][Aa][Bb][Ll][Ee]))?\\s+(?:[Ii][Nn]|[Ff][Oo][Rr])|[Ee][Xx][Kk][Ll](?:[Uu][Ss][Ii][Vv][Ee]|\\.)?|[Ee][Xx][Cc][Ll][Uu][Dd](?:[Ee][Ss]?|[Ee][Dd]|[Ii][Nn][Gg])|[Ee][Xx][Cc][Ee][Pp][Tt](?:\\s+(?:[Ff][Oo][Rr]|[Ii][Nn]))?)\\b(?:\\s*[:,-])?\\s*(?<![A-Za-zÄÖÜäöüß])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß])(?:\\s*(?:,|\\/|&|\\b[Uu][Nn][Dd]\\b|\\b[Aa][Nn][Dd]\\b|\\b[Oo][Dd][Ee][Rr]\\b|\\b[Oo][Rr]\\b)\\s*(?<![A-Za-zÄÖÜäöüß])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß]))*`,
  'g',
);

function stripNegatedForeignMarkets(rawText) {
  return String(rawText || '')
    .replace(NEGATED_FOREIGN_LIST_WORD_RE, ' ')
    .replace(NEGATED_FOREIGN_LIST_CODE_RE, ' ');
}

const DE_MARKET_EXCLUSION_WORD_RE = new RegExp(
  `\\b(?:nicht(?:\\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|gilt\\s+nicht|kein(?:e|en|er|em)?\\s+(?:versand|lieferung|g[üu]ltigkeit|rabatt|gutschein)|ausgenommen|ausgeschlossen|au[ßs]er(?:halb)?(?:\\s+von)?|ohne|exkl(?:usive|\\.)?|exclud(?:es?|ed|ing)|except(?:\\s+(?:for|in))?|not(?:\\s+(?:valid|redeemable|applicable|available))?)\\b(?:\\s*[:,-])?\\s*(?:(?:in|f[üu]r|nach|auf|to|for)\\s+)?(?:${FOREIGN_COUNTRY_WORDS}(?:\\s*(?:,|\\/|&|\\bund\\b|\\band\\b|\\boder\\b|\\bor\\b)\\s*))*(?:(?:kunden|bestellungen|lieferungen|orders?|customers?)\\s+(?:in|aus|nach|from|to)\\s+)?(?:deutschland\\w*|germany|[\\w.-]{1,120}\\.de)\\b|\\b(?:deutschland|germany)\\s+(?:ist\\s+|wird\\s+|bleibt\\s+|is\\s+)?(?:ausgeschlossen|ausgenommen|excluded)\\b`,
  'i',
);

// Case-insensitive negation words paired with strictly UPPERCASE `DE` / `BRD` country codes so French/Spanish `"de"` ("Eau de Parfum") never triggers.
const NEG_CUE_CI =
  '(?:[Nn][Ii][Cc][Hh][Tt](?:\\s+(?:[Gg][ÜüUu][Ll][Tt][Ii][Gg]|[Ee][Ii][Nn][Ll][ÖöOo][Ss][Bb][Aa][Rr]|[Aa][Nn][Ww][Ee][Nn][Dd][Bb][Aa][Rr]|[Vv][Ee][Rr][Ff][ÜüUu][Gg][Bb][Aa][Rr]))?|[Gg][Ii][Ll][Tt]\\s+[Nn][Ii][Cc][Hh][Tt]|[Aa][Uu][Ss][Gg][Ee][Nn][Oo][Mm][Mm][Ee][Nn]|[Aa][Uu][Ss][Gg][Ee][Ss][Cc][Hh][Ll][Oo][Ss][Ss][Ee][Nn]|[Aa][Uu](?:[ßs]|[Ss][Ss])[Ee][Rr]|[Oo][Hh][Nn][Ee]|[Ee][Xx][Kk][Ll](?:[Uu][Ss][Ii][Vv][Ee]|\\.)?|[Ee][Xx][Cc][Ll][Uu][Dd](?:[Ee][Ss]?|[Ee][Dd]|[Ii][Nn][Gg])|[Ee][Xx][Cc][Ee][Pp][Tt](?:\\s+(?:[Ff][Oo][Rr]|[Ii][Nn]))?|[Nn][Oo][Tt](?:\\s+(?:[Vv][Aa][Ll][Ii][Dd]|[Rr][Ee][Dd][Ee][Ee][Mm][Aa][Bb][Ll][Ee]|[Aa][Pp][Pp][Ll][Ii][Cc][Aa][Bb][Ll][Ee]|[Aa][Vv][Aa][Ii][Ll][Aa][Bb][Ll][Ee]))?)';
const PREP_CI = '(?:[Ii][Nn]|[Ff][ÜüUu][Rr]|[Nn][Aa][Cc][Hh]|[Tt][Oo]|[Ff][Oo][Rr])';
const DE_MARKET_EXCLUSION_CODE_RE = new RegExp(
  `\\b${NEG_CUE_CI}\\b(?:\\s*[:,-])?\\s*(?:${PREP_CI}\\s+)?(?:${FOREIGN_COUNTRY_CODES}(?:\\s*(?:,|\\/|&|\\b[Uu][Nn][Dd]\\b|\\b[Aa][Nn][Dd]\\b|\\b[Oo][Dd][Ee][Rr]\\b|\\b[Oo][Rr]\\b)\\s*))*(?<![A-Za-zÄÖÜäöüß])(?:DE|BRD)(?![A-Za-zÄÖÜäöüß])|(?<![A-Za-zÄÖÜäöüß])(?:DE|BRD)(?![A-Za-zÄÖÜäöüß])\\s+(?:[Ii][Ss][Tt]\\s+|[Ww][Ii][Rr][Dd]\\s+|[Ii][Ss]\\s+)?(?:[Aa][Uu][Ss][Gg][Ee][Ss][Cc][Hh][Ll][Oo][Ss][Ss][Ee][Nn]|[Aa][Uu][Ss][Gg][Ee][Nn][Oo][Mm][Mm][Ee][Nn]|[Ee][Xx][Cc][Ll][Uu][Dd][Ee][Dd])\\b`,
);

const NON_DE_ONLY_MARKET_WORD_RE = new RegExp(
  `\\b(?:(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|(?:g[üu]ltig|gilt|einl[öo]sbar|anwendbar)\\s+(?:nur|exklusiv|ausschlie[ßs]lich))\\s+(?:(?:in|f[üu]r|bei)\\s+)?|(?:g[üu]ltig|gilt|einl[öo]sbar|anwendbar)\\s+(?:in|f[üu]r)(?:\\s+(?:bestellungen|kunden|lieferungen)\\s+aus)?\\s+|(?:f[üu]r\\s+)?(?:kunden|bestellungen|lieferungen)\\s+aus\\s+|only\\s+(?:valid|redeemable|applicable)?\\s*(?:in|for)\\s+|(?:valid|redeemable|applicable)\\s+only\\s+(?:in|for)\\s+|(?:valid|redeemable|applicable)\\s+(?:in|for)\\s+)(?:(?:kunden|bestellungen|lieferungen|orders?|customers?)\\s+(?:in|aus|nach|from)\\s+)?(?:(?:der|die|das|den|dem)\\s+)?(?:${FOREIGN_COUNTRY_WORDS}|(?<![A-Za-zÄÖÜäöüß])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß]))(?:\\s*(?:,|\\/|&|\\bund\\b|\\band\\b|\\boder\\b|\\bor\\b)\\s*(?:(?:der|die|das|den|dem)\\s+)?(?:${FOREIGN_COUNTRY_WORDS}|(?<![A-Za-zÄÖÜäöüß])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß])))*(?:\\s+only\\b)?(?![^\\n.;!]{0,60}\\b(?:deutschland|germany|dach)\\b)`,
  'i',
);

const NON_DE_TRAILING_ONLY_RE = new RegExp(
  `(?:(?:^|[^A-Za-zÄÖÜäöüß0-9])${FOREIGN_COUNTRY_WORDS}|(?<![A-Za-zÄÖÜäöüß0-9])${FOREIGN_COUNTRY_CODES})(?![A-Za-zÄÖÜäöüß0-9])\\s+(?:only|exklusiv|ausschlie[ßs]lich)\\b`,
  'i',
);

const NON_DE_ONLY_DOMAIN_RE =
  /\b(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\s+g[üu]ltig)?|(?:g[üu]ltig|gilt)\s+(?:nur|exklusiv|ausschlie[ßs]lich)|valid\s+only|only\s+valid)\s+(?:auf|on|at|im|unter)\s+[\w.-]{1,120}\.(?:ch|at|co\.uk|fr|it|es|nl|be|pl)\b(?![^\n.;!]{0,60}\b(?:deutschland|germany|dach|\.de)\b)/i;

function hasNonDeMarketRestriction(rawText) {
  const s = collapsePromoWhitespace(rawText);
  if (!s) return false;
  if (DE_MARKET_EXCLUSION_WORD_RE.test(s) || DE_MARKET_EXCLUSION_CODE_RE.test(s)) return true;

  const withoutNegatedForeign = stripNegatedForeignMarkets(s);
  const hasExplicitDeMention =
    /\b(?:deutschland\w*|germany|dach|d-a-ch|d\/a\/ch)\b/i.test(withoutNegatedForeign) ||
    /(?<![A-Za-zÄÖÜäöüß0-9])DE(?![A-Za-zÄÖÜäöüß0-9])/.test(withoutNegatedForeign) ||
    /(?<=[A-Za-z0-9])\.de\b/i.test(withoutNegatedForeign);

  // Check clause-by-clause so a shared multi-regional clause ("Deutschland: ab 50 EUR. Gültig in AT: ab 150 EUR")
  // does not lock out Germany when an affirmative DE clause exists alongside a foreign clause.
  const hasStandaloneForeignLock =
    NON_DE_ONLY_MARKET_WORD_RE.test(withoutNegatedForeign) ||
    NON_DE_TRAILING_ONLY_RE.test(withoutNegatedForeign) ||
    NON_DE_ONLY_DOMAIN_RE.test(withoutNegatedForeign);
  if (!hasStandaloneForeignLock) return false;

  // Guard against false matches on bare "valid for AT" without "only" when Germany is also affirmatively mentioned.
  if (hasExplicitDeMention) {
    // Only still lock out DE if there is an explicit exclusivity cue (`nur`, `only`, `exklusiv`, `ausschließlich`)
    // attached exclusively to a foreign market with no DE in the same clause.
    const explicitExclusiveForeign = new RegExp(
      `\\b(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\\s+(?:g[üu]ltig|einl[öo]sbar))?|(?:g[üu]ltig|gilt)\\s+(?:nur|exklusiv|ausschlie[ßs]lich)|(?:valid\\s+)?only\\s+(?:in|for))\\s+(?:(?:in|f[üu]r|bei)\\s+)?(?:(?:der|die|das|den|dem)\\s+)?(?:${FOREIGN_COUNTRY_WORDS}|(?<![A-Za-zÄÖÜäöüß])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß]))(?![^\\n.;!]{0,60}(?:\\b(?:deutschland|germany|dach)\\b|(?<![A-Za-zÄÖÜäöüß])DE(?![A-Za-zÄÖÜäöüß])))`,
      'i',
    );
    if (!explicitExclusiveForeign.test(withoutNegatedForeign) && !NON_DE_TRAILING_ONLY_RE.test(withoutNegatedForeign)) {
      return false;
    }
    if (/\b(?:und|and|oder|or|&|\/|,)\s*(?:DE|Deutschland|Germany)\b/i.test(withoutNegatedForeign)) {
      return false;
    }
  }
  return true;
}

const MARKET_SINGLE_ATOM =
  '(?:deutschland|germany|dach|d-a-ch|d\\/a\\/ch|[öo]sterreich|oesterreich|austria|schweiz|switzerland|frankreich|france|italien|italy|spanien|spain|niederlande|netherlands|belgien|belgium|polen|poland|gro[ßs]britannien|united\\s+kingdom|england|usa|united\\s+states|DE|AT|CH|FR|IT|ES|NL|BE|PL|UK|GB|US)';

// Shared or single market label followed by `:`, e.g. `Deutschland:`, `Deutschland/Österreich:`, `Deutschland und Österreich:`, `DE und AT:`.
const MARKET_HEADING_PREFIX_RE = new RegExp(
  `^\\s*((?:(?:in|f[üu]r|for)\\s+)?${MARKET_SINGLE_ATOM}(?:\\s*(?:\\/|&|,|\\bund\\b|\\band\\b|\\boder\\b|\\bor\\b|\\+)\\s*${MARKET_SINGLE_ATOM})*)\\s*:\\s*(.*)$`,
  'i',
);

// Split mid-sentence BEFORE a new `<MarketList>:` heading ONLY when preceded by an already-completed clause
// (currency/amount/discount/punctuation), NEVER inside a shared heading like `Deutschland und Österreich: ab 150 EUR`
// or `DE und AT: ab €150`!
const MID_SENTENCE_MARKET_HEADING_SPLIT_RE = new RegExp(
  `(?:(?<=(?:\\d|€|£|\\$|%|\\b(?:EUR|Euro|CHF|GBP|USD|PLN|rabatt\\w*|discount|off|ausgeschlossen|excluded|mbw|mov|bestellwert|warenkorbwert)\\b))\\s+(?:und|and|sowie|w[äa]hrend|while|bzw\\.?)\\s+|\\s*[,;|]\\s*|\\s+[-–—]\\s+|(?<=(?:\\d|€|£|\\$|%|\\b(?:EUR|Euro|CHF|GBP|USD|PLN|rabatt\\w*|discount|off|ausgeschlossen|excluded)\\b))\\s*\\/\\s*)(?=(?:(?:in|f[üu]r|for)\\s+)?${MARKET_SINGLE_ATOM}(?:\\s*(?:\\/|&|\\bund\\b|\\band\\b)\\s*${MARKET_SINGLE_ATOM})*\\s*:)`,
  'gi',
);

const POSITIVE_SPEND_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:g[üu]ltig\b|einl[öo]sbar\b|anwendbar\b|nur\s+(?:g[üu]ltig|ab|bei)\b|erst\s+ab\b|mindest(?:bestell|einkaufs|umsatz|waren)\w*|mbw\b|mov\b|bestellwert\b|warenkorb(?:wert)?\b|einkaufswert\b|warenwert\b|min\.?\s*(?:spend|order|basket|purchase|cart)\b|minimum\s*(?:spend|order|basket|purchase|cart)\b|(?:order|basket|purchase|cart)\s+(?:value|amount|total)\b|spend\s+(?:at\s+least\s+|over\s+|more\s+than\s+)?(?:\d|€|£|\$|(?:EUR|Euro|CHF|GBP|USD|PLN)\b)|(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+|mindestens\s+|mind\.?\s+)?(?:\d|€|£|\$|(?:EUR|Euro|CHF|GBP|USD|PLN)\b|mindest|bestell|waren|einkaufs|mbw)))/gi;

const NEGATIVE_PREFIX_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit|in)\b|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit|in)\b|ausgenommen\b|ausgeschlossen\b|au[ßs]er\b|excludes?\b|except(?:\s+(?:for|in))?\b|excluding\b|not\s+(?:valid\s+)?(?:on|for|in)\b))/gi;

const POSITIVE_SPEND_TRAILING_COMMA_SPLIT_RE =
  /((?:\b(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+|mindestens\s+|mind\.?\s+)?(?:[^\n,;]|(?<=\d),(?=\d)){1,80}?(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro|CHF|GBP|USD|PLN)(?![A-Za-zÄÖÜäöüß])|£|\$|mindest\w*|mbw\b|mov\b|bestellwert\b|warenkorb\w*|warenwert\b|einkaufswert\b)|\b(?:mindest\w*|mbw|mov|bestellwert|warenkorb\w*|warenwert|einkaufswert|min(?:imum)?\s*(?:order|spend|basket|purchase|cart)(?:\s+(?:value|amount|total))?)\b(?:[^\n,;]|(?<=\d),(?=\d)){1,60}?\d(?:[^\n,;]|(?<=\d),(?=\d)){0,25}))\s*(?:,(?!\d)|\|)\s*/gi;

function classifyMarketFragment(fragment) {
  const s = String(fragment || '');
  if (!s) return 'global';
  if (DE_MARKET_EXCLUSION_WORD_RE.test(s) || DE_MARKET_EXCLUSION_CODE_RE.test(s)) {
    return 'foreign';
  }
  const withoutNegatedForeign = stripNegatedForeignMarkets(s);
  const hasDe =
    /(?:^|[^A-Za-zÄÖÜäöüß0-9])(?:deutschland\w*|germany|dach|d-a-ch|d\/a\/ch)(?![A-Za-zÄÖÜäöüß0-9])/i.test(withoutNegatedForeign) ||
    /(?<![A-Za-zÄÖÜäöüß0-9])DE(?![A-Za-zÄÖÜäöüß0-9])/.test(withoutNegatedForeign) ||
    /(?<=[A-Za-z0-9])\.de\b/i.test(withoutNegatedForeign);
  if (hasDe) {
    return 'de';
  }
  const hasForeign =
    new RegExp(`(?:^|[^A-Za-zÄÖÜäöüß0-9])${FOREIGN_COUNTRY_WORDS}(?![A-Za-zÄÖÜäöüß0-9])`, 'i').test(withoutNegatedForeign) ||
    new RegExp(`(?<![A-Za-zÄÖÜäöüß0-9])${FOREIGN_COUNTRY_CODES}(?![A-Za-zÄÖÜäöüß0-9])`).test(withoutNegatedForeign) ||
    /(?<=[A-Za-z0-9])\.(?:at|ch|co\.uk|pl|fr|it|es|nl|be)\b/i.test(withoutNegatedForeign);
  if (hasForeign) return 'foreign';
  return 'global';
}

function preprocessCommercialText(...parts) {
  const joined = parts
    .filter((p) => p !== null && p !== undefined && String(p).trim() !== '')
    .map((p) => collapsePromoWhitespace(String(p)))
    .join('\n')
    .replace(/\bz\.\s*b\./gi, 'zb')
    .replace(/\bu\.\s*a\./gi, 'ua')
    .replace(/\bd\.\s*h\./gi, 'dh')
    .replace(/\bi\.\s*h\.\s*v\./gi, 'in hoehe von')
    .replace(/\binkl\./gi, 'inkl')
    .replace(/\bexkl\./gi, 'exkl')
    .replace(/\bzzgl\./gi, 'zzgl')
    .replace(/\bggf\./gi, 'ggf')
    .replace(/\bca\./gi, 'ca')
    .replace(/\bnr\./gi, 'nr')
    .replace(/\bbzw\./gi, 'bzw')
    .replace(/\bmax\.(?=\s*(?:rabatt|ersparnis|discount|savings?|abzug|nachlass|von|of|:|\d|€|£|\$|EUR|Euro))/gi, 'max')
    .replace(/\bmind\.(?=\s*(?:\d|€|£|\$|EUR|Euro|bestell|waren|einkauf))/gi, 'mind')
    .replace(/\bmin\.(?=\s*(?:order|spend|basket|purchase|cart|\d|€|£|\$|EUR|Euro))/gi, 'min');

  return normalizeLocalizedNumericTokens(joined)
    .replace(MID_SENTENCE_MARKET_HEADING_SPLIT_RE, '\n')
    .replace(POSITIVE_SPEND_CLAUSE_SPLIT_RE, '\n')
    .replace(NEGATIVE_PREFIX_CLAUSE_SPLIT_RE, '\n')
    .replace(POSITIVE_SPEND_TRAILING_COMMA_SPLIT_RE, '$1\n')
    .replace(/(?!(?<=\d)\s+[-–—]\s+(?=\d))\s+[-–—]\s+/g, '\n');
}

/**
 * Parses commercial promotion text into linear-time market-scoped clauses:
 * `{ scope: 'de' | 'foreign' | 'global', heading: string | null, body: string, raw: string }`.
 *
 * Stripping `<MarketHeading>:` into `heading` before evaluating `body` preserves shared
 * labels (`Deutschland/Österreich: ab 150 EUR` -> `scope: 'de'`, `body: 'ab 150 EUR'`) AND
 * prevents regional colons from defeating postfix product exclusions
 * (`Deutschland: Produkte ab €250 sind ausgeschlossen` -> `scope: 'de'`, `body: 'Produkte ab €250 sind ausgeschlossen'`).
 */
function parseMarketScopedClauses(...parts) {
  const prepped = preprocessCommercialText(...parts);
  if (!prepped) return [];
  const rawClauses = prepped.split(/[\n.;!]+/);
  const out = [];
  for (const raw of rawClauses) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const hm = trimmed.match(MARKET_HEADING_PREFIX_RE);
    if (hm) {
      const heading = hm[1].trim();
      const body = hm[2].trim();
      const headingScope = classifyMarketFragment(heading);
      const bodyScope = classifyMarketFragment(body);
      const scope = headingScope !== 'global' ? headingScope : bodyScope;
      if (body) {
        out.push({ scope, heading, body, raw: trimmed });
      }
    } else {
      const scope = classifyMarketFragment(trimmed);
      out.push({ scope, heading: null, body: trimmed, raw: trimmed });
    }
  }
  return out;
}

// Strictly O(N) non-overlapping exclusion patterns operated ONLY on single-space-collapsed clause bodies.
const CLAUSE_PREFIX_EXCLUSION_RE =
  /(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit)|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit)|ausgenommen|ausgeschlossen|\bau[ßs]er\b|\bexcludes?\b|\bexcept(?:\s+for)?\b|\bexcluding\b|\bnot\s+valid\s+(?:on|for)\b)\s*:?\s*([^\n.;!|]{2,260})/gi;

const CLAUSE_POSTFIX_EXCLUSION_RE =
  /^([^\s\n.;!|][^\n.;!|]{1,200}?)\s+\b(?:sind|ist|werden|bleiben|are|is)\b[^\n.;!|]{0,60}?\b(?:ausgeschlossen|ausgenommen|excluded)\b/i;

const CLAUSE_NO_DISCOUNT_ON_RE =
  /^(?:auf|f[üu]r)\s+([^\s\n.;!|][^\n.;!|]{1,200}?)\s+(?:gibt\s+es\s+keine[nr]?|kein(?:e[nr]?)?)\s+(?:rabatt\w*|nachlass|gutschein\w*|abzug|preisvorteil)/i;

function stripExclusionsFromClauseBody(body) {
  let s = String(body || '');
  if (!s) return '';
  if (CLAUSE_POSTFIX_EXCLUSION_RE.test(s) || CLAUSE_NO_DISCOUNT_ON_RE.test(s)) {
    return '';
  }
  s = s.replace(CLAUSE_PREFIX_EXCLUSION_RE, ' ');
  return s.trim();
}

function extractApplicableDeExclusionSubjects(...parts) {
  const clauses = parseMarketScopedClauses(...parts);
  const subjects = [];
  for (const c of clauses) {
    if (c.scope === 'foreign') continue;
    const body = c.body;
    const postMatch = body.match(CLAUSE_POSTFIX_EXCLUSION_RE);
    if (postMatch && postMatch[1]) {
      subjects.push(postMatch[1]);
      continue;
    }
    const noDiscMatch = body.match(CLAUSE_NO_DISCOUNT_ON_RE);
    if (noDiscMatch && noDiscMatch[1]) {
      subjects.push(noDiscMatch[1]);
      continue;
    }
    let m;
    CLAUSE_PREFIX_EXCLUSION_RE.lastIndex = 0;
    while ((m = CLAUSE_PREFIX_EXCLUSION_RE.exec(body)) !== null) {
      if (m[1]) subjects.push(m[1]);
    }
  }
  return subjects;
}

function extractFirstCapturedAmount(m) {
  if (!m) return null;
  for (let i = 1; i < m.length; i++) {
    const g = m[i];
    if (g && /\d/.test(g) && !/^(?:£|\$|€|EUR|Euro|GBP|CHF|USD|PLN)$/i.test(g.trim())) {
      const val = parseGermanAmount(g);
      if (Number.isFinite(val) && val > 0 && val <= 50000) return val;
    }
  }
  return null;
}

const EUR_MONEY = `(?:${CUR_TOKEN}\\s*${AMT_TOKEN}${NUM_END}|${AMT_TOKEN}${NUM_END}\\s*${CUR_TOKEN})`;
const EUR_MONEY_OPTIONAL = `(?:${CUR_TOKEN}\\s*${AMT_TOKEN}${NUM_END}|${AMT_TOKEN}${NUM_END}(?!\\s*${FOREIGN_CUR_TOKEN})\\s*${CUR_TOKEN}?)`;
const FOREIGN_MONEY = `(?:(${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${NUM_END}|${AMT_TOKEN}${NUM_END}\\s*(${FOREIGN_CUR_TOKEN}))`;
const ANY_CUR_MONEY = `(?:(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${NUM_END}|${AMT_TOKEN}${NUM_END}\\s*(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN}))`;
const ANY_OPTIONAL_CUR_MONEY = `(?:(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${NUM_END}|${AMT_TOKEN}${NUM_END}\\s*(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})?)`;

const ORDER_ACTION_NOUN = '(?:orders?|purchases?|baskets?|carts?|bestellung(?:en)?|eink(?:auf|[äa]ufe)n?)';
const OPTIONAL_BRUTTO_QUAL = '(?:\\(\\s*(?:brutto|netto|inkl\\s*mwst\\.?)\\s*\\)\\s*)?';
const SPEND_CONNECTOR = '(?:in\\s+h(?:[öo]|oe)he\\s+von|von|ab|of|from|at\\s+least|mindestens|mind\\b|minimum|min\\b|>=|:|=|[-–])';

const EUR_STRICT_MIN_PATTERNS = [
  new RegExp(
    `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?${ORDER_ACTION_NOUN}\\s+(?:over|above|more\\s+than|exceeding|[üu]ber|ueber|mehr\\s+als)\\s*:?\\s*${EUR_MONEY_OPTIONAL}`,
    'gi',
  ),
  new RegExp(`\\bspend\\s+(?:over|above|more\\s+than)\\s*:?\\s*${EUR_MONEY}`, 'gi'),
  new RegExp(
    `\\b${SPEND_NOUN}\\b\\s*${OPTIONAL_BRUTTO_QUAL}(?:[üu]ber|ueber|mehr\\s+als|over|above|more\\s+than|>)\\s*:?\\s*${EUR_MONEY_OPTIONAL}`,
    'gi',
  ),
  new RegExp(
    `(?<![A-Za-zÄÖÜäöüß])(?:[üu]ber|ueber|mehr\\s+als|more\\s+than)\\s*${EUR_MONEY}\\s*(?:${SPEND_NOUN}|einkauf\\w*|bestell\\w*)`,
    'gi',
  ),
];

const EUR_INCLUSIVE_MIN_PATTERNS = [
  new RegExp(
    `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d€]))(?:eine[mr]?\\s+)?(?:(?:mindestens|mind\\b|wenigstens)\\s+)?(?:(?:${SPEND_NOUN}|${ORDER_ACTION_NOUN})(?:\\s*${OPTIONAL_BRUTTO_QUAL}(?:in\\s+h(?:[öo]|oe)he\\s+von|von|of))?\\s*:?\\s*)?${EUR_MONEY}(?:\\s*${SPEND_NOUN})?`,
    'gi',
  ),
  new RegExp(
    `\\b(?:f[üu]r|bei|for|on)\\s+${ORDER_ACTION_NOUN}\\s+(?:von|of)\\s*${EUR_MONEY}\\s*(?:oder\\s+mehr|or\\s+more)\\b`,
    'gi',
  ),
  new RegExp(`\\b(?:mindestens|mind\\b|at\\s+least)\\s*${EUR_MONEY}(?:\\s*(?:${SPEND_NOUN}|bestell\\w*|einkauf\\w*|ausgeb\\w*))?`, 'gi'),
  new RegExp(`\\bspend\\s+(?:a\\s+minimum\\s+of\\s+|at\\s+least\\s+|min(?:imum)?(?:\\s+of)?\\s+)?${EUR_MONEY}`, 'gi'),
  new RegExp(
    `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?${ORDER_ACTION_NOUN}\\s+(?:from|of|at\\s+least|ab)\\s*:?\\s*${EUR_MONEY_OPTIONAL}`,
    'gi',
  ),
  new RegExp(`\\b${SPEND_NOUN}\\b\\s*${OPTIONAL_BRUTTO_QUAL}(?:\\s*${SPEND_CONNECTOR})*\\s*${EUR_MONEY_OPTIONAL}`, 'gi'),
  new RegExp(`${EUR_MONEY}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'),
];

const FOREIGN_MIN_PATTERNS = [
  new RegExp(
    `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d£$]))(?:eine[mr]?\\s+)?(?:(?:mindestens|mind\\b)\\s+)?(?:(?:${SPEND_NOUN}|${ORDER_ACTION_NOUN})(?:\\s+(?:in\\s+h(?:[öo]|oe)he\\s+von|von|of))?\\s*:?\\s*)?${FOREIGN_MONEY}(?:\\s*${SPEND_NOUN})?`,
    'gi',
  ),
  new RegExp(`\\bspend\\s+(?:a\\s+minimum\\s+of\\s+|at\\s+least\\s+|over\\s+|above\\s+|more\\s+than\\s+)?${FOREIGN_MONEY}`, 'gi'),
  new RegExp(
    `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?${ORDER_ACTION_NOUN}\\s+(?:over|above|more\\s+than|from|of|[üu]ber|ab)\\s*:?\\s*${FOREIGN_MONEY}`,
    'gi',
  ),
  new RegExp(`\\b${SPEND_NOUN}\\b\\s*${OPTIONAL_BRUTTO_QUAL}(?:\\s*(?:in\\s+h(?:[öo]|oe)he\\s+von|von|ab|of|from|[üu]ber|over|above|min\\b|minimum|:|=|[-–]))*\\s*${FOREIGN_MONEY}`, 'gi'),
  new RegExp(`${FOREIGN_MONEY}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'),
];

/**
 * Extracts market-scoped EUR & foreign minimum-spend requirements in integer cents.
 * Strict comparators (`orders over €150`, `über 150 €`, `more than €150`) add `+1` cent (`15001` cents = `€150.01`),
 * while inclusive comparators (`ab €150`, `minimum order value €150`) yield `15000` cents (`€150.00`).
 */
function extractMinSpendRequirements(...parts) {
  const clauses = parseMarketScopedClauses(...parts);
  const deCents = [];
  const globalCents = [];
  const foreignEurCents = [];
  const foreignCurVals = [];

  for (const c of clauses) {
    const cleanBody = stripExclusionsFromClauseBody(c.body);
    if (!cleanBody) continue;

    for (const re of EUR_STRICT_MIN_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(cleanBody)) !== null) {
        const val = extractFirstCapturedAmount(m);
        if (val != null) {
          const cents = toCents(val) + 1;
          if (c.scope === 'de') deCents.push(cents);
          else if (c.scope === 'foreign') foreignEurCents.push(cents);
          else globalCents.push(cents);
        }
      }
    }

    for (const re of EUR_INCLUSIVE_MIN_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(cleanBody)) !== null) {
        const val = extractFirstCapturedAmount(m);
        if (val != null) {
          const cents = toCents(val);
          if (c.scope === 'de') deCents.push(cents);
          else if (c.scope === 'foreign') foreignEurCents.push(cents);
          else globalCents.push(cents);
        }
      }
    }

    for (const re of FOREIGN_MIN_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(cleanBody)) !== null) {
        const hasForeignToken = m.slice(1).some((g) => g && /^(?:£|\$|GBP|CHF|USD|PLN)$/i.test(g.trim()));
        if (!hasForeignToken) continue;
        const val = extractFirstCapturedAmount(m);
        if (val != null) foreignCurVals.push(val);
      }
    }
  }

  let eurMinCents = null;
  const applicableDeOrGlobal = [...deCents, ...globalCents];
  if (applicableDeOrGlobal.length > 0) {
    eurMinCents = Math.max(...applicableDeOrGlobal);
  } else if (foreignEurCents.length > 0 && !hasNonDeMarketRestriction(parts.filter(Boolean).join('\n'))) {
    // Only fall back to foreign-headed EUR floors if no DE/global floor exists AND the promo is not locked out of DE;
    // wait: if a clause explicitly says "Österreich: ab 150 EUR" and there is NO DE floor, Austria's floor is for Austria,
    // UNLESS the whole promo is foreign-only. Keep foreign-headed EUR floors excluded from DE!
    eurMinCents = null;
  }

  const eurMin = eurMinCents != null ? Number((eurMinCents / 100).toFixed(2)) : null;
  const foreignMin = foreignCurVals.length > 0 ? Math.max(...foreignCurVals) : null;
  return { eurMinCents, eurMin, foreignMin };
}

function extractMaxSavingsCapEurFromParts(...parts) {
  const clauses = parseMarketScopedClauses(...parts);
  if (clauses.length === 0) return null;
  const patterns = [
    new RegExp(
      `(?:\\b(?:bis\\s+zu\\s+)?(?:maximal|max\\.?)\\s*(?:rabatt|ersparnis)?(?:\\s+(?:von|of))?\\s*:?\\s*|\\b(?:maximaler?\\s+(?:rabatt|nachlass|abzug|ersparnis)|h(?:[öo]|oe)chstrabatt|max(?:imum)?\\s+(?:discount|savings?)|capped\\s+at)(?:\\s+(?:von|of))?\\s*:?\\s*)${EUR_MONEY}`,
      'gi',
    ),
    new RegExp(
      `${EUR_MONEY}\\s*(?:maximal(?:er)?\\s*(?:rabatt|ersparnis|abzug)?|max\\.?\\s*(?:rabatt|ersparnis|discount)|h(?:[öo]|oe)chstrabatt)\\b`,
      'gi',
    ),
  ];
  const deCaps = [];
  const globalCaps = [];
  for (const c of clauses) {
    if (c.scope === 'foreign') continue;
    const cleanBody = stripExclusionsFromClauseBody(c.body);
    if (!cleanBody) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(cleanBody)) !== null) {
        const val = extractFirstCapturedAmount(m);
        if (val != null && val > 0) {
          if (c.scope === 'de') deCaps.push(val);
          else globalCaps.push(val);
        }
      }
    }
  }
  const pool = [...deCaps, ...globalCaps];
  return pool.length > 0 ? Math.min(...pool) : null;
}

function inferDiscountFromClauseText(rawClauseText) {
  if (!rawClauseText || !rawClauseText.trim()) return { type: null, value: null };
  const withoutRanges = rawClauseText
    .replace(new RegExp(`\\b\\d+(?:[.,]\\d+)?\\s*[-–—]\\s*\\d+(?:[.,]\\d+)?\\s*(?:${CUR_TOKEN}|%)`, 'gi'), ' ')
    .replace(
      /\b(?:inkl(?:usive|\.)?|zzgl\.?|zuz(?:[üu]|ue)glich|exkl(?:usive|\.)?|incl(?:uding|\.)?|excl(?:uding|\.)?)\s*(?:\d{1,2}(?:[.,]\d{1,2})?\s*%\s*)?(?:mwst\.?|mehrwertsteuer|ust\.?|umsatzsteuer|vat)\b/gi,
      ' ',
    );

  if (
    /\b19\s*%\s*(?:mwst\.?|mehrwertsteuer)(?:-anteil)?\s*(?:geschenkt|sparen|rabatt|erlassen)\b|\b(?:mwst\.?|mehrwertsteuer)(?:-anteil)?\s*(?:geschenkt|sparen|rabatt|erlassen)\b[^.\n]{0,25}?\b19\s*%|\b(?:schenken|erlassen|sparen|spare)\b[^.\n]{0,40}?\b19\s*%\s*(?:mwst\.?|mehrwertsteuer)\b/i.test(
      withoutRanges,
    )
  ) {
    return { type: 'percentage', value: 15.97 };
  }

  const cleaned = normalizeLocalizedNumericTokens(withoutRanges)
    .replace(
      new RegExp(
        `(?:\\b(?:bis\\s+zu\\s+)?(?:maximal|max\\.?)\\s*(?:rabatt|ersparnis)?(?:\\s+(?:von|of))?\\s*:?\\s*|\\b(?:maximaler?\\s+(?:rabatt|nachlass|abzug|ersparnis)|h(?:[öo]|oe)chstrabatt|max(?:imum)?\\s+(?:discount|savings?)|capped\\s+at)(?:\\s+(?:von|of))?\\s*:?\\s*)${ANY_CUR_MONEY}`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(
        `${ANY_CUR_MONEY}\\s*(?:maximal(?:er)?\\s*(?:rabatt|ersparnis|abzug)?|max\\.?\\s*(?:rabatt|ersparnis|discount)|h(?:[öo]|oe)chstrabatt)\\b`,
        'gi',
      ),
      ' ',
    )
    .replace(new RegExp(`\\b(?:bis(?:\\s+zu)?|up\\s+to)\\s*-?\\s*(?:${ANY_CUR_MONEY}|${AMT_TOKEN}\\s*%)`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:jetzt\\s+nur|f(?:[üu]|ue)r\\s+nur|nur|for\\s+only)\\s*${ANY_CUR_MONEY}`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:statt|uvp|was)\\s*${ANY_OPTIONAL_CUR_MONEY}`, 'gi'), ' ')
    .replace(
      new RegExp(
        `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d€£$]))(?:eine[mr]?\\s+)?(?:(?:mindestens|mind\\b|wenigstens)\\s+)?(?:(?:${SPEND_NOUN}|${ORDER_ACTION_NOUN})(?:\\s*${OPTIONAL_BRUTTO_QUAL}(?:in\\s+h(?:[öo]|oe)he\\s+von|von|of))?\\s*:?\\s*)?${ANY_CUR_MONEY}(?:\\s*${SPEND_NOUN})?`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(
        `\\b(?:f[üu]r|bei|for|on)\\s+${ORDER_ACTION_NOUN}\\s+(?:von|of)\\s*${ANY_CUR_MONEY}\\s*(?:oder\\s+mehr|or\\s+more)\\b`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(`\\b(?:mindestens|mind\\b|at\\s+least)\\s*${ANY_CUR_MONEY}(?:\\s*(?:${SPEND_NOUN}|bestell\\w*|einkauf\\w*|ausgeb\\w*))?`, 'gi'),
      ' ',
    )
    .replace(
      new RegExp(`\\bspend\\s+(?:a\\s+minimum\\s+of\\s+|at\\s+least\\s+|min(?:imum)?(?:\\s+of)?\\s+|over\\s+|above\\s+|more\\s+than\\s+)?${ANY_CUR_MONEY}`, 'gi'),
      ' ',
    )
    .replace(
      new RegExp(
        `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?${ORDER_ACTION_NOUN}\\s+(?:over|above|more\\s+than|exceeding|from|of|at\\s+least|[üu]ber|ueber|mehr\\s+als|ab)\\s*:?\\s*${ANY_OPTIONAL_CUR_MONEY}`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(`(?<![A-Za-zÄÖÜäöüß])(?:[üu]ber|ueber|mehr\\s+als|more\\s+than)\\s*${ANY_CUR_MONEY}\\s*(?:${SPEND_NOUN}|einkauf\\w*|bestell\\w*)`, 'gi'),
      ' ',
    )
    .replace(
      new RegExp(`\\b${SPEND_NOUN}\\b\\s*${OPTIONAL_BRUTTO_QUAL}(?:\\s*(?:in\\s+h(?:[öo]|oe)he\\s+von|von|ab|of|from|[üu]ber|ueber|mehr\\s+als|over|above|more\\s+than|at\\s+least|mindestens|mind\\b|minimum|min\\b|>=|>|:|=|[-–]))*\\s*${ANY_OPTIONAL_CUR_MONEY}`, 'gi'),
      ' ',
    )
    .replace(new RegExp(`${ANY_CUR_MONEY}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'), ' ');

  // 1. Explicit negative code amounts ("Exklusiver -15 € Code", "- €15")
  const explicitNeg = cleaned.match(
    new RegExp(`(?:exklusiv\\w*\\s*|code\\s*:?\\s*)?(?<![0-9A-Za-z-])-\\s*${EUR_MONEY}`, 'i'),
  );
  if (explicitNeg) {
    const v = extractFirstCapturedAmount(explicitNeg);
    if (v != null && v > 0) return { type: 'fixed', value: v };
  }

  // 2. Percentage discount (reject > 70% claims)
  const pct = cleaned.match(/(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s*%/);
  if (pct) {
    const v = Number(pct[1].replace(',', '.'));
    if (Number.isFinite(v) && v > 0 && v <= 70) return { type: 'percentage', value: v };
    return { type: null, value: null };
  }

  const isFreeShipping =
    /\b(?:gratisversand|versandkostenfrei|kostenlose[nr]?\s+(?:versand|lieferung)|free\s+(?:shipping|delivery))\b/i.test(
      cleaned,
    );

  // 3. Fixed EUR discount requires an AFFIRMATIVE saving/discount/voucher-value expression directly attached to the amount.
  // Never treat scope prepositions (`on`, `auf`, `für`, `for`) alone as evidence of savings!
  const localFixedPatterns = [
    new RegExp(
      `${EUR_MONEY}\\s*(?:extra[-\\s]*)?[-–]?\\s*(?:rabatt\\w*|sofortrabatt\\w*|gutschein(?:wert|rabatt)?\\b|wertgutschein\\w*|vorteilsgutschein\\w*|rabattgutschein\\w*|coupon\\b|voucher\\b|sparen|spare\\b|sparst\\b|ersparnis|abzug|preisvorteil|nachlass|preisnachlass|geschenkt|g[üu]nstiger|guenstiger|billiger|reduziert|discount\\b|off\\b|save\\b|savings?\\b|reduction\\b|deduct(?:ed)?\\b)`,
      'i',
    ),
    new RegExp(
      `\\b(?:spare(?:n(?:\\s+sie)?)?|sparst|save|sichere\\s+dir|erhalte(?:n(?:\\s+sie)?)?|get)\\s+(?:jetzt\\s+|sofort\\s+|extra\\s+|dir\\s+|unsere[nr]?\\s+)*${EUR_MONEY}(?:\\s+(?:rabatt\\w*|nachlass|ersparnis|gutschein\\w*|discount|off|on|auf|f[üu]r)|\\b)`,
      'i',
    ),
    new RegExp(
      `\\b(?:rabatt\\w*|sofortrabatt\\w*|ersparnis|preisvorteil|nachlass|preisnachlass|abzug|discount|savings?)\\s*(?:von|of|[üu]ber|in\\s+h[öo]he\\s+von|im\\s+wert\\s+von)?\\s*:?\\s*${EUR_MONEY}`,
      'i',
    ),
    new RegExp(
      `\\b(?:gutschein\\w*|wertgutschein\\w*|voucher|coupon)\\s+(?:[üu]ber|im\\s+wert\\s+von|in\\s+h[öo]he\\s+von|von|worth|of)\\s*:?\\s*${EUR_MONEY}`,
      'i',
    ),
  ];
  for (const re of localFixedPatterns) {
    // Reject amounts immediately preceded by a spending verb/preposition (`spend`, `ab`, `bei`, `from`, `minimum`, `mindestens`).
    const m = cleaned.match(re);
    if (m && m.index !== undefined) {
      const prefix = cleaned.slice(Math.max(0, m.index - 24), m.index);
      if (/\b(?:spend|ab|bei|from|minimum|min|mindestens|mind|[üu]ber|over|above)\s*$/i.test(prefix)) {
        continue;
      }
      const v = extractFirstCapturedAmount(m);
      if (v != null && v > 0) return { type: 'fixed', value: v };
    }
  }

  if (isFreeShipping) return { type: 'free_shipping', value: 0 };
  return { type: null, value: null };
}

function inferScopedDeDiscount(...parts) {
  const clauses = parseMarketScopedClauses(...parts);
  const deBodies = [];
  const globalBodies = [];
  const foreignBodies = [];

  for (const c of clauses) {
    const cleanBody = stripExclusionsFromClauseBody(c.body);
    if (!cleanBody) continue;
    if (c.scope === 'de') deBodies.push(cleanBody);
    else if (c.scope === 'foreign') foreignBodies.push(cleanBody);
    else globalBodies.push(cleanBody);
  }

  if (deBodies.length > 0) {
    const deRes = inferDiscountFromClauseText(deBodies.join('\n'));
    if (deRes.type !== null) {
      return { ...deRes, foreignOnlyDiscount: false };
    }
  }
  if (globalBodies.length > 0) {
    const globalRes = inferDiscountFromClauseText(globalBodies.join('\n'));
    if (globalRes.type !== null) {
      return { ...globalRes, foreignOnlyDiscount: false };
    }
  }
  if (foreignBodies.length > 0) {
    const foreignRes = inferDiscountFromClauseText(foreignBodies.join('\n'));
    if (foreignRes.type !== null) {
      return { type: null, value: null, foreignOnlyDiscount: true };
    }
  }
  return { type: null, value: null, foreignOnlyDiscount: false };
}

/**
 * Runtime commercial reconciliation for stored `MerchantPromotion` records:
 * 1. Enforces market-scoped DE discount rates when multi-regional rates appear in text
 *    (e.g. `Österreich: 20% Rabatt. Deutschland: 10% Rabatt` -> `10%`, never `20%`),
 *    and rejects foreign-only discount clauses.
 * 2. Detects pre-fix fabricated fixed discounts manufactured from spending instructions
 *    (`Voucher: spend €150 on everything` stored with `discountType: 'fixed', discountValue: 150`)
 *    when text inference finds NO affirmative fixed discount.
 * 3. Resolves integer-cent minimum spend (`minRequiredCents`) preserving strict `>` (`orders over €150` -> `15001` cents).
 * 4. Resolves market-scoped `maxSavingsCapEur` and flags contradictory `fixed > maxSavingsCapEur` promotions as ineligible.
 */
function resolveEffectivePromoCommercials(promo) {
  const title = String(promo?.title ?? '');
  const description = String(promo?.description ?? '');
  const terms = String(promo?.terms ?? '');
  const hasAnyText = Boolean(title.trim() || description.trim() || terms.trim());

  const { eurMinCents, eurMin, foreignMin } = extractMinSpendRequirements(title, description, terms);
  const structMinVal =
    promo?.minSpend != null && Number.isFinite(Number(promo.minSpend)) && Number(promo.minSpend) > 0
      ? Number(promo.minSpend)
      : null;
  const structMinCents = structMinVal != null ? toCents(structMinVal) : null;
  const effectiveMinSpendCents =
    structMinCents != null && eurMinCents != null
      ? Math.max(structMinCents, eurMinCents)
      : (structMinCents ?? eurMinCents);
  const effectiveMinSpend =
    effectiveMinSpendCents != null ? Number((effectiveMinSpendCents / 100).toFixed(2)) : null;

  const maxCapEur = extractMaxSavingsCapEurFromParts(title, description, terms);

  let discountType = promo?.discountType ?? promo?.discount_type ?? null;
  const rawVal = promo?.discountValue ?? promo?.discount_value ?? null;
  let discountValue = rawVal != null && Number.isFinite(Number(rawVal)) ? Number(rawVal) : null;

  let inferredForCapCheck = null;
  if (hasAnyText) {
    const inferred = inferScopedDeDiscount(title, description, terms);
    inferredForCapCheck = inferred;
    if (inferred.foreignOnlyDiscount) {
      return {
        eligible: false,
        discountType: null,
        discountValue: null,
        effectiveMinSpendCents,
        effectiveMinSpend,
        inlineEurMin: eurMin,
        inlineForeignMin: foreignMin,
        maxCapEur,
      };
    }

    const clauses = parseMarketScopedClauses(title, description, terms);
    const hasForeignDiscountClause = clauses.some(
      (c) => c.scope === 'foreign' && inferDiscountFromClauseText(stripExclusionsFromClauseBody(c.body)).type !== null,
    );
    const hasExplicitDeDiscountClause = clauses.some(
      (c) => c.scope === 'de' && inferDiscountFromClauseText(stripExclusionsFromClauseBody(c.body)).type !== null,
    );

    if ((hasForeignDiscountClause || hasExplicitDeDiscountClause) && inferred.type !== null && inferred.value != null) {
      // Multi-regional or explicit DE-headed discount text (`Österreich: 20% Rabatt. Deutschland: 10% Rabatt`): enforce the DE-scoped discount.
      discountType = inferred.type;
      discountValue = inferred.value;
    } else if (
      discountType === 'fixed' &&
      discountValue != null &&
      inferred.type === null &&
      eurMinCents != null &&
      Math.abs(toCents(discountValue) - eurMinCents) <= 1
    ) {
      // Guard against legacy rows where a spending instruction (`Voucher: spend €150 on everything`)
      // was erroneously persisted as a fixed discount equal to the spend threshold.
      return {
        eligible: false,
        discountType: null,
        discountValue: null,
        effectiveMinSpendCents,
        effectiveMinSpend,
        inlineEurMin: eurMin,
        inlineForeignMin: foreignMin,
        maxCapEur,
      };
    }
  }

  // Contradictory fixed discount exceeding explicit maximum savings cap (`20 € Rabatt` + `Maximaler Rabatt: €10`):
  // fail closed BOTH when structured discount fields are present AND after DB round-trip when ingest cleared them.
  const structuredContradictsCap =
    discountType === 'fixed' && discountValue != null && maxCapEur != null && toCents(discountValue) > toCents(maxCapEur);
  const textContradictsCap =
    inferredForCapCheck?.type === 'fixed' &&
    inferredForCapCheck.value != null &&
    maxCapEur != null &&
    toCents(inferredForCapCheck.value) > toCents(maxCapEur);
  if (structuredContradictsCap || textContradictsCap) {
    return {
      eligible: false,
      discountType: null,
      discountValue: null,
      effectiveMinSpendCents,
      effectiveMinSpend,
      inlineEurMin: eurMin,
      inlineForeignMin: foreignMin,
      maxCapEur,
    };
  }

  return {
    eligible: true,
    discountType,
    discountValue,
    effectiveMinSpendCents,
    effectiveMinSpend,
    inlineEurMin: eurMin,
    inlineForeignMin: foreignMin,
    maxCapEur,
  };
}

module.exports = {
  UNVERIFIED_OVERSIZED_TERMS_MARKER,
  MAX_STORED_PROMO_TEXT_CHARS,
  AMT_TOKEN,
  CUR_TOKEN,
  FOREIGN_CUR_TOKEN,
  collapsePromoWhitespace,
  ensureWellFormedUnicode,
  sliceWellFormedHead,
  sliceWellFormedTail,
  boundPromoTextPreservingTail,
  stampOversizedTermsMarker,
  normalizeLocalizedNumericTokens,
  parseGermanAmount,
  toCents,
  hasNonDeMarketRestriction,
  parseMarketScopedClauses,
  stripExclusionsFromClauseBody,
  extractApplicableDeExclusionSubjects,
  extractMinSpendRequirements,
  extractMaxSavingsCapEurFromParts,
  inferScopedDeDiscount,
  resolveEffectivePromoCommercials,
};
