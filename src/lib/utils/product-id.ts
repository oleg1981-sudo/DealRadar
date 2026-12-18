/**
 * Shared printable provider & merchant product-identifier contract for Next.js routes and repositories.
 * Mirrors `scripts/lib/product-id.cjs` so feed ingestion, verification jobs, repositories, affiliate links,
 * and public API handlers enforce identical validation and deterministic attribution digests.
 */

export const ASCII_AND_C1_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export const CONTROL_OR_SURROGATE_RE = ASCII_AND_C1_CONTROL_RE;
export const FORBIDDEN_PRODUCT_ID_META_RE = /["\\,();]|\.\./;

export const MAX_RAW_MERCHANT_ITEM_ID_LEN = 100;
export const MAX_STORED_DEAL_ID_LEN = 160;
export const MAX_POSTGREST_PRINTABLE_ID_LEN = 220;

const CANONICAL_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}:.{1,120}$/su;

export function hasInvalidControlOrLoneSurrogate(raw: string): boolean {
  if (typeof raw !== 'string') return true;
  if (ASCII_AND_C1_CONTROL_RE.test(raw)) return true;
  const maybeWellFormed = (raw as string & { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return !maybeWellFormed.call(raw);
  }
  return LONE_SURROGATE_RE.test(raw);
}

export function isValidRawMerchantItemId(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_RAW_MERCHANT_ITEM_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

export function isValidCanonicalProductId(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return CANONICAL_PROVIDER_ID_RE.test(raw);
}

export function isValidStoredDealId(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

export function isValidPostgrestPrintableId(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_POSTGREST_PRINTABLE_ID_LEN) return false;
  return !hasInvalidControlOrLoneSurrogate(raw);
}

/**
 * Pure-JS deterministic 64-bit (16-hex-char) product-ID digest identical to `scripts/lib/product-id.cjs:hashProductId16`.
 */
export function hashProductId16(productId: string): string {
  const bytes = new TextEncoder().encode(String(productId ?? ''));
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
    h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
