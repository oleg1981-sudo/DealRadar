import { queryDeals } from '@/lib/db/deals.repo';
import * as promotionsRepo from '@/lib/db/promotions.repo';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import type { NormalizedDeal } from '@/lib/providers/types';

async function loadMerchantPromosWithStatus(merchantId: string): Promise<{
  promotions: promotionsRepo.MerchantPromotion[];
  ok: boolean;
}> {
  let hasResultFn = false;
  try {
    hasResultFn = typeof promotionsRepo.getPromotionsForMerchantResult === 'function';
  } catch {
    hasResultFn = false;
  }
  if (hasResultFn) {
    try {
      return await promotionsRepo.getPromotionsForMerchantResult(merchantId);
    } catch {
      return { promotions: [], ok: false };
    }
  }
  try {
    return { promotions: await promotionsRepo.getPromotionsForMerchant(merchantId), ok: true };
  } catch {
    return { promotions: [], ok: false };
  }
}

export interface SetupSlot {
  role: string;
  query: string;
  brand?: string;
  shop?: string;
  merchantId?: string;
}

export interface CuratedSetup {
  slug: string;
  title: string;
  subtitle: string;
  audience: string;
  summary: string;
  slots: SetupSlot[];
}

export interface ResolvedSetupItem {
  role: string;
  deal: NormalizedDeal | null;
  effectivePrice: number | null;
  voucherCode: string | null;
  goUrl: string | null;
  cacheTtlSeconds: number;
  nextTransitionSeconds: number | null;
  hadError?: boolean;
}

export const CURATED_SETUPS: CuratedSetup[] = [
  {
    slug: 'ugreen-nas-home-server',
    title: 'UGREEN NASync Heimserver-Setup (DACH)',
    subtitle: 'Leiser 2-Bay / 4-Bay NASync-Aufbau für Backups, Fotos & Plex ohne Cloud-Abo',
    audience: 'Self-Hoster & Home-Office-Teams',
    summary: 'Kombiniert geprüfte UGREEN NASync Hardware-Preise mit passenden Erweiterungen und autorisierten AWIN-Codes.',
    slots: [
      { role: 'NAS-Basissystem', query: 'NASync', merchantId: '128039' },
      { role: 'Alternative Kompakt-NAS', query: 'UGREEN DXP', merchantId: '128039' },
      { role: 'Netzwerk- & USB-C-Docking', query: 'Revodok', merchantId: '128039' },
    ],
  },
  {
    slug: 'hollyland-creator-audio',
    title: 'Hollyland Creator-Audio & Video-Kit',
    subtitle: 'Funkmikrofone & drahtloses Monitoring für YouTube-, Podcast- und Event-Drehs',
    audience: 'Videografen, Podcaster & Agenturen',
    summary: 'Aktuelle DACH-Preise für Lark-Funkstrecken und Mars-Bildübertragung inklusive geübtem 90-Tage-Preisvergleich.',
    slots: [
      { role: 'Funkmikrofon-System', query: 'Lark', brand: 'Hollyland' },
      { role: 'Drahtloses Video-Monitoring', query: 'Mars', brand: 'Hollyland' },
    ],
  },
  {
    slug: 'renogy-camper-lifepo4',
    title: 'Renogy Wohnmobil- & Balkonkraftwerk LiFePO4-Paket',
    subtitle: '12V/24V LiFePO4 Speicher, Laderegler und faltbare Solarmodule nach €/kWh',
    audience: 'Campervan-Ausbauer & Autarkie-Planer',
    summary: 'Reale Lieferpreise für Renogy LiFePO4 Akkus und Solar-Komponenten aus Deutschland.',
    slots: [
      { role: 'LiFePO4 Speicherbatterie', query: 'LiFePO4', brand: 'Renogy' },
      { role: 'Solarmodul / Laderegler', query: 'Renogy Solar', brand: 'Renogy' },
    ],
  },
  {
    slug: 'home-office-ergonomie',
    title: 'Ergonomisches Home-Office Sitz-Setup (AutoFull / COLAMY)',
    subtitle: 'Rückenentlastende Stühle passend zu deutschen Standard-Schreibtischhöhen',
    audience: 'Remote-Entwickler & Viel-Sitzer',
    summary: 'Verifizierte Stuhl-Angebote mit transparenten UVP-/Shop-Preisnachweisen statt Fake-Rabatten.',
    slots: [
      { role: 'Ergonomie-Spitzenmodell', query: 'AutoFull', brand: 'AutoFull' },
      { role: 'Kompakt-Bürostuhl', query: 'COLAMY' },
    ],
  },
];

export async function resolveSetupItems(
  setup: CuratedSetup,
  baseUrl: string,
  channel: 'setup' | 'widget' = 'setup',
): Promise<ResolvedSetupItem[]> {
  const results = await Promise.all(
    setup.slots.map(async (slot) => {
      let hadError = false;
      const pool = await queryDeals({
        country: 'DE',
        q: slot.query,
        brand: slot.brand,
        shop: slot.shop,
        merchantId: slot.merchantId,
        limit: 8,
        minPrice: 20,
        sort: 'discount',
      }).catch(() => {
        hadError = true;
        return [];
      });

      const deal = pool[0] ?? null;
      if (!deal) {
        return {
          role: slot.role,
          deal: null,
          effectivePrice: null,
          voucherCode: null,
          goUrl: null,
          cacheTtlSeconds: hadError ? 0 : 1800,
          nextTransitionSeconds: null,
          hadError,
        };
      }
      let promos: promotionsRepo.MerchantPromotion[] = [];
      if (deal.merchantId) {
        const promoRes = await loadMerchantPromosWithStatus(deal.merchantId);
        promos = promoRes.promotions;
        if (!promoRes.ok) hadError = true;
      }
      const offer = resolveVerifiedOffer({ deal, promotions: promos, baseUrl });
      return {
        role: slot.role,
        deal,
        effectivePrice: offer.effectivePrice,
        voucherCode: offer.bestVoucher?.code ?? null,
        goUrl: offer.goUrl(channel),
        cacheTtlSeconds: hadError ? 0 : offer.cacheTtlSeconds,
        nextTransitionSeconds: offer.nextTransitionSeconds,
        hadError,
      };
    }),
  );
  return results;
}
