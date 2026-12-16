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

const STORAGE_KEYWORD_RE = /\b(lifepo4|speicher|batterie|akku|powerstation|solar|wechselrichter)\b/i;

export function parseEnergyWh(text: string): number | null {
  const s = String(text || '');
  if (!s) return null;

  // Match explicit kWh (e.g., "2.56 kWh", "5,12kWh")
  const kwhMatch = s.match(/(\d+(?:[.,]\d+)?)\s*kwh\b/i);
  if (kwhMatch) {
    const val = Number(kwhMatch[1].replace(',', '.')) * 1000;
    if (Number.isFinite(val) && val >= 100 && val <= 50_000) return Math.round(val);
  }

  // Match explicit Wh (e.g., "1280 Wh", "2560Wh")
  const whMatch = s.match(/(\d{3,5}(?:[.,]\d+)?)\s*wh\b/i);
  if (whMatch) {
    const val = Number(whMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val >= 100 && val <= 50_000) return Math.round(val);
  }

  // Match Volt x Ah (e.g., "12V 100Ah", "12,8V 200Ah", "24V-100Ah", "48V / 100Ah")
  const vaMatch = s.match(/(\d{1,2}(?:[.,]\d)?)\s*v\s*[-/×x*]?\s*(\d{2,4}(?:[.,]\d)?)\s*ah\b/i)
    ?? s.match(/(\d{2,4}(?:[.,]\d)?)\s*ah\s*[-/×x*]?\s*(\d{1,2}(?:[.,]\d)?)\s*v\b/i);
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
    const capacityWh = parseEnergyWh(`${deal.productName} ${attrCapacity} ${deal.description || ''}`);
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
