/**
 * Shared printable provider & merchant product-identifier contract.
 * Mirrors `scripts/lib/product-id.cjs` so feed ingestion, verification jobs,
 * repositories, and public API routes enforce identical validation rules.
 */

// Reject ASCII C0 (U+0000..U+001F), DEL (U+007F), Unicode C1 (U+0080..U+009F), and lone UTF-16 surrogates.
export const CONTROL_OR_SURROGATE_RE = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/;

// Reject PostgREST list/group delimiters that @supabase/postgrest-js leaves unescaped in `.in()` plus path traversal.
export const FORBIDDEN_PRODUCT_ID_META_RE = /["\\,();]|\.\./;

export const MAX_RAW_MERCHANT_ITEM_ID_LEN = 100;
export const MAX_STORED_DEAL_ID_LEN = 160;
export const MAX_POSTGREST_PRINTABLE_ID_LEN = 220;
const CANONICAL_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}:.{1,120}$/i;

export function isValidRawMerchantItemId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_RAW_MERCHANT_ITEM_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

export function isValidCanonicalProductId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return CANONICAL_PROVIDER_ID_RE.test(raw);
}

export function isValidStoredDealId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (CONTROL_OR_SURROGATE_RE.test(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}
