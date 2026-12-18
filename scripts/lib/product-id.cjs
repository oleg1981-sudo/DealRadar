// Shared printable provider & merchant product-identifier contract, collision-safe slug
// disambiguation, 64-bit deterministic product-ID attribution digest, and PostgREST write verification.
// Dependency-free (Node built-ins / pure ES2022 only).
'use strict';

const crypto = require('node:crypto');

// Reject ASCII C0 (U+0000..U+001F), DEL (U+007F), and Unicode C1 (U+0080..U+009F).
const ASCII_AND_C1_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

// Fallback lone-surrogate detector when `String.prototype.isWellFormed` is unavailable.
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// Backwards-compatible alias kept for callers checking control characters.
const CONTROL_OR_SURROGATE_RE = ASCII_AND_C1_CONTROL_RE;

// Reject PostgREST list/group delimiters that @supabase/postgrest-js leaves unescaped in `.in()` plus path traversal.
const FORBIDDEN_PRODUCT_ID_META_RE = /["\\,();]|\.\./;

const MAX_RAW_MERCHANT_ITEM_ID_LEN = 100;
const MAX_STORED_DEAL_ID_LEN = 160;
const MAX_POSTGREST_PRINTABLE_ID_LEN = 220;
const CANONICAL_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}:.{1,120}$/su;

function hasInvalidControlOrLoneSurrogate(raw) {
  if (typeof raw !== 'string') return true;
  if (ASCII_AND_C1_CONTROL_RE.test(raw)) return true;
  if (typeof raw.isWellFormed === 'function') {
    return !raw.isWellFormed();
  }
  return LONE_SURROGATE_RE.test(raw);
}

function isValidRawMerchantItemId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_RAW_MERCHANT_ITEM_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

function isValidCanonicalProductId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return CANONICAL_PROVIDER_ID_RE.test(raw);
}

function isValidStoredDealId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_STORED_DEAL_ID_LEN) return false;
  if (raw !== raw.trim()) return false;
  if (hasInvalidControlOrLoneSurrogate(raw)) return false;
  if (FORBIDDEN_PRODUCT_ID_META_RE.test(raw)) return false;
  return true;
}

function isValidPostgrestPrintableId(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length < 1 || raw.length > MAX_POSTGREST_PRINTABLE_ID_LEN) return false;
  return !hasInvalidControlOrLoneSurrogate(raw);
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

/**
 * Pure-JS deterministic 64-bit (16-hex-char) product-ID digest shared across
 * Node scripts and Edge/Next.js `affiliate.ts` for >50-char AWIN `clickref2` attribution.
 */
function hashProductId16(productId) {
  const bytes = Buffer.from(String(productId ?? ''), 'utf8');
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

function slugifyBaseText(input) {
  if (!input) return '';
  return String(input)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Generates a collision-resistant deal slug matching PostgreSQL `public.deal_slug`:
 * - Standard lowercase-alphanumeric single-hyphen raw IDs (`awin:12345`, `awin:DE:adv19810:item-1`)
 *   keep their exact historical slug `<name>-<sanitized_pid>` so existing canonical URLs stay stable.
 * - Any `product_id` whose raw item segment contains uppercase letters, slashes, underscores, symbols,
 *   Unicode characters, or consecutive/boundary hyphens (`X/1` vs `X-1`) appends `-h<8hex_sha256>`
 *   computed from the untouched UTF-8 `product_id`, preventing `deals_slug_idx` collisions.
 */
function buildCollisionSafeDealSlug(productName, productId) {
  const pid = String(productId ?? '');
  const namePart = slugifyBaseText(productName);
  const pidPart = pid
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const base = namePart ? `${namePart}-${pidPart}` : pidPart;

  const enhancedMatch = /^awin:[A-Z]{2}:adv\d+:(.+)$/su.exec(pid);
  const simpleMatch = !enhancedMatch ? /^[a-z0-9_-]+:(.+)$/su.exec(pid) : null;
  const rawSuffix = enhancedMatch ? enhancedMatch[1] : (simpleMatch ? simpleMatch[1] : pid);
  const isInjectiveCanonicalSuffix =
    /^(?:awin:[A-Z]{2}:adv\d+|[a-z0-9]+):[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pid) &&
    !/^h[0-9a-f]{8}$/.test(rawSuffix.split('-').pop() || '');

  if (isInjectiveCanonicalSuffix) {
    return base;
  }
  const digest8 = crypto.createHash('sha256').update(pid, 'utf8').digest('hex').slice(0, 8);
  return `${base}-h${digest8}`;
}

// Parses actual affected row count and returned `product_id`s from a PostgREST PATCH response.
// Supports `Prefer: return=representation,count=exact` JSON arrays, `Content-Range` headers (`*` + `/0`, `0-2/3`),
// and minimal legacy unit-test `204` stubs without `headers`.
async function parsePostgrestAffectedResult(res, expectedIds = []) {
  let rangeHeader = '';
  if (res && res.headers && typeof res.headers.get === 'function') {
    rangeHeader = String(res.headers.get('content-range') || '').trim();
  }
  let bodyText = '';
  if (res && typeof res.text === 'function') {
    bodyText = await res.text();
  } else if (res && typeof res.json === 'function') {
    const j = await res.json();
    bodyText = JSON.stringify(j);
  }

  const trimmed = bodyText.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const ids = parsed
          .map((r) => (r && typeof r === 'object' ? (r.product_id ?? r.promotion_id ?? null) : null))
          .filter((v) => v != null)
          .map(String);
        return { count: parsed.length, ids, explicit: true };
      }
    } catch {
      // fall through to Content-Range evaluation
    }
  }

  if (rangeHeader) {
    if (/^\*\/0$/.test(rangeHeader)) {
      return { count: 0, ids: [], explicit: true };
    }
    const spanMatch = /^(\d+)-(\d+)\/(\d+|\*)$/.exec(rangeHeader);
    if (spanMatch) {
      const low = Number(spanMatch[1]);
      const high = Number(spanMatch[2]);
      if (Number.isFinite(low) && Number.isFinite(high) && high >= low) {
        const count = high - low + 1;
        return { count, ids: expectedIds.slice(0, count), explicit: true };
      }
    }
    const totalMatch = /^\*\/(\d+)$/.exec(rangeHeader);
    if (totalMatch) {
      const count = Number(totalMatch[1]);
      return { count, ids: expectedIds.slice(0, count), explicit: true };
    }
  }

  if (res && res.status === 204 && !rangeHeader && !trimmed) {
    return { count: expectedIds.length, ids: [...expectedIds], explicit: false };
  }

  return { count: 0, ids: [], explicit: true };
}

module.exports = {
  ASCII_AND_C1_CONTROL_RE,
  LONE_SURROGATE_RE,
  CONTROL_OR_SURROGATE_RE,
  FORBIDDEN_PRODUCT_ID_META_RE,
  MAX_RAW_MERCHANT_ITEM_ID_LEN,
  MAX_STORED_DEAL_ID_LEN,
  MAX_POSTGREST_PRINTABLE_ID_LEN,
  hasInvalidControlOrLoneSurrogate,
  isValidRawMerchantItemId,
  isValidCanonicalProductId,
  isValidStoredDealId,
  isValidPostgrestPrintableId,
  quotePostgrestInValue,
  encodePostgrestEqValue,
  hashProductId16,
  buildCollisionSafeDealSlug,
  parsePostgrestAffectedResult,
};
