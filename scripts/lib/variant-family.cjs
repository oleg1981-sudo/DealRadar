// Variant family key: the product name without a trailing size designation.
// Feeds list each size of a garment as its own row, usually under the same
// name, so listings show one row per (market, shop, family). The database
// computes the same key in the generated column deals.variant_family_key;
// VARIANT_SIZE_SUFFIX_SQL is that column's pattern verbatim (a parity test
// keeps the two in step) and the JS regex is derived from it.
'use strict';

const VARIANT_SIZE_SUFFIX_SQL =
  '[[:space:],;/|(-]*(gr(ö|oe|o)(ß|ss|s)e|size|gr[.])[[:space:]]*:?[[:space:]]*[a-z0-9/.,+ -]{1,16}[)]?[[:space:]]*$';

const VARIANT_SIZE_SUFFIX_RE = new RegExp(VARIANT_SIZE_SUFFIX_SQL.split('[:space:]').join('\\s'));

/** Same value as deals.variant_family_key for a row with this name and id. */
function variantFamilyKey(productName, productId) {
  const stripped = String(productName ?? '').toLowerCase().replace(VARIANT_SIZE_SUFFIX_RE, '');
  return stripped === '' ? String(productId ?? '') : stripped;
}

module.exports = { VARIANT_SIZE_SUFFIX_SQL, VARIANT_SIZE_SUFFIX_RE, variantFamilyKey };
