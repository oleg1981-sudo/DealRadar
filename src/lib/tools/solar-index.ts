import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';

export interface SolarIndexRow {
  deal: NormalizedDeal;
  capacityWh: number;
  capacityKwh: number;
  effectivePrice: number;
  eurPerKwh: number;
  voucherCode: string | null;
  goUrl: string;
}

const STORAGE_KEYWORD_RE =
  /(?:\b(?:lifepo4|lfp|speicher|batterie\w*|akku\w*|powerstation\w*|battery|batteries)\b|balkonspeicher|solarspeicher|stromspeicher|heimspeicher|batteriespeicher|energiespeicher|zusatzakku|erweiterungsakku|solarbank)/i;

const NON_STORAGE_ACCESSORY_TITLE_RE =
  /\b(?:(?:mikro|micro)[-\s]*(?:wechselrichter\w*|inverter\w*)|solarkabel|anschlusskabel|verl[äa]ngerungskabel|halterung\w*|montageset\w*|solarhalterung\w*|laderegler|mppt[-\s]*laderegler)\b/i;

const EXPLICIT_STORAGE_BUNDLE_TITLE_RE =
  /(?:\b(?:mit|inkl(?:usive|\.)?|including)\s+[^/,\n]{0,40}\b(?:speicher\w*|batterie\w*|akku\w*|solarbank\w*)\b|\+\s*[^/,\n]{0,30}\b(?:speicher\w*|batterie\w*|akku\w*|solarbank\w*)\b)/i;

const BATTERY_FREE_OR_COMPAT_ONLY_RE =
  /\b(?:ohne\s+(?:batterie\w*|akku\w*|speicher\w*|stromspeicher\w*)|without\s+(?:battery|batteries|storage)|kompatibel\s+mit|passend\s+f[üu]r|zubeh[öo]r\s+f[üu]r|ersatzkabel\w*|wandhalterung\w*)\b/i;

const EXPANSION_CLAUSE_RE =
  /(?:(?:erweiterbar|ausbaubar|expandable|scalable)\b[^.\n,;()/]{0,60}?\d+(?:[.,]\d+)?\s*k?wh\b|\bbis\s+zu\s+\d+(?:[.,]\d+)?\s*k?wh\s*(?:erweiterbar|ausbaubar|gesamtkapazit[äa]t|max\.?\s*kapazit[äa]t)?\b|\bup\s+to\s+\d+(?:[.,]\d+)?\s*k?wh\s*(?:expandable|max(?:imum)?\s*capacity)\b)/gi;

const RATE_PER_PERIOD_RE =
  /(?:\bca\.?\s*|\betwa\s*|\brund\s*)?\d[\d.,]*\s*k?wh\s*(?:\/\s*(?:jahr|a|tag|monat|std|h)\b|\bpro\s+(?:jahr|tag|monat|stunde)\b)/gi;

const POSTFIX_YIELD_CLAUSE_RE =
  /(?:\bca\.?\s*)?\d[\d.,]*\s*k?wh(?:\s*\/\s*(?:jahr|a|tag)|\s+pro\s+(?:jahr|tag))?\s*(?:jahres(?:strom)?ertrag|stromertrag|energieertrag|gesamtertrag|tagesertrag|annual\s+(?:energy\s+)?yield|daily\s+yield)\b/gi;

const PREFIX_YIELD_CLAUSE_RE =
  /\b(?:jahres(?:strom)?ertrag|stromertrag|energieertrag|gesamtertrag|tagesertrag|ertrag(?:\s+pro\s+(?:jahr|tag))?|annual\s+(?:energy\s+)?yield|daily\s+yield)\b(?:[:\s=-]|ca\.|approx\.|max\.|bis\s+zu|von|etwa|rund){0,6}\s*\d[\d.,]*\s*k?wh\b/gi;

const MIN_CAPACITY_WH = 100;
const MAX_CAPACITY_WH = 100_000;
const MIN_PLAUSIBLE_EUR_PER_KWH = 60;
const MAX_PLAUSIBLE_EUR_PER_KWH = 2500;

