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

const CATEGORY_RULES = [
  // Disambiguate known cross-category substrings before broader rules run.
  [/\btischtennis\b|\btischkicker\b|\bbillardtisch/i, 'sports'],
  [/\bnotebooks?\b|\bmacbooks?\b|\bchromebooks?\b|\bdrucker\b|\bscanner\b|\btoner\b|tintenpatrone/i, 'electronics'],
  [/\bspielwaren\b/i, 'toys'],
  [/\bnotizb(?:[üu]|ue)ch\w*/i, 'home-garden'],
  [/\bkindersitz\w*|\bbabyschale\w*/i, 'home-garden'],
  [/hundem(?:[öo]|oe)bel|hundesofa|katzenhaus|kratzm(?:[öo]|oe)bel/i, 'pets'],
  [/gesichtsreiniger|reinigungsschaum|reinigungsgel|reinigungsmilch|mizellenwasser|abschmink/i, 'beauty'],
  [/\btablets?\b/i, 'electronics'],
  [/\boffice\s+(software|suite)\b/i, 'electronics'],
  [/\baudio\s*books?\b|\bh(?:[öo]|oe)rb(?:[üu]|ue)ch/i, 'books'],
  [/\b(blood\s+pressure|glucose|thermometer|oximeter)\b/i, 'health'],
  [/\b(food\s+storage|storage\s+(box|boxes|bin|bins|container|basket|rack|shelf|cabinet))\b/i, 'home-garden'],
  [/\bcoffee\s*makers?\b/i, 'home-garden'],
  [/outerwear|footwear|trouser|underwear|hosiery|jewell|\bbags?\b|dress|\bshoe|clothing|apparel|scarf|\btops?\b|suspender|garter|lingerie|swimwear|strumpfband|\bschmuck\b|\bbekleidung\b|\bkleidung\b|\bmode\b|accessoires|regenschirm|\bschuhe?\b|\bsneakers?\b|\bstiefel\b|\bjacken?\b|\bhosen?\b|\bpullover\b|\btaschen?\b|\brucks(?:ack|(?:[äa]|ae)cke)\b|\b(?:armband)?uhren?\b/i, 'fashion'],
  [/bath|lighting|furnitur|kitchen|garden|\btools?\b|\btables?\b|bedroom|decor|house|\boffice\s+(suppl|furniture|desk|chair)|m(?:[öo]|oe)bel|garten|k(?:[üu]|ue)che|wohnen|haushalt|haustechnik|sanit(?:[äa]|ae)r|b(?:[üu]|ue)robedarf|home[-\s]?office|alltagshelfer|schreibwaren|schulbedarf|\bdeko(?:ration)?\b|beleuchtung|\blampen?\b|\bschr(?:ank|(?:[äa]|ae)nke)\b|\bsofas?\b|\bsessel\b|\bst(?:uhl|(?:[üu]|ue)hle)\b|\btische?\b|\bregale?\b|pavillon|gew(?:[äa]|ae)chshaus|werkzeug/i, 'home-garden'],
  [/cable|printer|periph|\bram\b|software|power suppl|camera|headset|input|monitor|\b(?:data\s+storage|external\s+storage|ssd|hdd|nvme|sd\s*cards?|memory\s*cards?|flash\s*drives?|hard\s*drives?)\b|network|electronic|computer|phone|laptop|tablet|audio|\btv\b|spielekonsol|speichermedien|speicherkarte|telekommunikation|\bfoto(?:grafie|zubeh(?:[öo]|oe)r)?\b|\bkameras?\b|\bdrucker\b|\bscanner\b|\btoner\b|tintenpatrone/i, 'electronics'],
  [/fitness|sport|outdoor|cycl|\bbike|football|soccer|basketball|tennis|golf|running|hiking|camping|fishing|trikot|e-?scooter|e-?bike|fahrrad|laufband|hantel|ergometer|fitnessger(?:[äa]|ae)t|sportger(?:[äa]|ae)t/i, 'sports'],
  [/\bpets?\b|tierfutter|hundefutter|katzenfutter|veterin|aquari|terrar|haustier|tierbedarf|hundebett|hundeh(?:[üu]|ue)tte|kratzbaum|vogelvoliere|katzenklappe/i, 'pets'],
  [/beaut|cosmetic|skincare|fragrance|perfume|parf(?:[üu]|ue)m|kosmetik|hautpflege|haarpflege|k(?:[öo]|oe)rperpflege/i, 'beauty'],
  [/\bhealth\b|pharma|apotheke|supplement|medical|medizin|gesundheit/i, 'health'],
  [/wine|food|drink|grocer|beverage|coffee/i, 'food-grocery'],
  [/\btoys?\b|model|\bgame|lego|puzzle|spielzeug|spielwaren|brettspiel|gesellschaftsspiel|kartenspiel|kinderspiel|familienspiel|b(?:[üu]|ue)gelperlen|pl(?:[üu]|ue)sch|kinderfahrzeug|rutsche|schaukel|baukasten|kuscheltier/i, 'toys'],
  [/\b(?:books?|ebooks?|b(?:[üu]|ue)cher|buch)\b/i, 'books'],
  [/\bcars?\b|\bautos?\b|\bautomotive\b|tyre|tire|\bmotor(?:rad|cycle|oil|(?:[öo]|oe)l)?\b|\breifen\b|felge|\bkfz\b|wallbox|e-?auto/i, 'automotive'],
  [/\besim\b|\breise(?:n|zubeh(?:[öo]|oe)r|koffer)?\b|\bkoffer\b|\bgep(?:[äa]|ae)ck\b/i, 'travel'],
];

