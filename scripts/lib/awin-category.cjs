// Pure AWIN category classification rules shared by ingest-awin.cjs and unit tests.
// Keep slugs in sync with src/lib/providers/types.ts CATEGORY_SLUGS.
'use strict';

const CATEGORY_EXACT = {
  // fashion
  "Men's Outerwear": 'fashion', "Women's Outerwear": 'fashion', "Men's Tops": 'fashion',
  "Women's Tops": 'fashion', "Men's Trousers": 'fashion', "Women's Trousers": 'fashion',
  "Men's Footwear": 'fashion', "Women's Footwear": 'fashion', "Men's Underwear": 'fashion',
  "Women's Underwear": 'fashion', "Women's Accessories": 'fashion', "Men's Accessories": 'fashion',
  "Women's Jewellery": 'fashion', "Men's Jewellery": 'fashion', 'Jewellery': 'fashion',
  'Bags': 'fashion', 'Socks & Hosiery': 'fashion', 'Watches': 'fashion', 'Dresses': 'fashion',
  'Suspenders & Garters': 'fashion',
  // electronics
  'Cables': 'electronics', 'Cables, Parts & Power Supplies': 'electronics', 'Headsets': 'electronics',
  'Input Devices': 'electronics', 'Mobile Phone Accessories': 'electronics', 'Printers': 'electronics',
  'Printer Consumables': 'electronics', 'Peripherals': 'electronics', 'RAM': 'electronics',
  'Software': 'electronics', 'Power Supplies': 'electronics', 'Cameras': 'electronics',
  'Monitors': 'electronics', 'Networking': 'electronics', 'Keyboards': 'electronics',
  // home & garden
  'Bathrooms & Accessories': 'home-garden', 'Lighting': 'home-garden', 'Tables': 'home-garden',
  'House Accessories': 'home-garden', 'Power Tools': 'home-garden', 'Tools': 'home-garden',
  'Furniture': 'home-garden', 'Kitchen': 'home-garden', 'Garden': 'home-garden',
  'Office Supplies': 'home-garden', 'Deep Fryers': 'home-garden', 'Heating & Cooling': 'home-garden',
  'Small Kitchen Appliances': 'home-garden', 'Kitchen Appliances': 'home-garden', 'Vacuum Cleaners': 'home-garden',
  'Air Purifiers': 'home-garden', 'Fans': 'home-garden', 'Blenders': 'home-garden', 'Coolers': 'home-garden',
  'Coffee Makers': 'home-garden', 'Toasters': 'home-garden', 'Kettles': 'home-garden', 'Electric Kettles': 'home-garden',
  'Grills': 'home-garden', 'Food Processors': 'home-garden', 'Knife Sets': 'home-garden', 'Cutlery': 'home-garden',
  'Ice Cream Makers': 'home-garden', 'Steam Cleaners': 'home-garden', 'Carpet Cleaners': 'home-garden',
  'Toaster Ovens': 'home-garden', 'DIY': 'home-garden',
  'Hair Care': 'beauty', 'Hair Dryers': 'beauty', 'Hair Stylers': 'beauty',
  // sports / beauty / pets / health / food / toys / books / auto
  'Fitness': 'sports', 'Fitness Equipment': 'sports', 'Outdoor': 'sports', 'Football': 'sports',
  'Beauty': 'beauty', 'Cosmetics': 'beauty', 'Fragrance': 'beauty', 'Skincare': 'beauty',
  'Pets': 'pets', 'Pet Supplies': 'pets', 'Pet Food': 'pets',
  'Health': 'health', 'Health & Personal Care': 'health', 'Vitamins & Supplements': 'health',
  'Wine': 'food-grocery', 'Food': 'food-grocery', 'Drinks': 'food-grocery',
  'Toy Models': 'toys', 'Toys': 'toys', 'Games': 'toys',
  'Books': 'books',
  'Automotive': 'automotive', 'Car Parts': 'automotive',
};

const GIFT_CARD_RE =
  /(?:^|[^a-z0-9äöüß])(?:(?:(?:e-?|wert|geschenk|aktions|shopping|online|guthaben)[-\s]*(?:gutscheine?|karten?)|prepaid[-\s]*karten?|gutschein[-\s]*karten?|geschenk[-\s]*karten?|e-?gift(?:[-\s]*(?:cards?|karten?|vouchers?|certificates?))?|gift[-\s]*(?:cards?|vouchers?|certificates?)|voucher[-\s]*cards?)(?![-\s]*(?:halter\w*|box\w*|umschl(?:ag|(?:[äa]|ae)ge)|etui\w*|h(?:[üu]|ue)lle\w*|st(?:[äa]|ae)nder\w*|tasche\w*|aufbewahrung\w*))|gutscheine?\s+(?:im\s+wert\s+von\s+)?\d+(?:[.,]\d{1,2})?\s*(?:€|eur\b|euro\b))(?:$|[^a-z0-9äöüß])/i;

function isGiftCardProduct(title) {
  return GIFT_CARD_RE.test(String(title || ''));
}

