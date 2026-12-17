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
  'Toaster Ovens': 'home-garden',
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

const CATEGORY_RULES = [
  // Disambiguate known cross-category substrings before broader rules run.
  [/\btischtennis\b|\btischkicker\b|\bbillardtisch/i, 'sports'],
  [/\bnotebooks?\b|\bmacbooks?\b|\bchromebooks?\b/i, 'electronics'],
  [/\bnotizb[üu]ch\w*/i, 'home-garden'],
  [/\bkindersitz\w*|\bbabyschale\w*/i, 'home-garden'],
  [/hundem[öo]bel|hundesofa|katzenhaus|kratzm[öo]bel/i, 'pets'],
  [/gesichtsreiniger|reinigungsschaum|reinigungsgel|reinigungsmilch|mizellenwasser|abschmink/i, 'beauty'],
  [/\btablets?\b/i, 'electronics'],
  [/\boffice\s+(software|suite)\b/i, 'electronics'],
  [/\baudio\s*books?\b|\bhörbüch/i, 'books'],
  [/\b(blood\s+pressure|glucose|thermometer|oximeter)\b/i, 'health'],
  [/\b(food\s+storage|storage\s+(box|boxes|bin|bins|container|basket|rack|shelf|cabinet))\b/i, 'home-garden'],
  [/\bcoffee\s*makers?\b/i, 'home-garden'],
  [/outerwear|footwear|trouser|underwear|hosiery|jewell|\bbags?\b|dress|\bshoe|clothing|apparel|scarf|\btops?\b|suspender|garter|lingerie|swimwear|strumpfband|\bschmuck\b|\bbekleidung\b|\bkleidung\b|\bschuhe?\b|\bsneakers?\b|\bstiefel\b|\bjacken?\b|\bhosen?\b|\bpullover\b|\btaschen?\b|\brucks(?:ack|äcke)\b|\b(?:armband)?uhren?\b/i, 'fashion'],
  [/bath|lighting|furnitur|kitchen|garden|\btools?\b|\btables?\b|bedroom|decor|house|\boffice\s+(suppl|furniture|desk|chair)|m[öo]bel|garten|k[üu]che|wohnen|haushalt|\bdeko(?:ration)?\b|beleuchtung|\blampen?\b|\bschr(?:ank|[äa]nke)\b|\bsofas?\b|\bsessel\b|\bst(?:uhl|[üu]hle)\b|\btische?\b|\bregale?\b|pavillon|gew[äa]chshaus|werkzeug/i, 'home-garden'],
  [/cable|printer|periph|\bram\b|software|power suppl|camera|headset|input|monitor|\b(?:data\s+storage|external\s+storage|ssd|hdd|nvme|sd\s*cards?|memory\s*cards?|flash\s*drives?|hard\s*drives?)\b|network|electronic|computer|phone|laptop|tablet|audio|\btv\b/i, 'electronics'],
  [/fitness|sport|outdoor|cycl|\bbike|football|soccer|basketball|tennis|golf|running|hiking|camping|fishing|trikot|e-?scooter|e-?bike|fahrrad|laufband|hantel|ergometer|fitnessger[äa]t|sportger[äa]t/i, 'sports'],
  [/\bpets?\b|tierfutter|hundefutter|katzenfutter|veterin|aquari|terrar|haustier|tierbedarf|hundebett|hundeh[üu]tte|kratzbaum|vogelvoliere|katzenklappe/i, 'pets'],
  [/beaut|cosmetic|skincare|fragrance|perfume|parf[üu]m|kosmetik|hautpflege|haarpflege|k[öo]rperpflege/i, 'beauty'],
  [/\bhealth\b|pharma|apotheke|supplement|medical|medizin|gesundheit/i, 'health'],
  [/wine|food|drink|grocer|beverage|coffee/i, 'food-grocery'],
  [/\btoys?\b|model|\bgame|lego|puzzle|spielzeug|kinderfahrzeug|rutsche|schaukel|baukasten|kuscheltier/i, 'toys'],
  [/\b(?:books?|ebooks?|b[üu]cher|buch)\b/i, 'books'],
  [/\bcars?\b|\bautos?\b|\bautomotive\b|tyre|tire|\bmotor(?:rad|cycle|oil|[öo]l)?\b|\breifen\b|felge|\bkfz\b|wallbox|e-?auto/i, 'automotive'],
  [/\besim\b|\breise(?:n|zubeh[öo]r|koffer)?\b|\bkoffer\b|\bgep[äa]ck\b/i, 'travel'],
];

