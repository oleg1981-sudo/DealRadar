import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { classifyCategory } = req('../../../scripts/lib/awin-category.cjs');

describe('AWIN category classification', () => {
  it('classifies the 2026-12-08 failing merchants and taxonomies without defaulting', () => {
    expect(
      classifyCategory({
        advertiserName: 'Subside Sports (DE)',
        categoryName: 'Football',
        productName: 'Umbro Athletico Paranaense Home Trikot',
      }),
    ).toEqual({ slug: 'sports', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'VETEXPERT Tiergesundheit AT',
        categoryName: 'Pets',
        productName: 'Kittenfutter – Raw Paleo Kitten',
      }),
    ).toEqual({ slug: 'pets', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'Glamory',
        categoryName: 'Suspenders & Garters',
        productName: 'Glamory Garter Strumpfband',
      }),
    ).toEqual({ slug: 'fashion', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'Zizzz.de',
        categoryName: '',
        productName: 'Schmusetuch Hase Herringbone',
      }),
    ).toEqual({ slug: 'toys', defaulted: false });
  });

  it('classifies Pets, Football, Suspenders & Garters, and Health even for unknown advertisers', () => {
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Pets' })).toEqual({
      slug: 'pets',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Football' })).toEqual({
      slug: 'sports',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Suspenders & Garters' })).toEqual({
      slug: 'fashion',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Health' })).toEqual({
      slug: 'health',
      defaulted: false,
    });
    // Does not falsely steal "carpet" via "pet"
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Carpet' }).slug).not.toBe('pets');
  });

  it('preserves historical advertiser and product-name regressions', () => {
    expect(classifyCategory({ advertiserName: 'Profichemie.com DE', productName: 'Allzweckreiniger' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Mediakos DE', productName: 'Magnesium Komplex' }).slug).toBe('health');
    expect(classifyCategory({ advertiserName: 'vbs-hobby AT', productName: 'Casting Powder' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Nature\u2019s Way DE', productName: 'Supplement' }).slug).toBe('health');
    expect(classifyCategory({ advertiserName: 'Sinocare', categoryName: 'Beauty', productName: 'Glucose Meter' }).slug).toBe('health');
    expect(classifyCategory({ advertiserName: 'GSMnet DE', productName: 'Flexkabel' })).toEqual({
      slug: 'electronics',
      defaulted: false,
    });
  });

  it('avoids classic cross-category substring traps (tablet/table, office software, food storage, medical monitor, audiobook)', () => {
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Tablets', productName: 'Galaxy Tablet' }).slug).toBe('electronics');
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Office Software', productName: 'Office Suite' }).slug).toBe('electronics');
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Food Storage', productName: 'Glass Storage Box' }).slug).toBe('home-garden');
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Blood Pressure Monitors', productName: 'Monitor' }).slug).toBe('health');
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Audiobooks', productName: 'Thriller Audiobook' }).slug).toBe('books');
  });

  it('flags genuinely unknown feeds as defaulted: true', () => {
    expect(classifyCategory({ advertiserName: 'Mystery Shop', categoryName: 'Unmapped XYZ', productName: 'Widget' })).toEqual({
      slug: 'electronics',
      defaulted: true,
    });
  });

  it('classifies SharkNinja DE, Imou DE, and XPPen DE without falling through to default', () => {
    expect(
      classifyCategory({
        advertiserName: 'Imou DE',
        categoryName: '',
        productName: 'IMOU Ranger 2C WiFi Sicherheitsüberwachung Smart Kamera',
      }),
    ).toEqual({ slug: 'electronics', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'XPPen DE',
        categoryName: 'Keyboards',
        productName: 'ACK09 Folio Tastatur für Magic Note Pad',
      }),
    ).toEqual({ slug: 'electronics', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Deep Fryers',
        productName: 'Ninja 5-in-1 Grill & Heißluftfritteuse | EG351EU',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Heating & Cooling',
        productName: 'Shark Flex Breeze HydroGo Ventilator',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });

    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: '',
        productName: 'Shark FlexStyle 5-in-1 Haarstyler & Haartrockner',
      }),
    ).toEqual({ slug: 'beauty', defaulted: false });
  });

  it('classifies all SharkNinja kitchen/cooling/floor-care/beauty categories plus Hawesko, Reifen.com, Happy Lamps, balmyou, Luregod with defaulted: false', () => {
    // SharkNinja DE across kitchen, cooling, floor-care, Shark Beauty, and fallback home-garden
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Coffee Makers',
        productName: 'Ninja Luxe Café Espressomaschine',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Ice Cream Makers',
        productName: 'Ninja Creami Deluxe Eismaschine',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Grills',
        productName: 'Ninja Woodfire Pro Connect XL',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: '',
        productName: 'Shark PowerDetect Akku-Staubsauger',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Unmapped Shark Category',
        productName: 'Shark Ersatzbehälter',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'SharkNinja DE',
        categoryName: 'Hair Dryers',
        productName: 'Shark SpeedStyle Pro',
      }),
    ).toEqual({ slug: 'beauty', defaulted: false });

    // Whole-merchant vertical mappings
    expect(
      classifyCategory({
        advertiserName: 'Hawesko DE',
        categoryName: '',
        productName: 'Champagne Taittinger Brut Réserve',
      }),
    ).toEqual({ slug: 'food-grocery', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'Reifen.com DE',
        categoryName: '',
        productName: 'Continental WinterContact TS 870 205/55 R16',
      }),
    ).toEqual({ slug: 'automotive', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'Happy Lamps DE',
        categoryName: '',
        productName: 'Happy Lamps Stehlampe Flamingo',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'balmyou.naturkosmetik DE',
        categoryName: '',
        productName: 'Nilotica Shea Butter Bio',
      }),
    ).toEqual({ slug: 'beauty', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'Luregod (DE)',
        categoryName: '',
        productName: 'Luregod Zander Gummifisch Set',
      }),
    ).toEqual({ slug: 'sports', defaulted: false });
  });
});