function extractNominalVoltage(text: string): number | null {
  const m = text.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*v\b/i);
  if (!m) return null;
  const v = Number(m[1].replace(',', '.'));
  return Number.isFinite(v) && v >= 6 && v <= 96 ? v : null;
}

// Strip trailing "+ 2 Stück Solarpanel" / "inkl. 2 Stück Solarmodul" / "mit 2 Stück Tragetasche" accessory tails
// whenever the tail does NOT carry the storage unit's own Wh/kWh/Ah capacity or an explicit battery/storage noun
// (keeping "Plus" out of the alternation so "Explorer 1000 Plus 1264Wh 2er Set" retains its 2x pack multiplier).
// Match storage units ONLY when `speicher`, `batterie`, `akku`, `powerstation`, `solarbank`, `lifepo4`, or `lfp`
// is the rightmost head morpheme of the German compound word (allowing plural/pack inflections, never accessory heads
// like `Batterieanschlusskabel`, `Akku-Ladekabel`, `Batteriewandhalterung`, or `Akkutragetasche`).
const STORAGE_HEAD_STEM =
  '(?:[a-zäöüß0-9-]*(?:speicher|batterie|akku)(?:s|n|en|[-\\s]*(?:packs?|module?|bl[öo]cke?|einheit(?:en)?|systeme?))?|powerstation\\w*|solarbank\\w*|lifepo4|lfp)';

const ACCESSORY_PACK_TAIL_CLAUSE_RE = new RegExp(
  `(?:(?:\\b(?:inkl(?:usive|\\.)?|mit|including)\\b|\\+)\\s*(?![^/;\\n]*\\b(?:${STORAGE_HEAD_STEM}|\\d{1,5}(?:[.,]\\d{1,3})?\\s*k?wh|\\d{2,4}(?:[.,]\\d)?\\s*ah)\\b)[^/;\\n]*$)`,
  'i',
);

const NON_BATTERY_SPEC_QUALIFIERS =
  '(?:\\b(?:je(?:weils)?|[aà]|ca\\.?|inkl\\.?|mit|auf|zu|to|f[üu]r|fuer|und|akku|batterie|usb(?:[-\\s]*[abc234])?|typ[-\\s]*c|dc|ac|kfz|auto|car|zigarettenanz[üu]nder)\\b|\\d{1,3}(?:[.,]\\d)?(?:\\s*\\/\\s*\\d{1,3})?\\s*v(?:olt)?(?!\\s*[-/×x*]?\\s*(?:\\d{2,4}(?:[.,]\\d)?\\s*ah|\\d{1,5}(?:[.,]\\d{1,3})?\\s*k?wh)\\b)(?:[-\\s]+|\\b)|\\d{2,4}[-\\s]*w(?:p|att)?(?:[-\\s]+|\\b)|[a-z]{1,6}\\d{2,4}[a-z]?\\b|bifazial\\w*|full[-\\s]*black|monokristallin\\w*|polykristallin\\w*|glas[-\\s]*glas|glas[-\\s]*folie|flexibel\\w*|faltbar\\w*|n[-\\s]*type|topcon\\w*|schuko\\w*|\\d+(?:[.,]\\d+)?\\s*m\\b|\\d+\\s*mm2?\\b|[-\\s,/([\\]])*';

// Match any German compound word whose rightmost head noun is an accessory, cable, clamp, mount, charger, dock, box, inverter, or solar/PV/photovoltaic panel
// (never matching genuine `Batteriemodule` / `Speichermodule` as solar panels).
const NON_BATTERY_ACCESSORY_NOUNS =
  '(?:pv\\d{2,4}[a-z]?\\b|solarsaga\\w*|(?:solar|pv|photovoltaik)[-\\s]*modul\\w*|balkonkraftwerk\\w*|[a-zäöüß0-9-]*(?:kabel|klemme|polklemme|halter(?:ung)?|tester|w[äa]chter|ladeger[äa]t|laderegler|ladestation|wechselrichter|inverter|tasche|schutzh[üu]lle|h[üu]lle|abdeckung|geh[äa]use|gehaeuse|box|koffer|schalter|sicherung|stecker|adapter|montageset|montage|schraub|panel)\\w*|mc4\\b|parallel\\b|verbindbar\\b|in\\s+reihe\\b|mppt\\b)';

