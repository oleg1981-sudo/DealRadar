import { describe, it, expect, vi } from 'vitest';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import type { NormalizedDeal } from '@/lib/providers/types';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/utils/site-url', () => ({ siteUrl: () => 'https://dealradar.me' }));

import { classifyPromotionScope } from './resolve-verified-offer';
import { resolveHubPromotionPresentation } from './hub-promotion-presentation';
import { resolveCardVouchers } from './card-vouchers';
import { toDealCardData } from '@/lib/deals/card-data';

const BASE = 'https://dealradar.me';
const NOW = new Date('2026-12-18T12:00:00Z');

function makeDeal(over: Partial<NormalizedDeal> = {}): NormalizedDeal {
  return {
    productId: 'awin:DE:adv127459:item-1',
    productName: 'Solar-Montagewerkzeug',
    shopName: 'Renogy DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459&awinaffid=2951525',
    shopLogoUrl: null,
    originalPrice: 2.99,
    salePrice: 2.99,
    discountPercent: 0,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Renogy',
    imageUrl: 'https://img.example/x.jpg',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-18T10:00:00Z',
    slug: 'solar-montagewerkzeug-awin-de-adv127459-item-1',
    merchantId: '127459',
    hidden: false,
    ...over,
  };
}

function makePromo(over: Partial<MerchantPromotion> = {}): MerchantPromotion {
  return {
    promotionId: '4212000',
    advertiserId: '127459',
    advertiserName: 'Renogy DE',
    code: 'AFFRNGAWDE',
    title: '5 % auf alle Produkte im Renogy',
    description: null,
    discountType: 'percentage',
    discountValue: 5,
    minSpend: null,
    currency: 'EUR',
    attributable: false,
    deeplink: 'https://www.awin1.com/cread.php?awinmid=127459&awinaffid=2951525',
    terms: null,
    startsAt: null,
    endsAt: '2027-04-30T21:59:59Z',
    status: 'active',
    source: 'awin_api',
    ...over,
  };
}