const NAME_CATEGORY_OVERRIDES = [
  [/balkonkraftwerk|solarmodul|solarpanel|wechselrichter|erweiterungsakku|photovoltaik|\bsolar\b|beamer[-\s]?leinwand|projektionsleinwand/i, 'electronics'],
  [/alt(?:[öo]|oe)l[-\s]?absauger|(?:[öo]|oe)labscheider/i, 'automotive'],
  // Pets (Lyra Pet): German pet-food/care words that occur in the titles.
  [/lecker\.?pet|lyra\s*pet|lyra\s*horse|katzenfutter|hundefutter|pferdefutter|mineralfutter|fleischmahlzeit|entenh(?:[äa]|ae)lse|flohspray|katzenstreu|tierfutter/i, 'pets'],
  // Health (pharmacies & home medical devices): strong unambiguous signals only.
  [/nahrungserg(?:[äa]|ae)nzung|mikron(?:[äa]|ae)hrstoffe|brausetabletten|\bampullen?\b|\bglobuli\b|hom(?:[öo]|oe)opath|arznei|orthomol|fresubin|fortimel|blutdruckmess|\bblood\s+pressure\s+monitor|\bpulsoximeter\b/i, 'health'],
  // Facial & cosmetic cleansers must precede household cleaning chemicals ("reiniger").
  [/gesichtsreiniger|reinigungsschaum|reinigungsgel|reinigungsmilch|mizellenwasser|abschmink/i, 'beauty'],
  // Household cleaning/care chemicals.
  [/reiniger|reinigungs|putzmittel|sp(?:[üu]|ue)lmittel|waschmittel|entkalker|enteiser|entfeuchter|scheibenklar|allzweckreiniger/i, 'home-garden'],
  // Bedding & sleepwear (Zizzz.de).
  [/bettdecke|kissenbezug|bettw(?:[äa]|ae)sche|wendebettw(?:[äa]|ae)sche|spannbettlaken|bettlaken|schafwolldecke|steppdecke/i, 'home-garden'],
  [/schlafanzug|pyjama|nachthemd|strampler|(baby|sommer|winter)schlafsack/i, 'fashion'],
  // Baby comfort blankets / plush loveys (Zizzz.de Schmusetuch).
  [/schmusetuch/i, 'toys'],
  // Hair-care / styling appliances (Shark Beauty).
  [/flexstyle|speedstyle|cryoglow|smoothstyle|haartrockner|haarstyler|lockenstab|warmluftb(?:[üu]|ue)rste/i, 'beauty'],
  // Small home, kitchen, cooling, laundry, ironing, furniture & floor-care appliances.
  [/hei[ßs]{1,2}luftfritteuse|air\s?fryer|pizzaofen|backofen|brotbackautomat|joghurtbereiter|mikrowelle|dunstabzug|w(?:[äa]|ae)schetrockner|ablufttrockner|waschmaschine|geschirrsp(?:[üu]|ue)ler|k(?:[üu]|ue)hlschrank|gefrierschrank|dampfb(?:[üu]|ue)geleisen|dampfgl(?:[äa]|ae)tter|b(?:[üu]|ue)geleisen|b(?:[üu]|ue)gelstation|b(?:[üu]|ue)gelbrett|schminktisch|frisiertisch|badezimmerm(?:[öo]|oe)bel|toilettenpapierhalter|kleiderschrank|schuhschrank|kommode|garderobe|gartenschuppen|ger(?:[äa]|ae)teschuppen|b(?:[üu]|ue)rostuhl|schreibtischstuhl|loungesessel|gaming[-\s]?stuhl|staubsauger|akku-?staubsauger|saugroboter|wischsauger|hydrovac|dampfreiniger|dampfmopp|teppichreiniger|k(?:[üu]|ue)hlbox|frostvault|ventilator|flex\s?breeze|luftreiniger|eismaschine|standmixer|multikocher|foodi|slushi|messerblock|kaffeemaschine|espressomaschine|kaffeevollautomat|\bcoffee\s*maker\b|\btoaster\b|wasserkocher|kontaktgrill|\bshark\s+(?:detect|stratos|matrix|power\s?detect)\b|\bninja\s+(?:woodfire|creami|crispi|blast|thirsti|detect|luxe|double\s*stack|possible\s?cooker|artisan)\b|woodfire|creami/i, 'home-garden'],
];

