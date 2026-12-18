// AWIN enhanced-feed (Google Shopping format) normalizer — ingest-v2.
//
// Empirical schema (audit/2026-07-16_ingest-v2-google-feeds): 62 columns,
// byte-identical header across every active feed; UTF-8 with BOM; prices as
// "26.99 EUR"; availability enum in_stock/out_of_stock; `sale_price` EMPTY in
// every active feed today. Discounts for these advertisers are therefore
// DERIVED later (live-shop verifier reads Shopify compare-at; price history
// records drops) — rows normalized here land with discount 0 and are inserted
// hidden by the caller until a discount is proven. `aw_deep_link` is the
// monetized link and is mandatory: a row we can't attribute is worthless.
//
// Identity (M2 URL-spec D3, locked): product_id = awin:{COUNTRY}:adv{advertiserId}:{id}
// — countried from day one, with a tail that can never collide with classic
// `awin:{aw_product_id}` rows. This namespace is PERMANENT (public_id will be
// an md5 of it once M2 lands); never rename it.
//
// Dependency-free (Node built-ins only), same contract as description.cjs —
// brand-normalize.cjs honors the same contract, so requiring it keeps this
// module install-free on the ingest runner.
'use strict';

const { normalizeBrand } = require('./brand-normalize.cjs');
const { isGiftCardProduct, nameOverrideCategory } = require('./awin-category.cjs');
const { isRestrictedProductText } = require('./brand-safety.cjs');
const { isValidRawMerchantItemId, buildCollisionSafeDealSlug } = require('./product-id.cjs');

const PRICE_RE = /^(\d+(?:[.,]\d+)?) ?([A-Z]{3})$/;

/** "26.99 EUR" → { value, currency } | null (dot or comma decimals). */
function parseEnhancedPrice(s) {
  const m = PRICE_RE.exec((s || '').trim());
  if (!m) return null;
  const value = parseFloat(m[1].replace(',', '.'));
  return Number.isFinite(value) && value > 0 ? { value, currency: m[2] } : null;
}

// `google_product_category` is a TEXT taxonomy path ("Sporting Goods > Outdoor
// Recreation > Cycling > …") — map on the top-level segment. Unknown/empty
// paths return null; the caller falls back to its own rules and logs the path
// so the map can grow deliberately (never silently mis-shelve).
const GOOGLE_TOP_LEVEL = {
  'Electronics': 'electronics',
  'Cameras & Optics': 'electronics',
  'Software': 'electronics',
  'Office Supplies': 'home-garden',
  'Apparel & Accessories': 'fashion',
  // Live feeds use AWIN's taxonomy name at the top level, not Google's
  // ("Clothing & Accessories" — 1,035 rows fell back on the first dry-run).
  'Clothing & Accessories': 'fashion',
  'Luggage & Bags': 'fashion',
  'Home & Garden': 'home-garden',
  'Furniture': 'home-garden',
  'Hardware': 'home-garden',
  'Animals & Pet Supplies': 'pets',
  'Business & Industrial': 'home-garden',
  'Sporting Goods': 'sports',
  'Food, Beverages & Tobacco': 'food-grocery',
  'Toys & Games': 'toys',
  'Baby & Toddler': 'toys',
  'Vehicles & Parts': 'automotive',
  'Media': 'books',
};

