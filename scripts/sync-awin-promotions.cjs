#!/usr/bin/env node
/**
 * AWIN Authorized Promotions & Revocation Sync.
 *
 * Polls AWIN's Promotions API for joined DE advertisers, normalizes voucher
 * codes and discounts, and enforces permanent revocation tombstones so
 * cancelled codes (e.g., XMAS12) stay revoked even if an upstream feed lags.
 *
 * Usage:
 *   node scripts/sync-awin-promotions.cjs [--dry-run] [--revoke-codes=19810:XMAS12]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { repairMojibake } = require('./lib/text-encoding.cjs');
const { matchAndUnlockAllowlistDeals } = require('./lib/promo-match.cjs');
const { isValidPostgrestPrintableId, quotePostgrestInValue } = require('./lib/product-id.cjs');

const IS_MAIN = require.main === module;

function loadEnvLocal() {
  const p = path.join(process.cwd(), '.env.local');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function parseRevokeArgs(argv) {
  const revoked = new Map(); // `${advertiserId}:${CODE}` -> true
  for (const arg of argv) {
    if (!arg.startsWith('--revoke-codes=')) continue;
    const items = arg.slice('--revoke-codes='.length).split(',').map((s) => s.trim()).filter(Boolean);
    for (const item of items) {
      const [adv, code] = item.split(':');
      if (adv && code) revoked.set(`${adv.trim()}:${code.trim().toUpperCase()}`, true);
    }
  }
  return revoked;
}

const AMT_TOKEN = '(\\d{1,3}(?:\\.\\d{3})+(?:,\\d{1,2})?|\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,6}(?:[.,]\\d{1,2})?)(?:,-)?';
const CUR_TOKEN = '(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))';
const FOREIGN_CUR_TOKEN = '(?:£|\\$|(?<![A-Za-zÄÖÜäöüß])(?:GBP|CHF|USD|PLN)(?![A-Za-zÄÖÜäöüß]))';
const SPEND_NOUN =
  '(?:Mindestbestellwert|Mindesteinkaufswert|Mindestumsatz|Mindestwarenwert|Bestellwert|Warenkorb(?:wert)?|Warenwert|Einkaufswert|Umsatz|MBW|MOV|min\\.?\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|minimum\\s*(?:order\\s*(?:value|amount|total)?|basket\\s*(?:value|amount|total)?|purchase\\s*(?:value|amount|total)?|cart\\s*(?:value|amount|total)?|spend(?:ing)?)|(?:order|basket|purchase|cart)\\s+(?:value|amount|total))';

const LOCALIZED_NUMBER_TOKEN_RE =
  /(?<!\d[.,]|\d)(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{1,2})(?!(?:\d|[.,]\d))/g;

function normalizeLocalizedNumericTokens(text) {
  return String(text || '').replace(LOCALIZED_NUMBER_TOKEN_RE, (tok) => {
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

const NEGATIVE_PREFIX_EXCLUSION_RE =
  /(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit)|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit)|ausgenommen|ausgeschlossen|\bau[ßs]er\b|\bexcludes?\b|\bexcept(?:\s+for)?\b|\bexcluding\b|\bnot\s+valid\s+(?:on|for)\b)\s*:?\s*[^\n.;!|]{2,260}/gi;
const NEGATIVE_POSTFIX_EXCLUSION_RE =
  /(?:^|[\n.;!|])\s*[^\n.;!|:]{2,160}?\s+\b(?:sind|ist|werden|bleiben|are|is)\b[^\n.;!|]{0,60}?\b(?:ausgeschlossen|ausgenommen|excluded)\b/gi;
const NEGATIVE_NO_DISCOUNT_ON_RE =
  /(?:^|[\n.;!|])\s*(?:auf|f[üu]r)\s+[^\n.;!|:]{2,160}?\s+(?:gibt\s+es\s+keine[nr]?|kein(?:e[nr]?)?)\s+(?:rabatt\w*|nachlass|gutschein\w*|abzug|preisvorteil)/gi;
const POSITIVE_SPEND_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:g[üu]ltig\b|einl[öo]sbar\b|anwendbar\b|nur\s+(?:g[üu]ltig|ab|bei)\b|erst\s+ab\b|mindest(?:bestell|einkaufs|umsatz|waren)\w*|mbw\b|mov\b|bestellwert\b|warenkorb(?:wert)?\b|einkaufswert\b|warenwert\b|min\.?\s*(?:spend|order|basket|purchase|cart)\b|minimum\s*(?:spend|order|basket|purchase|cart)\b|(?:order|basket|purchase|cart)\s+(?:value|amount|total)\b|(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+)?(?:\d|€|£|\$|(?:EUR|Euro|CHF|GBP|USD|PLN)\b|mindest|bestell|waren|einkaufs|mbw)))/gi;
const NEGATIVE_PREFIX_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\||\s[-–—]\s)\s*(?=(?:nicht\s+(?:einl[öo]sbar|g[üu]ltig|anwendbar|kombinierbar)?\s*(?:auf|f[üu]r|bei|mit|in)\b|gilt\s+nicht\s+(?:auf|f[üu]r|bei|mit|in)\b|ausgenommen\b|ausgeschlossen\b|au[ßs]er\b|excludes?\b|except(?:\s+(?:for|in))?\b|excluding\b|not\s+(?:valid\s+)?(?:on|for|in)\b))/gi;
const REGIONAL_CLAUSE_SPLIT_RE =
  /(?:,(?!\d)|\/|\||\s[-–—]\s)\s*(?=(?:(?:in|f[üu]r|for)\s+)?(?:deutschland|germany|[öo]sterreich|austria|schweiz|switzerland|uk|united\s+kingdom|gro[ßs]britannien|polen|poland|frankreich|france)\b)/gi;
const REGIONAL_CODE_COLON_SPLIT_RE =
  /(?:,(?!\d)|\/|\||\s[-–—]\s)\s*(?=(?:DE|AT|CH|UK|GB|PL|FR)\s*:)/g;
const POSITIVE_SPEND_TRAILING_COMMA_SPLIT_RE =
  /((?:\b(?:ab|bei|from)(?:\s+|(?=\d))(?:einem\s+)?(?:[^\n,;]|(?<=\d),(?=\d)){1,80}?(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro|CHF|GBP|USD|PLN)(?![A-Za-zÄÖÜäöüß])|£|\$|mindest\w*|mbw\b|mov\b|bestellwert\b|warenkorb\w*|warenwert\b|einkaufswert\b)|\b(?:mindest\w*|mbw|mov|bestellwert|warenkorb\w*|warenwert|einkaufswert|min(?:imum)?\s*(?:order|spend|basket|purchase|cart)(?:\s+(?:value|amount|total))?)\b(?:[^\n,;]|(?<=\d),(?=\d)){1,60}?\d(?:[^\n,;]|(?<=\d),(?=\d)){0,25}))\s*(?:,(?!\d)|\|)\s*/gi;