const CATEGORY_RULES = [
  // Disambiguate known cross-category substrings and compound categories before broader rules run.
  [/\btischtennis\b|\btable\s*tennis\b|\btischkicker\b|\bfoosball\b|\bbillardtisch\w*|\bbilliards?\b/i, 'sports'],
  [/\bnotebooks?\b|\bmacbooks?\b|\bchromebooks?\b|\bdrucker\b|\bscanner\b|\btoner\b|\btintenpatronen?\b/i, 'electronics'],
  [/\bnotizb(?:[üu]|ue)ch\w*/i, 'home-garden'],
  [/\bkindersitz\w*|\bbabyschale\w*|\bsitzerh(?:[öo]|oe)hung\w*/i, 'home-garden'],
  [/\bhundem(?:[öo]|oe)bel\w*|\bhundesofa\w*|\bkatzenhaus\w*|\bkratzm(?:[öo]|oe)bel\w*|\b(?:dog|cat|pet|bird|puppy|kitten)[-\s]+toys?\b|\bhundespielzeug\w*|\bkatzenspielzeug\w*|\btierspielzeug\w*|\bvogelspielzeug\w*/i, 'pets'],
  [/\b(?:(?:meat|kitchen|cooking|oven|grill|bbq|food|fridge|indoor|outdoor|garden|room)[-\s]*thermometers?|(?:braten|grill|fleisch|k(?:[üu]|ue)chen|backofen|k(?:[üu]|ue)hlschrank|raum|au[ßs]en|fenster)[-\s]*thermometer\w*)\b/i, 'home-garden'],
  [/\b(?:(?:coffee|tea|cocoa|chai)[-\s]*(?:capsules?|pods?|beans?)|(?:kaffee|espresso|tee|kakao|chai)[-\s]*(?:kapseln|pads|bohnen)|kaffeekapseln|kaffeepads|kaffeebohnen|teekapseln|kakaokapseln)\b/i, 'food-grocery'],
  [/\bgesichtsreiniger\w*|\breinigungsschaum\w*|\breinigungsgel\w*|\breinigungsmilch\w*|\bmizellenwasser\w*|\babschmink\w*|\bparf(?:[üu]|ue)m\w*|\bfragrances?\b|\bperfumes?\b|\bkosmetik\w*|\bcosmetics?\b|\bmake-?up\b|\bmascara\b|\beyeliner\b|\blippenstift\w*|\bnagellack\w*|\bskincare\b|\bhautpflege\w*|\bgesichtspflege\w*|\bhaarpflege\w*|\bhair\s*care\b|\bk(?:[öo]|oe)rperpflege\w*|\bshampoos?\b|\bconditioners?\b|\bduschgel\w*|\bbody\s*lotions?\b/i, 'beauty'],
  // Household detergent pods & capsules (compound, forward, and reverse word order) precede health rules.
  [/\b(?:(?:sp(?:[üu]|ue)lmaschinen|geschirrsp(?:[üu]|ue)l|waschmittel|vollwaschmittel|colorwaschmittel|feinwaschmittel|wasch)[-\s]*(?:kapseln|pods?|tabs?|caps?|discs?)|(?:waschmittel|vollwaschmittel|colorwaschmittel|feinwaschmittel|wasch|sp(?:[üu]|ue)lmaschinen|geschirrsp(?:[üu]|ue)l|ariel|persil|lenor|finish|somat|fairy|calgon|perwoll|spee|sunil|coral|frosch|everdrop)\b[^;|]{0,60}\b(?:kapseln|pods?|tabs?|caps?|discs?)|(?:kapseln|pods?|tabs?|caps?)\b[^;|]{0,50}\b(?:sp(?:[üu]|ue)lmaschine\w*|geschirrsp(?:[üu]|ue)l\w*|waschmaschine\w*|w(?:[äa]|ae)sche\w*))\b/i, 'home-garden'],
  // Health & supplements must precede "tablets" (Tabletten) and "sports" (Sportnahrung) using positive supplement/medical evidence (never bare `kapseln`).
  [/\b(?:health(?!\s*(?:&|and)\s*(?:beauty|personal\s+care))|pharma\w*|apotheke\w*|supplements?|medical|medizin\w*|gesundheit\w*|sportnahrung\w*|nahrungserg(?:[äa]|ae)nzung\w*|tabletten|weichkapseln|hartkapseln|softgels?|blood\s+pressure|blood\s+glucose|glucose|thermometers?|oximeters?)\b/i, 'health'],
  // Media storage racks, shelves & cabinets ("CD-DVD Aufbewahrungsschrank", "DVD Regal") belong in home-garden, ahead of DVD/Blu-ray media.
  [/\b(?:s(?:[äa]|ae)ulenregal\w*|aufbewahrungsschr(?:ank|(?:[äa]|ae)nke)|medienregal\w*|(?:cd|dvd|blu-?ray)[-\s/]*(?:cd|dvd|blu-?ray)?[-\s]*(?:regal\w*|schr(?:ank|(?:[äa]|ae)nke)|aufbewahrung\w*|st(?:[äa]|ae)nder\w*|kommode\w*|turm\w*)|(?:dvd|cd|media)\s+(?:storage|racks?|shel(?:f|ves)|cabinets?|towers?))\b/i, 'home-garden'],
  [/\b(?:video\s+games?|game\s+consoles?|gaming\s+consoles?|handheld\s+consoles?|spielekonsolen?|blu-?rays?|\bdvds?\b)\b/i, 'electronics'],
  // Toys & kids ride-ons must precede electronics ("Electronic Toys") and automotive ("Kinderauto").
  [/\b(?:toys?|toy\s+models?|scale\s+models?|board\s+games?|card\s+games?|games?|lego|puzzles?|spielzeug\w*|spielwaren\w*|brettspiele?|gesellschaftsspiele?|kartenspiele?|kinderspiele?|familienspiele?|b(?:[üu]|ue)gelperlen|pl(?:[üu]|ue)sch\w*|kinderfahrzeuge?|kinderautos?|kinder[-\s]?elektroautos?|rutschautos?|rutschen?|schaukeln?|bauk(?:[äa]|ae)sten|kuscheltiere?)\b/i, 'toys'],
  [/\btablets?\b/i, 'electronics'],
  [/\boffice\s+(?:software|suites?)\b/i, 'electronics'],
  [/\baudio\s*books?\b|\bh(?:[öo]|oe)rb(?:[üu]|ue)ch\w*/i, 'books'],
  [/\b(?:food\s+storage|storage\s+(?:box|boxes|bin|bins|containers?|baskets?|racks?|shel(?:f|ves)|cabinets?))\b/i, 'home-garden'],
  [/\bcoffee\s*makers?\b/i, 'home-garden'],
  [/\b(?:(?:baby|infant|toddler|kids?)[-\s]+sleeping\s+bags?)\b/i, 'fashion'],
  [/\b(?:sleeping\s+bags?|mumienschlafs\w*|campingschlafs\w*|outdoor[-\s]*schlafs\w*)\b/i, 'sports'],
  [/\b(?:outerwear|footwear|trousers?|underwear|hosiery|jewell(?:ery|ry)?|bags?|dresses?|shoes?|clothing|apparel|scar(?:f|ves)|(?:women'?s|men'?s|ladies|crop|tank)\s+tops?|oberteile?|suspenders?|garters?|lingerie|swimwear|strumpfband|schmuck|bekleidung|kleidung|mode|accessoires|regenschirme?|schuhe|sneakers?|stiefel|jacken?|hosen?|pullover|taschen?|rucks(?:ack|(?:[äa]|ae)cke)|(?:armband)?uhren?)\b/i, 'fashion'],
  [/\b(?:bath(?:room|s)?|lighting|furniture?|kitchen\w*|garden\w*|tools?|tables?|bedrooms?|home\s+decor|decor(?:ation)?|housewares?|household|office\s+(?:supplies|furniture|desks?|chairs?)|m(?:[öo]|oe)bel\w*|garten\w*|k(?:[üu]|ue)che\w*|wohnen|haushalt\w*|haustechnik|sanit(?:[äa]|ae)r\w*|b(?:[üu]|ue)robedarf|home[-\s]?office|alltagshelfer|schreibwaren|schulbedarf|deko(?:ration)?|beleuchtung|lampen?|schr(?:ank|(?:[äa]|ae)nke)|sofas?|sessel|st(?:uhl|(?:[üu]|ue)hle)|tische?|regale?|pavillons?|gew(?:[äa]|ae)chsh(?:aus|(?:[äa]|ae)user)|werkzeuge?)\b/i, 'home-garden'],
  [/\b(?:cables?|printers?|peripherals?|ram|software|power\s+suppl(?:y|ies)|cameras?|headsets?|input\s+devices?|monitors?|data\s+storage|external\s+storage|ssd|hdd|nvme|sd\s*cards?|memory\s*cards?|flash\s*drives?|hard\s*drives?|networking|network\s+devices?|electronics?|electronic\s+components?|computers?|phones?|smartphones?|laptops?|audio|televisions?|tvs?|spielekonsolen?|video\s+games?|speichermedien|speicherkarten?|telekommunikation|foto(?:grafie|zubeh(?:[öo]|oe)r)?|kameras?|drucker|scanner|toner|tintenpatronen?)\b/i, 'electronics'],
  [/\b(?:fitness\w*|sports?|sport(?:bekleidung|schuhe|ger(?:[äa]|ae)te?|taschen?|artikel|zubeh(?:[öo]|oe)r)|outdoor\w*|cycling|bicycles?|bikes?|football|soccer|basketball|tennis|golf|running|hiking|camping|fishing|trikots?|e-?scooters?|e-?bikes?|fahrr(?:ad|(?:[äa]|ae)der)|laufb(?:and|(?:[äa]|ae)nder)|hanteln?|ergometer)\b/i, 'sports'],
  [/\b(?:pets?|pet\s+(?:supplies|food|care)|tierfutter|hundefutter|katzenfutter|veterin(?:ary|(?:[äa]|ae)r)\w*|aquari(?:um|en|stik)|terrari(?:um|en|stik)|haustiere?|tierbedarf|hundebetten?|hundeh(?:[üu]|ue)tten?|kratzb(?:aume?|(?:[äa]|ae)ume)|vogelvolieren?|katzenklappen?)\b/i, 'pets'],
  [/\b(?:(?<!health\s&\s)(?<!health\sand\s)beauty|cosmetics?|skincare|fragrances?|perfumes?|parf(?:[üu]|ue)m\w*|kosmetik\w*|hautpflege|haarpflege|k(?:[öo]|oe)rperpflege)\b/i, 'beauty'],
  [/\b(?:wines?|foods?|drinks?|grocer(?:y|ies)|beverages?|coffee)\b/i, 'food-grocery'],
  [/\b(?:books?|ebooks?|b(?:[üu]|ue)cher|buch)\b/i, 'books'],
  [/\b(?:cars?|autos?|automotive|tyres?|tires?|motor(?:rad|r(?:[äa]|ae)der|cycles?|oils?|(?:[öo]|oe)le?)|reifen|felgen?|kfz|wallbox(?:en)?|e-?autos?)\b/i, 'automotive'],
  [/\b(?:esims?|reise(?:n|zubeh(?:[öo]|oe)r|koffer)?|koffer|gep(?:[äa]|ae)ck)\b/i, 'travel'],
];