function nameOverrideCategory(productName) {
  for (const [re, slug] of NAME_CATEGORY_OVERRIDES) if (re.test(productName || '')) return slug;
  return null;
}

// Title-only fallback rules consulted ONLY when feed categoryName + merchantCategory are empty or unmapped
// (e.g. generalist Google feeds such as Nexalia DE where 56% of rows ship empty google_product_category and product_type).
const TITLE_FALLBACK_RULES = [
  [/\b(?:karlie|trixie|duvoplus|flexi|furminator|ferplast|savic|kerbl|tetra|sera|jbl\s+pro|eheim|fluval|jr\s+farm|vitakraft|versele[-\s]?laga)\b|hundeleine|hundehalsband|hundegeschirr|hundespielzeug|hundemantel|hundebett|katzenspielzeug|katzenklo|kratzbaum|kratzbrett|futternapf|trinkbrunnen|nagerheim|vogelfutter|aquarium|terrarium|\bhalsband\b/i, 'pets'],
  [/espresso\s+.*\bkg\b|kaffeebohnen|kaffeekapseln|kaffeepads/i, 'food-grocery'],
  [/\b(?:edt|edp|edc)\b|eau\s+de\s+(?:toilette|parfum|cologne|beaute|fraiche)|parf(?:[üu]|ue)m|after\s*shave|deodorant|\bdeo\s+(?:roll|spray|stick)\b|duschgel|shower\s*(?:gel|foam|cream|oil)|bath\s*(?:soak|gel|foam|oil|salt)|badezusatz|body\s*(?:lotion|milk|cream|butter|mist|scrub|oil|care)|k(?:[öo]|oe)rper(?:lotion|pflege|creme|(?:[öo]|oe)l|butter)|gesichts(?:creme|pflege|wasser|maske|peeling|serum|(?:[öo]|oe)l)|tagescreme|nachtcreme|augencreme|handcreme|fu(?:ss|ß)creme|eye\s*(?:cream|gel|serum|liner|shadow|make)|lip\s*(?:balm|gloss|stick|liner)|lippen(?:stift|pflege|balsam)|mascara|eyeliner|kajal|lidschatten|foundation|concealer|\bblush\b|bronzer|highlighter|nagellack|nail\s*polish|make[-\s]?up|cleanser|cleansing|\bcleanse\b|micellar|mizellen|\bserum\b|\bessence\b.*\bml\b|\b(?:cream|creme|lotion)\b.*\b(?:\d+\s*(?:ml|g))\b|peeling|\bscrub\b|shampoo|conditioner|haarmaske|haarkur|haar(?:[öo]|oe)l|haarspray|haarfarbe|rasierklinge|rasierer|\bshaver\b|sonnen(?:creme|milch|schutz|spray)|sun\s*(?:cream|lotion|spray|after|protection)|\bspf\s*\d+|\b(?:chanel|guerlain|dior|lancome|biotherm|clarins|clinique|estee\s+lauder|shiseido|collistar|babor|artdeco|avene|caudalie|elemis|la\s+prairie|cosrx|skeyndor|davidoff|rabanne|gaultier|versace|burberry|chloe|mugler|xerjoff|kilian|kenzo|bvlgari|givenchy|hermes|prada|valentino|armani|calvin\s+klein|carolina\s+herrera|dsquared2|karl\s+lagerfeld|tom\s+ford|montblanc|narciso|issey\s+miyake|cacharel|azzaro|joop|jil\s+sander|schwarzkopf|kerastase|redken|olaplex|wella|aveda|lierac|embryolisse|lumene|weleda|kneipp|nivea|eucerin|vichy|la\s+roche|cerave|bioderma)\b/i, 'beauty'],
  [/pl(?:[üu]|ue)sch|kuscheltier|stofftier|\bpuzzle\b|brettspiel|kartenspiel|gesellschaftsspiel|familienspiel|kinderspiel|partyspiel|w(?:[üu]|ue)rfelspiel|(?:logik\s*)?r(?:[äa]|ae)tsel\b|spielfigur|sammelfigur|action[-\s]?figur|modellauto|modellfahrzeug|modellbausatz|spielset|spielzelt|spielzeug|doktorkoffer|xylophon|b(?:[üu]|ue)gelperlen|sch(?:[üu]|ue)leretui|federm(?:[äa]|ae)ppchen|schlamper(?:etui|m(?:[äa]|ae)ppchen)?|schulranzen|schulrucksack|kinderrucksack|wasserpistole|seifenblasen|puppe\b|puppenwagen|klemmbausteine|\b(?:lego|playmobil|schleich|ravensburger|clementoni|simba|bburago|sluban|bruder|kosmos|amigo|piatnik|bullyland|aurora\s+world|spin\s+master|winning\s+moves|mattel|hasbro|nerf|barbie|hot\s+wheels|fisher[-\s]?price|vtech|tonies|haba|schmidt\s+spiele|educa|tomy|nici|dickie|revell|carrera|siku)\b/i, 'toys'],
  [/bohrhammer|akkuschrauber|bohrmaschine|schlagbohr|stichs(?:[äa]|ae)ge|kreiss(?:[äa]|ae)ge|s(?:[äa]|ae)bels(?:[äa]|ae)ge|kapps(?:[äa]|ae)ge|winkelschleifer|exzenterschleifer|multischleifer|oberfr(?:[äa]|ae)se|hei(?:ss|ß)luftgebl(?:[äa]|ae)se|schraubendreher|schraubenschl(?:[üu]|ue)ssel|drehmomentschl(?:[üu]|ue)ssel|\bzange\b|seitenschneider|abisolierzange|rohrzange|steckschl(?:[üu]|ue)ssel|bit[-\s]?set|bohrer|s(?:[äa]|ae)geblatt|trennscheibe|werkzeug|werkstatt|wasserwaage|zollstock|bandma(?:ss|ß)|hochdruckreiniger|fensterreiniger|kehrmaschine|rasenm(?:[äa]|ae)her|rasentrimmer|heckenschere|kettens(?:[äa]|ae)ge|laubbl(?:[äa]|ae)ser|gartenschlauch|schlauchwagen|rasensprenger|gartenschere|astschere|blumentopf|pflanzk(?:[üu]|ue)bel|hochbeet|bilderrahmen|holzrahmen|wechselrahmen|galerierahmen|fotoalbum|bodenvase|\bvase\b|skulptur|dekofigur|wandbild|leinwandbild|kerzenhalter|windlicht|wanduhr|tischuhr|wecker|kissen|wolldecke|tagesdecke|badehandtuch|handtuch|duschtuch|badematte|duschvorhang|seifenspender|toilettenb(?:[üu]|ue)rste|w(?:[äa]|ae)schekorb|w(?:[äa]|ae)schest(?:[äa]|ae)nder|m(?:[üu]|ue)lleimer|treteimer|abfallsammler|aufbewahrungsbox|ordnungsbox|brotkasten|vorratsdose|lunchbox|brotdose|lunchtasche|trinkflasche|isolierflasche|thermoskanne|kaffeekanne|reisebecher|thermobecher|kaffeebecher|\btasse\b|trinkglas|weinglas|karaffe|kochtopf|bratpfanne|\bpfanne\b|kasserolle|br(?:[äa]|ae)ter|schnellkochtopf|backform|springform|auflaufform|k(?:[üu]|ue)chenmesser|schneidebrett|salatschleuder|k(?:[üu]|ue)chenwaage|waffeleisen|sandwichmaker|handmixer|stabmixer|k(?:[üu]|ue)chenmaschine|entsafter|milchaufsch(?:[äa]|ae)umer|nespresso|tassimo|senseo|deckenleuchte|wandleuchte|tischleuchte|stehleuchte|pendelleuchte|aussenleuchte|taschenlampe|stirnlampe|\b(?:makita|knipex|wera|dewalt|metabo|einhell|gardena|k(?:[äa]|ae)rcher|fischer|hazet|gedore|proxxon|bosch\s+professional|dremel|wolfcraft|fiskars|brabantia|zwilling|wmf|silit|tefal|emsa|leifheit|vileda|wenko|zeller|joseph\s+joseph|kaiser|rosti|mepal|sigg|aladdin|bredemeijer|marcato|unold|severin|rommelsbacher|cloer|russell\s+hobbs|melitta|delonghi|walther|goldbuch|gilde|boltze|leonardo|ritzenhoff|villeroy)\b/i, 'home-garden'],
  [/usb[-\s]?[abc234]|hdmi|displayport|thunderbolt|lightning[-\s]?kabel|\bkabel\b|\badapter\b|ladeger(?:[äa]|ae)t|netzteil|powerbank|speicherkarte|microsd|\bsdxc\b|\bsdhc\b|usb[-\s]?stick|festplatte|\b(?:ssd|hdd|nvme|nas)\b|kopfh(?:[öo]|oe)rer|headset|earbuds|lautsprecher|soundbar|bluetooth|mikrofon|tastatur|keyboard|\bmaus\b|mousepad|webcam|\bmonitor\b|fernseher|\b(?:oled|qled|uhd)\b|beamer|projektor|netzwerk|\bswitch\b|\brouter\b|repeater|fritz!?\s*box|\bdrucker\b|\bscanner\b|\btoner\b|tintenpatrone|druckerpatrone|etikettendrucker|panzerglas|panzerglass|displayschutz|schutzfolie|handyh(?:[üu]|ue)lle|schutzh(?:[üu]|ue)lle|tableth(?:[üu]|ue)lle|kameratasche|objektiv|stativ|spektiv|fernglas|wildkamera|(?:[üu]|ue)berwachungskamera|aussenkamera|innenkamera|smartwatch|fitnesstracker|\bdab\+?\b|radiowecker|taschenrechner|aktenvernichter|laminierger(?:[äa]|ae)t|galaxy\s+tab|\b(?:iphone|ipad|airpods|ps[45]|xbox|nintendo)\b|\bbatterie(?:n)?\b|\b(?:belkin|verbatim|ansmann|intenso|logitech|epson|canon|nikon|fujifilm|panasonic|sony|samsung|xiaomi|motorola|gigaset|plustek|infocus|koss|philips\s+hue|reolink|zyxel|tp[-\s]?link|netgear|ubiquiti|sandisk|kingston|crucial|seagate|western\s+digital|brother|lexmark|kyocera|fellowes|leitz|panzerglass|spigen|otterbox|anker|ugreen|baseus|jbl|bose|sennheiser|beyerdynamic|marshall|garmin|tomtom|anycubic|creality)\b/i, 'electronics'],
  [/rucksack|sporttasche|reisetasche|umh(?:[äa]|ae)ngetasche|handtasche|geldbeutel|geldb(?:[öo]|oe)rse|portemonnaie|\bkoffer\b|trolley|gep(?:[äa]|ae)ckanh(?:[äa]|ae)nger|regenschirm|sonnenbrille|\bsocken\b|str(?:[üu]|ue)mpfe|\bshirt\b|pullover|hoodie|\bjacke\b|\bhose\b|\bschuhe\b|sneaker|stiefel|hausschuhe|g(?:[üu]|ue)rtel|m(?:[üu]|ue)tze|\bschal\b|handschuhe|armbanduhr|\bschmuck\b|halskette|ohrringe|\barmband\b|schl(?:[üu]|ue)sselanh(?:[äa]|ae)nger/i, 'fashion'],
  [/camping|isomatte|schlafsack|k(?:[üu]|ue)hltasche|gaskocher|\bzelt\b|fahrrad|fahrradhelm|fahrradschloss|luftpumpe|trinkrucksack|wander|trekking|fitness|yogamatte|hantel|tischtennis|federball|badminton|fu(?:ss|ß)ball|basketball|\bdart\b|schwimmbrille|tauchmaske|luftmatratze|aufblasbar|\b(?:campingaz|coleman|abus|uvex|ergon|sks|schwalbe|shimano|deuter|vaude|salewa|mammut|intex|bestway|swim\s+essentials)\b/i, 'sports'],
];

function titleFallbackCategory(productName) {
  for (const [re, slug] of TITLE_FALLBACK_RULES) if (re.test(productName || '')) return slug;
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
  nameOverrideCategory,
  titleFallbackCategory,
  advertiserCategory,
  mapCategory,
  classifyCategory,
};
