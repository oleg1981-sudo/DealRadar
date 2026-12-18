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

  it('classifies all 20 single-vertical newly joined DACH programmes without defaulting', () => {
    const cases: Array<[string, string, string]> = [
      ['alphazoo DE', 'Hundezubehör Ergänzungsfutter', 'pets'],
      ['Navimow DE', 'Navimow i105E Mähroboter', 'home-garden'],
      ['Sportspar DE', 'Nike Laufshirt Herren', 'sports'],
      ['SIRUI Optical GmbH (DE)', 'SIRUI 50mm F1.8 Anamorphic Objektiv', 'electronics'],
      ['COLAMY.EU', 'COLAMY Ergonomischer Bürostuhl', 'home-garden'],
      ['Schuback-Parfümerien DE', 'Eau de Parfum 100ml', 'beauty'],
      ['iHoverboard DE', 'iHoverboard H1 E-Scooter', 'sports'],
      ['Evercross DACH', 'Evercross EV10K Pro E-Scooter', 'sports'],
      ['Tenways - EU', 'Tenways CGO600 Pro E-Bike', 'sports'],
      ['ReifenDirekt.de', 'Michelin Alpin 7 205/55 R16', 'automotive'],
      ['reifen DE', 'Pirelli Cinturato All Season', 'automotive'],
      ['EVDANCE', 'EVDANCE Typ 2 Wallbox Ladegerät', 'automotive'],
      ['House-of-Sneakers DE', 'Air Jordan 1 Retro High', 'fashion'],
      ['EDELIND (DE)', 'Goldring 585 mit Diamant', 'fashion'],
      ['Sunsy', 'eSIM Japan 10GB Datenpaket', 'travel'],
      ['Gravur Geschenkideen (DE)', 'Personalisiertes Holzbrett', 'home-garden'],
      ['Huizbirn - Holzdeko von René Riebenbauer (DE)', 'Holzlaterne Zirbe', 'home-garden'],
      ['Outin Germany', 'Outin Nano Tragbare Espressomaschine', 'home-garden'],
      ['Itehil', 'Itehil Tragbare Powerstation 1000W', 'electronics'],
      ['Geberich', 'Natürliches Ashwagandha Extrakt', 'health'],
      ['braingood', 'Darm-Hirn Probiotikum Kapseln', 'health'],
    ];
    for (const [advertiserName, productName, expected] of cases) {
      expect(classifyCategory({ advertiserName, categoryName: '', productName })).toEqual({
        slug: expected,
        defaulted: false,
      });
    }
  });

  it('classifies mixed-vertical German taxonomies (Aosom, Vulpes Goods, Amazgifts, Nexalia) and guards travel regex', () => {
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Haustier > Hundebett', productName: 'Orthopädisches Hundesofa' }),
    ).toEqual({ slug: 'pets', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Fitnessgerät > Laufband', productName: 'Klappbares Laufband' }),
    ).toEqual({ slug: 'sports', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Spielzeug > Kinderfahrzeug', productName: 'Elektro Kinderauto' }),
    ).toEqual({ slug: 'toys', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Sonderposten Unbekannt', productName: 'Komplettset' }),
    ).toEqual({ slug: 'home-garden', defaulted: true });

    expect(
      classifyCategory({ advertiserName: 'Vulpes Goods DE', categoryName: 'Tierbedarf > Kratzbaum', productName: 'Katzenbaum' }),
    ).toEqual({ slug: 'pets', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Vulpes Goods DE', categoryName: 'Sonderzubehör', productName: 'Baby Flaschenwärmer' }),
    ).toEqual({ slug: 'home-garden', defaulted: true });

    expect(
      classifyCategory({ advertiserName: 'Amazgifts DE', categoryName: 'Schmuck > Halsketten', productName: 'Gravierte Kette' }),
    ).toEqual({ slug: 'fashion', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Amazgifts DE', categoryName: 'Unbekannt', productName: 'Geschenkbox' }),
    ).toEqual({ slug: 'home-garden', defaulted: true });

    // Compound German taxonomy disambiguations (Tischtennis, Notebook vs Notizbuch, Kindersitz, Gesichtsreiniger)
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Sport > Tischtennis', productName: 'Tischtennisplatte Indoor' }),
    ).toEqual({ slug: 'sports', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: 'Computer > Notebooks', productName: '15 Zoll Gaming Notebook' }),
    ).toEqual({ slug: 'electronics', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Amazgifts DE', categoryName: 'Schreibwaren > Notizbücher', productName: 'Leder Notizbuch A5' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Vulpes Goods DE', categoryName: 'Baby > Kindersitze', productName: 'Kindersitz Gruppe 1' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: 'Pflege', productName: 'Sanfter Gesichtsreiniger Schaum' }),
    ).toEqual({ slug: 'beauty', defaulted: false });

    // Live production category audit regressions (Aosom Storage/Laundry, SharkNinja Pizzaofen, Welax Bürostuhl, UGREEN, Renogy, Kochblume, ROCKBROS)
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Storage', productName: 'kleankin Badezimmermöbel Toilettenpapierhalter mit Stauraum' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Clothing', productName: 'HOMCOM Mini Ablufttrockner 5kg Wäschetrockner' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'SharkNinja DE', categoryName: 'Small Appliances', productName: 'Ninja Artisan Outdoor-Elektro-Pizzaofen' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Welax DE', categoryName: 'Office Supplies', productName: 'Omidi Nico Leder Bürostuhl' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'UGREEN DE', categoryName: 'Sporting Goods', productName: 'UGREEN Aktives DisplayPort-auf-HDMI-Kabel 8K' }),
    ).toEqual({ slug: 'electronics', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Renogy DE', categoryName: 'Home & Garden', productName: '15,36 kWh Solaranlage Core mini LiFePO4' }),
    ).toEqual({ slug: 'electronics', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Kochblume DE', categoryName: 'Electronics', productName: 'Küchenhelden Set - Rot' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'ROCKBROS', categoryName: 'Electronics', productName: 'ROCKBROS VDS 20-Zoll Faltrad' }),
    ).toEqual({ slug: 'sports', defaulted: false });

    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: 'Möbel > Schrank', productName: 'Kleiderschrank Eiche' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: 'Parfüm & Kosmetik', productName: 'Duftset' }),
    ).toEqual({ slug: 'beauty', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Avengers - Tripledecker, gefuelltes Schueleretui' }),
    ).toEqual({ slug: 'toys', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Disney Minnie Mouse - Regenschirm "Don\'t Worry About Rain"' }),
    ).toEqual({ slug: 'fashion', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Kosmos 682293 - CATAN - Logik Raetsel' }),
    ).toEqual({ slug: 'toys', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Carolina Herrera 212 NYC Women Edt Spray 60 ml' }),
    ).toEqual({ slug: 'beauty', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'DIY', productName: 'HOMCOM Beamer Leinwand 152 x 152 cm Projektionsleinwand' }),
    ).toEqual({ slug: 'electronics', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Clothing Care', productName: 'HOMCOM Dampfbügeleisen Vertikal 1800W' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Aosom DE/AT', categoryName: 'Beauty', productName: 'HOMCOM Schminktisch mit LED-Spiegel' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Fornello (NL)', categoryName: '', productName: 'Fornello Supremo Brotbackautomat, Backform mit Keramikbeschichtung' }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({ advertiserName: 'Nexalia DE', categoryName: 'Unmapped Taxonomy XYZ', productName: 'Unbekannter Artikel' }),
    ).toEqual({ slug: 'electronics', defaulted: true });

    // Travel false-positive guard ("preisen" must not match "reisen")
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Zu kleinen Preisen', productName: 'Sonderangebot' })).toEqual({
      slug: 'electronics',
      defaulted: true,
    });
    expect(classifyCategory({ advertiserName: 'Unknown Shop', categoryName: 'Reisekoffer & Gepäck', productName: 'Hartschalenkoffer' })).toEqual({
      slug: 'travel',
      defaulted: false,
    });
  });

  it('prevents unanchored substring traps, pet/furniture hairdryer false positives, brand collisions, and gift-card variants', () => {
    const { isGiftCardProduct } = require('../../../scripts/lib/awin-category.cjs');

    // R-1: anchored CATEGORY_RULES
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Nahrungsergänzung > Tabletten', productName: 'Zink Tabletten' })).toEqual({
      slug: 'health',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Sportnahrung', productName: 'Whey Isolat' })).toEqual({
      slug: 'health',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Top Seller', productName: 'Unbekannt' }).defaulted).toBe(true);
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Table Tennis', productName: 'Schläger' })).toEqual({
      slug: 'sports',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: 'Entire Collection', productName: 'Unbekannt' }).defaulted).toBe(true);

    // R-2: Haartrocknerhalter / PawHut Haartrockner für Hunde / AIYAPLAY kids ride-on cars
    expect(
      classifyCategory({
        advertiserName: 'Aosom DE/AT',
        categoryName: 'Beauty',
        productName: 'HOMCOM Schminktisch mit Spiegel und Haartrocknerhalter',
      }),
    ).toEqual({ slug: 'home-garden', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'Aosom DE/AT',
        categoryName: 'Pet Supplies',
        productName: 'PawHut 2400W Haartrockner für Hunde Hundeföhn',
      }),
    ).toEqual({ slug: 'pets', defaulted: false });
    expect(
      classifyCategory({
        advertiserName: 'Aosom DE/AT',
        categoryName: 'Electronics',
        productName: 'AIYAPLAY 12V Elektro-Kinderauto mit Fernbedienung',
      }),
    ).toEqual({ slug: 'toys', defaulted: false });

    // R-3 & R2-16: no multi-category brand tokens; German compound nouns work with empty taxonomy
    expect(classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Stabilo Boss Textmarker' }).slug).not.toBe('beauty');
    expect(classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Tetra Pak Milch' }).slug).not.toBe('pets');
    expect(classifyCategory({ advertiserName: 'Nexalia DE', categoryName: '', productName: 'Carrera Sonnenbrille' })).toEqual({
      slug: 'fashion',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: '', productName: 'Notizbuch A5 Liniert' })).toEqual({
      slug: 'home-garden',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: '', productName: 'Jovikids Kindersitz i-Size' })).toEqual({
      slug: 'home-garden',
      defaulted: false,
    });
    expect(classifyCategory({ advertiserName: 'Shop', categoryName: '', productName: 'Orthopädisches Hundesofa XXL' })).toEqual({
      slug: 'pets',
      defaulted: false,
    });

    // R-18 & R2-16: gift-card variants
    for (const gift of ['Geschenkgutscheine 50€', 'Geschenk-Gutschein', 'Wertgutschein 25 EUR', 'Digital eGift Card', 'Gift-Card 100€', 'Geschenkkarten Set']) {
      expect(isGiftCardProduct(gift), gift).toBe(true);
    }
    expect(isGiftCardProduct('Renogy LiFePO4 200Ah Batterie')).toBe(false);
  });
});