const NAME_CATEGORY_OVERRIDES = [
  [/balkonkraftwerk|solarmodul|solarpanel|wechselrichter|erweiterungsakku|photovoltaik|\bsolar\b/i, 'electronics'],
  // Pets (Lyra Pet): German pet-food/care words that occur in the titles.
  [/lecker\.?pet|lyra\s*pet|lyra\s*horse|katzenfutter|hundefutter|pferdefutter|mineralfutter|fleischmahlzeit|entenhälse|flohspray|katzenstreu|tierfutter/i, 'pets'],
  // Health (pharmacies & home medical devices): strong unambiguous signals only.
  [/nahrungsergänzung|mikronährstoffe|brausetabletten|\bampullen?\b|\bglobuli\b|homöopath|arznei|orthomol|fresubin|fortimel|blutdruckmess|\bblood\s+pressure\s+monitor|\bpulsoximeter\b/i, 'health'],
  // Facial & cosmetic cleansers must precede household cleaning chemicals ("reiniger").
  [/gesichtsreiniger|reinigungsschaum|reinigungsgel|reinigungsmilch|mizellenwasser|abschmink/i, 'beauty'],
  // Household cleaning/care chemicals.
  [/reiniger|reinigungs|putzmittel|spülmittel|waschmittel|entkalker|enteiser|entfeuchter|scheibenklar|allzweckreiniger/i, 'home-garden'],
  // Bedding & sleepwear (Zizzz.de).
  [/bettdecke|kissenbezug|bettwäsche|spannbettlaken|bettlaken|schafwolldecke|steppdecke/i, 'home-garden'],
  [/schlafanzug|pyjama|nachthemd|strampler|(baby|sommer|winter)schlafsack/i, 'fashion'],
  // Baby comfort blankets / plush loveys (Zizzz.de Schmusetuch).
  [/schmusetuch/i, 'toys'],
  // Hair-care / styling appliances (Shark Beauty).
  [/flexstyle|speedstyle|cryoglow|smoothstyle|haartrockner|haarstyler|lockenstab|warmluftb[üu]rste/i, 'beauty'],
  // Small home, kitchen, cooling, laundry, furniture & floor-care appliances.
  [/hei[ßs]{1,2}luftfritteuse|air\s?fryer|pizzaofen|backofen|mikrowelle|dunstabzug|w[äa]schetrockner|ablufttrockner|waschmaschine|geschirrsp[üu]ler|k[üu]hlschrank|gefrierschrank|badezimmerm[öo]bel|toilettenpapierhalter|kleiderschrank|schuhschrank|kommode|garderobe|gartenschuppen|ger[äa]teschuppen|b[üu]rostuhl|schreibtischstuhl|loungesessel|gaming[-\s]?stuhl|staubsauger|akku-?staubsauger|saugroboter|wischsauger|hydrovac|dampfreiniger|dampfmopp|teppichreiniger|k[üu]hlbox|frostvault|ventilator|flex\s?breeze|luftreiniger|eismaschine|standmixer|multikocher|foodi|slushi|messerblock|kaffeemaschine|espressomaschine|kaffeevollautomat|\bcoffee\s*maker\b|\btoaster\b|wasserkocher|kontaktgrill|\bshark\s+(?:detect|stratos|matrix|power\s?detect)\b|\bninja\s+(?:woodfire|creami|crispi|blast|thirsti|detect|luxe|double\s*stack|possible\s?cooker|artisan)\b|woodfire|creami/i, 'home-garden'],
];

function nameOverrideCategory(productName) {
  for (const [re, slug] of NAME_CATEGORY_OVERRIDES) if (re.test(productName || '')) return slug;
  return null;
}

const ADVERTISER_CATEGORY = [
  [/lyra\s*pet|lecker\.?pet/i, 'pets'],
  [/vetexpert/i, 'pets'],
  [/\bapotheke\b|\baliva\b/i, 'health'],
  [/\bbinu\b|korean\s+cosmetics/i, 'beauty'],
  [/profichemie/i, 'home-garden'],
  [/mediakos/i, 'health'],
  [/gsmnet/i, 'electronics'],
  [/vbs[-\s]?hobby/i, 'home-garden'],
  [/nature.?s\s*way/i, 'health'],
  [/sinocare/i, 'health'],
  [/subside\s+sports/i, 'sports'],
  [/glamory/i, 'fashion'],
  [/\bimou\b/i, 'electronics'],
  [/xp[-\s]?pen/i, 'electronics'],
  [/hawesko/i, 'food-grocery'],
  [/\breifen(?:\.com|direkt|\s+de)\b/i, 'automotive'],
  [/\bevdance\b/i, 'automotive'],
  [/happy\s*lamps/i, 'home-garden'],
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
  ADVERTISER_CATEGORY,
  nameOverrideCategory,
  advertiserCategory,
  mapCategory,
  classifyCategory,
};