const DE_MARKET_EXCLUSION_WORD_RE =
  /\b(?:nicht(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|gilt\s+nicht|kein(?:e|en|er)?\s+(?:versand|lieferung|g[üu]ltigkeit|rabatt|gutschein)|ausgenommen|ausgeschlossen|au[ßs]er(?:halb)?(?:\s+von)?|exclud(?:es?|ed|ing)|except(?:\s+(?:for|in))?|not(?:\s+(?:valid|redeemable|applicable|available))?)\b(?:\s*[:,-])?\s*(?:(?:in|f[üu]r|nach|auf|to|for)\s+)?(?:(?:[öo]sterreich|austria|schweiz|switzerland)(?:\s*(?:,|\/|&|\bund\b|\band\b|\boder\b|\bor\b)\s*))*(?:(?:kunden|bestellungen|lieferungen|orders?|customers?)\s+(?:in|aus|nach|from|to)\s+)?(?:deutschland\w*|germany|[\w.-]{1,120}\.de)\b|\b(?:deutschland|germany)\s+(?:ist\s+|wird\s+|bleibt\s+|is\s+)?(?:ausgeschlossen|ausgenommen|excluded)\b/i;
const DE_MARKET_EXCLUSION_CODE_RE =
  /\b(?:[Nn]icht(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|[Gg]ilt\s+nicht|[Aa]usgenommen|[Aa]usgeschlossen|[Aa]u[ßs]er|[Ee]xclud(?:es?|ed|ing)|[Ee]xcept(?:\s+(?:for|in))?|[Nn]ot(?:\s+(?:valid|redeemable|applicable|available))?)\b(?:\s*[:,-])?\s*(?:(?:in|f[üu]r|nach|to|for)\s+)?(?:(?:AT|CH)(?:\s*(?:,|\/|&|\bund\b|\band\b|\boder\b|\bor\b)\s*))*DE\b|\bDE\s+(?:ist\s+|wird\s+|is\s+)?(?:ausgeschlossen|ausgenommen|excluded)\b/;

const NON_DE_ONLY_MARKET_RE =
  /\b(?:(?:(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\s+(?:g[üu]ltig|einl[öo]sbar|anwendbar|verf[üu]gbar))?|(?:g[üu]ltig|gilt|einl[öo]sbar|anwendbar)\s+(?:nur|exklusiv|ausschlie[ßs]lich))\s+(?:in|f[üu]r|bei)|only\s+(?:valid|redeemable|applicable)?\s*(?:in|for)|(?:valid|redeemable|applicable)\s+only\s+(?:in|for))\s+(?:(?:kunden|bestellungen|lieferungen)\s+(?:in|aus|nach)\s+)?(?:(?:der|die|das)\s+)?(?:schweiz|switzerland|[öo]sterreich|austria|uk|united\s+kingdom|gro[ßs]britannien|polen|poland|usa|united\s+states|\bch\b|\bat\b|\bgb\b)|(?:(?:nur|exklusiv|ausschlie[ßs]lich)(?:\s+g[üu]ltig)?|(?:g[üu]ltig|gilt)\s+(?:nur|exklusiv|ausschlie[ßs]lich))\s+auf\s+[\w.-]+\.(?:ch|at|co\.uk)\b)(?![^\n.;!]{0,60}\b(?:deutschland|germany|dach))/i;

function hasNonDeMarketRestriction(text) {
  const s = String(text || '');
  if (!s) return false;
  if (DE_MARKET_EXCLUSION_WORD_RE.test(s) || DE_MARKET_EXCLUSION_CODE_RE.test(s)) return true;
  if (!NON_DE_ONLY_MARKET_RE.test(s)) return false;
  // Cancel foreign-only lock only when an affirmative (non-negated) uppercase `DE` market code appears in the same sentence.
  if (/\b(?:und|and|oder|or|&|\/|,)\s*DE\b/.test(s)) return false;
  return true;
}

const UNVERIFIED_OVERSIZED_TERMS_MARKER = '[UNVERIFIED_OVERSIZED_TERMS]';

function segmentCommercialClauses(...parts) {
  const joined = parts
    .filter((p) => p !== null && p !== undefined && String(p).trim() !== '')
    .map(String)
    .join('\n')
    .replace(/\bz\.\s*b\./gi, 'zb')
    .replace(/\bu\.\s*a\./gi, 'ua')
    .replace(/\bd\.\s*h\./gi, 'dh')
    .replace(/\binkl\./gi, 'inkl')
    .replace(/\bexkl\./gi, 'exkl')
    .replace(/\bca\./gi, 'ca')
    .replace(/\bnr\./gi, 'nr')
    .replace(/\bmin\.(?=\s*(?:order|spend|basket|purchase|cart)\b)/gi, 'min');
  return normalizeLocalizedNumericTokens(joined)
    .replace(REGIONAL_CODE_COLON_SPLIT_RE, '\n')
    .replace(REGIONAL_CLAUSE_SPLIT_RE, '\n')
    .replace(POSITIVE_SPEND_CLAUSE_SPLIT_RE, '\n')
    .replace(NEGATIVE_PREFIX_CLAUSE_SPLIT_RE, '\n')
    .replace(POSITIVE_SPEND_TRAILING_COMMA_SPLIT_RE, '$1\n')
    .replace(/(?!(?<=\d)\s+[-–—]\s+(?=\d))\s+[-–—]\s+/g, '\n');
}

function stripNegativeSpendClauses(...parts) {
  return segmentCommercialClauses(...parts)
    .replace(NEGATIVE_PREFIX_EXCLUSION_RE, ' ')
    .replace(NEGATIVE_POSTFIX_EXCLUSION_RE, ' ')
    .replace(NEGATIVE_NO_DISCOUNT_ON_RE, ' ');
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

function classifyClauseMarketScope(clause) {
  const hasDe =
    /\b(?:deutschland\w*|germany|dach)\b/i.test(clause) ||
    /\bDE\b/.test(clause) ||
    /(?<=[A-Za-z0-9])\.de\b/i.test(clause);
  if (hasDe && !DE_MARKET_EXCLUSION_WORD_RE.test(clause) && !DE_MARKET_EXCLUSION_CODE_RE.test(clause)) {
    return 'de';
  }
  const hasForeignCountry =
    /(?:^|[^A-Za-zÄÖÜäöüß0-9])(?:[öo]sterreich\w*|austria\w*|schweiz\w*|switzerland|polen|poland|frankreich|france|italien|italy|spanien|spain|niederlande|netherlands|belgien|belgium|united\s+kingdom|gro[ßs]britannien|usa|united\s+states)\b/i.test(
      clause,
    ) ||
    /\b(?:AT|CH|UK|GB|PL|FR|IT|ES|NL|BE|US)\b/.test(clause) ||
    /(?<=[A-Za-z0-9])\.(?:at|ch|co\.uk|pl|fr)\b/i.test(clause);
  if (hasForeignCountry) return 'foreign';
  return 'global';
}

function extractEurAndForeignMinSpend(...parts) {
  const s = stripNegativeSpendClauses(...parts);
  const numEnd = '(?!\\d|[.,]\\d)';
  const eurMoney = `(?:${CUR_TOKEN}\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}\\s*${CUR_TOKEN})`;
  const eurMoneyOptional = `(?:${CUR_TOKEN}\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}(?!\\s*${FOREIGN_CUR_TOKEN})\\s*${CUR_TOKEN}?)`;
  const foreignMoney = `(?:(${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}\\s*(${FOREIGN_CUR_TOKEN}))`;
  const eurPatterns = [
    new RegExp(`\\b(?:ab|bei|from)(?:\\s+|(?=[\\d€]))(?:einem\\s+)?(?:${SPEND_NOUN}(?:\\s+(?:von|of))?\\s*:?\\s*)?${eurMoney}(?:\\s*${SPEND_NOUN})?`, 'gi'),
    new RegExp(`\\b(?:(?:on|for|f[üu]r|bei)\\s+)?(?:orders?|purchases?|baskets?|carts?|bestellungen?|eink(?:auf|[äa]ufe)n?)\\s+(?:over|above|from|of|[üu]ber|ab)\\s*:?\\s*${eurMoneyOptional}`, 'gi'),
    new RegExp(`\\b${SPEND_NOUN}\\b(?:\\s*(?:von|ab|of|from|[üu]ber|over|:|=|[-–]))*\\s*${eurMoneyOptional}`, 'gi'),
    new RegExp(`${eurMoney}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'),
  ];
  const foreignPatterns = [
    new RegExp(`\\b(?:ab|bei|from)(?:\\s+|(?=[\\d£$]))(?:einem\\s+)?(?:${SPEND_NOUN}(?:\\s+(?:von|of))?\\s*:?\\s*)?${foreignMoney}(?:\\s*${SPEND_NOUN})?`, 'gi'),
    new RegExp(`\\b(?:(?:on|for|f[üu]r|bei)\\s+)?(?:orders?|purchases?|baskets?|carts?|bestellungen?|eink(?:auf|[äa]ufe)n?)\\s+(?:over|above|from|of|[üu]ber|ab)\\s*:?\\s*${foreignMoney}`, 'gi'),
    new RegExp(`\\b${SPEND_NOUN}\\b(?:\\s*(?:von|ab|of|from|[üu]ber|over|:|=|[-–]))*\\s*${foreignMoney}`, 'gi'),
    new RegExp(`${foreignMoney}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'),
  ];

  const deFloors = [];
  const globalFloors = [];
  const foreignEurFloors = [];
  const clauses = s.split(/[\n.;!]+/);
  for (const clause of clauses) {
    if (!clause.trim()) continue;
    const scope = classifyClauseMarketScope(clause);
    for (const re of eurPatterns) {
      for (const m of clause.matchAll(re)) {
        const val = extractFirstCapturedAmount(m);
        if (val != null) {
          if (scope === 'de') deFloors.push(val);
          else if (scope === 'foreign') foreignEurFloors.push(val);
          else globalFloors.push(val);
        }
      }
    }
  }

  let eurMin = null;
  const applicableDeOrGlobal = [...deFloors, ...globalFloors];
  if (applicableDeOrGlobal.length > 0) {
    eurMin = Math.max(...applicableDeOrGlobal);
  } else if (foreignEurFloors.length > 0) {
    eurMin = Math.max(...foreignEurFloors);
  }

  const foreignMins = [];
  for (const re of foreignPatterns) {
    for (const m of s.matchAll(re)) {
      const hasForeignToken = m.slice(1).some((g) => g && /^(?:£|\$|GBP|CHF|USD|PLN)$/i.test(g.trim()));
      if (!hasForeignToken) continue;
      const val = extractFirstCapturedAmount(m);
      if (val != null) foreignMins.push(val);
    }
  }
  const foreignMin = foreignMins.length > 0 ? Math.max(...foreignMins) : null;
  return { eurMin, foreignMin };
}

function inferMinSpend(...parts) {
  const { eurMin, foreignMin } = extractEurAndForeignMinSpend(...parts);
  return eurMin != null ? eurMin : foreignMin;
}

function inferDiscount(...parts) {
  const raw = parts.filter((p) => p !== null && p !== undefined).map(String).join(' ');
  // Strip ambiguous numeric ranges ("10-15 € sparen", "5-10%") and price-VAT disclaimers ("inkl. 19% MwSt.", "zzgl. 19 % USt.") first.
  const withoutRanges = raw
    .replace(new RegExp(`\\b\\d+(?:[.,]\\d+)?\\s*[-–—]\\s*\\d+(?:[.,]\\d+)?\\s*(?:${CUR_TOKEN}|%)`, 'gi'), ' ')
    .replace(
      /\b(?:inkl(?:usive|\.)?|zzgl\.?|zuz(?:[üu]|ue)glich|exkl(?:usive|\.)?|incl(?:uding|\.)?|excl(?:uding|\.)?)\s*(?:\d{1,2}(?:[.,]\d{1,2})?\s*%\s*)?(?:mwst\.?|mehrwertsteuer|ust\.?|umsatzsteuer|vat)\b/gi,
      ' ',
    );

  // Special-case German "19% MwSt. / Mehrwertsteuer geschenkt" promotions (true net reduction = 1 - 1/1.19 = 15.97%).
  if (
    /\b19\s*%\s*(?:mwst\.?|mehrwertsteuer)(?:-anteil)?\s*(?:geschenkt|sparen|rabatt|erlassen)\b|\b(?:mwst\.?|mehrwertsteuer)(?:-anteil)?\s*(?:geschenkt|sparen|rabatt|erlassen)\b[^.\n]{0,25}?\b19\s*%|\b(?:schenken|erlassen|sparen|spare)\b[^.\n]{0,40}?\b19\s*%\s*(?:mwst\.?|mehrwertsteuer)\b/i.test(
      withoutRanges,
    )
  ) {
    return { type: 'percentage', value: 15.97 };
  }

  // Strip hero-banner "bis (zu) -?50%" ceilings, comparison/sale prices ("Jetzt nur 1.299 € statt 1.499 €"),
  // negative exclusions, max-savings caps, and ALL spend-threshold spans (irrespective of currency position or noun order)
  // before inferring savings.
  const normalizedForDiscount = normalizeLocalizedNumericTokens(
    withoutRanges.replace(/\bmin\.(?=\s*(?:order|spend|basket|purchase|cart)\b)/gi, 'min'),
  );
  const numEnd = '(?!\\d|[.,]\\d)';
  const anyCurMoney = `(?:(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}\\s*(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN}))`;
  const anyOptionalCurMoney = `(?:(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}\\s*(?:${CUR_TOKEN}|${FOREIGN_CUR_TOKEN})?)`;
  const eurMoney = `(?:${CUR_TOKEN}\\s*${AMT_TOKEN}${numEnd}|${AMT_TOKEN}${numEnd}\\s*${CUR_TOKEN})`;
  const cleaned = normalizedForDiscount
    .replace(NEGATIVE_PREFIX_EXCLUSION_RE, ' ')
    .replace(NEGATIVE_POSTFIX_EXCLUSION_RE, ' ')
    .replace(NEGATIVE_NO_DISCOUNT_ON_RE, ' ')
    .replace(
      new RegExp(
        `(?:\\b(?:bis\\s+zu\\s+)?(?:maximal|max\\.?)\\s*(?:rabatt|ersparnis)?(?:\\s+(?:von|of))?\\s*:?\\s*|\\b(?:maximaler?\\s+(?:rabatt|nachlass|abzug|ersparnis)|h(?:[öo]|oe)chstrabatt|max(?:imum)?\\s+(?:discount|savings?)|capped\\s+at)(?:\\s+(?:von|of))?\\s*:?\\s*)${anyCurMoney}`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(
        `${anyCurMoney}\\s*(?:maximal(?:er)?\\s*(?:rabatt|ersparnis|abzug)?|max\\.?\\s*(?:rabatt|ersparnis|discount)|h(?:[öo]|oe)chstrabatt)\\b`,
        'gi',
      ),
      ' ',
    )
    .replace(new RegExp(`\\b(?:bis(?:\\s+zu)?|up\\s+to)\\s*-?\\s*(?:${anyCurMoney}|${AMT_TOKEN}\\s*%)`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:jetzt\\s+nur|f(?:[üu]|ue)r\\s+nur|nur|for\\s+only)\\s*${anyCurMoney}`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:statt|uvp|was)\\s*${anyOptionalCurMoney}`, 'gi'), ' ')
    .replace(
      new RegExp(
        `\\b(?:ab|bei|from)(?:\\s+|(?=[\\d€£$]))(?:einem\\s+)?(?:${SPEND_NOUN}(?:\\s+(?:von|of))?\\s*:?\\s*)?${anyCurMoney}(?:\\s*${SPEND_NOUN})?`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(
        `\\b(?:(?:on|for|f[üu]r|bei)\\s+)?(?:orders?|purchases?|baskets?|carts?|bestellungen?|eink(?:auf|[äa]ufe)n?)\\s+(?:over|above|from|of|[üu]ber|ab)\\s*:?\\s*${anyOptionalCurMoney}`,
        'gi',
      ),
      ' ',
    )
    .replace(
      new RegExp(`\\b${SPEND_NOUN}\\b(?:\\s*(?:von|ab|of|from|[üu]ber|over|:|=|[-–]))*\\s*${anyOptionalCurMoney}`, 'gi'),
      ' ',
    )
    .replace(new RegExp(`${anyCurMoney}\\s*[-–]?\\s*\\b${SPEND_NOUN}\\b`, 'gi'), ' ');

  // 1. Explicit negative code amounts ("Exklusiver -15 € Code", "- €15") after stripping "Bis zu -50%" ceilings.
  const explicitNeg = cleaned.match(
    new RegExp(`(?:exklusiv\\w*\\s*|code\\s*:?\\s*)?(?<![0-9A-Za-z-])-\\s*${eurMoney}`, 'i'),
  );
  if (explicitNeg) {
    const v = extractFirstCapturedAmount(explicitNeg);
    if (v != null && v > 0) return { type: 'fixed', value: v };
  }

  // 2. Percentage discount (reject implausible > 70% claims and require leading boundary so "150%" never matches "50%").
  const pct = cleaned.match(/(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s*%/);
  if (pct) {
    const v = Number(pct[1].replace(',', '.'));
    if (Number.isFinite(v) && v > 0 && v <= 70) return { type: 'percentage', value: v };
    return { type: null, value: null };
  }

  const isFreeShipping = /\b(?:gratisversand|versandkostenfrei|kostenlose[nr]?\s+(?:versand|lieferung)|free\s+(?:shipping|delivery))\b/i.test(cleaned);
  const hasMonetaryDiscountCue =
    /\b(?:rabatt\w*|gutschein\w*|sparen|spare\b|ersparnis|abzug|preisvorteil|nachlass|coupon\b|voucher\b|discount\b|off\b|save\b|extra\b|code\b)\b/i.test(cleaned);

  if (isFreeShipping && !hasMonetaryDiscountCue) {
    return { type: 'free_shipping', value: 0 };
  }

  // 3. Fixed EUR discount requires locally associated affirmative discount language around the EUR amount
  // so generic "Gutschein:" / "Voucher:" prefixes before non-discount amounts can never fabricate savings.
  if (hasMonetaryDiscountCue) {
    const localFixedPatterns = [
      new RegExp(
        `${eurMoney}\\s*(?:extra[-\\s]*)?[-–]?\\s*(?:rabatt\\w*|sofortrabatt\\w*|gutschein\\w*|vorteilsgutschein\\w*|coupon\\w*|voucher\\b|sparen|ersparnis|abzug|preisvorteil|nachlass|geschenkt|g[üu]nstiger|reduziert|discount\\b|off\\b|savings?\\b|bonus\\b|(?:auf|f[üu]r|on)\\b)`,
        'i',
      ),
      new RegExp(
        `\\b(?:spare(?:n(?:\\s+sie)?)?|save|sichere\\s+dir|erhalte(?:n(?:\\s+sie)?)?|get)\\s+(?:jetzt\\s+|sofort\\s+|extra\\s+)*${eurMoney}`,
        'i',
      ),
      new RegExp(
        `\\b(?:rabatt\\w*|sofortrabatt\\w*|ersparnis|preisvorteil|nachlass|abzug|discount|savings?)\\s*(?:von|of|[üu]ber|im\\s+wert\\s+von)?\\s*:?\\s*${eurMoney}`,
        'i',
      ),
      new RegExp(
        `\\b(?:gutschein\\w*|voucher|coupon)\\s+(?:[üu]ber|im\\s+wert\\s+von|von|worth|of)\\s*${eurMoney}`,
        'i',
      ),
    ];
    for (const re of localFixedPatterns) {
      const m = cleaned.match(re);
      const v = extractFirstCapturedAmount(m);
      if (v != null && v > 0) return { type: 'fixed', value: v };
    }
  }

  if (isFreeShipping) return { type: 'free_shipping', value: 0 };
  return { type: null, value: null };
}

const MAX_STORED_PROMO_TEXT_CHARS = 32000;

function boundPromoTextPreservingTail(s) {
  if (s.length <= MAX_STORED_PROMO_TEXT_CHARS) return s;
  const suffix = `\n${UNVERIFIED_OVERSIZED_TERMS_MARKER}`;
  const tailBudget = 3900;
  const headBudget = MAX_STORED_PROMO_TEXT_CHARS - tailBudget - suffix.length - 1;
  return `${s.slice(0, headBudget)}\n${s.slice(-tailBudget)}${suffix}`;
}

function stampOversizedTermsMarker(cleanedTerms) {
  if (!cleanedTerms) return UNVERIFIED_OVERSIZED_TERMS_MARKER;
  if (cleanedTerms.includes(UNVERIFIED_OVERSIZED_TERMS_MARKER)) return cleanedTerms;
  const suffix = `\n${UNVERIFIED_OVERSIZED_TERMS_MARKER}`;
  if (cleanedTerms.length + suffix.length <= MAX_STORED_PROMO_TEXT_CHARS) {
    return `${cleanedTerms}${suffix}`;
  }
  const tailBudget = Math.min(3900, Math.floor(cleanedTerms.length / 2));
  const headBudget = MAX_STORED_PROMO_TEXT_CHARS - tailBudget - suffix.length - 1;
  return `${cleanedTerms.slice(0, headBudget)}\n${cleanedTerms.slice(-tailBudget)}${suffix}`;
}

function cleanTerms(rawTerms) {
  if (!rawTerms) return null;
  const s = String(rawTerms).trim();
  if (s.length < 3 || /^[-x.]+$/i.test(s)) return null;
  // Retain complete machine-readable commercial terms (up to 32 KB, preserving tail clauses if longer)
  // so newsletter gates, multi-buy conditions, exclusions, and savings caps past 2,000 chars are never lost.
  return boundPromoTextPreservingTail(s);
}

function parseValidTimestamp(rawTs) {
  if (rawTs == null) return { ok: true, iso: null };
  const s = String(rawTs).trim();
  if (!s) return { ok: true, iso: null };
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { ok: false, iso: null };
  return { ok: true, iso: s };
}

function normalizePromotion(raw, nowIso = new Date().toISOString()) {
  if (!raw || typeof raw !== 'object') return null;
  const promotionId = String(raw.promotionId ?? raw.id ?? '').trim();
  const advertiserId = String(raw.advertiser?.id ?? raw.advertiserId ?? '').trim();
  if (!promotionId || !advertiserId) return null;

  const rawCode = raw.voucher?.code ?? raw.voucherCode ?? null;
  const code = rawCode ? String(rawCode).trim() : null;
  const title = repairMojibake(String(raw.title || '')).trim();
  if (!title) return null;

  const parsedStart = parseValidTimestamp(raw.startDate ?? raw.startsAt ?? null);
  const parsedEnd = parseValidTimestamp(raw.endDate ?? raw.endsAt ?? null);
  if (!parsedStart.ok || !parsedEnd.ok) return null;

  const rawDescStr = raw.description != null ? String(raw.description) : '';
  const rawTermsStr = raw.terms != null ? String(raw.terms) : '';
  const repairedDesc = rawDescStr ? repairMojibake(rawDescStr) : null;
  const repairedRawTerms = rawTermsStr ? repairMojibake(rawTermsStr) : null;
  // Evaluate oversized status from raw untrimmed strings before `.trim()` or placeholder stripping.
  const hasOversizedText =
    rawTermsStr.length > MAX_STORED_PROMO_TEXT_CHARS ||
    rawDescStr.length > MAX_STORED_PROMO_TEXT_CHARS ||
    Boolean(repairedRawTerms && repairedRawTerms.length > MAX_STORED_PROMO_TEXT_CHARS) ||
    Boolean(repairedDesc && repairedDesc.length > MAX_STORED_PROMO_TEXT_CHARS);
  const cleanedTerms = cleanTerms(repairedRawTerms);
  const terms = hasOversizedText ? stampOversizedTermsMarker(cleanedTerms) : cleanedTerms;
  const fullText = [title, repairedDesc || ''].filter(Boolean).join('\n');
  const inferred = inferDiscount(fullText);
  const { eurMin, foreignMin } = extractEurAndForeignMinSpend(title, repairedDesc, repairedRawTerms);
  const inferredMinSpend = eurMin != null ? eurMin : foreignMin;
  const startsAt = parsedStart.iso;
  const endsAt = parsedEnd.iso;
  const isExpired = endsAt ? Date.parse(endsAt) < Date.parse(nowIso) : false;
  const advNameRaw = raw.advertiser?.name ?? raw.advertiserName ?? null;
  const advertiserName = advNameRaw ? repairMojibake(String(advNameRaw)).trim() : null;

  let discountType = null;
  let discountValue = null;
  if (raw.discountType && raw.discountValue != null) {
    discountType = String(raw.discountType).trim();
    discountValue = Number(raw.discountValue);
  } else if (raw.discountType && inferred.type === raw.discountType) {
    discountType = inferred.type;
    discountValue = inferred.value;
  } else {
    discountType = inferred.type;
    discountValue = inferred.value;
  }
  if (discountType === 'percentage' && (!Number.isFinite(discountValue) || discountValue <= 0 || discountValue > 70)) {
    discountType = null;
    discountValue = null;
  } else if (discountType === 'fixed' && (!Number.isFinite(discountValue) || discountValue <= 0)) {
    discountType = null;
    discountValue = null;
  }

  const structuredMin = raw.minSpend != null ? Number(raw.minSpend) : NaN;
  const validStructuredMin = Number.isFinite(structuredMin) && structuredMin > 0 ? structuredMin : null;
  let minSpend = null;
  if (eurMin != null && validStructuredMin != null) {
    minSpend = Math.max(eurMin, validStructuredMin);
  } else if (validStructuredMin != null) {
    minSpend = validStructuredMin;
  } else if (inferredMinSpend != null && Number.isFinite(inferredMinSpend) && inferredMinSpend > 0) {
    minSpend = inferredMinSpend;
  }

  const explicitRawCur = raw.currency ?? raw.voucher?.currency ?? raw.amountCurrency ?? null;
  let currency = explicitRawCur ? String(explicitRawCur).trim().toUpperCase() : null;
  const combinedCurrencyText = [title, repairedDesc || '', repairedRawTerms || ''].filter(Boolean).join('\n');
  let detectedForeignCur = null;
  if (/(?:£|(?<![A-Za-zÄÖÜäöüß])GBP(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText)) detectedForeignCur = 'GBP';
  else if (/(?<![A-Za-zÄÖÜäöüß])CHF(?![A-Za-zÄÖÜäöüß])/i.test(combinedCurrencyText)) detectedForeignCur = 'CHF';
  else if (/(?:\$|(?<![A-Za-zÄÖÜäöüß])USD(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText)) detectedForeignCur = 'USD';
  else if (/(?<![A-Za-zÄÖÜäöüß])PLN(?![A-Za-zÄÖÜäöüß])/i.test(combinedCurrencyText)) detectedForeignCur = 'PLN';

  const hasExplicitEurText = /(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText);
  const hasNonDeMarketLock = hasNonDeMarketRestriction(combinedCurrencyText);
  const hasUnpairedForeignMinSpend = foreignMin != null && eurMin == null;
  if (!currency) {
    currency = detectedForeignCur || (hasNonDeMarketLock ? 'NON_DE' : 'EUR');
  } else if (
    currency === 'EUR' &&
    ((detectedForeignCur && (!hasExplicitEurText || hasUnpairedForeignMinSpend || hasNonDeMarketLock)) ||
      (!detectedForeignCur && hasNonDeMarketLock))
  ) {
    // Reject mislabelled EUR rows whose actual monetary text or eligibility is foreign-only
    // (e.g. "10 € Rabatt" + "Nur für die Schweiz ab150CHF", "Nur gültig in Österreich ab 150 EUR").
    currency = detectedForeignCur || 'NON_DE';
  }

  if ((currency !== 'EUR' && discountType === 'fixed') || hasOversizedText) {
    discountType = null;
    discountValue = null;
  }

  return {
    promotion_id: promotionId,
    advertiser_id: advertiserId,
    advertiser_name: advertiserName,
    code,
    title,
    description: repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : null,
    discount_type: discountType,
    discount_value: discountValue,
    min_spend: minSpend,
    currency,
    attributable: Boolean(raw.voucher?.attributable === true || raw.attributable === true),
    deeplink: raw.urlTracking || raw.url || null,
    terms,
    starts_at: startsAt,
    ends_at: endsAt,
    status: isExpired ? 'expired' : 'active',
    source: 'awin_api',
    updated_at: nowIso,
  };
}

function mergeWithRevocations(incoming, existingRevokedRows = [], explicitRevocations = new Map(), nowIso = new Date().toISOString()) {
  const revokedIds = new Set();
  const revokedKeys = new Map(explicitRevocations);

  const advNamesById = new Map();
  for (const r of existingRevokedRows) {
    if (r.advertiser_id && r.advertiser_name) {
      advNamesById.set(String(r.advertiser_id), String(r.advertiser_name));
    }
    if (r.status !== 'revoked') continue;
    // Coded revocations bind permanently to `(advertiser_id, UPPER(code))` rather than upstream `promotion_id`
    // so if AWIN mutates promotion ID 1's code from `OLD` to `NEW`, `NEW` is not poisoned while `OLD` stays tombstoned.
    if (r.advertiser_id && r.code) {
      revokedKeys.set(`${String(r.advertiser_id)}:${String(r.code).trim().toUpperCase()}`, true);
    } else if (r.promotion_id) {
      revokedIds.add(String(r.promotion_id));
    }
  }
  for (const p of incoming) {
    if (p.advertiser_id && p.advertiser_name) {
      advNamesById.set(String(p.advertiser_id), String(p.advertiser_name));
    }
  }

  const revokedByAdv = new Map();
  for (const k of revokedKeys.keys()) {
    const sep = k.indexOf(':');
    if (sep <= 0) continue;
    const advId = k.slice(0, sep);
    const revCode = k.slice(sep + 1).trim();
    if (revCode.length < 3) continue;
    if (!revokedByAdv.has(advId)) revokedByAdv.set(advId, new Set());
    revokedByAdv.get(advId).add(revCode);
  }

  const mutableOut = [];
  const seenKeys = new Set();
  for (const p of incoming) {
    const key = p.code ? `${p.advertiser_id}:${p.code.toUpperCase()}` : null;
    if (key) seenKeys.add(key);
    const isRevoked = revokedIds.has(p.promotion_id) || (key ? revokedKeys.has(key) : false);

    let title = p.title;
    let description = p.description;
    if (!isRevoked && p.code) {
      const advRevoked = revokedByAdv.get(String(p.advertiser_id));
      if (advRevoked && advRevoked.size > 0) {
        const activeUpper = p.code.toUpperCase();
        for (const revCode of advRevoked) {
          if (revCode === activeUpper) continue;
          const escaped = revCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // Only rewrite positive redemption cues ("mit dem Code XMAS12", "Code: XMAS12") and never rewrite
          // invalidation notes ("XMAS12 ungültig", "ersetzt XMAS12").
          const positiveCueRe = new RegExp(
            `(\\b(?:mit\\s+(?:dem\\s+)?code|gutscheincode|rabattcode|coupon|code)\\s*:?\\s*)${escaped}(?![A-Za-z0-9])(?!\\s*(?:ung[üu]ltig|abgelaufen|storniert|deaktiviert|widerrufen|nicht\\b))`,
            'gi',
          );
          if (typeof title === 'string') title = title.replace(positiveCueRe, `$1${p.code}`);
          if (typeof description === 'string') description = description.replace(positiveCueRe, `$1${p.code}`);
        }
      }
    }

    mutableOut.push({
      ...p,
      title,
      description,
      status: isRevoked ? 'revoked' : p.status,
      updated_at: nowIso,
    });
  }

  // Emit dedicated permanent `revoked:<adv>:<CODE>` tombstones FIRST (ahead of mutable promotion rows)
  // so batch persistence commits every permanent revocation tombstone before overwriting any mutable promotion_id.
  const tombstones = [];
  for (const key of revokedKeys.keys()) {
    const sep = key.indexOf(':');
    if (sep <= 0) continue;
    const adv = key.slice(0, sep);
    const code = key.slice(sep + 1).trim().toUpperCase();
    if (!adv || !code) continue;
    const tombstoneId = `revoked:${adv}:${code}`;
    tombstones.push({
      promotion_id: tombstoneId,
      advertiser_id: adv,
      advertiser_name: advNamesById.get(String(adv)) || null,
      code,
      title: code,
      description: null,
      discount_type: null,
      discount_value: null,
      min_spend: null,
      currency: 'EUR',
      attributable: false,
      deeplink: null,
      terms: null,
      starts_at: null,
      ends_at: null,
      status: 'revoked',
      source: 'revocation_tombstone',
      updated_at: nowIso,
    });
  }

  const out = [...tombstones, ...mutableOut];

  // Deduplicate by promotion_id so a duplicate upstream entry never triggers Postgres 21000 in a single upsert chunk.
  const byId = new Map();
  for (const row of out) {
    const pid = String(row.promotion_id);
    const prev = byId.get(pid);
    if (!prev || row.status === 'revoked' || prev.status !== 'revoked') {
      byId.set(pid, prev && prev.status === 'revoked' && row.status !== 'revoked' ? prev : row);
    }
  }
  return [...byId.values()];
}

const TARGET_REGIONS = new Set(['DE', 'AT', 'CH']);

async function fetchDachJoinedAdvertiserIds(publisherId, token) {
  try {
    const res = await fetch(`https://api.awin.com/publishers/${publisherId}/programmes?relationship=joined`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list)) return null;
    const ids = new Set();
    for (const p of list) {
      const cc = String(p?.primaryRegion?.countryCode || '').toUpperCase();
      if (TARGET_REGIONS.has(cc)) ids.add(String(p.id));
    }
    return ids;
  } catch {
    return null;
  }
}

async function fetchPagedRest(supaUrl, pgHeaders, pathAndQuery) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${supaUrl}/rest/v1/${pathAndQuery}`, {
      headers: { ...pgHeaders, Range: `${from}-${from + 999}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to read ${pathAndQuery.split('?')[0]}: HTTP ${res.status} ${await res.text()}`);
    }
    const page = await res.json();
    out.push(...page);
    if (page.length < 1000) break;
  }
  // Deduplicate by promotion_id so a duplicate upstream entry never triggers Postgres 21000 in a single upsert chunk.
  const byId = new Map();
  for (const row of out) {
    const pid = String(row.promotion_id);
    const prev = byId.get(pid);
    if (!prev || row.status === 'revoked' || prev.status !== 'revoked') {
      byId.set(pid, prev && prev.status === 'revoked' && row.status !== 'revoked' ? prev : row);
    }
  }
  return [...byId.values()];
}

const PROMO_PAGE_SIZE = 200;
const MAX_PROMO_PAGES = 21;

async function fetchAwinPromotions(publisherId, token, regionCodes = ['DE', 'AT', 'CH'], fullRegionScope = true) {
  const all = [];
  const seenPromoIds = new Set();
  const observedTotals = new Set();
  let hasDuplicateIds = false;
  let invalidPaginationSeen = false;
  let complete = false;
  for (let page = 1; page <= MAX_PROMO_PAGES; page++) {
    const res = await fetch(`https://api.awin.com/publisher/${publisherId}/promotions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filters: {
          membership: 'joined',
          regionCodes,
          status: 'active',
          type: 'all',
        },
        pagination: { page, pageSize: PROMO_PAGE_SIZE },
      }),
    });
    if (!res.ok) {
      if (page === 1 && regionCodes.length > 1 && res.status === 400) {
        return fetchAwinPromotions(publisherId, token, ['DE'], false);
      }
      throw new Error(`AWIN promotions HTTP ${res.status}`);
    }
    const payload = await res.json();
    const list = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.promotions)
        ? payload.promotions
        : Array.isArray(payload)
          ? payload
          : null;
    if (!list) {
      complete = false;
      break;
    }
    for (const item of list) {
      all.push(item);
      const pid = String(item?.promotionId ?? item?.id ?? '').trim();
      if (pid) {
        if (seenPromoIds.has(pid)) hasDuplicateIds = true;
        seenPromoIds.add(pid);
      }
    }
    const rawTotal = payload?.pagination?.total;
    const hasExplicitTotal =
      (typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0) ||
      (typeof rawTotal === 'string' && /^\d+$/.test(rawTotal.trim()));
    const total = hasExplicitTotal ? Number(rawTotal) : NaN;
    if (Number.isFinite(total) && total >= 0) {
      observedTotals.add(total);
      if (observedTotals.size > 1 || total < seenPromoIds.size || total < all.length || (total === 0 && list.length > 0)) {
        // Conflicting or understated integer totals permanently disable retirement while continuing bounded retrieval.
        invalidPaginationSeen = true;
        complete = false;
      }
      if (list.length < PROMO_PAGE_SIZE) {
        // Only a short or empty lookahead page confirms end-of-stream; never stop on a full page even when seen === total.
        complete = !invalidPaginationSeen && !hasDuplicateIds && seenPromoIds.size === total && all.length === total;
        break;
      }
    } else {
      // Without an authoritative integer pagination.total on EVERY page, permanently disable retirement for this snapshot.
      invalidPaginationSeen = true;
      complete = false;
      if (list.length < PROMO_PAGE_SIZE) {
        break;
      }
    }
  }
  all._complete = complete && fullRegionScope && !hasDuplicateIds && !invalidPaginationSeen;
  return all;
}