const NON_BATTERY_ACCESSORY_IN_PHRASE_RE = new RegExp(`(?:^|[^a-zäöüß0-9])${NON_BATTERY_ACCESSORY_NOUNS}`, 'i');
const PHRASE_HAS_STORAGE_UNIT_RE = /\b(?:\d{1,5}(?:[.,]\d{1,3})?\s*k?wh|\d{2,4}(?:[.,]\d)?\s*ah)\b/i;
const COUNTED_PHRASE_STORAGE_RE = new RegExp(
  `(?:^|[^a-zäöüß0-9])(?:${STORAGE_HEAD_STEM}|erweiterungsakku\\w*|zusatzakku\\w*)(?:$|[^a-zäöüß0-9])|\\b\\d{1,5}(?:[.,]\\d{1,3})?\\s*k?wh\\b|\\b\\d{2,4}(?:[.,]\\d)?\\s*ah\\b`,
  'i',
);

const STORAGE_COUNT_TARGET_NOUN_RE = new RegExp(
  `^\\s*[-\\s,/]*\\b(?:${STORAGE_HEAD_STEM}\\b|\\d{1,2}(?:[.,]\\d)?\\s*v\\s*[-/×x*]?\\s*(?:\\d{2,4}(?:[.,]\\d)?\\s*ah|\\d{1,5}(?:[.,]\\d{1,3})?\\s*k?wh)\\b|\\d{1,5}(?:[.,]\\d{1,3})?\\s*k?wh\\b|\\d{2,4}(?:[.,]\\d)?\\s*ah\\b)`,
  'i',
);

const PIECE_COUNT_END_OF_CLAUSE_RE = /^\s*(?:$|[.,;|)/!]|[-–—]\s)/;

const NON_BATTERY_COUNT_FOLLOW_RE = new RegExp(
  `^\\s*${NON_BATTERY_SPEC_QUALIFIERS}${NON_BATTERY_ACCESSORY_NOUNS}`,
  'i',
);

const NON_BATTERY_COUNT_PRECEDE_RE = new RegExp(
  `${NON_BATTERY_ACCESSORY_NOUNS}\\s*${NON_BATTERY_SPEC_QUALIFIERS}$`,
  'i',
);