const PRE_COFFEE_NAME_OVERRIDES = [
  // Solar garden/outdoor decorative lamps & fountains and CD/DVD storage furniture belong in home-garden, ahead of PV/media electronics.
  [/\b(?:s(?:[äa]|ae)ulenregal\w*|aufbewahrungsschr(?:ank|(?:[äa]|ae)nke)|medienregal\w*|(?:cd|dvd|blu-?ray)[-\s/]*(?:cd|dvd|blu-?ray)?[-\s]*(?:regal\w*|schr(?:ank|(?:[äa]|ae)nke)|aufbewahrung\w*|st(?:[äa]|ae)nder\w*|kommode\w*|turm\w*)|(?:dvd|cd|media)\s+(?:storage|racks?|shel(?:f|ves)|cabinets?|towers?))\b/i, 'home-garden'],
  [/\bsolar[-\s]*(?:garten|au[ßs]en|wand|erdspie[ßs]|deko|party|balkon|terrassen|teich|vogel)?[-\s]*(?:leuchte\w*|lampe\w*|licht(?:er|erkette\w*)?|laterne\w*|strahler\w*|fackel\w*|springbrunnen\w*|gartenbrunnen\w*|brunnen\w*|teichpumpe\w*|wasserspiel\w*)\b|\bsolar\b.*\b(?:springbrunnen\w*|gartenbrunnen\w*|vogeltr(?:[äa]|ae)nke\w*|wasserspiel\w*)\b/i, 'home-garden'],
  [/\b(?:balkonkraftwerk\w*|solarmodul\w*|solarpanel\w*|wechselrichter\w*|erweiterungsakku\w*|photovoltaik\w*|solar\b|beamer[-\s]?leinwand|projektionsleinwand|blu-?rays?|uhd[-\s]*blu-?ray|\bdvds?\b|game\s+consoles?|gaming\s+consoles?|spielekonsolen?)\b/i, 'electronics'],
  [/\b(?:alt(?:[öo]|oe)l[-\s]?absauger|(?:[öo]|oe)labscheider)\b/i, 'automotive'],
  // Pets (Lyra Pet, PawHut, pet toys, pet dryers & pet furniture) MUST precede coffee, toys, and beauty hair dryers.
  [/lecker\.?pet|\blyra\s*(?:pet|horse)\b|\bpawhut\b|\b(?:(?:dog|cat|pet|bird|puppy|kitten)[-\s]+toys?|hundespielzeug\w*|katzenspielzeug\w*|tierspielzeug\w*|vogelspielzeug\w*|katzenfutter|hundefutter|pferdefutter|mineralfutter|fleischmahlzeit|entenh(?:[äa]|ae)lse|flohspray|katzenstreu|tierfutter|hundem(?:[öo]|oe)bel|hundesofa|katzenhaus|kratzm(?:[öo]|oe)bel|hundetrockner|tierhaartrockner)\b|\b(?:haartrockner|f(?:[öo]|oe)hn|gebl(?:[äa]|ae)se|schermaschine)\b.*\bf(?:[üu]|ue)r\s+(?:hunde|katzen|haustiere|tiere)\b/i, 'pets'],
];

