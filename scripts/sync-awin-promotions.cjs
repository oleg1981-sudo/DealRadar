#!/usr/bin/env node
/**
 * AWIN Authorized Promotions & Revocation Sync.
 *
 * Polls AWIN's Promotions API for joined DE advertisers, normalizes voucher
 * codes and discounts, and enforces permanent revocation tombstones so
 * cancelled codes (e.g., XMAS12) stay revoked even if an upstream feed lags.
 *
 * Usage:
 *   node scripts/sync-awin-promotions.cjs [--dry-run] [--revoke-codes=19810:XMAS12]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { repairMojibake } = require('./lib/text-encoding.cjs');
const { matchAndUnlockAllowlistDeals } = require('./lib/promo-match.cjs');
const { isValidPostgrestPrintableId, quotePostgrestInValue } = require('./lib/product-id.cjs');
const {
  UNVERIFIED_OVERSIZED_TERMS_MARKER,
  MAX_STORED_PROMO_TEXT_CHARS,
  ensureWellFormedUnicode,
  boundPromoTextPreservingTail,
  stampOversizedTermsMarker,
  stampContradictoryDiscountMarker,
  normalizeLocalizedNumericTokens,
  parseGermanAmount,
  toCents,
  hasNonDeMarketRestriction,
  parseMarketScopedClauses,
  stripExclusionsFromClauseBody,
  extractMinSpendRequirements,
  extractMaxSavingsCapEurFromParts,
  extractExplicitFixedDiscountsFromText,
  inferScopedDeDiscount,
} = require('./lib/commercial-promo-semantics.cjs');

const IS_MAIN = require.main === module;

function loadEnvLocal() {
  const p = path.join(process.cwd(), '.env.local');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function parseRevokeArgs(argv) {
  const revoked = new Map(); // `${advertiserId}:${CODE}` -> true
  for (const arg of argv) {
    if (!arg.startsWith('--revoke-codes=')) continue;
    const items = arg.slice('--revoke-codes='.length).split(',').map((s) => s.trim()).filter(Boolean);
    for (const item of items) {
      const [adv, code] = item.split(':');
      if (adv && code) revoked.set(`${adv.trim()}:${code.trim().toUpperCase()}`, true);
    }
  }
  return revoked;
}

function extractEurAndForeignMinSpend(...parts) {
  const { eurMin, foreignMin } = extractMinSpendRequirements(...parts);
  return { eurMin, foreignMin };
}

function inferMinSpend(...parts) {
  const { eurMin, foreignMin } = extractMinSpendRequirements(...parts);
  return eurMin != null ? eurMin : foreignMin;
}

function inferDiscount(...parts) {
  const res = inferScopedDeDiscount(...parts);
  return { type: res.type, value: res.value };
}

function cleanTerms(rawTerms) {
  if (!rawTerms) return null;
  const s = String(rawTerms).trim();
  if (s.length < 3 || /^[-x.]+$/i.test(s)) return null;
  // Retain complete machine-readable commercial terms (up to 32 KB, preserving tail clauses if longer)
  // so newsletter gates, multi-buy conditions, exclusions, and savings caps past 2,000 chars are never lost.
  return boundPromoTextPreservingTail(s);
}

function parseValidTimestamp(rawTs) {
  if (rawTs == null) return { ok: true, iso: null };
  const s = String(rawTs).trim();
  if (!s) return { ok: true, iso: null };
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { ok: false, iso: null };
  return { ok: true, iso: s };
}

function normalizePromotion(raw, nowIso = new Date().toISOString()) {
  if (!raw || typeof raw !== 'object') return null;
  const promotionId = String(raw.promotionId ?? raw.id ?? '').trim();
  const advertiserId = String(raw.advertiser?.id ?? raw.advertiserId ?? '').trim();
  if (!promotionId || !advertiserId) return null;

  const rawCode = raw.voucher?.code ?? raw.voucherCode ?? null;
  const code = rawCode ? ensureWellFormedUnicode(String(rawCode).trim()) : null;
  const title = ensureWellFormedUnicode(repairMojibake(String(raw.title || '')).trim());
  if (!title) return null;

  const parsedStart = parseValidTimestamp(raw.startDate ?? raw.startsAt ?? null);
  const parsedEnd = parseValidTimestamp(raw.endDate ?? raw.endsAt ?? null);
  if (!parsedStart.ok || !parsedEnd.ok) return null;

  const rawDescStr = raw.description != null ? String(raw.description) : '';
  const rawTermsStr = raw.terms != null ? String(raw.terms) : '';
  const repairedDesc = rawDescStr ? repairMojibake(rawDescStr) : null;
  const repairedRawTerms = rawTermsStr ? repairMojibake(rawTermsStr) : null;
  // Evaluate oversized status from raw untrimmed strings before `.trim()` or placeholder stripping.
  const hasOversizedText =
    rawTermsStr.length > MAX_STORED_PROMO_TEXT_CHARS ||
    rawDescStr.length > MAX_STORED_PROMO_TEXT_CHARS ||
    Boolean(repairedRawTerms && repairedRawTerms.length > MAX_STORED_PROMO_TEXT_CHARS) ||
    Boolean(repairedDesc && repairedDesc.length > MAX_STORED_PROMO_TEXT_CHARS);
  const cleanedTerms = cleanTerms(repairedRawTerms);
  let terms = hasOversizedText ? stampOversizedTermsMarker(cleanedTerms) : cleanedTerms;

  // Bounded O(N) commercial extraction (never running regexes over >32 KB unbounded strings).
  const boundedTitleDesc = [title, repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : '']
    .filter(Boolean)
    .join('\n');
  const boundedTermsForParse = cleanedTerms || '';
  const hasDeScopedClause = parseMarketScopedClauses(boundedTitleDesc, boundedTermsForParse).some(
    (c) => c.scope === 'de' && stripExclusionsFromClauseBody(c.body).length > 0,
  );
  const primaryInferred = hasDeScopedClause
    ? inferScopedDeDiscount(boundedTitleDesc, boundedTermsForParse)
    : inferScopedDeDiscount(boundedTitleDesc);
  const inferred =
    primaryInferred.type !== null || primaryInferred.foreignOnlyDiscount || !boundedTermsForParse
      ? primaryInferred
      : inferScopedDeDiscount(boundedTermsForParse);

  const { eurMin, foreignMin } = extractEurAndForeignMinSpend(
    title,
    repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : '',
    boundedTermsForParse,
  );
  const maxCapEur = extractMaxSavingsCapEurFromParts(
    title,
    repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : '',
    boundedTermsForParse,
  );
  const inferredMinSpend = eurMin != null ? eurMin : foreignMin;
  const startsAt = parsedStart.iso;
  const endsAt = parsedEnd.iso;
  const isExpired = endsAt ? Date.parse(endsAt) < Date.parse(nowIso) : false;
  const advNameRaw = raw.advertiser?.name ?? raw.advertiserName ?? null;
  const advertiserName = advNameRaw ? ensureWellFormedUnicode(repairMojibake(String(advNameRaw)).trim()) : null;

  let discountType = null;
  let discountValue = null;
  if (raw.discountType && raw.discountValue != null) {
    discountType = String(raw.discountType).trim();
    discountValue = Number(raw.discountValue);
  } else if (raw.discountType && inferred.type === raw.discountType) {
    discountType = inferred.type;
    discountValue = inferred.value;
  } else {
    discountType = inferred.type;
    discountValue = inferred.value;
  }
  let hasContradictoryDiscount = false;
  if (discountType === 'percentage' && (!Number.isFinite(discountValue) || discountValue <= 0 || discountValue > 70)) {
    discountType = null;
    discountValue = null;
  } else if (discountType === 'fixed' && (!Number.isFinite(discountValue) || discountValue <= 0)) {
    discountType = null;
    discountValue = null;
  } else if (
    discountType === 'fixed' &&
    maxCapEur != null &&
    toCents(discountValue) > toCents(maxCapEur)
  ) {
    hasContradictoryDiscount = true;
    discountType = null;
    discountValue = null;
  }
  if (!hasContradictoryDiscount && maxCapEur != null) {
    const explicitFixedAmounts = extractExplicitFixedDiscountsFromText(
      title,
      repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : '',
      boundedTermsForParse,
    );
    if (explicitFixedAmounts.some((v) => toCents(v) > toCents(maxCapEur))) {
      hasContradictoryDiscount = true;
      discountType = null;
      discountValue = null;
    }
  }
  if (hasContradictoryDiscount) {
    terms = stampContradictoryDiscountMarker(terms);
  }

  const structuredMin = raw.minSpend != null ? Number(raw.minSpend) : NaN;
  const validStructuredMin = Number.isFinite(structuredMin) && structuredMin > 0 ? structuredMin : null;
  let minSpend = null;
  if (eurMin != null && validStructuredMin != null) {
    minSpend = Math.max(eurMin, validStructuredMin);
  } else if (validStructuredMin != null) {
    minSpend = validStructuredMin;
  } else if (inferredMinSpend != null && Number.isFinite(inferredMinSpend) && inferredMinSpend > 0) {
    minSpend = inferredMinSpend;
  }

  const explicitRawCur = raw.currency ?? raw.voucher?.currency ?? raw.amountCurrency ?? null;
  let currency = explicitRawCur ? String(explicitRawCur).trim().toUpperCase() : null;
  const combinedCurrencyText = [
    title,
    repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : '',
    boundedTermsForParse,
  ]
    .filter(Boolean)
    .join('\n');
  let detectedForeignCur = null;
  if (/(?:£|(?<![A-Za-zÄÖÜäöüß])GBP(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText)) detectedForeignCur = 'GBP';
  else if (/(?<![A-Za-zÄÖÜäöüß])CHF(?![A-Za-zÄÖÜäöüß])/i.test(combinedCurrencyText)) detectedForeignCur = 'CHF';
  else if (/(?:\$|(?<![A-Za-zÄÖÜäöüß])USD(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText)) detectedForeignCur = 'USD';
  else if (/(?<![A-Za-zÄÖÜäöüß])PLN(?![A-Za-zÄÖÜäöüß])/i.test(combinedCurrencyText)) detectedForeignCur = 'PLN';

  const hasExplicitEurText = /(?:€|(?<![A-Za-zÄÖÜäöüß])(?:EUR|Euro)(?![A-Za-zÄÖÜäöüß]))/i.test(combinedCurrencyText);
  const hasNonDeMarketLock = hasNonDeMarketRestriction(combinedCurrencyText) || inferred.foreignOnlyDiscount;
  const hasUnpairedForeignMinSpend = foreignMin != null && eurMin == null;
  if (!currency) {
    currency = detectedForeignCur || (hasNonDeMarketLock ? 'NON_DE' : 'EUR');
  } else if (
    currency === 'EUR' &&
    ((detectedForeignCur && (!hasExplicitEurText || hasUnpairedForeignMinSpend || hasNonDeMarketLock)) ||
      (!detectedForeignCur && hasNonDeMarketLock))
  ) {
    // Reject mislabelled EUR rows whose actual monetary text or eligibility is foreign-only
    // (e.g. "10 € Rabatt" + "Nur für die Schweiz ab150CHF", "Nur gültig in Österreich ab 150 EUR").
    currency = detectedForeignCur || 'NON_DE';
  }

  if (
    (currency !== 'EUR' && discountType === 'fixed') ||
    hasNonDeMarketLock ||
    hasOversizedText ||
    inferred.foreignOnlyDiscount
  ) {
    discountType = null;
    discountValue = null;
  }

  return {
    promotion_id: promotionId,
    advertiser_id: advertiserId,
    advertiser_name: advertiserName,
    code,
    title,
    description: repairedDesc ? boundPromoTextPreservingTail(repairedDesc.trim()) : null,
    discount_type: discountType,
    discount_value: discountValue,
    min_spend: minSpend,
    currency,
    attributable: Boolean(raw.voucher?.attributable === true || raw.attributable === true),
    deeplink: raw.urlTracking || raw.url || null,
    terms,
    starts_at: startsAt,
    ends_at: endsAt,
    status: isExpired ? 'expired' : hasContradictoryDiscount ? 'ineligible' : 'active',
    source: 'awin_api',
    updated_at: nowIso,
  };
}

function mergeWithRevocations(incoming, existingRevokedRows = [], explicitRevocations = new Map(), nowIso = new Date().toISOString()) {
  const revokedIds = new Set();
  const revokedKeys = new Map(explicitRevocations);

  const advNamesById = new Map();
  for (const r of existingRevokedRows) {
    if (r.advertiser_id && r.advertiser_name) {
      advNamesById.set(String(r.advertiser_id), String(r.advertiser_name));
    }
    if (r.status !== 'revoked') continue;
    // Coded revocations bind permanently to `(advertiser_id, UPPER(code))` rather than upstream `promotion_id`
    // so if AWIN mutates promotion ID 1's code from `OLD` to `NEW`, `NEW` is not poisoned while `OLD` stays tombstoned.
    if (r.advertiser_id && r.code) {
      revokedKeys.set(`${String(r.advertiser_id)}:${String(r.code).trim().toUpperCase()}`, true);
    } else if (r.promotion_id) {
      revokedIds.add(String(r.promotion_id));
    }
  }
  for (const p of incoming) {
    if (p.advertiser_id && p.advertiser_name) {
      advNamesById.set(String(p.advertiser_id), String(p.advertiser_name));
    }
  }

  const revokedByAdv = new Map();
  for (const k of revokedKeys.keys()) {
    const sep = k.indexOf(':');
    if (sep <= 0) continue;
    const advId = k.slice(0, sep);
    const revCode = k.slice(sep + 1).trim();
    if (revCode.length < 3) continue;
    if (!revokedByAdv.has(advId)) revokedByAdv.set(advId, new Set());
    revokedByAdv.get(advId).add(revCode);
  }

  const mutableOut = [];
  const seenKeys = new Set();
  for (const p of incoming) {
    const key = p.code ? `${p.advertiser_id}:${p.code.toUpperCase()}` : null;
    if (key) seenKeys.add(key);
    const isRevoked = revokedIds.has(p.promotion_id) || (key ? revokedKeys.has(key) : false);

    let title = p.title;
    let description = p.description;
    if (!isRevoked && p.code) {
      const advRevoked = revokedByAdv.get(String(p.advertiser_id));
      if (advRevoked && advRevoked.size > 0) {
        const activeUpper = p.code.toUpperCase();
        for (const revCode of advRevoked) {
          if (revCode === activeUpper) continue;
          const escaped = revCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          // Only rewrite positive redemption cues ("mit dem Code XMAS12", "Code: XMAS12") and never rewrite
          // invalidation notes ("XMAS12 ungültig", "ersetzt XMAS12").
          const positiveCueRe = new RegExp(
            `(\\b(?:mit\\s+(?:dem\\s+)?code|gutscheincode|rabattcode|coupon|code)\\s*:?\\s*)${escaped}(?![A-Za-z0-9])(?!\\s*(?:ung[üu]ltig|abgelaufen|storniert|deaktiviert|widerrufen|nicht\\b))`,
            'gi',
          );
          if (typeof title === 'string') title = title.replace(positiveCueRe, `$1${p.code}`);
          if (typeof description === 'string') description = description.replace(positiveCueRe, `$1${p.code}`);
        }
      }
    }

    mutableOut.push({
      ...p,
      title,
      description,
      status: isRevoked ? 'revoked' : p.status,
      updated_at: nowIso,
    });
  }

  // Emit dedicated permanent `revoked:<adv>:<CODE>` tombstones FIRST (ahead of mutable promotion rows)
  // so batch persistence commits every permanent revocation tombstone before overwriting any mutable promotion_id.
  const tombstones = [];
  for (const key of revokedKeys.keys()) {
    const sep = key.indexOf(':');
    if (sep <= 0) continue;
    const adv = key.slice(0, sep);
    const code = key.slice(sep + 1).trim().toUpperCase();
    if (!adv || !code) continue;
    const tombstoneId = `revoked:${adv}:${code}`;
    tombstones.push({
      promotion_id: tombstoneId,
      advertiser_id: adv,
      advertiser_name: advNamesById.get(String(adv)) || null,
      code,
      title: code,
      description: null,
      discount_type: null,
      discount_value: null,
      min_spend: null,
      currency: 'EUR',
      attributable: false,
      deeplink: null,
      terms: null,
      starts_at: null,
      ends_at: null,
      status: 'revoked',
      source: 'revocation_tombstone',
      updated_at: nowIso,
    });
  }

  const out = [...tombstones, ...mutableOut];

  // Deduplicate by promotion_id so a duplicate upstream entry never triggers Postgres 21000 in a single upsert chunk.
  const byId = new Map();
  for (const row of out) {
    const pid = String(row.promotion_id);
    const prev = byId.get(pid);
    if (!prev || row.status === 'revoked' || prev.status !== 'revoked') {
      byId.set(pid, prev && prev.status === 'revoked' && row.status !== 'revoked' ? prev : row);
    }
  }
  return [...byId.values()];
}

const TARGET_REGIONS = new Set(['DE', 'AT', 'CH']);

async function fetchDachJoinedAdvertiserIds(publisherId, token) {
  try {
    const res = await fetch(`https://api.awin.com/publishers/${publisherId}/programmes?relationship=joined`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list)) return null;
    const ids = new Set();
    for (const p of list) {
      const cc = String(p?.primaryRegion?.countryCode || '').toUpperCase();
      if (TARGET_REGIONS.has(cc)) ids.add(String(p.id));
    }
    return ids;
  } catch {
    return null;
  }
}

async function fetchPagedRest(supaUrl, pgHeaders, pathAndQuery) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${supaUrl}/rest/v1/${pathAndQuery}`, {
      headers: { ...pgHeaders, Range: `${from}-${from + 999}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to read ${pathAndQuery.split('?')[0]}: HTTP ${res.status} ${await res.text()}`);
    }
    const page = await res.json();
    out.push(...page);
    if (page.length < 1000) break;
  }
  // Deduplicate by promotion_id so a duplicate upstream entry never triggers Postgres 21000 in a single upsert chunk.
  const byId = new Map();
  for (const row of out) {
    const pid = String(row.promotion_id);
    const prev = byId.get(pid);
    if (!prev || row.status === 'revoked' || prev.status !== 'revoked') {
      byId.set(pid, prev && prev.status === 'revoked' && row.status !== 'revoked' ? prev : row);
    }
  }
  return [...byId.values()];
}

const PROMO_PAGE_SIZE = 200;
const MAX_PROMO_PAGES = 21;

async function fetchAwinPromotions(publisherId, token, regionCodes = ['DE', 'AT', 'CH'], fullRegionScope = true) {
  const all = [];
  const seenPromoIds = new Set();
  const observedTotals = new Set();
  let hasDuplicateIds = false;
  let invalidPaginationSeen = false;
  let complete = false;
  for (let page = 1; page <= MAX_PROMO_PAGES; page++) {
    const res = await fetch(`https://api.awin.com/publisher/${publisherId}/promotions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filters: {
          membership: 'joined',
          regionCodes,
          status: 'active',
          type: 'all',
        },
        pagination: { page, pageSize: PROMO_PAGE_SIZE },
      }),
    });
    if (!res.ok) {
      if (page === 1 && regionCodes.length > 1 && res.status === 400) {
        return fetchAwinPromotions(publisherId, token, ['DE'], false);
      }
      throw new Error(`AWIN promotions HTTP ${res.status}`);
    }
    const payload = await res.json();
    const list = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.promotions)
        ? payload.promotions
        : Array.isArray(payload)
          ? payload
          : null;
    if (!list) {
      complete = false;
      break;
    }
    for (const item of list) {
      all.push(item);
      const pid = String(item?.promotionId ?? item?.id ?? '').trim();
      if (pid) {
        if (seenPromoIds.has(pid)) hasDuplicateIds = true;
        seenPromoIds.add(pid);
      }
    }
    const rawTotal = payload?.pagination?.total;
    const hasExplicitTotal =
      (typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0) ||
      (typeof rawTotal === 'string' && /^\d+$/.test(rawTotal.trim()));
    const total = hasExplicitTotal ? Number(rawTotal) : NaN;
    if (Number.isFinite(total) && total >= 0) {
      observedTotals.add(total);
      if (observedTotals.size > 1 || total < seenPromoIds.size || total < all.length || (total === 0 && list.length > 0)) {
        // Conflicting or understated integer totals permanently disable retirement while continuing bounded retrieval.
        invalidPaginationSeen = true;
        complete = false;
      }
      if (list.length < PROMO_PAGE_SIZE) {
        // Only a short or empty lookahead page confirms end-of-stream; never stop on a full page even when seen === total.
        complete = !invalidPaginationSeen && !hasDuplicateIds && seenPromoIds.size === total && all.length === total;
        break;
      }
    } else {
      // Without an authoritative integer pagination.total on EVERY page, permanently disable retirement for this snapshot.
      invalidPaginationSeen = true;
      complete = false;
      if (list.length < PROMO_PAGE_SIZE) {
        break;
      }
    }
  }
  all._complete = complete && fullRegionScope && !hasDuplicateIds && !invalidPaginationSeen;
  return all;
}

function selectPromotionsToRetire({ snapshotComplete, dachIds, raw, merged, existingActive }) {
  if (!snapshotComplete) return { staleIds: [], skippedReason: 'incomplete_snapshot' };
  if (!(dachIds instanceof Set) || dachIds.size === 0) return { staleIds: [], skippedReason: 'missing_programme_scope' };
  const rawList = Array.isArray(raw) ? raw : [];
  const mergedList = Array.isArray(merged) ? merged : [];
  const activeList = Array.isArray(existingActive) ? existingActive : [];
  if (mergedList.length === 0 || activeList.length === 0) return { staleIds: [], skippedReason: 'empty_set' };

  // If upstream returned promotions for advertisers outside `dachIds`, verify whether `dachIds` omitted an advertiser
  // that already has active promotions in DB — never retire any promotion outside `dachIds` or still present in `raw`.
  const rawUpstreamIds = new Set(
    rawList.map((r) => String(r?.promotionId ?? r?.id ?? '').trim()).filter(Boolean),
  );
  const seenPromoIds = new Set(mergedList.map((m) => String(m?.promotion_id ?? '').trim()).filter(Boolean));

  const scopedExisting = [];
  for (const row of activeList) {
    const pid = String(row?.promotion_id || '').trim();
    const aid = row?.advertiser_id != null ? String(row.advertiser_id).trim() : '';
    if (!pid) continue;
    if (!aid) return { staleIds: [], skippedReason: 'missing_existing_advertiser_id' };
    if (!dachIds.has(aid)) continue;
    scopedExisting.push(pid);
  }
  if (scopedExisting.length === 0) return { staleIds: [], skippedReason: 'no_scoped_existing' };

  const staleIds = scopedExisting.filter(
    (id) => !seenPromoIds.has(id) && !rawUpstreamIds.has(id) && isValidPostgrestPrintableId(id),
  );
  // Guard ALL non-empty active sets (including singleton length === 1, where 1/1 = 100% >= 50%) against mass wipeout.
  if (staleIds.length >= scopedExisting.length * 0.5) {
    return { staleIds: [], skippedReason: 'mass_retirement_guard', candidateCount: staleIds.length, activeCount: scopedExisting.length };
  }
  return { staleIds, skippedReason: null };
}
function preparePromotionsSyncSnapshot(raw, dachIds = null, nowIso = new Date().toISOString()) {
  const list = Array.isArray(raw) ? raw : [];
  // Validate routing identifiers and uniqueness BEFORE regional filtering so missing or duplicate IDs
  // cannot silently disappear or masquerade as a complete upstream snapshot for retirement.
  let missingIdentityCount = 0;
  let duplicateIdentityCount = 0;
  const seenRawIds = new Set();
  for (const r of list) {
    const pid = String(r?.promotionId ?? r?.id ?? '').trim();
    const aid = String(r?.advertiser?.id ?? r?.advertiserId ?? '').trim();
    if (!pid || !aid) {
      missingIdentityCount++;
    } else if (seenRawIds.has(pid)) {
      duplicateIdentityCount++;
    } else {
      seenRawIds.add(pid);
    }
  }
  const scopedRaw = dachIds
    ? list.filter((r) => {
        const aid = String(r?.advertiser?.id ?? r?.advertiserId ?? '').trim();
        return Boolean(aid && dachIds.has(aid));
      })
    : list;
  const normalized = scopedRaw.map((r) => normalizePromotion(r, nowIso)).filter(Boolean);
  const droppedInvalid = missingIdentityCount + duplicateIdentityCount + (scopedRaw.length - normalized.length);
  const snapshotComplete = Boolean(
    raw &&
      raw._complete === true &&
      missingIdentityCount === 0 &&
      duplicateIdentityCount === 0 &&
      scopedRaw.length === normalized.length,
  );
  return { scopedRaw, normalized, missingIdentityCount, duplicateIdentityCount, droppedInvalid, snapshotComplete };
}

async function persistMergedPromotionsSafely(merged, upsertBatchFn, batchSize = 200) {
  const rows = Array.isArray(merged) ? merged : [];
  // Phase 1: commit all permanent revocation tombstones BEFORE mutating any upstream promotion_id rows,
  // guaranteeing an interrupted multi-batch sync can never erase a legacy code revocation.
  const tombstones = rows.filter((r) => r && r.source === 'revocation_tombstone');
  const mutableRows = rows.filter((r) => !r || r.source !== 'revocation_tombstone');
  for (let i = 0; i < tombstones.length; i += batchSize) {
    await upsertBatchFn(tombstones.slice(i, i + batchSize));
  }
  for (let i = 0; i < mutableRows.length; i += batchSize) {
    await upsertBatchFn(mutableRows.slice(i, i + batchSize));
  }
}

async function revalidatePromotionCaches({
  siteBase,
  cronSecret,
  requireAuth = false,
  tags = ['promotions', 'deals'],
  fetchFn = fetch,
} = {}) {
  const secret = String(cronSecret || '').trim();
  const base = String(siteBase || '').trim().replace(/\/+$/, '');
  if (!secret || !base) {
    if (requireAuth) {
      throw new Error('CRON_SECRET and APP_URL/NEXT_PUBLIC_SITE_URL are required to revalidate live promotion caches');
    }
    return { skipped: true, revalidatedTags: [] };
  }
  const res = await fetchFn(`${base}/api/refresh`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revalidateOnly: true, tags }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new Error(`cache revalidation POST ${base}/api/refresh failed: HTTP ${res.status} ${bodyText.slice(0, 200)}`);
  }
  const payload = await res.json().catch(() => null);
  const revalidatedTags = Array.isArray(payload?.revalidatedTags) ? payload.revalidatedTags : [];
  if (payload?.ok !== true || !tags.every((t) => revalidatedTags.includes(t))) {
    throw new Error(`cache revalidation response missing expected tags (${JSON.stringify(payload)})`);
  }
  return { skipped: false, revalidatedTags };
}
async function executePromotionsPersistenceAndInvalidation({
  merged,
  retirement,
  supaUrl,
  srk,
  nowIso,
  siteBase,
  cronSecret,
  requireRevalidateAuth = false,
  fetchFn = fetch,
  promoMatchFn = matchAndUnlockAllowlistDeals,
  revalidateFn = revalidatePromotionCaches,
}) {
  const pgHeaders = { apikey: srk, Authorization: `Bearer ${srk}` };
  let anyMutationCommitted = false;
  let primaryError = null;
  let promoMatchResult = null;
  let revalidateResult = { skipped: true, revalidatedTags: [] };

  try {
    await persistMergedPromotionsSafely(merged, async (chunk) => {
      const res = await fetchFn(`${supaUrl}/rest/v1/merchant_promotions?on_conflict=promotion_id`, {
        method: 'POST',
        headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(chunk),
      });
      if (!res.ok) throw new Error(`promotions upsert failed: HTTP ${res.status} ${await res.text()}`);
      if (chunk.length > 0) anyMutationCommitted = true;
    });

    if (retirement.skippedReason === 'mass_retirement_guard') {
      console.warn(
        `[promotions] skipping mass retirement (${retirement.candidateCount}/${retirement.activeCount} >= 50% drop) to guard against partial upstream response`,
      );
    } else if (retirement.staleIds.length > 0) {
      const { staleIds } = retirement;
      for (let i = 0; i < staleIds.length; i += 80) {
        const chunk = staleIds
          .slice(i, i + 80)
          .map((id) => quotePostgrestInValue(id, 'sync-awin-promotions'))
          .join(',');
        const expRes = await fetchFn(
          `${supaUrl}/rest/v1/merchant_promotions?promotion_id=in.(${encodeURIComponent(chunk)})&status=eq.active`,
          {
            method: 'PATCH',
            headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
            body: JSON.stringify({ status: 'expired', updated_at: nowIso }),
          },
        );
        if (!expRes.ok) {
          throw new Error(`promotions retirement PATCH failed: HTTP ${expRes.status} ${await expRes.text()}`);
        }
        anyMutationCommitted = true;
      }
      console.log(`[promotions] retired ${staleIds.length} withdrawn promotions absent from feed`);
    }

    promoMatchResult = await promoMatchFn({
      supabaseUrl: supaUrl,
      serviceRoleKey: srk,
      dryRun: false,
      fetchFn,
      onMutationCommitted: () => {
        anyMutationCommitted = true;
      },
    });
    if ((promoMatchResult?.unlocked || 0) > 0 || (promoMatchResult?.rehidden || 0) > 0) {
      anyMutationCommitted = true;
    }
    console.log(
      `[promotions] promo-match: checked=${promoMatchResult.checked} matched=${promoMatchResult.matched} unlocked=${promoMatchResult.unlocked} skippedStale=${promoMatchResult.skippedStale} rehidden=${promoMatchResult.rehidden}`,
    );
  } catch (err) {
    primaryError = err;
  } finally {
    // Always invalidate live promotion & deal caches whenever ANY database batch (such as Phase 1 revocation tombstones)
    // committed, even if a subsequent upsert, retirement, or promo-match step threw.
    if (anyMutationCommitted || !primaryError) {
      try {
        revalidateResult = await revalidateFn({
          siteBase,
          cronSecret,
          requireAuth: requireRevalidateAuth,
          tags: ['promotions', 'deals'],
          fetchFn,
        });
        if (!revalidateResult.skipped) {
          console.log(`[promotions] revalidated cache tags: ${revalidateResult.revalidatedTags.join(',')}`);
        }
      } catch (revalErr) {
        if (primaryError) {
          primaryError = new Error(
            `${primaryError.message}; additionally cache revalidation failed: ${revalErr.message}`,
          );
        } else {
          primaryError = revalErr;
        }
      }
    }
  }

  if (primaryError) throw primaryError;
  return { anyMutationCommitted, promoMatchResult, revalidateResult };
}
async function main() {
  loadEnvLocal();
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const explicitRevocations = parseRevokeArgs(argv);
  const publisherId = (process.env.AWIN_PUBLISHER_ID || '2951525').trim();
  const token = process.env.AWIN_API_TOKEN || '';
  const supaUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!token) {
    console.error('[promotions] AWIN_API_TOKEN is required.');
    process.exit(1);
  }
  if (!dryRun && (!supaUrl || !srk)) {
    console.error('[promotions] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --dry-run is set.');
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const [dachIds, raw] = await Promise.all([
    fetchDachJoinedAdvertiserIds(publisherId, token),
    fetchAwinPromotions(publisherId, token),
  ]);
  const { scopedRaw, normalized, droppedInvalid, snapshotComplete } = preparePromotionsSyncSnapshot(raw, dachIds, nowIso);
  if (droppedInvalid > 0) {
    console.warn(`[promotions] ${droppedInvalid} upstream promotion record(s) failed identity/field validation (scoped=${scopedRaw.length}) — retirement suppressed for safety`);
  }

  let existingRevoked = [];
  let existingActive = [];
  const pgHeaders = { apikey: srk, Authorization: `Bearer ${srk}` };
  if (supaUrl && srk) {
    existingRevoked = await fetchPagedRest(
      supaUrl,
      pgHeaders,
      'merchant_promotions?status=eq.revoked&select=promotion_id,advertiser_id,advertiser_name,code,status&order=promotion_id.asc',
    );
    existingActive = await fetchPagedRest(
      supaUrl,
      pgHeaders,
      'merchant_promotions?status=eq.active&source=eq.awin_api&select=promotion_id,advertiser_id&order=promotion_id.asc',
    );
  }

  const merged = mergeWithRevocations(normalized, existingRevoked, explicitRevocations, nowIso);
  console.log(`[promotions] fetched=${normalized.length} merged=${merged.length} revoked=${merged.filter((r) => r.status === 'revoked').length} dryRun=${dryRun}`);

  if (dryRun || !supaUrl || !srk) return;

  const retirement = selectPromotionsToRetire({
    snapshotComplete,
    dachIds,
    raw,
    merged,
    existingActive,
  });
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const siteBase = (process.env.APP_URL || process.env.NEXT_PUBLIC_SITE_URL || 'https://dealradar.me')
    .trim()
    .replace(/\/+$/, '');
  const requireRevalidateAuth = process.env.GITHUB_ACTIONS === 'true';

  await executePromotionsPersistenceAndInvalidation({
    merged,
    retirement,
    supaUrl,
    srk,
    nowIso,
    siteBase,
    cronSecret,
    requireRevalidateAuth,
  });
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[promotions] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = {
  normalizePromotion,
  normalizeLocalizedNumericTokens,
  hasNonDeMarketRestriction,
  parseGermanAmount,
  inferDiscount,
  inferMinSpend,
  parseRevokeArgs,
  mergeWithRevocations,
  persistMergedPromotionsSafely,
  fetchAwinPromotions,
  preparePromotionsSyncSnapshot,
  selectPromotionsToRetire,
  revalidatePromotionCaches,
  executePromotionsPersistenceAndInvalidation,
};
