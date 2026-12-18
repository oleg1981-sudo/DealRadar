/**
 * Affiliate link decoration + sub-id round-trip.
 *
 * Kelkoo/AWIN/Tradedoubler URLs already arrive monetized (goUrl / aw_deep_link)
 * with our publisher ID baked in, so commission is attributed regardless.
 * On top of that, we append a structured sub-id `dealradar_<country>_<category>_<productHex>`
 * for granular conversion attribution.
 *
 * The productId is hex-encoded (delimiter-free), so the postback handler recovers
 * the EXACT original productId losslessly via decodeSubId — even when the productId
 * itself contains ':' '-' '.' or other separators.
 *
 * Browser-safe: used by client components, so no Buffer (TextEncoder only).
 */
const SUBID_PARAM: Record<string, string> = {
  kelkoo: 'custom1',
  awin: 'clickref',
  tradedoubler: 'epi',
  strackr: 'subid',
  adcell: 'subid',
  belboon: 'subid',
  financeads: 'subid',
  impact: 'subId1',
  cj: 'sid',
};

const SUBID_PREFIX = 'dealradar';

/** Hex-encode arbitrary UTF-8 → [0-9a-f]*. Browser- and Node-safe. */
function toHex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex: string): string {
  const len = hex.length / 2;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Build the attribution sub-id. Country/category are sanitized to single, */
/** delimiter-free tokens so the 4-field split is unambiguous. */
export function buildSubId(country?: string, category?: string, productId?: string): string {
  const c = (country || 'ALL').replace(/[^A-Za-z0-9]/g, '') || 'ALL';
  // Strip '_' (the field delimiter) but keep hyphens so slugs like home-garden survive.
  const cat = (category || 'gen').replace(/[^A-Za-z0-9-]/g, '-') || 'gen';
  const id = productId ? toHex(productId) : '';
  return `${SUBID_PREFIX}_${c}_${cat}_${id}`;
}

/**
 * Inverse of buildSubId. Returns null if the value isn't one of ours or is
 * malformed; productId is null when none was encoded.
 */
export function decodeSubId(
  subid: string,
): { country: string; category: string; productId: string | null } | null {
  if (!subid) return null;
  const parts = subid.split('_');
  if (parts.length !== 4 || parts[0] !== SUBID_PREFIX) return null;
  const [, country, category, hex] = parts;
  if (hex === '') return { country, category, productId: null };
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  let productId: string;
  try {
    productId = fromHex(hex);
  } catch {
    return null;
  }
  // Round-trip guard: re-encoding must reproduce the hex exactly.
  if (toHex(productId) !== hex.toLowerCase()) return null;
  return { country, category, productId };
}

const TERTIARY_SUBID_PARAM: Record<string, string> = {
  kelkoo: 'custom3',
  awin: 'clickref3',
  tradedoubler: 'epi3',
  strackr: 'subid3',
  adcell: 'subid3',
  belboon: 'subid3',
  financeads: 'subid3',
  impact: 'subId3',
  cj: 'subid3',
};

import { hashProductId16 } from './product-id';

export interface AffiliateDecorationOptions {
  shopUrl: string;
  source: string;
  country?: string;
  category?: string;
  productId?: string;
  channel?: string;
  gaSubId?: string;
  clickId?: string;
}

export const AWIN_MAX_CLICKREF_LEN = 50;
export const AWIN_OPAQUE_REF_PREFIX = 'dr1:';
export const AWIN_PROMO_REF_PREFIX = 'dp1:';

const OPAQUE_CLICKREF2_RE = /^dr1:([0-9a-f]{16})(?::([A-Za-z0-9_-]{1,28}))?$/i;
const PROMO_CLICKREF2_RE = /^dp1:([A-Za-z0-9_-]{1,36})$/i;

export function parseOpaqueAwinClickRef2(
  raw: string | null | undefined,
): { pidHash16: string; clickToken: string | null } | null {
  const s = (raw || '').trim();
  const m = OPAQUE_CLICKREF2_RE.exec(s);
  if (!m) return null;
  return {
    pidHash16: m[1].toLowerCase(),
    clickToken: m[2] ? m[2] : null,
  };
}

export function parsePromoAwinClickRef2(
  raw: string | null | undefined,
): { clickToken: string } | null {
  const s = (raw || '').trim();
  const m = PROMO_CLICKREF2_RE.exec(s);
  if (!m) return null;
  return { clickToken: m[1] };
}

/**
 * Recover the productId from a postback's primary sub-id and optional
 * fallback (`clickref2`/`subid2`).
 *
 * AWIN caps `clickref` at 50 characters, which on 8 of 12 categories leaves an
 * EVEN number of valid hex characters after the prefix — decoding cleanly to a
 * silently truncated productId instead of returning null. Prefer `secondaryId`
 * whenever `subid` hits the 50-char boundary or `secondaryId` extends `decoded`.
 */
export function resolvePostbackProductId(subid: string, secondaryId: string): string | null {
  const fallback = secondaryId.trim();
  if (parseOpaqueAwinClickRef2(fallback) || parsePromoAwinClickRef2(fallback)) {
    // Opaque long-ID (`dr1:<16hex>[:<clickId>]`) or promotion-only (`dp1:<clickId>`) reference:
    // caller resolves against `outbound_clicks` / `deals` rather than treating it as a raw `product_id`.
    return null;
  }
  const decoded = decodeSubId(subid)?.productId ?? null;
  if (!fallback) return decoded;
  if (decoded === null) return fallback;
  if (subid.length >= AWIN_MAX_CLICKREF_LEN || (fallback.startsWith(decoded) && fallback.length > decoded.length)) {
    return fallback;
  }
  return decoded;
}

export function decorateAffiliateUrl(options: AffiliateDecorationOptions): string {
  const { shopUrl, source, country, category, productId, channel, gaSubId, clickId } = options;
  const param = SUBID_PARAM[source];
  if (!param || !shopUrl) return shopUrl;
  try {
    const url = new URL(shopUrl);
    url.searchParams.set(param, buildSubId(country, category, productId));
    // AWIN caps each clickref* parameter at 50 characters, which hex-encoded
    // productIds exceed (~75 chars). Mirror raw productId in clickref2 when it
    // fits within 50 chars; when >50 chars, emit a bounded <=49-char opaque
    // reference `dr1:<16hex_pid_digest>[:<click_token>]` backed by `outbound_clicks` and `deals`.
    if (source === 'awin' && productId) {
      if (productId.length <= AWIN_MAX_CLICKREF_LEN) {
        url.searchParams.set('clickref2', productId);
      } else {
        const pidHash = hashProductId16(productId);
        const clickToken = (clickId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28);
        url.searchParams.set('clickref2', clickToken ? `dr1:${pidHash}:${clickToken}` : `dr1:${pidHash}`);
      }
    } else if (source === 'awin' && !productId && clickId) {
      // Promotion-only outbound clicks carry a bounded <=40-char click token `dp1:<clickId>`
      // backed by `outbound_clicks(click_id, slug='promo:<promotionId>')` so conversions join per promotion.
      const clickToken = clickId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36);
      if (clickToken) {
        url.searchParams.set('clickref2', `${AWIN_PROMO_REF_PREFIX}${clickToken}`);
      }
    }
    if (gaSubId) {
      const tertiaryParam = TERTIARY_SUBID_PARAM[source];
      const cleanedGa = gaSubId.replace(/\|/g, '_').replace(/[^A-Za-z0-9._-]/g, '').slice(0, AWIN_MAX_CLICKREF_LEN);
      if (tertiaryParam && cleanedGa) {
        url.searchParams.set(tertiaryParam, cleanedGa);
      }
    }
    if (source === 'awin' && channel) {
      const sanitized = channel.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, AWIN_MAX_CLICKREF_LEN);
      if (sanitized) url.searchParams.set('clickref4', sanitized);
    }
    return url.toString();
  } catch {
    return shopUrl;
  }
}