function selectPromotionsToRetire({ snapshotComplete, dachIds, raw, merged, existingActive }) {
  if (!snapshotComplete) return { staleIds: [], skippedReason: 'incomplete_snapshot' };
  if (!(dachIds instanceof Set) || dachIds.size === 0) return { staleIds: [], skippedReason: 'missing_programme_scope' };
  const rawList = Array.isArray(raw) ? raw : [];
  const mergedList = Array.isArray(merged) ? merged : [];
  const activeList = Array.isArray(existingActive) ? existingActive : [];
  if (mergedList.length === 0 || activeList.length === 0) return { staleIds: [], skippedReason: 'empty_set' };

  // If upstream returned promotions for advertisers outside `dachIds`, verify whether `dachIds` omitted an advertiser
  // that already has active promotions in DB — never retire any promotion outside `dachIds` or still present in `raw`.
  const rawUpstreamIds = new Set(
    rawList.map((r) => String(r?.promotionId ?? r?.id ?? '').trim()).filter(Boolean),
  );
  const seenPromoIds = new Set(mergedList.map((m) => String(m?.promotion_id ?? '').trim()).filter(Boolean));

  const scopedExisting = [];
  for (const row of activeList) {
    const pid = String(row?.promotion_id || '').trim();
    const aid = row?.advertiser_id != null ? String(row.advertiser_id).trim() : '';
    if (!pid) continue;
    if (!aid) return { staleIds: [], skippedReason: 'missing_existing_advertiser_id' };
    if (!dachIds.has(aid)) continue;
    scopedExisting.push(pid);
  }
  if (scopedExisting.length === 0) return { staleIds: [], skippedReason: 'no_scoped_existing' };

  const staleIds = scopedExisting.filter(
    (id) => !seenPromoIds.has(id) && !rawUpstreamIds.has(id) && isValidPostgrestPrintableId(id),
  );
  // Guard ALL non-empty active sets (including singleton length === 1, where 1/1 = 100% >= 50%) against mass wipeout.
  if (staleIds.length >= scopedExisting.length * 0.5) {
    return { staleIds: [], skippedReason: 'mass_retirement_guard', candidateCount: staleIds.length, activeCount: scopedExisting.length };
  }
  return { staleIds, skippedReason: null };
}
function preparePromotionsSyncSnapshot(raw, dachIds = null, nowIso = new Date().toISOString()) {
  const list = Array.isArray(raw) ? raw : [];
  // Validate routing identifiers and uniqueness BEFORE regional filtering so missing or duplicate IDs
  // cannot silently disappear or masquerade as a complete upstream snapshot for retirement.
  let missingIdentityCount = 0;
  let duplicateIdentityCount = 0;
  const seenRawIds = new Set();
  for (const r of list) {
    const pid = String(r?.promotionId ?? r?.id ?? '').trim();
    const aid = String(r?.advertiser?.id ?? r?.advertiserId ?? '').trim();
    if (!pid || !aid) {
      missingIdentityCount++;
    } else if (seenRawIds.has(pid)) {
      duplicateIdentityCount++;
    } else {
      seenRawIds.add(pid);
    }
  }
  const scopedRaw = dachIds
    ? list.filter((r) => {
        const aid = String(r?.advertiser?.id ?? r?.advertiserId ?? '').trim();
        return Boolean(aid && dachIds.has(aid));
      })
    : list;
  const normalized = scopedRaw.map((r) => normalizePromotion(r, nowIso)).filter(Boolean);
  const droppedInvalid = missingIdentityCount + duplicateIdentityCount + (scopedRaw.length - normalized.length);
  const snapshotComplete = Boolean(
    raw &&
      raw._complete === true &&
      missingIdentityCount === 0 &&
      duplicateIdentityCount === 0 &&
      scopedRaw.length === normalized.length,
  );
  return { scopedRaw, normalized, missingIdentityCount, duplicateIdentityCount, droppedInvalid, snapshotComplete };
}