function extractExplicitAggregateWh(text: string): number | null {
  const m =
    text.match(
      /\b(?:gesamtkapazit[äa]t|gesamtenergie|systemkapazit[äa]t|total\s+(?:energy|capacity))\s*:?\s*(?:ca\.?\s*)?(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\b/i,
    ) ??
    text.match(
      /(?<![\d.,])(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\s*(?:gesamtkapazit[äa]t|gesamtenergie|systemkapazit[äa]t|total\s+(?:energy|capacity))\b/i,
    );
  if (!m) return null;
  const mult = m[2].toLowerCase() === 'kwh' ? 1000 : 1;
  const wh = Math.round(Number(m[1].replace(',', '.')) * mult);
  return Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH ? wh : null;
}

function extractPackCountMultiplier(text: string): number | null {
  // Strip trailing "+ 2 Stück Solarpanel" / "inkl. 2 Stück Solarmodul" accessory tails (without touching
  // model names like "Explorer 1000 Plus") and inspect both preceding and following non-battery tokens
  // (including intervening wattage specs like "2 Stück 400W Solarmodule").
  const primaryClause = text.replace(ACCESSORY_PACK_TAIL_CLAUSE_RE, ' ');
  const patterns = [
    /(?<![\d.,])([2-9]|1[0-6])\s*er[-\s]*(?:set|pack|paket|bundle|packung)\b/gi,
    /\(\s*([2-9]|1[0-6])\s*(?:st(?:[üu]|ue)ck|stk|pcs)\b\.?\s*\)/gi,
    /(?<![\d.,])([2-9]|1[0-6])\s*(?:st(?:[üu]|ue)ck|stk|pcs)\b\.?/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(primaryClause)) !== null) {
      const after = primaryClause.slice(m.index + m[0].length, m.index + m[0].length + 95);
      const before = primaryClause.slice(Math.max(0, m.index - 65), m.index);
      if (NON_BATTERY_COUNT_FOLLOW_RE.test(after) || NON_BATTERY_COUNT_PRECEDE_RE.test(before)) continue;
      // Inspect the full counted noun phrase up to the next clause delimiter: if the counted phrase names an
      // accessory head noun (e.g. "2 Stück Akku USB-C auf USB-C Ladekabel", "2er Set 400W Photovoltaikmodule")
      // without its own Wh/kWh/Ah capacity, never multiply battery capacity.
      const countedPhrase =
        after.split(/[,;+|/()\n]|\s+[-–—]\s+|\b(?:inkl(?:usive|\.)?|mit|including)\b/i, 1)[0] || '';
      if (NON_BATTERY_ACCESSORY_IN_PHRASE_RE.test(countedPhrase) && !PHRASE_HAS_STORAGE_UNIT_RE.test(countedPhrase)) {
        continue;
      }
      // Require positive storage binding for BOTH piece counts (`N Stück`) AND set counts (`Ner Set`):
      // multiply battery capacity only when the count terminates the storage clause ("Jackery Explorer 1000 Plus
      // 1264Wh 2er Set", "LiFePO4 12V 100Ah (2 Stück)"), immediately precedes a storage noun / V / Wh / kWh / Ah unit,
      // or its counted phrase names a storage head or unit before the next delimiter ("2er Set EcoFlow Delta 2
      // Powerstation 1024Wh"). Open-world accessories ("2er Set 400W Photovoltaikmodule") never multiply.
      if (
        !PIECE_COUNT_END_OF_CLAUSE_RE.test(after) &&
        !STORAGE_COUNT_TARGET_NOUN_RE.test(after) &&
        !COUNTED_PHRASE_STORAGE_RE.test(countedPhrase)
      ) {
        continue;
      }
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 2 && n <= 16) return n;
    }
  }
  return null;
}

