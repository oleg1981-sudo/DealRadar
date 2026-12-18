import { describe, it, expect } from 'vitest';
import { buildSolarIndexRows, parseEnergyWh } from './solar-index';
import type { NormalizedDeal } from '@/lib/providers/types';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

function makeSolarDeal(over: Partial<NormalizedDeal>): NormalizedDeal {
  return {
    productId: 'awin:DE:adv127459:bat',
    productName: 'Renogy LiFePO4 12V 200Ah Batterie',
    shopName: 'Renogy DE',
    shopUrl: 'https://www.awin1.com/cread.php?awinmid=127459',
    shopLogoUrl: null,
    originalPrice: 699,
    salePrice: 499,
    discountPercent: 29,
    currency: 'EUR',
    category: 'electronics',
    brand: 'Renogy',
    imageUrl: null,
    gallery: null,
    description: 'Deep cycle LiFePO4 solar storage.',
    merchantUrl: 'https://de.renogy.com/p',
    country: 'DE',
    city: null,
    isSponsored: true,
    source: 'awin',
    lastUpdated: '2026-12-17T00:00:00Z',
    slug: 'renogy-200ah',
    merchantId: '127459',
    hidden: false,
    ...over,
  };
}

describe('solar €/kWh index', () => {
  it('parses Wh, kWh, and V x Ah battery ratings accurately', () => {
    expect(parseEnergyWh('Renogy LiFePO4 12V 100Ah Smart')).toBe(1200);
    expect(parseEnergyWh('Renogy Core 12,8V 200Ah Batterie')).toBe(2560);
    expect(parseEnergyWh('Powerstation 1024Wh LiFePO4')).toBe(1024);
    expect(parseEnergyWh('Powerstation 1.280 Wh LiFePO4, erweiterbar auf bis zu 12 kWh')).toBe(1280);
    expect(parseEnergyWh('Balkonspeicher 2.048 Wh (bis zu 10,24 kWh erweiterbar)')).toBe(2048);
    expect(parseEnergyWh('Solar Speicher 5,12 kWh 48V')).toBe(5120);
    expect(parseEnergyWh('Balkonkraftwerk Jahresertrag ca. 1250 kWh')).toBeNull();
    expect(parseEnergyWh('ca. 1.250 kWh/Jahr Speicher 5 kWh')).toBe(5000);
    expect(parseEnergyWh('2 x 2,56 kWh LiFePO4 Speicher')).toBe(5120);
    expect(
      parseEnergyWh(
        'Core Mini - 12V 300Ah 3,6kWh LiFePo4 Lithium Batterie - inkl. 0% MwSt. / 7.2 kWh (2x300Ah)',
      ),
    ).toBe(7200);
    expect(
      parseEnergyWh(
        'Core Mini - 12V 200Ah 2,4kWh LiFePo4 Lithium Batterie - inkl. 0% MwSt. / 4.8 kWh (2x200Ah)',
      ),
    ).toBe(4800);
    expect(
      parseEnergyWh(
        'Core Mini - 12V 300Ah 3,6kWh LiFePo4 Lithium Batterie / 28.8 kWh (8x300Ah)',
      ),
    ).toBe(28800);
    expect(parseEnergyWh('Renogy LiFePO4 12V 100Ah 1,28kWh - 5.12 kWh (4x100Ah)')).toBe(5120);
    expect(parseEnergyWh('Renogy Pro 12V 4 x 200Ah Lithium Batterie')).toBe(9600);
    expect(parseEnergyWh('10m Solarkabel 6mm²')).toBeNull();
  });

  it('excludes non-EUR rows, battery-less micro-inverters, and implausible €/kWh outliers while pricing multipacks accurately', () => {
    const rows = buildSolarIndexRows([
      makeSolarDeal({
        productId: 'renogy-72',
        slug: 'renogy-72',
        productName: 'Core Mini - 12V 300Ah 3,6kWh LiFePo4 Lithium Batterie - inkl. 0% MwSt. / 7.2 kWh (2x300Ah)',
        salePrice: 767.59,
      }),
      makeSolarDeal({
        productId: 'hoymiles-inv',
        slug: 'hoymiles-inv',
        productName: 'Hoymiles HMS-800W-2T Mikro-Wechselrichter',
        description: 'Wechselrichter erzeugt 3000 Wh Solarstrom.',
        salePrice: 90,
      }),
      makeSolarDeal({
        productId: 'chf-bat',
        slug: 'chf-bat',
        productName: 'LiFePO4 12V 100Ah Batterie',
        currency: 'CHF',
        salePrice: 200,
      }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].deal.slug).toBe('renogy-72');
    expect(rows[0].capacityKwh).toBe(7.2);
    expect(rows[0].eurPerKwh).toBe(106.61);
  });

  it('includes Balkonspeicher compounds and prioritizes explicit title Wh over conflicting expansion attributes', () => {
    const rows = buildSolarIndexRows([
      makeSolarDeal({
        productId: 'bs-1',
        slug: 'bs-1',
        productName: 'Balkonspeicher 2.048 Wh',
        description: '',
        salePrice: 599,
      }),
      makeSolarDeal({
        productId: 'ps-1',
        slug: 'ps-1',
        productName: 'Powerstation 1.280 Wh',
        description: '',
        feedAttrs: { MaxErweiterung: '12 kWh' },
        salePrice: 640,
      }),
    ]);

    expect(rows).toHaveLength(2);
    const bs = rows.find((r) => r.deal.slug === 'bs-1');
    const ps = rows.find((r) => r.deal.slug === 'ps-1');
    expect(bs?.capacityWh).toBe(2048);
    expect(ps?.capacityWh).toBe(1280);
  });

  it('ranks deals by effective €/kWh after applying valid merchant vouchers', () => {
    const promoMap = new Map<string, MerchantPromotion[]>([
      [
        '127459',
        [
          {
            promotionId: 'sol-10',
            advertiserId: '127459',
            advertiserName: 'Renogy DE',
            code: 'SOLAR10',
            title: '10% Solar Code',
            description: null,
            discountType: 'percentage',
            discountValue: 10,
            minSpend: null,
            currency: 'EUR',
            attributable: true,
            deeplink: null,
            terms: null,
            startsAt: null,
            endsAt: '2099-12-31T23:59:59Z',
            status: 'active',
            source: 'awin_api',
          },
        ],
      ],
    ]);

    const rows = buildSolarIndexRows(
      [
        makeSolarDeal({ productId: 'b1', slug: 'b1', productName: 'Renogy 12V 100Ah LiFePO4', salePrice: 250 }), // 225 / 1.2 = 187.50 €/kWh
        makeSolarDeal({ productId: 'b2', slug: 'b2', productName: 'Renogy 12V 200Ah LiFePO4', salePrice: 400 }), // 360 / 2.4 = 150.00 €/kWh
        makeSolarDeal({ productId: 'cable', slug: 'cable', productName: 'Solarkabel 5m', salePrice: 15 }),
      ],
      promoMap,
    );

    expect(rows).toHaveLength(2);
    expect(rows[0].deal.slug).toBe('b2');
    expect(rows[0].effectivePrice).toBe(360);
    expect(rows[0].eurPerKwh).toBe(150);
    expect(rows[0].voucherCode).toBe('SOLAR10');
    expect(rows[0].goUrl).toBe('https://dealradar.me/go/b2?c=tool');
  });
});