/** Google taxonomy path → CategorySlug, inspecting sub-segments before top-level, or null when unmapped/ambiguous. */
function mapGoogleCategory(pathText) {
  const full = String(pathText || '').trim();
  if (!full) return null;
  const segments = full.split('>').map((s) => s.trim()).filter(Boolean);
  const top = segments[0] || '';
  if (!top) return null;
  const sub = segments.slice(1).join(' > ');

  if (top === 'Health & Beauty') {
    if (!sub) return null; // bare "Health & Beauty" is ambiguous — defer to product title rules
    if (
      /\b(?:health\s+care|medical|medicine\s*&\s*drugs|vitamins?\s*&\s*supplements?|biometrics|fitness\s*&\s*nutrition|first\s+aid|vision\s+care|mobility\s*&\s*accessibility|occupational\s*&\s*physical\s+therapy|respiratory\s+care)\b/i.test(
        sub,
      )
    ) {
      return 'health';
    }
    if (
      /\b(?:personal\s+care|cosmetics|hair\s+care|skin\s+care|shaving\s*&\s*grooming|oral\s+care|bath\s*&\s*body|fragrance|perfume|nail\s+care|jewelry\s+cleaning)\b/i.test(
        sub,
      )
    ) {
      return 'beauty';
    }
    return null;
  }

  if (top === 'Arts & Entertainment') {
    if (!sub) return null;
    if (/\b(?:musical\s+instruments?|sound\s+recording)\b/i.test(sub)) return 'electronics';
    if (
      /\b(?:arts?\s*&\s*crafts?|hobbies\s*&\s*creative\s+arts|collectibles|home\s+brewing|sewing|painting|crafting)\b/i.test(
        sub,
      )
    ) {
      return 'home-garden';
    }
    if (/\b(?:arcade\s+equipment|indoor\s+games)\b/i.test(sub)) return 'toys';
    return null;
  }

  if (top === 'Baby & Toddler' && sub) {
    if (
      /\b(?:baby\s+transport|car\s+seats?|nursing\s*&\s*feeding|diapering|baby\s+bathing|baby\s+safety|cribs?|nursery)\b/i.test(
        sub,
      )
    ) {
      return 'home-garden';
    }
    if (/\b(?:swaddling|sleeping\s+bags?)\b/i.test(sub)) return 'fashion';
  }

  if (top === 'Business & Industrial' && sub) {
    if (/\b(?:medical|dentistry|piercing\s*&\s*tattooing)\b/i.test(sub)) return 'health';
  }

  if (top === 'Media' && sub) {
    if (/\b(?:dvds?\s*&\s*videos?|music\s*&\s*sound\s+recordings?|blu-?rays?|films?)\b/i.test(sub)) {
      return 'electronics';
    }
  }

  return GOOGLE_TOP_LEVEL[top] || null;
}

/** gtin cleaned to the numeric form Google requires, or null. */
function cleanGtin(s) {
  const digits = String(s || '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 14 ? digits : null;
}

/** `additional_image_link` is empty in every active feed today, but the spec
 *  allows a JSON array or a comma-separated list — accept both defensively. */
function parseAdditionalImages(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter((u) => /^https?:\/\//.test(u)) : [];
    } catch { return []; }
  }
  return s.split(',').map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));
}

/**
 * Normalize one enhanced-feed CSV record to a `deals` row (snake_case), or
 * null to skip. `g(name)` reads a column by header name ('' when absent).
 *
 * ctx: {
 *   country          — ISO country the catalog run targets (identity + row)
 *   allowedCurrencies — Set of ISO 4217 codes
 *   feedDescription  — shared text normalizer (scripts/lib/description.cjs)
 *   fallbackCategory — (title) => CategorySlug, used when the Google path is unmapped
 *   onUnmappedCategory — optional (pathText) => void, for the unmapped-path digest
 * }
 */
