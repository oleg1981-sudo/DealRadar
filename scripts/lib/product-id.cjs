// Shared printable provider & merchant product-identifier contract.
// Dependency-free (Node built-ins only) so ingest, verification, reconciliation,
// and promotion-matching scripts enforce identical validation and PostgREST encoding.
'use strict';

// Reject ASCII C0 (U+0000..U+001F), DEL (U+007F), Unicode C1 (U+0080..U+009F), and lone UTF-16 surrogates.
const CONTROL_OR_SURROGATE_RE = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/;

// Reject PostgREST list/group delimiters that @supabase/postgrest-js leaves unescaped in `.in()` plus path traversal.
const FORBIDDEN_PRODUCT_ID_META_RE = /["\\,();]|\.\./;

const MAX_RAW_MERCHANT_ITEM_ID_LEN = 100;
const MAX_STORED_DEAL_ID_LEN = 160;
const MAX_POSTGREST_PRINTABLE_ID_LEN = 220;
const CANONICAL_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}:.{1,120}$/i;

function isValidRawMerchantItemId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_RAW_MERCHANT_ITEM_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

function isValidCanonicalProductId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return CANONICAL_PROVIDER_ID_RE.test(raw);
}

function isValidStoredDealId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

function isValidPostgrestPrintableId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_POSTGREST_PRINTABLE_ID_LEN) return false;
  return !CONTROL_OR_SURROGATE_RE.test(raw);
}

function coercePrintableId(rawId) {
  if (typeof rawId === 'number' && Number.isFinite(rawId)) return String(rawId);
  return typeof rawId === 'string' ? rawId : '';
}

function quotePostgrestInValue(rawId, context = 'PostgREST') {
  const s = coercePrintableId(rawId);
  if (!isValidPostgrestPrintableId(s)) {
    throw new Error(`${context} invalid product_id for PostgREST list: ${JSON.stringify(rawId)}`);
  }
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function encodePostgrestEqValue(rawId, context = 'PostgREST') {
  const s = coercePrintableId(rawId);
  if (!isValidPostgrestPrintableId(s)) {
    throw new Error(`${context} invalid product_id for PostgREST eq: ${JSON.stringify(rawId)}`);
  }
  return encodeURIComponent(s);
}

module.exports = {
  CONTROL_OR_SURROGATE_RE,
  FORBIDDEN_PRODUCT_ID_META_RE,
  MAX_RAW_MERCHANT_ITEM_ID_LEN,
  MAX_STORED_DEAL_ID_LEN,
  MAX_POSTGREST_PRINTABLE_ID_LEN,
  isValidRawMerchantItemId,
  isValidCanonicalProductId,
  isValidStoredDealId,
  isValidPostgrestPrintableId,
  quotePostgrestInValue,
  encodePostgrestEqValue,
};