const POST_COFFEE_NAME_OVERRIDES = [
  // Kitchen & outdoor thermometers precede medical thermometers; craft supplies precede unmapped Google categories.
  [/\b(?:(?:meat|kitchen|cooking|oven|grill|bbq|food|fridge)[-\s]*thermometers?|(?:braten|grill|fleisch|k(?:[üu]|ue)chen|backofen|k(?:[üu]|ue)hlschrank)[-\s]*thermometer\w*|encaustic\w*|gie[ßs]pulver\w*|seidenmalerei\w*)\b/i, 'home-garden'],
  // Kids ride-on vehicles, foam building blocks & baby comfort blankets must precede electronics/automotive.
  [/\b(?:aiyaplay|schmusetuch|bauspielzeug\w*|baukl(?:[öo]|oe)tze\w*|softbausteine\w*|bausteine\s+f(?:[üu]|ue)r\s+kinder|kinder[-\s]?(?:elektro)?(?:auto|fahrzeug|motorrad|motocross|quad|traktor|roller)|elektro[-\s]?kinderauto)\b/i, 'toys'],
  // Cosmetic serums, skincare ampoules, hair colour & makeup precede medical ampoules in health.
  [/\b(?:wella\b.*\b(?:koleston|color|illumina|shampoo|sp(?:[üu]|ue)lung|maske|haar\w*)|koleston\b|haarfarbe\w*|haart(?:[öo]|oe)nung\w*|anti-?aging|gesichts|haut|beauty|kosmetik|pflege|augen|wimpern|haar)\b.*\b(?:hyaluron\w*|retinol\w*|niacinamid\w*|ampullen?|ser(?:um|en))|\b(?:wella\s+koleston|haarfarbe\w*|haart(?:[öo]|oe)nung\w*)\b|\b(?:hyaluron\w*|retinol\w*|niacinamid\w*)[-\s]*(?:ampullen?|ser(?:um|en)|creme\w*|gel\w*|konzentrat\w*|booster\w*)\b/i, 'beauty'],
  // Instant cameras explicitly classify as electronics (not defaulted fallback).
  [/\b(?:instax\b|sofortbildkamera\w*)\b/i, 'electronics'],
  // Household cleaning/care chemicals (compound, forward & reverse-order laundry and dishwasher detergent pods/capsules) precede health capsules.
  [/\b(?:allzweckreiniger|glasreiniger|badreiniger|felgenreiniger|putzmittel|sp(?:[üu]|ue)lmittel|(?:sp(?:[üu]|ue)lmaschinen|geschirrsp(?:[üu]|ue)l|waschmittel|vollwaschmittel|colorwaschmittel|feinwaschmittel|wasch)[-\s]*(?:kapseln|pods?|tabs?|caps?|discs?)|(?:waschmittel|vollwaschmittel|colorwaschmittel|feinwaschmittel|wasch|sp(?:[üu]|ue)lmaschinen|geschirrsp(?:[üu]|ue)l|ariel|persil|lenor|finish|somat|fairy|calgon|perwoll|spee|sunil|coral|frosch|everdrop)\b[^;|]{0,60}\b(?:kapseln|pods?|tabs?|caps?|discs?)|(?:kapseln|pods?|tabs?|caps?)\b[^;|]{0,50}\b(?:sp(?:[üu]|ue)lmaschine\w*|geschirrsp(?:[üu]|ue)l\w*|waschmaschine\w*|w(?:[äa]|ae)sche\w*)|entkalker|enteiser|entfeuchter|scheibenklar)\b/i, 'home-garden'],
  // Health (pharmacies, dietary & botanical supplements, medical gloves & home medical devices): strong positive supplement/medical signals after coffee/detergent guards.
  // Never match generic `*öl Tropfen` / `*extrakt Pulver` (which collide with hair oil, chain oil, fragrance oil, and vanilla extract)
  // or bare pack-size `Kapseln 120 Stück` ahead of valid feed taxonomy (e.g. `CO2 Kapseln` under `Kitchen & Dining`).
  [/\b(?:(?:medizinische|sterile|nitril|latex|vinyl|einmal|einweg|untersuchungs)[-\s]*handschuhe|(?:medical|surgical|examination|nitrile)[-\s]+gloves?|magnesium\w*(?:[-\s]+(?:citrat|komplex|oxid|bisglycinat|glycinat|malat|carbonat|chelat|kapseln|tabletten|pulver|\d+\s*mg))?|omega[-\s]?3|(?:kurkuma|curcuma|coenzym\s*q10|ubiquinol|q10|kreatin|creatin|multivitamin\w*|biotin|melatonin|kollagen|collagen|astaxanthin|berberin|resveratrol|quercetin|glucosamin|chondroitin|selen|eisen|jod|kalium|calcium|kalzium|fols(?:[äa]|ae)ure|folat|ginkgo|ginseng|maca|rhodiola|baldrian|melisse|passionsblume|johanniskraut|mariendistel|artischocke|schwarzk(?:[üu]|ue)mmel\w*|nachtkerzen\w*|hanf(?:[öo]|oe)l|krill(?:[öo]|oe)l|lein(?:[öo]|oe)l|algen(?:[öo]|oe)l|fisch(?:[öo]|oe)l|oregano(?:[öo]|oe)l|borretsch(?:[öo]|oe)l|sanddorn(?:[öo]|oe)l|traubenkern\w*|granatapfel\w*|hagebutte\w*|acerola\w*|olivenblatt\w*|lebertran|propolis|moringa|cranberry|reishi|lion'?s\s*mane|hericium|cordyceps|chaga|colostrum|kolostrum|tribulus|saw\s*palmetto|s(?:[äa]|ae)gepalme|k(?:[üu]|ue)rbiskern\w*|brennnessel\w*|weihrauch|boswellia|teufelskralle|flohsamen\w*|inulin|bromelain|papain|serrapeptase|nattokinase|knoblauch|ingwer|gr(?:[üu]|ue)ntee|lutein|zeaxanthin|aminos(?:[äa]|ae)ure\w*|pflanzenextrakt\w*|l-?[a-z]{4,12}|opc|msm|nac|n-?acetyl\w*)(?:[-\s]+\d+(?:[.,]\d+)?(?:\s*(?:mg|mcg|µg|g|iu|i\.?\s*e\.?))?)?(?:[-\s]+(?:hochdosiert|vegan\w*|bio))?[-\s]+(?:kapseln|tabletten|softgels?|gummies|pulver|tropfen|komplex)|\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|iu|i\.?\s*e\.?|mrd\.?\s*kbe|cfu)\b[^;|]{0,40}\b(?:kapseln|tabletten|softgels?)\b|\b(?:kapseln|tabletten|softgels?)\b[^;|]{0,40}\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|iu|i\.?\s*e\.?|mrd\.?\s*kbe|cfu)\b|ashwagandha|probiotik\w*|chlorella|spirulina|zink[-\s]+(?:bisglycinat|tabletten|kapseln|\d+\s*mg)|vitamin[-\s]*(?:[abcdek]\d*|komplex)[-\s]+(?:kapseln|tabletten|tropfen|komplex|\d+)|nahrungserg(?:[äa]|ae)nzung\w*|mikron(?:[äa]|ae)hrstoffe?|brausetabletten|weichkapseln|hartkapseln|ampullen?|globuli|hom(?:[öo]|oe)opath\w*|arzneimittel|orthomol|fresubin|fortimel|blutdruckmessger(?:[äa]|ae)t\w*|blutzuckermessger(?:[äa]|ae)t\w*|blutzucker[-\s]*(?:teststreifen|lanzetten|messsystem\w*)|blood\s+pressure\s+monitors?|blood\s+glucose|pulsoximeter|fieberthermometer\w*)\b/i, 'health'],
  // Facial & cosmetic cleansers must precede household cleaning chemicals ("reiniger").
  [/\b(?:gesichtsreiniger|reinigungsschaum|reinigungsgel|reinigungsmilch|mizellenwasser|abschmink\w*)\b/i, 'beauty'],
  // Bedding, notebooks, child car seats & sleepwear.
  [/\b(?:bettdecken?|kissenbez(?:ug|(?:[üu]|ue)ge)|bettw(?:[äa]|ae)sche|wendebettw(?:[äa]|ae)sche|spannbettlaken|bettlaken|schafwolldecken?|steppdecken?|notizb(?:[üu]|ue)ch\w*|kindersitz\w*|babyschale\w*|sitzerh(?:[öo]|oe)hung\w*)\b/i, 'home-garden'],
  [/\b(?:schlafanz(?:ug|(?:[üu]|ue)ge)|pyjamas?|nachthemd(?:en)?|strampler|(?:baby|kinder|sommer|winter|ganzjahres)[-\s]*schlafs(?:ack|(?:[äa]|ae)cke)|schlafs(?:ack|(?:[äa]|ae)cke)[-\s]+(?:f(?:[üu]|ue)r\s+)?(?:babys?|kinder)|(?:baby|infant|toddler|kids?)[-\s]+sleeping\s+bags?)\b/i, 'fashion'],
  [/\b(?:mumienschlafs\w*|campingschlafs\w*|outdoor[-\s]*schlafs\w*|sleeping\s+bags?)\b/i, 'sports'],
  // Bathroom hair-dryer / styling mounts & holders belong in home-garden, ahead of styling appliances.
  [/\b(?:wandhalter(?:ung)?|halterung|haartrocknerhalter\w*|f(?:[öo]|oe)hnhalter\w*)\b.*\b(?:haartrockner|f(?:[öo]|oe)hn|lockenstab|gl(?:[äa]|ae)tteisen)\b|\b(?:haartrockner|f(?:[öo]|oe)hn)[-\s]*(?:halter(?:ung)?|wandhalter(?:ung)?|st(?:[äa]|ae)nder|aufbewahrung)\b/i, 'home-garden'],
  // Hair-care / styling appliances (Shark Beauty) — anchored so "Haartrocknerhalter" does not match.
  [/\b(?:flexstyle|speedstyle|cryoglow|smoothstyle|haartrockner|haarstyler|lockenstab|warmluftb(?:[üu]|ue)rste)\b(?!\s*halter)/i, 'beauty'],
  // Small home, kitchen, cooling, laundry, ironing, furniture & floor-care appliances.
  [/\b(?:hei[ßs]{1,2}luftfritteuse\w*|air\s?fryers?|pizza(?:ofen|(?:[öo]|oe)fen)|back(?:ofen|(?:[öo]|oe)fen)|brotbackautomat\w*|joghurtbereiter|mikrowellen?|dunstabzug\w*|w(?:[äa]|ae)schetrockner|ablufttrockner|waschmaschinen?|geschirrsp(?:[üu]|ue)ler|k(?:[üu]|ue)hlschr(?:ank|(?:[äa]|ae)nke)|gefrierschr(?:ank|(?:[äa]|ae)nke)|dampfb(?:[üu]|ue)geleisen|dampfgl(?:[äa]|ae)tter|b(?:[üu]|ue)geleisen|b(?:[üu]|ue)gelstation\w*|b(?:[üu]|ue)gelbrett\w*|schminktisch\w*|frisiertisch\w*|badezimmerm(?:[öo]|oe)bel|toilettenpapierhalter|kleiderschr(?:ank|(?:[äa]|ae)nke)|schuhschr(?:ank|(?:[äa]|ae)nke)|kommoden?|garderoben?|gartenschuppen|ger(?:[äa]|ae)teschuppen|b(?:[üu]|ue)rost(?:uhl|(?:[üu]|ue)hle)|schreibtischst(?:uhl|(?:[üu]|ue)hle)|loungesessel|gaming[-\s]?st(?:uhl|(?:[üu]|ue)hle)|staubsauger|akku-?staubsauger|saugroboter|wischsauger|hydrovac|dampfreiniger|dampfmopp|teppichreiniger|k(?:[üu]|ue)hlbox(?:en)?|frostvault|ventilator(?:en)?|flex\s?breeze|luftreiniger|eismaschinen?|standmixer|multikocher|foodi|slushi|messerbl(?:ock|(?:[öo]|oe)cke)|kaffeemaschinen?|espressomaschinen?|kaffeevollautomat\w*|coffee\s*makers?|toasters?|wasserkocher|kontaktgrills?|shark\s+(?:detect|stratos|matrix|power\s?detect)|ninja\s+(?:woodfire|creami|crispi|blast|thirsti|detect|luxe|double\s*stack|possible\s?cooker|artisan)|woodfire|creami)\b/i, 'home-garden'],
];

const NAME_CATEGORY_OVERRIDES = [...PRE_COFFEE_NAME_OVERRIDES, ...POST_COFFEE_NAME_OVERRIDES];

// Allow optional colons and `/`, `,`, `+`, `&` inside compatibility lists ("kompatibel mit: Nespresso / Senseo Maschinen",
// "für Nespresso, Senseo & Dolce Gusto Maschinen") and strip bundled starter consumable tails ("+ 14 Kaffeekapseln",
// "+ 48 Kaffeepads", "mit 48 Kaffee-Pads", "inkl. 14 Kapseln") so `primarySubject` isolates the primary product identity.
const COFFEE_COMPAT_CLAUSE_RE =
  /(?:\b(?:(?:kompatibel\s+mit|passend\s+f(?:[üu]|ue)r|geeignet\s+f(?:[üu]|ue)r|compatible\s+with)\s*:?\s*[^;|()]{1,140}|(?:f(?:[üu]|ue)r|for)\s*:?\s*(?:[^;|()]{1,140}?\b(?:maschinen?|automaten?|vollautomaten?|kapselmaschinen?|padmaschinen?|systeme?)\b|[^,;():|]{1,110})|(?:inkl(?:usive|\.)?|including)\s*:?\s*[^,;():|]{1,110})|(?:\+\s*|\b(?:mit|plus)\s+)(?:ca\.?\s*)?(?:\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)?(?:(?:st(?:[üu]|ue)ck|stk\.?|er|g|kg|gramm|pack\w*|box\w*)\s+)?)(?:[a-zäöüß-]+\s+){0,2}(?:(?:(?:kaffee|espresso|coffee|tee|kakao|chai)[-\s]+)?(?:kapseln|pads|pods?|capsules?|bohnen|t-?discs?)|kaffeekapseln|kaffeepads|kaffeebohnen|teekapseln|kakaokapseln|probierpaket\w*|starter[-\s]*(?:set|paket)\w*)\b[^;|()]{0,60})/gi;

const COFFEE_PRIMARY_HARDWARE_OR_CARE_RE =
  /\b(?:kaffeepadmaschine\w*|kapselmaschine\w*|padmaschine\w*|kaffeemaschine\w*|espressomaschine\w*|siebtr(?:[äa]|ae)ger\w*|kaffeevollautomat\w*|vollautomat\w*|coffee\s*makers?|espresso\s*makers?|milchaufsch(?:[äa]|ae)umer\w*|aeroccino\w*|kapselhalter\w*|kapselst(?:[äa]|ae)nder\w*|kapselspender\w*|padhalter\w*|paddose\w*|entkalker\w*|reinigungstabletten\b|wasserfilter\w*|(?:nespresso|dolce\s*gusto|tassimo|senseo|cafissimo)\b.*\b(?:maschine\w*|automat\w*|entkalker\w*))\b/i;

const COFFEE_EXPLICIT_CONSUMABLE_SUBJECT_RE =
  /\b(?:(?:nespresso|nescaf[eé]|dolce\s*gusto|tassimo|senseo|cafissimo|lavazza|a\s+modo\s+mio|illy|iperespresso|starbucks|tchibo|jacobs|dallmayr|segafredo|bialetti|l'or|cremesso|k-fee|m[öo]venpick)\b.*\b(?:kapseln|pads|pods?|capsules?|bohnen|kaffeebohnen|t-?discs?)\b|(?:kapseln|pads|pods?|capsules?|bohnen|kaffeebohnen|t-?discs?)\b.*\b(?:nespresso|nescaf[eé]|dolce\s*gusto|tassimo|senseo|cafissimo|lavazza|a\s+modo\s+mio|illy|iperespresso|starbucks|tchibo|jacobs|dallmayr|segafredo|bialetti|l'or|cremesso|k-fee|m[öo]venpick)\b|(?:kaffee|espresso|tee|kakao|chai|trinkschokolade\w*)[-\s]*(?:kapseln|pads|bohnen)|(?:kapseln|pads|pods?|capsules?)[-\s]+(?:chai\s*latte|kakao|tee|espresso|lungo|cappuccino|latte\s*macchiato)|kaffeekapseln|kaffeepads|kaffeebohnen|teekapseln|kakaokapseln|(?:coffee|tea|cocoa|chai)\s+(?:capsules?|pods?|beans?))\b/i;

const COFFEE_PRIMARY_CONSUMABLE_NOUN_RE = /\b(?:kapseln|pads|pods?|capsules?|bohnen|kaffeebohnen|t-?discs?)\b/i;
const COFFEE_CONTEXT_RE =
  /\b(?:nespresso|nescaf[eé]|dolce\s*gusto|tassimo|senseo|cafissimo|lavazza|a\s+modo\s+mio|illy|iperespresso|starbucks|tchibo|jacobs|dallmayr|segafredo|bialetti|l'or|cremesso|k-fee|m[öo]venpick|kaffee\w*|espresso\w*|coffee|lungo|ristretto|arabica|robusta|crema|cappuccino|latte\s*macchiato|chai\s*latte|\btee\b|teekapseln|\bkakao\b|kakaokapseln|trinkschokolade\w*|hei[ßs]getr[äa]nk\w*)\b/i;

const COFFEE_APPLIANCE_MAKER_WITH_SYSTEM_RE =
  /\b(?:de'?longhi|krups|philips|bosch|siemens|jura|melitta|wmf|severin|sage|nivona|gastroback|smeg|miele|bauknecht)\b.*\b(?:nespresso|nescaf[eé]|dolce\s*gusto|tassimo|senseo|cafissimo|a\s+modo\s+mio|iperespresso)\b|\b(?:nespresso|nescaf[eé]|dolce\s*gusto|tassimo|senseo|cafissimo)\b.*\b(?:de'?longhi|krups|philips|bosch|siemens|mini\s+me|infinissima|oblo|jovia|movenza|esperta|eclipse|drop|stelia|colors)\b/i;

const COFFEE_DRINKWARE_OR_MODEL_HARDWARE_RE =
  /\b(?:kaffeetasse\w*|espressotasse\w*|cappuccinotasse\w*|teetasse\w*|tassen[-\s]*sets?\b|becher[-\s]*sets?\b|kaffeebecher\w*|thermobecher\w*|isolierbecher\w*|reisebecher\w*|kaffeekanne\w*|thermoskanne\w*|de'?longhi\s+(?:magnifica|dinamica|primadonna|eletta|dedica|rivelia)\b|jura\s+(?:[ejzds]\d+\b|ena\b|giga\b|ono\b)|melitta\s+(?:caffeo|purista|barista|aromafresh)\b|siemens\s+eq\.?\d+\b|philips\s+(?:lattego|ep\d{4}|hd\d{3,})\b|(?:nespresso|dolce\s*gusto|tassimo|senseo|cafissimo)\b.*\b(?:vertuo\w*|piccolo\w*|mini\s+me\b|infinissima\w*|oblo\b|jovia\b|suny\w*|citiz\w*|pixie\w*|essenza\w*|inissia\w*|lattissima\w*|creatista\w*|genio\w*|lumio\w*|select\b|original\b|maestro\b|switch\b|quadrante\b|viva\s+caf[eé]\b|csa\d+\w*|hd\d{3,}\w*|kp\d{3,}\w*|edg\d{3,}\w*|tassen?\b|becher\b|gl(?:as|(?:[äa]|ae)ser)\b|halter\w*|st(?:[äa]|ae)nder\w*|spender\w*))\b/i;

function classifyCoffeeTitleOverride(rawTitle) {
  const full = String(rawTitle || '');
  if (!full) return null;
  const primarySubject = full.replace(COFFEE_COMPAT_CLAUSE_RE, ' ');
  // 1. Primary product subject is hardware, frother, pod holder, descaler, or appliance care -> home-garden
  if (COFFEE_PRIMARY_HARDWARE_OR_CARE_RE.test(primarySubject)) {
    // Guard generic "Reinigungstabletten" / "Wasserfilter" so only coffee/appliance care triggers here
    if (
      /\b(?:reinigungstabletten|wasserfilter\w*)\b/i.test(primarySubject) &&
      !/\b(?:kaffee\w*|espresso\w*|vollautomat\w*|maschine\w*|nespresso|dolce\s*gusto|tassimo|senseo|cafissimo|delonghi|jura|siemens|philips|melitta|krupsk?)\b/i.test(full)
    ) {
      return null;
    }
    return 'home-garden';
  }
  // 2. Primary product subject is a coffee/tea/cocoa consumable (capsules, pods, pads, beans), even when mentioning
  // compatible machines ("Kapseln für Nespresso Maschinen", "Kaffeekapseln kompatibel mit Nespresso / Senseo Maschinen").
  if (
    COFFEE_EXPLICIT_CONSUMABLE_SUBJECT_RE.test(primarySubject) ||
    (COFFEE_PRIMARY_CONSUMABLE_NOUN_RE.test(primarySubject) && COFFEE_CONTEXT_RE.test(full))
  ) {
    return 'food-grocery';
  }
  // 3. Drinkware and model-only or maker+system coffee appliances (including starter bundles after stripping `+ N Kapseln`) -> home-garden
  if (
    COFFEE_DRINKWARE_OR_MODEL_HARDWARE_RE.test(primarySubject) ||
    (!COFFEE_PRIMARY_CONSUMABLE_NOUN_RE.test(primarySubject) && COFFEE_APPLIANCE_MAKER_WITH_SYSTEM_RE.test(primarySubject))
  ) {
    return 'home-garden';
  }
  return null;
}

function nameOverrideCategory(productName) {
  const title = String(productName || '');
  for (const [re, slug] of PRE_COFFEE_NAME_OVERRIDES) if (re.test(title)) return slug;
  const coffeeOverride = classifyCoffeeTitleOverride(title);
  if (coffeeOverride) return coffeeOverride;
  for (const [re, slug] of POST_COFFEE_NAME_OVERRIDES) if (re.test(title)) return slug;
  return null;
}

// Title-only product-noun fallback rules consulted ONLY when feed categoryName + merchantCategory are empty or unmapped.
// Strictly uses unambiguous product nouns (zero multi-category brand tokens).
const TITLE_FALLBACK_RULES = [
  [/\b(?:hundeleine\w*|hundehalsband\w*|hundegeschirr\w*|hundespielzeug\w*|hundemantel\w*|hundebett\w*|katzenspielzeug\w*|katzenklo\w*|kratzbaum\w*|kratzbrett\w*|futternapf\w*|trinkbrunnen|nagerheim\w*|vogelfutter|aquari(?:um|en)|terrari(?:um|en)|trixie|duvoplus|furminator|vitakraft)\b/i, 'pets'],
  [/\b(?:kaffeebohnen|kaffeekapseln|kaffeepads|teekapseln|kakaokapseln|(?:kaffee|espresso|tee|kakao|chai)[-\s]*(?:kapseln|pads|bohnen)|whisky|whiskey|champagner|rotwein|weisswein|wei[ßs]wein|prosecco|oliven(?:[öo]|oe)l|bienenhonig|manuka[-\s]*honig|\bhonig\b|pralinen|schokolade)\b|\bespresso\b.*\b\d+\s*(?:g|kg)\b/i, 'food-grocery'],
  [/\b(?:sommerreifen|winterreifen|ganzjahresreifen|allwetterreifen|autoreifen|motorradreifen|motor(?:[öo]|oe)l|scheibenwischer|autobatterie\w*|bremsbel(?:[äa]|ae)ge|bremsscheiben|dachbox(?:en)?|fahrradtr(?:[äa]|ae)ger)\b/i, 'automotive'],
  // Office & stationery product nouns and bidirectional household detergent capsules/pods precede health/beauty/electronics.
  [/\b(?:textmarker|kugelschreiber|f(?:[üu]|ue)llhalter|bleistifte?|buntstifte?|filzstifte?|aktenordner|\bordner\b|ringb(?:uch|(?:[üu]|ue)cher)|schnellhefter|hefter|locher|tacker|briefumschl(?:ag|(?:[äa]|ae)ge)|schreibtischunterlage\w*|(?:waschmittel|vollwaschmittel|colorwaschmittel|feinwaschmittel|wasch|sp(?:[üu]|ue)lmaschinen|geschirrsp(?:[üu]|ue)l|ariel|persil|lenor|finish|somat|fairy|calgon|perwoll|spee|sunil|coral|frosch|everdrop)\b[^;|]{0,60}\b(?:kapseln|pods?|tabs?|caps?|discs?)|(?:kapseln|pods?|tabs?|caps?)\b[^;|]{0,50}\b(?:sp(?:[üu]|ue)lmaschine\w*|geschirrsp(?:[üu]|ue)l\w*|waschmaschine\w*|w(?:[äa]|ae)sche\w*))\b/i, 'home-garden'],
  // Supplements & medical devices require positive supplement/medical evidence (never bare `kapseln`) so non-health capsules never silently misroute.
  [/\b(?:(?:medizinische|sterile|nitril|latex|vinyl|einmal|einweg|untersuchungs)[-\s]*handschuhe|magnesium\w*|omega[-\s]?3|vitamin[-\s]*(?:[abcdek]\d*|komplex)|zink(?:\s+bisglycinat|\s+tabletten|\s+kapseln)?|probiotik\w*|ashwagandha|chlorella|spirulina|(?:kurkuma|curcuma|coenzym\s*q10|ubiquinol|q10|kreatin|creatin|multivitamin\w*|biotin|melatonin|kollagen|collagen|astaxanthin|berberin|resveratrol|quercetin|glucosamin|chondroitin|selen|eisen|jod|kalium|calcium|kalzium|fols(?:[äa]|ae)ure|folat|ginkgo|ginseng|maca|rhodiola|baldrian|mariendistel|artischocke|schwarzk(?:[üu]|ue)mmel|lutein|aminos(?:[äa]|ae)ure\w*|pflanzenextrakt\w*|l-?[a-z]{4,12}|opc|msm|nac|n-?acetyl\w*)(?:[-\s]+\d+(?:[.,]\d+)?(?:\s*(?:mg|mcg|µg|g|iu|i\.?\s*e\.?))?)?(?:[-\s]+(?:hochdosiert|vegan\w*|bio))?[-\s]+(?:kapseln|tabletten|softgels?|gummies|pulver|tropfen|komplex)|\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|iu|i\.?\s*e\.?|mrd\.?\s*kbe|cfu)\b[^;|]{0,40}\b(?:kapseln|tabletten|softgels?)\b|\b(?:kapseln|tabletten|softgels?)\b[^;|]{0,40}\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|iu|i\.?\s*e\.?|mrd\.?\s*kbe|cfu)\b|filmtabletten|brausetabletten|tabletten|weichkapseln|hartkapseln|softgels?|blutzucker\w*|blutdruck\w*|teststreifen|lanzetten|fieberthermometer\w*)\b/i, 'health'],
  // Fashion & eyewear precede toys/beauty/sports so "Sonnenbrille", "Rucksack", or "Baby Schlafsack" never misclassify.
  [/\b(?:(?:baby|kinder|sommer|winter|ganzjahres)[-\s]*schlafs(?:ack|(?:[äa]|ae)cke)|schlafs(?:ack|(?:[äa]|ae)cke)[-\s]+(?:baby|kinder)|badeanz(?:ug|(?:[üu]|ue)ge)|bikinis?|badehosen?|swimwear|rucks(?:ack|(?:[äa]|ae)cke)|sporttaschen?|reisetaschen?|umh(?:[äa]|ae)ngetaschen?|handtaschen?|geldbeutel|geldb(?:[öo]|oe)rsen?|portemonnaies?|trolleys?|gep(?:[äa]|ae)ckanh(?:[äa]|ae)nger|regenschirme?|sonnenbrillen?|socken|str(?:[üu]|ue)mpfe|t-?shirts?|pullover|hoodies?|jacken?|hosen?|sneakers?|stiefel|hausschuhe|g(?:[üu]|ue)rtel|m(?:[üu]|ue)tzen?|handschuhe|armbanduhren?|halsketten?|ohrringe|schl(?:[üu]|ue)sselanh(?:[äa]|ae)nger)\b/i, 'fashion'],
  [/\b(?:edt|edp|edc)\b|\beau\s+de\s+(?:toilette|parfum|cologne|beaute|fraiche)\b|\b(?:parf(?:[üu]|ue)m\w*|after\s*shave|deodorants?|deo\s+(?:roll|spray|stick)|duschgel|shower\s*(?:gel|foam|cream|oil)|bath\s*(?:soak|gel|foam|oil|salt)|badezusatz|body\s*(?:lotion|milk|cream|butter|mist|scrub|oil)|k(?:[öo]|oe)rper(?:lotion|pflege|creme|(?:[öo]|oe)l|butter)|gesichts(?:creme|pflege|wasser|maske|peeling|serum|(?:[öo]|oe)l)|tagescreme|nachtcreme|augencreme|handcreme|fu(?:ss|ß)creme|(?!wund|heil)(?:haut|pflege|feuchtigkeits)?creme|eye\s*(?:cream|gel|serum|liner|shadow)|lip\s*(?:balm|gloss|stick|liner)|lippen(?:stift|pflege|balsam)|mascara|eyeliner|kajal|lidschatten|foundation|concealer|blush|bronzer|nagellack|nail\s*polish|make[-\s]?up|cleanser|cleansing|micellar|mizellen\w*|gesichtsserum|haarmaske|haarkur|haar(?:[öo]|oe)l|haarspray|haarfarbe|rasierklingen?|rasierer|shavers?|shampoos?|conditioner|sonnen(?:creme|milch|schutz|spray)|sun\s*(?:cream|lotion|spray|after|protection))\b|\b(?:serum|cream|creme|lotion|peeling|scrub|essence)\b.*\b\d+\s*(?:ml|g)\b/i, 'beauty'],
  [/\b(?:pl(?:[üu]|ue)sch(?:figur\w*|tier\w*)?|kuscheltier\w*|stofftier\w*|puzzles?|brettspiele?|kartenspiele?|gesellschaftsspiele?|familienspiele?|kinderspiele?|partyspiele?|w(?:[üu]|ue)rfelspiele?|logik[-\s]*r(?:[äa]|ae)tsel|spielfigur\w*|sammelfigur\w*|action[-\s]?figur\w*|modellautos?|modellfahrzeuge?|modellbaus(?:atz|(?:[äa]|ae)tze)|spielsets?|spielzelte?|spielzeug\w*|doktorkoffer|xylophon|b(?:[üu]|ue)gelperlen|sch(?:[üu]|ue)leretuis?|federm(?:[äa]|ae)ppchen|schlamper(?:etuis?|m(?:[äa]|ae)ppchen)|schulranzen|schulrucks(?:ack|(?:[äa]|ae)cke)|kinderrucks(?:ack|(?:[äa]|ae)cke)|wasserpistolen?|seifenblasen|puppen?|puppenwagen|klemmbausteine|lego|playmobil|schleich|ravensburger|clementoni|bburago|sluban)\b/i, 'toys'],
  [/\b(?:encaustic\w*|gie[ßs]pulver\w*|seidenmalerei\w*|bastel(?:set|bedarf|papier|kleber|filz|holz)?|staffelei\w*|acrylfarbe\w*|aquarellfarbe\w*|bohrhammer|akkuschrauber|bohrmaschinen?|schlagbohr\w*|stichs(?:[äa]|ae)gen?|kreiss(?:[äa]|ae)gen?|s(?:[äa]|ae)bels(?:[äa]|ae)gen?|kapps(?:[äa]|ae)gen?|winkelschleifer|exzenterschleifer|multischleifer|oberfr(?:[äa]|ae)sen?|hei(?:ss|ß)luftgebl(?:[äa]|ae)se|schraubendreher|schraubenschl(?:[üu]|ue)ssel|drehmomentschl(?:[üu]|ue)ssel|seitenschneider|abisolierzangen?|rohrzangen?|steckschl(?:[üu]|ue)ssel|bohrer|s(?:[äa]|ae)gebl(?:att|(?:[äa]|ae)tter)|trennscheiben?|wasserwaagen?|zollstock|hochdruckreiniger|fensterreiniger|kehrmaschinen?|rasenm(?:[äa]|ae)her|rasentrimmer|heckenscheren?|kettens(?:[äa]|ae)gen?|laubbl(?:[äa]|ae)ser|gartenschl(?:auch|(?:[äa]|ae)uche)|schlauchwagen|rasensprenger|gartenscheren?|astscheren?|blument(?:opf|(?:[öo]|oe)pfe)|pflanzk(?:[üu]|ue)bel|hochbeete?|bilderrahmen|holzrahmen|wechselrahmen|galerierahmen|fotoalb(?:um|en)|bodenvasen?|vasen?|skulptur(?:en)?|dekofigur(?:en)?|wandbilder?|leinwandbilder?|kerzenhalter|windlicht(?:er)?|wanduhren?|tischuhren?|wecker|kissen|wolldecken?|tagesdecken?|badehandt(?:uch|(?:[üu]|ue)cher)|handt(?:uch|(?:[üu]|ue)cher)|duscht(?:uch|(?:[üu]|ue)cher)|badematten?|duschvorh(?:ang|(?:[äa]|ae)nge)|seifenspender|toilettenb(?:[üu]|ue)rsten?|w(?:[äa]|ae)schek(?:orb|(?:[öo]|oe)rbe)|w(?:[äa]|ae)schest(?:[äa]|ae)nder|m(?:[üu]|ue)lleimer|treteimer|abfallsammler|aufbewahrungsbox(?:en)?|ordnungsbox(?:en)?|brotk(?:asten|(?:[äa]|ae)sten)|vorratsdosen?|lunchbox(?:en)?|brotdosen?|lunchtaschen?|trinkflaschen?|isolierflaschen?|thermoskannen?|kaffeekannen?|reisebecher|thermobecher|kaffeebecher|tassen?|trinkgl(?:as|(?:[äa]|ae)ser)|weingl(?:as|(?:[äa]|ae)ser)|karaffen?|kocht(?:opf|(?:[öo]|oe)pfe)|bratpfannen?|pfannen?|kasserollen?|br(?:[äa]|ae)ter|schnellkocht(?:opf|(?:[öo]|oe)pfe)|backformen?|springformen?|auflaufformen?|k(?:[üu]|ue)chenmesser|schneidebrett(?:er)?|salatschleudern?|k(?:[üu]|ue)chenwaagen?|waffeleisen|sandwichmaker|handmixer|stabmixer|k(?:[üu]|ue)chenmaschinen?|entsafter|milchaufsch(?:[äa]|ae)umer|deckenleuchten?|wandleuchten?|tischleuchten?|stehleuchten?|pendelleuchten?|aussenleuchten?|taschenlampen?|stirnlampen?|makita|knipex|dewalt|metabo|gardena|brabantia|zwilling)\b/i, 'home-garden'],
  [/\b(?:usb[-\s]?[abc234]|hdmi|displayport|thunderbolt|lightning[-\s]?kabel|ladekabel|netzwerkkabel|ladeger(?:[äa]|ae)te?|netzteile?|powerbanks?|speicherkarten?|microsd|sdxc|sdhc|usb[-\s]?sticks?|festplatten?|ssd|hdd|nvme|nas|kopfh(?:[öo]|oe)rer|headsets?|earbuds|lautsprecher|soundbars?|mikrofone?|tastatur(?:en)?|keyboards?|mousepads?|webcams?|monitore?|fernseher|oled|qled|beamer|projektoren?|switches?|router|repeater|fritz!?\s*box|drucker|scanner|toner(?:kartusche)?|tintenpatronen?|druckerpatronen?|etikettendrucker|panzerglas|panzerglass|displayschutz\w*|schutzfolien?|handyh(?:[üu]|ue)llen?|schutzh(?:[üu]|ue)llen?|tableth(?:[üu]|ue)llen?|kamerataschen?|objektive?|stative?|spektive?|ferngl(?:as|(?:[äa]|ae)ser)|wildkameras?|(?:[üu]|ue)berwachungskameras?|aussenkameras?|innenkameras?|smartwatches?|fitnesstracker|radiowecker|taschenrechner|aktenvernichter|laminierger(?:[äa]|ae)te?|galaxy\s+tab|iphone|ipad|airpods|playstation|xbox|nintendo)\b/i, 'electronics'],
  [/\b(?:isomatten?|schlafs(?:ack|(?:[äa]|ae)cke)|k(?:[üu]|ue)hltaschen?|gaskocher|zelte?|fahrr(?:ad|(?:[äa]|ae)der)|fahrradhelme?|fahrradschl(?:oss|(?:[öo]|oe)sser)|luftpumpen?|trinkrucks(?:ack|(?:[äa]|ae)cke)|yogamatten?|hanteln?|tischtennis\w*|federball|badminton|fu(?:ss|ß)b(?:all|(?:[äa]|ae)lle)|basketb(?:all|(?:[äa]|ae)lle)|schwimmbrillen?|tauchmasken?|luftmatratzen?)\b/i, 'sports'],
];

// Non-medical capsule contexts: cartridges, drinks, cleaning, fragrance, bath and body care. Matched as word
// prefixes because German compounds put the context first ("Badeöl Kapseln", "Duftöl Kapseln", "Sahnekapseln").
const NON_MEDICAL_CAPSULE_CUE_RE =
  /\b(?:co2|kohlens(?:[äa]|ae)ure|gas|sahne|lachgas|n2o|soda|sprudel|kaffee|espresso|tee|kakao|sp(?:[üu]|ue)l|wasch|reinig|farbe|paint|duft|aroma|parf(?:[üu]|ue)m|patrone|kartusche|bade?|dusch|massage|haar|bart|k(?:[öo]|oe)rper|gesicht|haut|pflege|kosmetik|beauty|sauna|kerze|lampe)/i;

// Generic botanical/oil/extract capsules ("Oreganoöl Kapseln", "Brokkoliextrakt Tabletten") carry no reliable
// category on their own: consulted ONLY after feed taxonomy and the named-ingredient rules found nothing,
// and never for bath, fragrance or body-care products.
const GENERIC_BOTANICAL_DOSAGE_RE =
  /\b[a-zäöüß]{3,}(?:[öo]l|extrakt|pulver)(?:[-\s]+\d+(?:[.,]\d+)?(?:\s*(?:mg|mcg|µg|g|iu|i\.?\s*e\.?))?)?(?:[-\s]+(?:hochdosiert|vegan\w*|bio))?[-\s]+(?:kapseln|tabletten|softgels?)\b/i;

function titleFallbackCategory(productName) {
  const title = String(productName || '');
  const coffeeOverride = classifyCoffeeTitleOverride(title);
  if (coffeeOverride) return coffeeOverride;
  for (const [re, slug] of TITLE_FALLBACK_RULES) if (re.test(title)) return slug;
  if (
    (GENERIC_BOTANICAL_DOSAGE_RE.test(title) ||
      /\bkapseln\b\s+\d{2,4}\s*(?:st(?:[üu]|ue)ck|stk\.?|st\.?)\b/i.test(title)) &&
    !NON_MEDICAL_CAPSULE_CUE_RE.test(title)
  ) {
    return 'health';
  }
  return null;
}

const ADVERTISER_CATEGORY = [
  [/lyra\s*pet|lecker\.?pet/i, 'pets'],
  [/vetexpert/i, 'pets'],
  [/\bapotheke\b|\baliva\b|vita[-\s]?world|innonature|\braibu\b|\bliki24\b/i, 'health'],
  [/\bbinu\b|korean\s+cosmetics/i, 'beauty'],
  [/profichemie/i, 'home-garden'],
  [/mediakos/i, 'health'],
  [/gsmnet/i, 'electronics'],
  [/vbs[-\s]?hobby/i, 'home-garden'],
  [/nature.?s\s*way/i, 'health'],
  [/sinocare/i, 'health'],
  [/subside\s+sports/i, 'sports'],
  [/glamory|\bgoldmaid\b|brillenplatz/i, 'fashion'],
  [/\bimou\b|\baosu\b|sunshare|softwarehunter|videobuster/i, 'electronics'],
  [/xp[-\s]?pen/i, 'electronics'],
  [/hawesko/i, 'food-grocery'],
  [/\breifen(?:\.com|direkt|\s+de)\b|polo\s+motorrad/i, 'automotive'],
  [/\bevdance\b/i, 'automotive'],
  [/happy\s*lamps|matten[-\s]?welt|logo[-\s]?matten|\bdusbad\b|\bfornello\b/i, 'home-garden'],
  [/balmyou/i, 'beauty'],
  [/luregod/i, 'sports'],
  [/alphazoo/i, 'pets'],
  [/navimow/i, 'home-garden'],
  [/sportspar/i, 'sports'],
  [/\bsirui\b/i, 'electronics'],
  [/\bcolamy\b/i, 'home-garden'],
  [/schuback/i, 'beauty'],
  [/ihoverboard/i, 'sports'],
  [/evercross/i, 'sports'],
  [/\btenways\b/i, 'sports'],
  [/house[-\s]?of[-\s]?sneakers/i, 'fashion'],
  [/\bedelind\b/i, 'fashion'],
  [/\bsunsy\b/i, 'travel'],
  [/gravur\s*geschenkideen/i, 'home-garden'],
  [/huizbirn/i, 'home-garden'],
  [/\boutin\b/i, 'home-garden'],
  [/\bitehil\b/i, 'electronics'],
  [/\bgeberich\b/i, 'health'],
  [/\bbraingood\b/i, 'health'],
  [/\bugreen\b/i, 'electronics'],
  [/\brenogy\b/i, 'electronics'],
  [/\bhollyland\b/i, 'electronics'],
  [/blazevideo/i, 'electronics'],
  [/\bwelax\b|\bomidi\b|\bautofull\b/i, 'home-garden'],
  [/\banthbot\b/i, 'home-garden'],
  [/kochblume/i, 'home-garden'],
  [/\bkuishi\b/i, 'home-garden'],
  [/\brockbros\b/i, 'sports'],
  [/magazinmomente/i, 'books'],
];

function advertiserCategory(advertiserName) {
  for (const [re, slug] of ADVERTISER_CATEGORY) if (re.test(advertiserName || '')) return slug;
  return null;
}

function mapCategory(categoryName, merchantCategory) {
  if (CATEGORY_EXACT[categoryName]) return { slug: CATEGORY_EXACT[categoryName], defaulted: false };
  const hay = `${categoryName || ''} ${merchantCategory || ''}`;
  for (const [re, slug] of CATEGORY_RULES) if (re.test(hay)) return { slug, defaulted: false };
  return { slug: 'electronics', defaulted: true };
}

function classifyCategory({ categoryName = '', merchantCategory = '', advertiserName = '', productName = '' }) {
  const byAdv = advertiserCategory(advertiserName);
  if (byAdv) return { slug: byAdv, defaulted: false };
  const byName = nameOverrideCategory(productName);
  if (byName) return { slug: byName, defaulted: false };
  const mapped = mapCategory(categoryName, merchantCategory);
  if (!mapped.defaulted) return mapped;
  const byTitleFallback = titleFallbackCategory(productName);
  if (byTitleFallback) return { slug: byTitleFallback, defaulted: false };
  // SharkNinja is an appliance vertical whose beauty SKUs match NAME_CATEGORY_OVERRIDES above.
  if (/shark\s*ninja/i.test(advertiserName || '')) {
    return { slug: 'home-garden', defaulted: false };
  }
  // Mixed-catalog home/lifestyle advertisers avoid electronics mis-shelving on unmapped German categories,
  // while keeping defaulted: true so reportUncategorised() tracks unmapped fall-throughs honestly.
  if (/aosom|vulpes\s*goods|amazgifts/i.test(advertiserName || '')) {
    return { slug: 'home-garden', defaulted: true };
  }
  return mapped;
}

module.exports = {
  CATEGORY_EXACT,
  CATEGORY_RULES,
  NAME_CATEGORY_OVERRIDES,
  TITLE_FALLBACK_RULES,
  ADVERTISER_CATEGORY,
  isGiftCardProduct,
  nameOverrideCategory,
  titleFallbackCategory,
  advertiserCategory,
  mapCategory,
  classifyCategory,
};