describe('voucher hub destinations, promotion scope, and browse-card voucher projection', () => {
  it('classifies promotion scope from explicit SKUs, named selections, and store-wide wording', () => {
    expect(classifyPromotionScope(makePromo({ title: '5 % auf alle Produkte im Renogy' }))).toBe('storewide');
    expect(classifyPromotionScope(makePromo({ title: '15% Rabatt mit dem Code XMAS15', code: 'XMAS15' }))).toBe('storewide');
    expect(classifyPromotionScope(makePromo({ title: 'Weihnachtsgutscheine', code: 'XMAS6' }))).toBe('storewide');
    expect(classifyPromotionScope(makePromo({ title: '6% Off EVERCROSS Orders', code: 'AWEV6' }))).toBe('storewide');
    expect(classifyPromotionScope(makePromo({ title: '20% Rabatt (nicht für AT)', code: 'DE20' }))).toBe('storewide');
    expect(classifyPromotionScope(makePromo({ title: '10% Rabatt auf alle Teppich- und Fleckenreiniger', code: 'SPOT10' }))).toBe('selection');
    expect(classifyPromotionScope(makePromo({ title: 'Get Extra 10% OFF on Selected Renogy Motorhome Solution', code: 'AFFGOFRA' }))).toBe('selection');
    expect(
      classifyPromotionScope(makePromo({ title: '150€ Rabatt auf Shark HydroVac kabelloser 3-in-1 Nass- und Trockensauger WD210EU', code: 'XMAS149' })),
    ).toBe('product');
  });

  it('routes store-wide and selection vouchers to /go/promo and never quotes an arbitrary catalogue item', () => {
    const cheapAccessory = makeDeal();
    const storewide = resolveHubPromotionPresentation({ promo: makePromo(), candidates: [cheapAccessory], baseUrl: BASE, now: NOW });
    expect(storewide).toEqual({ scope: 'storewide', goHref: `${BASE}/go/promo/4212000?c=voucher`, example: null });

    const selection = resolveHubPromotionPresentation({
      promo: makePromo({ title: 'Get Extra 10% OFF on Selected Renogy Motorhome Solution', code: 'AFFGOFRA', discountValue: 10 }),
      candidates: [makeDeal({ productName: 'Renogy Motorhome Solution Kit', salePrice: 900, originalPrice: 900 })],
      baseUrl: BASE,
      now: NOW,
    });
    expect(selection.goHref).toBe(`${BASE}/go/promo/4212000?c=voucher`);
    expect(selection.example).toBeNull();

    const codeless = resolveHubPromotionPresentation({
      promo: makePromo({ code: null, title: 'Weihnachtsaktion: 10% auf alles' }),
      candidates: [cheapAccessory],
      baseUrl: BASE,
      now: NOW,
    });
    expect(codeless.goHref).toBe(`${BASE}/go/promo/4212000?c=voucher`);
  });

  it('deep-links product-scoped vouchers to the exact product with the largest verified saving', () => {
    const promo = makePromo({
      promotionId: '4198649',
      advertiserId: '19810',
      advertiserName: 'SharkNinja DE',
      code: 'XMAS149',
      title: '150€ Rabatt auf Shark HydroVac WD210EU',
      discountType: 'fixed',
      discountValue: 150,
    });
    const target = makeDeal({
      productId: 'awin:DE:adv19810:wd210',
      productName: 'Shark HydroVac kabelloser 3-in-1 Nass- und Trockensauger WD210EU',
      shopName: 'SharkNinja DE',
      merchantId: '19810',
      salePrice: 449,
      originalPrice: 449,
      slug: 'shark-hydrovac-wd210eu-awin-de-adv19810-wd210',
    });
    const unrelated = makeDeal({
      productId: 'awin:DE:adv19810:other',
      productName: 'Shark Ersatzfilter',
      shopName: 'SharkNinja DE',
      merchantId: '19810',
      salePrice: 29,
      originalPrice: 29,
      slug: 'shark-ersatzfilter-awin-de-adv19810-other',
    });
    const res = resolveHubPromotionPresentation({ promo, candidates: [unrelated, target], baseUrl: BASE, now: NOW });
    expect(res.scope).toBe('product');
    expect(res.goHref).toContain('/go/shark-hydrovac-wd210eu-awin-de-adv19810-wd210');
    expect(res.example?.deal.productId).toBe('awin:DE:adv19810:wd210');
    expect(res.example?.effectivePrice).toBe(299);
    expect(res.example?.savingsEur).toBe(150);
  });

  it('projects browse cards to an explicit field list so heavy row content never reaches client props', () => {
    const heavy = makeDeal({
      description: 'x'.repeat(50_000),
      descriptionHtml: `<p>${'y'.repeat(200_000)}</p>`,
      gallery: Array.from({ length: 30 }, (_, i) => `https://img.example/${i}.jpg`),
      feedAttrs: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`attr_${i}`, 'v'.repeat(200)])),
      merchantUrl: 'https://renogy.example/p/1',
    });
    const card = toDealCardData(heavy, { code: 'AFFRNGAWDE', endsAt: null, effectivePrice: 2.84, savingsEur: 0.15 });
    const json = JSON.stringify(card);
    expect(json.length).toBeLessThan(1_500);
    for (const forbidden of ['description', 'descriptionHtml', 'gallery', 'feedAttrs', 'merchantUrl', 'shopUrl']) {
      expect(Object.keys(card)).not.toContain(forbidden);
    }
    expect(card.voucher?.code).toBe('AFFRNGAWDE');
  });

  it('resolves card vouchers with the PDP offer engine and fails closed per merchant', async () => {
    const shark = makeDeal({
      productId: 'awin:DE:adv19810:robot',
      productName: 'Shark PowerDetect Saug- und Wischroboter RV3020XEEUWH',
      shopName: 'SharkNinja DE',
      merchantId: '19810',
      salePrice: 1099.99,
      originalPrice: 1099.99,
    });
    const renogy = makeDeal();
    const vouchers = await resolveCardVouchers([shark, renogy], NOW, async (aid) => {
      if (aid === '127459') throw new Error('db timeout');
      return [
        makePromo({
          promotionId: '4212824',
          advertiserId: '19810',
          advertiserName: 'SharkNinja DE',
          code: 'XMAS15',
          title: '15% Rabatt mit dem Code XMAS15',
          discountValue: 15,
          endsAt: '2026-12-21T22:59:59Z',
        }),
      ];
    });
    expect(vouchers.get(shark.productId)).toEqual({
      code: 'XMAS15',
      endsAt: '2026-12-21T22:59:59Z',
      effectivePrice: 934.99,
      savingsEur: 165,
    });
    expect(vouchers.has(renogy.productId)).toBe(false);
  });
});

describe('browse card thumbnail payload', () => {
  it('emits a density srcset (1x/2x) instead of every configured width', async () => {
    const { getImageProps } = await import('next/image');
    const { DEAL_CARD_IMAGE } = await import('@/lib/deals/card-data');
    const longFeedUrl = `https://images2.productserve.com/?w=200&h=200&url=${'a'.repeat(1800)}`;
    const { props } = getImageProps({ src: longFeedUrl, alt: 'x', ...DEAL_CARD_IMAGE, unoptimized: false });
    const candidates = String(props.srcSet ?? '').split(', ').filter(Boolean);
    expect(candidates.length).toBeLessThanOrEqual(2);
    expect(candidates.every((c) => / \dx$/.test(c))).toBe(true);
  });

  it('keeps DealCard on the fixed card geometry (no fill + viewport sizes)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../components/deals/DealCard.tsx', import.meta.url), 'utf8');
    expect(src).toContain('width={DEAL_CARD_IMAGE.width}');
    expect(src).toContain('height={DEAL_CARD_IMAGE.height}');
    expect(src).not.toMatch(/^\s*fill\s*$/m);
    expect(src).not.toMatch(/sizes="[^"]*vw/);
  });
});