function parseSingleSegmentWh(segment: string, fallbackVoltage: number | null = null): number | null {
  // 0. Explicit aggregate/total capacity ("Gesamtkapazität 2400 Wh", "2,4 kWh Gesamtkapazität", "Total capacity 5120Wh")
  // already states the combined multipack total and must NEVER be multiplied again by `packMult`.
  const explicitTotalWh = extractExplicitAggregateWh(segment);
  if (explicitTotalWh !== null) return explicitTotalWh;

  const packMult = extractPackCountMultiplier(segment) ?? 1;

  // Helper: single-unit V * Ah baseline when present in the same segment, used to detect when an explicit
  // Wh/kWh number already reflects the multipack total (e.g. "12V 100Ah 2er Set, 2400 Wh").
  const vaProbe =
    segment.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i) ??
    segment.match(/(?<![\d.,])(\d{2,4}(?:[.,]\d)?)\s*ah\s*[-/×x*]?\s*(\d{1,2}(?:[.,]\d)?)\s*v\b/i);
  const singleVaWh = vaProbe
    ? Number(vaProbe[1].replace(',', '.')) * Number(vaProbe[2].replace(',', '.'))
    : null;

  // 1. Explicit nominal rating ("9.6 kWh Nennwert", "9,6 kWh Nennkapazität")
  const nominalMatch = segment.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d{1,3})?)\s*kwh\s*(?:nennwert|nennkapazit[äa]t)\b/i);
  if (nominalMatch) {
    const wh = Math.round(Number(nominalMatch[1].replace(',', '.')) * 1000);
    if (Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }

  // 2. Multipack N x <capacity> (Wh | kWh), e.g. "2 x 2,56 kWh", "4x 1280 Wh", or "2,56 kWh x 2"
  const multiPrefix = segment.match(/(?<![\d.,])([2-9]|1[0-6])\s*[x×*]\s*(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\b/i);
  if (multiPrefix) {
    const count = Number(multiPrefix[1]);
    const unitVal = Number(multiPrefix[2].replace(',', '.'));
    const mult = multiPrefix[3].toLowerCase() === 'kwh' ? 1000 : 1;
    const wh = Math.round(count * unitVal * mult);
    if (Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }
  const multiPostfix = segment.match(/(?<![\d.,])(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\s*[x×*]\s*([2-9]|1[0-6])\b/i);
  if (multiPostfix) {
    const unitVal = Number(multiPostfix[1].replace(',', '.'));
    const mult = multiPostfix[2].toLowerCase() === 'kwh' ? 1000 : 1;
    const count = Number(multiPostfix[3]);
    const wh = Math.round(count * unitVal * mult);
    if (Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }

  // 3. Multipack N x <V>V <Ah>Ah (e.g., "2x 12V 100Ah", "LiFePO4 2 x 12,8V 100Ah") — must precede single Wh/kWh/V*Ah
  const multiVoltAh = segment.match(
    /(?<![\d.,vV])([2-9]|1[0-6])\s*[x×*]\s*(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i,
  );
  if (multiVoltAh) {
    const count = Number(multiVoltAh[1]);
    const v = Number(multiVoltAh[2].replace(',', '.'));
    const ah = Number(multiVoltAh[3].replace(',', '.'));
    const wh = Math.round(count * v * ah);
    if (v >= 6 && v <= 96 && Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }

  // 4. Explicit Wh (e.g., "1280 Wh", "2048Wh"), scaled by explicit pack multiplier only when Wh is per-unit
  const whMatch = segment.match(/(?<![\d.,])(\d{3,5}(?:[.,]\d+)?)\s*wh\b/i);
  if (whMatch) {
    const rawWh = Number(whMatch[1].replace(',', '.'));
    const alreadyTotal = singleVaWh != null && singleVaWh > 0 && rawWh >= singleVaWh * 1.7;
    const val = alreadyTotal ? rawWh : rawWh * packMult;
    if (Number.isFinite(val) && val >= MIN_CAPACITY_WH && val <= MAX_CAPACITY_WH) return Math.round(val);
  }

  // 5. Explicit kWh (e.g., "2.56 kWh", "7.2 kWh", "28.8 kWh"), scaled by explicit pack multiplier only when kWh is per-unit
  const kwhMatch = segment.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d{1,3})?)\s*kwh\b/i);
  if (kwhMatch) {
    const rawWh = Number(kwhMatch[1].replace(',', '.')) * 1000;
    const alreadyTotal = singleVaWh != null && singleVaWh > 0 && rawWh >= singleVaWh * 1.7;
    const val = alreadyTotal ? rawWh : rawWh * packMult;
    if (Number.isFinite(val) && val >= MIN_CAPACITY_WH && val <= MAX_CAPACITY_WH) return Math.round(val);
  }

  // 6. Multipack N x <Ah>Ah combined with voltage (e.g., "12V ... 4 x 200Ah" or "(2x300Ah)" with 12V base)
  const voltage = extractNominalVoltage(segment) ?? fallbackVoltage;
  const multiAh = segment.match(/(?<![\d.,vV])([2-9]|1[0-6])\s*[x×*]\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i);
  if (voltage != null && multiAh) {
    const count = Number(multiAh[1]);
    const ah = Number(multiAh[2].replace(',', '.'));
    const wh = Math.round(count * voltage * ah);
    if (Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }

  // 7. Single Volt x Ah (e.g., "12V 100Ah", "12,8V 200Ah", "24V-100Ah", "48V / 100Ah"), scaled by pack multiplier ("2er Set", "4 Stück")
  const vaMatch =
    segment.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i) ??
    segment.match(/(?<![\d.,])(\d{2,4}(?:[.,]\d)?)\s*ah\s*[-/×x*]?\s*(\d{1,2}(?:[.,]\d)?)\s*v\b/i);
  if (vaMatch) {
    const first = Number(vaMatch[1].replace(',', '.'));
    const second = Number(vaMatch[2].replace(',', '.'));
    const wh = Math.round(first * second * packMult);
    if (Number.isFinite(wh) && wh >= MIN_CAPACITY_WH && wh <= MAX_CAPACITY_WH) return wh;
  }

  return null;
}

export function parseEnergyWh(text: string): number | null {
  const raw = String(text || '');
  if (!raw) return null;

  // Strip maximum-expansion and annual/daily-yield marketing clauses (including "1.250 kWh/Jahr")
  // before extracting battery storage capacity.
  const s = raw
    .replace(EXPANSION_CLAUSE_RE, ' ')
    .replace(POSTFIX_YIELD_CLAUSE_RE, ' ')
    .replace(PREFIX_YIELD_CLAUSE_RE, ' ')
    .replace(RATE_PER_PERIOD_RE, ' ')
    .replace(/(?<![\d.,])(\d{1,2})\.(\d{3})(\s*wh\b)/gi, '$1$2$3');

  const baseVoltage = extractNominalVoltage(s);

  // Priority A: Shopify selected variant suffix after ` / ` (e.g. "Core Mini - 12V 300Ah 3,6kWh ... / 7.2 kWh (2x300Ah)").
  if (s.includes('/')) {
    const slashParts = s.split(/\s+\/\s+/);
    if (slashParts.length >= 2) {
      for (let i = slashParts.length - 1; i >= 1; i--) {
        const variantWh = parseSingleSegmentWh(slashParts[i], baseVoltage);
        if (variantWh !== null) return variantWh;
      }
    }
  }

  // Priority A2: Explicit aggregate/total capacity ("Gesamtkapazität 2560 Wh", "Total capacity 5120Wh")
  // must take precedence BEFORE whole-title multiplier shortcuts (`2 x 12V 100Ah` nominal 2400 Wh vs actual 2560 Wh LiFePO4).
  const explicitTotalWh = extractExplicitAggregateWh(s);
  if (explicitTotalWh !== null) return explicitTotalWh;

  // Priority A3: "<base storage> + <additional storage>" bundles ("Powerstation 1024Wh + 2er Set Erweiterungsakku 1024Wh")
  // sum every '+' segment that independently states a storage capacity AND names a storage unit, provided the base
  // segment carries its own capacity. Accessory tails without capacity ("+ 2 Stück Solarpanel") leave the base as is.
  const plusParts = s.split(/\s\+\s/);
  if (plusParts.length >= 2) {
    const baseWh = parseSingleSegmentWh(plusParts[0], baseVoltage);
    if (baseWh !== null) {
      let total = baseWh;
      let addedStorage = false;
      for (const tail of plusParts.slice(1)) {
        if (!STORAGE_KEYWORD_RE.test(tail) || NON_BATTERY_ACCESSORY_IN_PHRASE_RE.test(tail)) continue;
        const tailWh = parseSingleSegmentWh(tail, baseVoltage);
        if (tailWh !== null) {
          total += tailWh;
          addedStorage = true;
        }
      }
      if (addedStorage && total >= MIN_CAPACITY_WH && total <= MAX_CAPACITY_WH) return total;
    }
  }

  // Priority B: Explicit bundle-total clause with parenthesized multipack proof (e.g. "- 5.12 kWh (4x100Ah)").
  const bundleClauseMatch = s.match(
    /(?<![\d.,])(\d{1,2}(?:[.,]\d{1,3})?)\s*kwh\s*\(\s*(?:[2-9]|1[0-6])\s*[x×*]\s*\d{2,4}(?:[.,]\d)?\s*ah\b[^)]*\)/i,
  );
  if (bundleClauseMatch) {
    const bundleWh = Math.round(Number(bundleClauseMatch[1].replace(',', '.')) * 1000);
    if (Number.isFinite(bundleWh) && bundleWh >= MIN_CAPACITY_WH && bundleWh <= MAX_CAPACITY_WH) {
      return bundleWh;
    }
  }

  // Priority C: If an explicit multipack `N x <Ah>Ah` (e.g. "12V ... 4 x 200Ah" or "(2x300Ah)") appears alongside
  // a single-unit base spec, prefer the multipack total before falling back to the first single-unit spec.
  const multiKwhAnywhere =
    s.match(/(?<![\d.,])([2-9]|1[0-6])\s*[x×*]\s*(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\b/i) ??
    s.match(/(?<![\d.,])(\d{1,5}(?:[.,]\d{1,3})?)\s*(kwh|wh)\s*[x×*]\s*([2-9]|1[0-6])\b/i);
  if (multiKwhAnywhere) {
    const multiWh = parseSingleSegmentWh(multiKwhAnywhere[0], baseVoltage);
    if (multiWh !== null) return multiWh;
  }

  const multiVoltAhAnywhere = s.match(
    /(?<![\d.,vV])([2-9]|1[0-6])\s*[x×*]\s*(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i,
  );
  if (multiVoltAhAnywhere) {
    const count = Number(multiVoltAhAnywhere[1]);
    const v = Number(multiVoltAhAnywhere[2].replace(',', '.'));
    const ah = Number(multiVoltAhAnywhere[3].replace(',', '.'));
    const multiWh = Math.round(count * v * ah);
    if (v >= 6 && v <= 96 && Number.isFinite(multiWh) && multiWh >= MIN_CAPACITY_WH && multiWh <= MAX_CAPACITY_WH) {
      return multiWh;
    }
  }

  const multiAhAnywhere = s.match(/(?<![\d.,vV])([2-9]|1[0-6])\s*[x×*]\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i);
  if (baseVoltage != null && multiAhAnywhere) {
    const count = Number(multiAhAnywhere[1]);
    const ah = Number(multiAhAnywhere[2].replace(',', '.'));
    const multiWh = Math.round(count * baseVoltage * ah);
    if (Number.isFinite(multiWh) && multiWh >= MIN_CAPACITY_WH && multiWh <= MAX_CAPACITY_WH) {
      return multiWh;
    }
  }

  return parseSingleSegmentWh(s, baseVoltage);
}

export function buildSolarIndexRows(
  deals: NormalizedDeal[],
  promotionsByMerchant: Map<string, MerchantPromotion[]> = new Map(),
  baseUrl = 'https://dealradar.me',
): SolarIndexRow[] {
  const rows: SolarIndexRow[] = [];
  for (const deal of deals) {
    if (deal.hidden || deal.salePrice < 50) continue;
    if (String(deal.currency || 'EUR').trim().toUpperCase() !== 'EUR') continue;
    if (BATTERY_FREE_OR_COMPAT_ONLY_RE.test(deal.productName)) continue;
    if (
      NON_STORAGE_ACCESSORY_TITLE_RE.test(deal.productName) &&
      !EXPLICIT_STORAGE_BUNDLE_TITLE_RE.test(deal.productName)
    ) {
      continue;
    }
    const text = `${deal.productName} ${deal.description || ''}`;
    if (!STORAGE_KEYWORD_RE.test(text)) continue;

    const attrCapacity = deal.feedAttrs ? Object.values(deal.feedAttrs).join(' ') : '';
    const capacityWh =
      parseEnergyWh(deal.productName) ??
      parseEnergyWh(attrCapacity) ??
      parseEnergyWh(deal.description || '');
    if (!capacityWh) continue;

    const promos = deal.merchantId ? promotionsByMerchant.get(deal.merchantId) ?? [] : [];
    const offer = resolveVerifiedOffer({ deal, promotions: promos, baseUrl });
    const capacityKwh = Number((capacityWh / 1000).toFixed(2));
    const eurPerKwh = Number((offer.effectivePrice / (capacityWh / 1000)).toFixed(2));
    if (!Number.isFinite(eurPerKwh) || eurPerKwh < MIN_PLAUSIBLE_EUR_PER_KWH || eurPerKwh > MAX_PLAUSIBLE_EUR_PER_KWH) {
      continue;
    }

    rows.push({
      deal,
      capacityWh,
      capacityKwh,
      effectivePrice: offer.effectivePrice,
      eurPerKwh,
      voucherCode: offer.bestVoucher?.code ?? null,
      goUrl: offer.goUrl('tool'),
    });
  }

  return rows.sort((a, b) => a.eurPerKwh - b.eurPerKwh || a.effectivePrice - b.effectivePrice);
}
