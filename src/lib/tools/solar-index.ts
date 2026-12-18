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
  /(?:\b(?:lifepo4|speicher|batterie|akku|powerstation|solar|wechselrichter)\b|balkonspeicher|solarspeicher|stromspeicher|heimspeicher|batteriespeicher|energiespeicher|zusatzakku|solarbank)/i;

const EXPANSION_CLAUSE_RE =
  /(?:(?:erweiterbar|ausbaubar|expandable|scalable)\b[^.\n,;()]{0,60}?\d+(?:[.,]\d+)?\s*k?wh\b|\bbis\s+zu\s+\d+(?:[.,]\d+)?\s*k?wh\s*(?:erweiterbar|ausbaubar|gesamtkapazit[äa]t|max\.?\s*kapazit[äa]t)?\b|\bup\s+to\s+\d+(?:[.,]\d+)?\s*k?wh\s*(?:expandable|max(?:imum)?\s*capacity)\b)/gi;

const POSTFIX_YIELD_CLAUSE_RE =
  /(?:\bca\.?\s*)?\d[\d.,]*\s*k?wh(?:\s*\/\s*(?:jahr|a|tag)|\s+pro\s+(?:jahr|tag))?\s*(?:jahres(?:strom)?ertrag|stromertrag|energieertrag|gesamtertrag|tagesertrag|annual\s+(?:energy\s+)?yield|daily\s+yield)\b/gi;

const PREFIX_YIELD_CLAUSE_RE =
  /\b(?:jahres(?:strom)?ertrag|stromertrag|energieertrag|gesamtertrag|tagesertrag|ertrag(?:\s+pro\s+(?:jahr|tag))?|annual\s+(?:energy\s+)?yield|daily\s+yield)\b(?:[:\s=-]|ca\.|approx\.|max\.|bis\s+zu|von|etwa|rund){0,6}\s*\d[\d.,]*\s*k?wh\b/gi;

export function parseEnergyWh(text: string): number | null {
  const raw = String(text || '');
  if (!raw) return null;

  // Strip maximum-expansion and annual-yield marketing clauses (both postfix "1.200 kWh Jahresertrag"
  // and prefix "Jahresertrag ca. 1.250 kWh") before extracting battery storage capacity.
  const s = raw
    .replace(EXPANSION_CLAUSE_RE, ' ')
    .replace(POSTFIX_YIELD_CLAUSE_RE, ' ')
    .replace(PREFIX_YIELD_CLAUSE_RE, ' ')
    .replace(/(?<![\d.,])(\d{1,2})\.(\d{3})(\s*wh\b)/gi, '$1$2$3');

  // Prefer explicit Wh first (e.g., "1280 Wh", "2048Wh") so exact Wh capacity beats coarse kWh prose.
  const whMatch = s.match(/(?<![\d.,])(\d{3,5}(?:[.,]\d+)?)\s*wh\b/i);
  if (whMatch) {
    const val = Number(whMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 100 && val <= 50_000) return Math.round(val);
  }

  // Match explicit kWh (e.g., "2.56 kWh", "5,12kWh", "1.024 kWh") — must not slice trailing digits of "1250 kWh".
  const kwhMatch = s.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d{1,3})?)\s*kwh\b/i);
  if (kwhMatch) {
    const val = Number(kwhMatch[1].replace(',', '.')) * 1000;
    if (Number.isFinite(val) && val >= 100 && val <= 50_000) return Math.round(val);
  }

  // Match Volt x Ah (e.g., "12V 100Ah", "12,8V 200Ah", "24V-100Ah", "48V / 100Ah")
  const vaMatch =
    s.match(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i) ??
    s.match(/(?<![\d.,])(\d{2,4}(?:[.,]\d)?)\s*ah\s*[-/×x*]?\s*(\d{1,2}(?:[.,]\d)?)\s*v\b/i);
  if (vaMatch) {
    const first = Number(vaMatch[1].replace(',', '.'));
    const second = Number(vaMatch[2].replace(',', '.'));
    const wh = Math.round(first * second);
    if (Number.isFinite(wh) && wh >= 100 && wh <= 50_000) return wh;
  }

  return null;
}

export function buildSolarIndexRows(
  deals: NormalizedDeal[],
  promotionsByMerchant: Map<string, MerchantPromotion[]> = new Map(),
  baseUrl = 'https://dealradar.me',
): SolarIndexRow[] {
  const rows: SolarIndexRow[] = [];
  for (const deal of deals) {
    if (deal.hidden || deal.salePrice < 50) continue;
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