function normalizeEnhancedRow(g, ctx) {
  // Only currently-buyable, NEW-condition items: the PDP JSON-LD declares
  // NewCondition, so shipping a used/refurbished row would be a lie.
  if (g('availability').trim() !== 'in_stock') return null;
  const condition = g('condition').trim().toLowerCase();
  if (condition && condition !== 'new') return null;

  // Validate untouched identifier columns BEFORE any trimming or text repair so distinct corrupted IDs
  // (e.g. `X\u00811` vs `X1` or `\tX1`) can never silently merge during deduplication.
  const rawAdvertiserId = String(g('advertiser_id') ?? '');
  const rawId = String(g('id') ?? '');
  const deepLink = g('aw_deep_link').trim();
  if (!rawAdvertiserId || rawAdvertiserId !== rawAdvertiserId.trim() || !/^\d+$/.test(rawAdvertiserId)) {
    return null;
  }
  if (!isValidRawMerchantItemId(rawId)) {
    if (rawId && typeof ctx.onInvalidProductId === 'function') {
      ctx.onInvalidProductId(rawId);
    }
    return null;
  }
  if (!deepLink) return null;
  const advertiserId = rawAdvertiserId;
  const id = rawId;

  // Drop prescription-only medicines (HWG) and store gift cards (non-product, 0% commission).
  if (ctx.isPrescriptionOnly && ctx.isPrescriptionOnly(g('title'), g('description'))) return null;
  if (isGiftCardProduct(g('title'))) return null;
  if (isRestrictedProductText(g('title'))) return null;

  const price = parseEnhancedPrice(g('price'));
  if (!price || !ctx.allowedCurrencies.has(price.currency)) return null;

  // Enhanced semantics INVERT the legacy ones: `price` is the base/was price,
  // `sale_price` (when present) is the deal price. Empty in every active feed
  // today — kept for the day advertisers start filling it.
  const sale = parseEnhancedPrice(g('sale_price'));
  const genuine =
    !!sale &&
    sale.currency === price.currency &&
    sale.value < price.value &&
    sale.value >= price.value * 0.15;
  const rawPct = genuine ? Math.round(((price.value - sale.value) / price.value) * 100) : 0;
  const meaningfulDiscount = genuine && rawPct >= 1;
  const salePrice = genuine ? sale.value : price.value;
  // When a micro-cent difference rounds `discountPercent` to 0 (e.g. 70.05 -> 70.00), normalize `originalPrice`
  // to `salePrice` so 0% rows never masquerade as standalone price discounts.
  const originalPrice = meaningfulDiscount ? price.value : salePrice;
  const discountPercent = meaningfulDiscount ? rawPct : 0;

  const advCat = ctx.advertiserCategory ? ctx.advertiserCategory(g('advertiser_name')) : null;
  const nameCat = nameOverrideCategory(g('title'));
  const googleCat = mapGoogleCategory(g('google_product_category'));
  if (!googleCat && g('google_product_category').trim() && ctx.onUnmappedCategory) {
    ctx.onUnmappedCategory(g('google_product_category').trim());
  }
  let category;
  let categoryDefaulted = false;
  if (advCat || nameCat || googleCat) {
    category = advCat ?? nameCat ?? googleCat;
    if (ctx.onMappedCategory) ctx.onMappedCategory(g('advertiser_name'));
  } else {
    const fb = ctx.fallbackCategory(
      g('title'),
      g('google_product_category'),
      g('product_type'),
      g('advertiser_name'),
    );
    if (fb && typeof fb === 'object') {
      category = fb.slug;
      categoryDefaulted = Boolean(fb.defaulted);
    } else {
      category = fb;
    }
  }

  const gallery = [...new Set([g('image_link').trim(), ...parseAdditionalImages(g('additional_image_link'))]
    .filter((u) => /^https?:\/\//.test(u)))];
  const baseAttrs = ctx.collectAttrs ? ctx.collectAttrs(g) : null;
  const feedAttrs = categoryDefaulted
    ? { ...(baseAttrs || {}), _category_defaulted: 'true' }
    : baseAttrs;

  const productId = `awin:${ctx.country}:adv${advertiserId}:${id}`;
  const productName = g('title').trim();

  return {
    product_id: productId,
    slug: buildCollisionSafeDealSlug(productName, productId),
    product_name: productName,
    shop_name: g('advertiser_name').trim(),
    shop_url: deepLink,
    shop_logo_url: null,
    original_price: originalPrice,
    sale_price: salePrice,
    discount_percent: discountPercent,
    reference_price_basis: meaningfulDiscount ? 'merchant_previous' : null,
    currency: price.currency,
    category,
    brand: normalizeBrand(g('brand').trim()) || null, // census-seeded alias → canonical (FR-4.3)
    image_url: g('image_link').trim() || null,
    gallery: gallery.length ? gallery : null,
    description: ctx.feedDescription(g('description')),
    merchant_url: g('link').trim() || null, // direct shop URL → live-shop verifier (the discount-promotion engine)
    ean_code: cleanGtin(g('gtin')),
    mpn: g('mpn').trim() || null,
    model_number: null,
    merchant_sku: id, // the advertiser's own product id IS the enhanced `id`
    merchant_id: advertiserId,
    // [FR-2.1] every other non-empty feed column (generic collector bound to
    // the feed's real header list by the caller); key always present so bulk
    // upsert signatures stay homogeneous.
    feed_attrs: feedAttrs,
    country: ctx.country,
    city: null,
    is_sponsored: true,
    source: 'awin',
    last_updated: new Date().toISOString(),
  };
}

module.exports = { parseEnhancedPrice, mapGoogleCategory, cleanGtin, parseAdditionalImages, normalizeEnhancedRow };