async function persistMergedPromotionsSafely(merged, upsertBatchFn, batchSize = 200) {
  const rows = Array.isArray(merged) ? merged : [];
  // Phase 1: commit all permanent revocation tombstones BEFORE mutating any upstream promotion_id rows,
  // guaranteeing an interrupted multi-batch sync can never erase a legacy code revocation.
  const tombstones = rows.filter((r) => r && r.source === 'revocation_tombstone');
  const mutableRows = rows.filter((r) => !r || r.source !== 'revocation_tombstone');
  for (let i = 0; i < tombstones.length; i += batchSize) {
    await upsertBatchFn(tombstones.slice(i, i + batchSize));
  }
  for (let i = 0; i < mutableRows.length; i += batchSize) {
    await upsertBatchFn(mutableRows.slice(i, i + batchSize));
  }
}

async function revalidatePromotionCaches({
  siteBase,
  cronSecret,
  requireAuth = false,
  tags = ['promotions', 'deals'],
  fetchFn = fetch,
} = {}) {
  const secret = String(cronSecret || '').trim();
  const base = String(siteBase || '').trim().replace(/\/+$/, '');
  if (!secret || !base) {
    if (requireAuth) {
      throw new Error('CRON_SECRET and APP_URL/NEXT_PUBLIC_SITE_URL are required to revalidate live promotion caches');
    }
    return { skipped: true, revalidatedTags: [] };
  }
  const res = await fetchFn(`${base}/api/refresh`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revalidateOnly: true, tags }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`cache revalidation POST ${base}/api/refresh failed: HTTP ${res.status} ${bodyText.slice(0, 200)}`);
  }
  const payload = await res.json().catch(() => null);
  const revalidatedTags = Array.isArray(payload?.revalidatedTags) ? payload.revalidatedTags : [];
  if (payload?.ok !== true || !tags.every((t) => revalidatedTags.includes(t))) {
    throw new Error(`cache revalidation response missing expected tags (${JSON.stringify(payload)})`);
  }
  return { skipped: false, revalidatedTags };
}
async function main() {
  loadEnvLocal();
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const explicitRevocations = parseRevokeArgs(argv);
  const publisherId = (process.env.AWIN_PUBLISHER_ID || '2951525').trim();
  const token = process.env.AWIN_API_TOKEN || '';
  const supaUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!token) {
    console.error('[promotions] AWIN_API_TOKEN is required.');
    process.exit(1);
  }
  if (!dryRun && (!supaUrl || !srk)) {
    console.error('[promotions] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --dry-run is set.');
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const [dachIds, raw] = await Promise.all([
    fetchDachJoinedAdvertiserIds(publisherId, token),
    fetchAwinPromotions(publisherId, token),
  ]);
  const { scopedRaw, normalized, droppedInvalid, snapshotComplete } = preparePromotionsSyncSnapshot(raw, dachIds, nowIso);
  if (droppedInvalid > 0) {
    console.warn(`[promotions] ${droppedInvalid} upstream promotion record(s) failed identity/field validation (scoped=${scopedRaw.length}) — retirement suppressed for safety`);
  }

  let existingRevoked = [];
  let existingActive = [];
  const pgHeaders = { apikey: srk, Authorization: `Bearer ${srk}` };
  if (supaUrl && srk) {
    existingRevoked = await fetchPagedRest(
      supaUrl,
      pgHeaders,
      'merchant_promotions?status=eq.revoked&select=promotion_id,advertiser_id,advertiser_name,code,status&order=promotion_id.asc',
    );
    existingActive = await fetchPagedRest(
      supaUrl,
      pgHeaders,
      'merchant_promotions?status=eq.active&source=eq.awin_api&select=promotion_id,advertiser_id&order=promotion_id.asc',
    );
  }

  const merged = mergeWithRevocations(normalized, existingRevoked, explicitRevocations, nowIso);
  console.log(`[promotions] fetched=${normalized.length} merged=${merged.length} revoked=${merged.filter((r) => r.status === 'revoked').length} dryRun=${dryRun}`);

  if (dryRun || !supaUrl || !srk) return;

  await persistMergedPromotionsSafely(merged, async (chunk) => {
    const res = await fetch(`${supaUrl}/rest/v1/merchant_promotions?on_conflict=promotion_id`, {
      method: 'POST',
      headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) throw new Error(`promotions upsert failed: HTTP ${res.status} ${await res.text()}`);
  });

  // Retire previously active AWIN promotions absent from a complete, full-region, fully-validated sync snapshot.
  const retirement = selectPromotionsToRetire({
    snapshotComplete,
    dachIds,
    raw,
    merged,
    existingActive,
  });
  if (retirement.skippedReason === 'mass_retirement_guard') {
    console.warn(
      `[promotions] skipping mass retirement (${retirement.candidateCount}/${retirement.activeCount} >= 50% drop) to guard against partial upstream response`,
    );
  } else if (retirement.staleIds.length > 0) {
    const { staleIds } = retirement;
    for (let i = 0; i < staleIds.length; i += 80) {
      const chunk = staleIds
        .slice(i, i + 80)
        .map((id) => quotePostgrestInValue(id, 'sync-awin-promotions'))
        .join(',');
      const expRes = await fetch(`${supaUrl}/rest/v1/merchant_promotions?promotion_id=in.(${encodeURIComponent(chunk)})&status=eq.active`, {
        method: 'PATCH',
        headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ status: 'expired', updated_at: nowIso }),
      });
      if (!expRes.ok) {
        throw new Error(`promotions retirement PATCH failed: HTTP ${expRes.status} ${await expRes.text()}`);
      }
    }
    console.log(`[promotions] retired ${staleIds.length} withdrawn promotions absent from feed`);
  }

  // Sample the live clock inside `matchAndUnlockAllowlistDeals` AFTER fetching promotions and deals
  // rather than reusing the pre-sync `nowIso` captured before upstream and database network I/O.
  const pm = await matchAndUnlockAllowlistDeals({
    supabaseUrl: supaUrl,
    serviceRoleKey: srk,
    dryRun: false,
  });
  console.log(`[promotions] promo-match: checked=${pm.checked} matched=${pm.matched} unlocked=${pm.unlocked} skippedStale=${pm.skippedStale} rehidden=${pm.rehidden}`);

  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const siteBase = (process.env.APP_URL || process.env.NEXT_PUBLIC_SITE_URL || 'https://dealradar.me')
    .trim()
    .replace(/\/+$/, '');
  const requireRevalidateAuth = process.env.GITHUB_ACTIONS === 'true';
  const reval = await revalidatePromotionCaches({
    siteBase,
    cronSecret,
    requireAuth: requireRevalidateAuth,
    tags: ['promotions', 'deals'],
  });
  if (!reval.skipped) {
    console.log(`[promotions] revalidated cache tags: ${reval.revalidatedTags.join(',')}`);
  }
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[promotions] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = {
  normalizePromotion,
  normalizeLocalizedNumericTokens,
  hasNonDeMarketRestriction,
  parseGermanAmount,
  inferDiscount,
  inferMinSpend,
  parseRevokeArgs,
  mergeWithRevocations,
  persistMergedPromotionsSafely,
  fetchAwinPromotions,
  preparePromotionsSyncSnapshot,
  selectPromotionsToRetire,
  revalidatePromotionCaches,
};
