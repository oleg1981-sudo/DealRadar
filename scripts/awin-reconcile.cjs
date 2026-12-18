#!/usr/bin/env node
/**
 * AWIN Commercial Truth & Ledger Reconciler.
 *
 * Fetches up to 180 days of historical transactions (across <=31-day API
 * windows) plus commission groups / programme terms for joined advertisers,
 * persists reconciled records to Supabase, and prints an advertiser P&L
 * summary (clicks, pending/approved/declined EUR, realized EPC).
 *
 * Usage:
 *   node scripts/awin-reconcile.cjs [--days=180] [--dry-run]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  isValidPostgrestPrintableId,
  quotePostgrestInValue,
  hashProductId16,
} = require('./lib/product-id.cjs');

const OPAQUE_CLICKREF2_RE = /^dr1:([0-9a-f]{16})(?::([A-Za-z0-9_-]{1,28}))?$/i;
const PROMO_CLICKREF2_RE = /^dp1:([A-Za-z0-9_-]{1,36})$/i;

function parseOpaqueClickRef2(raw) {
  const s = String(raw || '').trim();
  const m = OPAQUE_CLICKREF2_RE.exec(s);
  if (!m) return null;
  return {
    pidHash16: m[1].toLowerCase(),
    clickToken: m[2] ? m[2] : null,
  };
}

function parsePromoClickRef2(raw) {
  const s = String(raw || '').trim();
  const m = PROMO_CLICKREF2_RE.exec(s);
  if (!m) return null;
  return { clickToken: m[1] };
}

function verifyOpaqueProductId(candidate, expectedPidHash16) {
  if (!candidate || typeof candidate !== 'string') return null;
  // Deterministic 64-bit product-ID digest equality check against `dr1:<pidHash16>`.
  return hashProductId16(candidate) === expectedPidHash16 ? candidate : null;
}

function resolveVerifiedOpaquePidFromLookup(opaque, lookup) {
  if (!opaque || !lookup || typeof lookup !== 'object') return null;
  if (opaque.clickToken && lookup.productIdByClickId && typeof lookup.productIdByClickId.get === 'function') {
    const verified = verifyOpaqueProductId(lookup.productIdByClickId.get(opaque.clickToken), opaque.pidHash16);
    if (verified) return verified;
  }
  if (lookup.productIdByHash16 && typeof lookup.productIdByHash16.get === 'function') {
    const verified = verifyOpaqueProductId(lookup.productIdByHash16.get(opaque.pidHash16), opaque.pidHash16);
    if (verified) return verified;
  }
  if (Array.isArray(lookup.knownProductIds)) {
    for (const pid of lookup.knownProductIds) {
      const verified = verifyOpaqueProductId(pid ? String(pid) : null, opaque.pidHash16);
      if (verified) return verified;
    }
  }
  return null;
}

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

function splitDateWindows(startDate, endDate, maxDays = 31) {
  const out = [];
  const startMs = new Date(startDate).getTime();
  const endMs = new Date(endDate).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) return out;
  const stepMs = maxDays * 86400_000;
  for (let cur = startMs; cur < endMs; cur += stepMs) {
    const next = Math.min(cur + stepMs - 1000, endMs);
    out.push({
      start: new Date(cur).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      end: new Date(next).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });
  }
  return out;
}

function mapStatus(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'approved') return 'approved';
  if (s === 'declined' || s === 'deleted' || s === 'rejected') return 'declined';
  if (s === 'paid') return 'paid';
  return 'pending';
}

function redactSecrets(text, token = '') {
  let s = String(text || '');
  if (token && token.length >= 6) {
    s = s.split(token).join('[REDACTED]');
    const suffix = token.slice(-8);
    if (suffix.length >= 6) s = s.split(suffix).join('[REDACTED]');
  }
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[REDACTED-UUID]');
}

function finiteOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeAwinTransaction(tx, lookup = null) {
  const txId = String(tx.id ?? tx.transactionId ?? '').trim();
  if (!txId) return null;
  const parts = Array.isArray(tx.transactionParts) ? tx.transactionParts : [];
  const hasTopComm = tx.commissionAmount?.amount !== undefined && tx.commissionAmount?.amount !== null;
  const hasTopSale = tx.saleAmount?.amount !== undefined && tx.saleAmount?.amount !== null;

  const rawCommission = hasTopComm
    ? tx.commissionAmount.amount
    : parts.reduce((sum, p) => sum + Number(p?.commissionAmount?.amount || 0), 0);
  const rawSale = hasTopSale
    ? tx.saleAmount.amount
    : parts.reduce((sum, p) => sum + Number(p?.amount?.amount || 0), 0);

  const commCurrencies = [];
  if (hasTopComm) {
    const topCommAmt = Number(tx.commissionAmount?.amount || 0);
    const topCommCur = tx.commissionAmount?.currency ? String(tx.commissionAmount.currency).trim().toUpperCase() : '';
    if (topCommCur) commCurrencies.push(topCommCur);
    else if (topCommAmt !== 0) commCurrencies.push('UNKNOWN');
  }
  for (const p of parts) {
    const hasPartComm = p?.commissionAmount?.amount !== undefined && p?.commissionAmount?.amount !== null;
    if (!hasPartComm) continue;
    const amt = Number(p.commissionAmount.amount || 0);
    const cur = p?.commissionAmount?.currency ? String(p.commissionAmount.currency).trim().toUpperCase() : '';
    if (cur) commCurrencies.push(cur);
    else if (amt !== 0) commCurrencies.push('UNKNOWN');
  }

  const saleCurrencies = [];
  if (hasTopSale) {
    const topSaleAmt = Number(tx.saleAmount?.amount || 0);
    const topSaleCur = tx.saleAmount?.currency ? String(tx.saleAmount.currency).trim().toUpperCase() : '';
    if (topSaleCur) {
      saleCurrencies.push(topSaleCur);
    } else if (topSaleAmt !== 0) {
      saleCurrencies.push('UNKNOWN');
    }
  }
  for (const p of parts) {
    const hasPartSale = p?.amount?.amount !== undefined && p?.amount?.amount !== null;
    if (!hasPartSale) continue;
    const partSaleAmt = Number(p.amount.amount || 0);
    const partSaleCur = p?.amount?.currency ? String(p.amount.currency).trim().toUpperCase() : '';
    if (partSaleCur) {
      saleCurrencies.push(partSaleCur);
    } else if (partSaleAmt !== 0) {
      saleCurrencies.push('UNKNOWN');
    }
  }

  const distinctComm = [...new Set(commCurrencies.filter(Boolean))];
  const distinctSale = [...new Set(saleCurrencies.filter(Boolean))];
  const numericCommission = Number(rawCommission || 0);

  let currency = null;
  let saleCurrencyMatchesComm = true;
  if (distinctComm.includes('UNKNOWN')) {
    currency = null;
    saleCurrencyMatchesComm = false;
  } else if (distinctComm.length > 1) {
    currency = distinctComm.sort().join('/');
    saleCurrencyMatchesComm = false;
  } else if (distinctComm.length === 1) {
    const commCur = distinctComm[0];
    if (distinctSale.includes('UNKNOWN') || distinctSale.length > 1) {
      saleCurrencyMatchesComm = false;
    } else {
      const saleCur = distinctSale[0] || null;
      if (saleCur && saleCur !== commCur) {
        saleCurrencyMatchesComm = false;
      }
      if (!saleCur && Number(rawSale || 0) !== 0) {
        saleCurrencyMatchesComm = false;
      }
    }
    // `currency` tracks the verified commission payout currency; when the shopper basket was in a foreign
    // or ambiguous currency, keep `currency = commCur` and omit `sale_amount`.
    currency = commCur;
  } else if (numericCommission === 0 && distinctSale.length === 1 && !distinctSale.includes('UNKNOWN')) {
    currency = distinctSale[0];
  } else {
    saleCurrencyMatchesComm = false;
  }

  const clickRefs = tx.clickRefs || {};
  const clickref = clickRefs.clickRef ? String(clickRefs.clickRef) : null;
  const clickref2 = clickRefs.clickRef2 ? String(clickRefs.clickRef2) : null;
  const clickref4 = clickRefs.clickRef4 ? String(clickRefs.clickRef4) : null;

  const status = numericCommission < 0 ? 'declined' : mapStatus(tx.commissionStatus);

  let resolvedProductId = clickref2 && clickref2.startsWith('awin:') ? clickref2 : null;
  if (!resolvedProductId && clickref2) {
    const opaque = parseOpaqueClickRef2(clickref2);
    if (opaque) {
      resolvedProductId = resolveVerifiedOpaquePidFromLookup(opaque, lookup);
    }
  }

  return {
    transaction_id: txId,
    product_id: resolvedProductId,
    network: 'awin',
    commission_earned: Number(Math.max(0, Math.abs(numericCommission)).toFixed(2)),
    status,
    advertiser_id: tx.advertiserId != null ? String(tx.advertiserId) : null,
    sale_amount: saleCurrencyMatchesComm ? Number(Math.max(0, Number(rawSale || 0)).toFixed(2)) : null,
    currency,
    clickref,
    clickref2,
    clickref4,
    transaction_date: tx.transactionDate || null,
    validation_date: tx.validationDate || null,
    sync_source: 'awin_api',
  };
}

function summarizeLedger(transactions, clicksByAdvertiser = new Map(), options = {}) {
  const windowStartMs =
    options?.windowStartIso && Number.isFinite(Date.parse(options.windowStartIso))
      ? Date.parse(options.windowStartIso)
      : null;
  const byAdv = new Map();
  const ensure = (advId) => {
    const key = String(advId || 'unknown');
    if (!byAdv.has(key)) {
      byAdv.set(key, {
        advertiserId: key,
        clicks: Number(clicksByAdvertiser.get(key) || 0),
        pendingEur: 0,
        approvedEur: 0,
        declinedEur: 0,
        cohortWeightedEur: 0,
        nonEurCount: 0,
        undatedCount: 0,
        count: 0,
      });
    }
    return byAdv.get(key);
  };
  for (const [advId, clicks] of clicksByAdvertiser.entries()) {
    const row = ensure(advId);
    row.clicks = Number(clicks || 0);
  }
  for (const tx of transactions) {
    const row = ensure(tx.advertiser_id);
    row.count++;
    const cur = tx.currency ? String(tx.currency).trim().toUpperCase() : '';
    if (cur !== 'EUR') {
      row.nonEurCount++;
      continue;
    }
    const amt = Number(tx.commission_earned || 0);
    const txMs = tx.transaction_date ? Date.parse(tx.transaction_date) : NaN;
    if (windowStartMs !== null && !Number.isFinite(txMs)) {
      row.undatedCount++;
      continue;
    }
    const inClickCohort =
      windowStartMs === null || (Number.isFinite(txMs) && txMs >= windowStartMs);

    if (tx.status === 'approved' || tx.status === 'paid') {
      row.approvedEur += amt;
      if (inClickCohort) row.cohortWeightedEur += amt;
    } else if (tx.status === 'declined' || tx.status === 'rejected') {
      row.declinedEur += amt;
    } else {
      row.pendingEur += amt;
      if (inClickCohort) row.cohortWeightedEur += amt * 0.7;
    }
  }
  return [...byAdv.values()]
    .map(({ cohortWeightedEur, ...r }) => ({
      ...r,
      pendingEur: Number(r.pendingEur.toFixed(2)),
      approvedEur: Number(r.approvedEur.toFixed(2)),
      declinedEur: Number(r.declinedEur.toFixed(2)),
      epcEur: r.clicks > 0 ? Number((cohortWeightedEur / r.clicks).toFixed(4)) : 0,
    }))
    .sort((a, b) => (b.approvedEur + b.pendingEur) - (a.approvedEur + a.pendingEur));
}

const TARGET_REGIONS = new Set(['DE', 'AT', 'CH']);
const MIN_REQUEST_GAP_MS = 3200; // <= 18.75 req/min to stay below AWIN's 20 req/min rate limit
let lastRequestAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveProgrammeEpcAssessment(details, prog) {
  const epcField = details?.kpi?.epc;
  const aovField = details?.kpi?.averageOrderValue;
  const rawRanges = Array.isArray(details?.commissionRange) ? details.commissionRange : [];
  // Collect EVERY currency alias independently (never short-circuiting via `??`) across nested EPC/AOV objects,
  // KPI metadata, programmeInfo, and commissionRange entries.
  const observedCurrencies = new Set(
    [
      typeof epcField === 'object' && epcField !== null ? epcField.currency : null,
      typeof epcField === 'object' && epcField !== null ? epcField.currencyCode : null,
      typeof aovField === 'object' && aovField !== null ? aovField.currency : null,
      typeof aovField === 'object' && aovField !== null ? aovField.currencyCode : null,
      details?.kpi?.currency,
      details?.kpi?.currencyCode,
      details?.programmeInfo?.currencyCode,
      details?.programmeInfo?.currency,
      details?.currencyCode,
      details?.currency,
      prog?.currency,
      prog?.currencyCode,
      ...rawRanges.flatMap((r) => [r?.currency, r?.currencyCode]),
    ]
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v).trim().toUpperCase()),
  );
  if (observedCurrencies.size === 0) {
    return { epcEur: null, invalidateStoredEpc: false };
  }
  if (observedCurrencies.size !== 1 || !observedCurrencies.has('EUR')) {
    // Confirmed non-EUR or conflicting currency metadata: invalidate any previously stored `epc_eur` on update.
    return { epcEur: null, invalidateStoredEpc: true };
  }
  const rawVal =
    typeof epcField === 'object' && epcField !== null
      ? (epcField.amount ?? epcField.value ?? null)
      : epcField;
  return { epcEur: finiteOrNull(rawVal), invalidateStoredEpc: false };
}

function resolveProgrammeEpcEur(details, prog) {
  return resolveProgrammeEpcAssessment(details, prog).epcEur;
}

function extractCommissionBounds(details, groups) {
  const ranges = Array.isArray(details?.commissionRange) ? details.commissionRange : [];
  const pctRanges = ranges.filter((r) => String(r?.type || '').toLowerCase() === 'percentage');
  const mins = pctRanges.map((r) => Number(r.min)).filter((n) => Number.isFinite(n) && n > 0);
  const maxs = pctRanges.map((r) => Number(r.max)).filter((n) => Number.isFinite(n) && n > 0);
  if (mins.length || maxs.length) {
    return {
      minPct: mins.length ? Math.min(...mins) : maxs.length ? Math.min(...maxs) : null,
      maxPct: maxs.length ? Math.max(...maxs) : mins.length ? Math.max(...mins) : null,
    };
  }
  const pcts = (Array.isArray(groups?.commissionGroups) ? groups.commissionGroups : [])
    .map((g) => Number(g.percentage))
    .filter((n) => Number.isFinite(n) && n > 0);
  return {
    minPct: pcts.length ? Math.min(...pcts) : null,
    maxPct: pcts.length ? Math.max(...pcts) : null,
  };
}

async function awinFetch(url, token, attempt = 0) {
  const now = Date.now();
  const waitMs = Math.max(0, lastRequestAt + MIN_REQUEST_GAP_MS - now);
  if (waitMs > 0) await sleep(waitMs);
  lastRequestAt = Date.now();

  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (res.status === 429 && attempt < 2) {
    const retryAfterSec = Number.parseInt(res.headers.get('retry-after') || '65', 10);
    const delayMs = (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 65) * 1000;
    console.warn(`[reconcile] HTTP 429 on ${url.split('?')[0]} — sleeping ${Math.round(delayMs / 1000)}s`);
    await sleep(delayMs);
    return awinFetch(url, token, attempt + 1);
  }
  if (!res.ok) {
    const snippet = redactSecrets((await res.text()).slice(0, 200), token);
    throw new Error(`AWIN API HTTP ${res.status} on ${url.split('?')[0]}: ${snippet}`);
  }
  return res.json();
}

function summarizePromotionLedger(transactions, promoIdByTxId = new Map(), clicksByPromoId = new Map()) {
  const byPromo = new Map();
  const ensure = (promoId) => {
    const key = String(promoId);
    if (!byPromo.has(key)) {
      byPromo.set(key, {
        promotionId: key,
        clicks: Number(clicksByPromoId.get(key) || 0),
        pendingEur: 0,
        approvedEur: 0,
        declinedEur: 0,
        transactions: 0,
      });
    }
    return byPromo.get(key);
  };
  for (const [promoId, cnt] of clicksByPromoId.entries()) {
    ensure(promoId).clicks = Number(cnt || 0);
  }
  for (const tx of transactions) {
    if (!tx || !tx.transaction_id) continue;
    const promoId = promoIdByTxId.get(String(tx.transaction_id));
    if (!promoId) continue;
    const row = ensure(promoId);
    row.transactions++;
    const cur = tx.currency ? String(tx.currency).toUpperCase() : null;
    if (cur !== 'EUR') continue;
    const comm = Number(tx.commission_earned || 0);
    if (tx.status === 'approved' || tx.status === 'paid') row.approvedEur += comm;
    else if (tx.status === 'declined') row.declinedEur += comm;
    else row.pendingEur += comm;
  }
  return [...byPromo.values()].sort(
    (a, b) => b.approvedEur - a.approvedEur || b.pendingEur - a.pendingEur || b.clicks - a.clicks,
  );
}

async function resolveOpaqueTransactionReferences(supaUrl, pgHeaders, transactions, fetchFn = fetch) {
  const clickTokens = new Set();
  const unresolvedHashes = new Set();
  const unresolvedAdvertiserIds = new Set();
  const missingProductTxIds = new Set();

  for (const tx of transactions) {
    if (!tx) continue;
    if (!tx.product_id && tx.clickref2) {
      const opaque = parseOpaqueClickRef2(tx.clickref2);
      if (opaque) {
        if (opaque.clickToken) clickTokens.add(opaque.clickToken);
        unresolvedHashes.add(opaque.pidHash16);
        if (tx.advertiser_id && /^\d+$/.test(String(tx.advertiser_id))) {
          unresolvedAdvertiserIds.add(String(tx.advertiser_id));
        }
      } else {
        const promoRef = parsePromoClickRef2(tx.clickref2);
        if (promoRef) {
          clickTokens.add(promoRef.clickToken);
        }
      }
    }
    if (!tx.product_id && tx.transaction_id && isValidPostgrestPrintableId(String(tx.transaction_id))) {
      missingProductTxIds.add(String(tx.transaction_id));
    }
  }

  const productIdByClickId = new Map();
  const promoClickByClickId = new Map();
  if (clickTokens.size > 0) {
    const tokenList = [...clickTokens];
    for (let i = 0; i < tokenList.length; i += 80) {
      const chunk = tokenList
        .slice(i, i + 80)
        .map((id) => quotePostgrestInValue(id, 'awin-reconcile-clicks'))
        .join(',');
      const res = await fetchFn(
        `${supaUrl}/rest/v1/outbound_clicks?click_id=in.(${encodeURIComponent(chunk)})&select=click_id,product_id,slug,advertiser_id`,
        { headers: pgHeaders },
      );
      if (!res.ok) break;
      for (const r of await res.json()) {
        if (r?.click_id && r?.product_id) {
          productIdByClickId.set(String(r.click_id), String(r.product_id));
        }
        if (r?.click_id && typeof r?.slug === 'string' && r.slug.startsWith('promo:')) {
          const promoId = r.slug.slice('promo:'.length).trim();
          if (promoId) {
            promoClickByClickId.set(String(r.click_id), {
              promotionId: promoId,
              advertiserId: r.advertiser_id ? String(r.advertiser_id) : null,
            });
          }
        }
      }
    }
  }

  const verifiedClickPidForOpaque = (opaque) => {
    if (!opaque || !opaque.clickToken) return null;
    return verifyOpaqueProductId(productIdByClickId.get(opaque.clickToken), opaque.pidHash16);
  };

  const productIdByHash16 = new Map();
  const stillNeedsHash = transactions.some((tx) => {
    if (!tx || tx.product_id || !tx.clickref2) return false;
    const opaque = parseOpaqueClickRef2(tx.clickref2);
    if (!opaque) return false;
    return !verifiedClickPidForOpaque(opaque);
  });

  if (stillNeedsHash && unresolvedHashes.size > 0) {
    const advFilter =
      unresolvedAdvertiserIds.size > 0 ? `&merchant_id=in.(${[...unresolvedAdvertiserIds].join(',')})` : '';
    for (let from = 0; ; from += 1000) {
      const res = await fetchFn(
        `${supaUrl}/rest/v1/deals?source=eq.awin${advFilter}&select=product_id&order=product_id.asc`,
        { headers: { ...pgHeaders, Range: `${from}-${from + 999}` } },
      );
      if (!res.ok) break;
      const rows = await res.json();
      for (const r of rows) {
        if (r?.product_id) {
          const h = hashProductId16(r.product_id);
          if (unresolvedHashes.has(h) && !productIdByHash16.has(h)) {
            productIdByHash16.set(h, String(r.product_id));
          }
        }
      }
      if (rows.length < 1000 || productIdByHash16.size >= unresolvedHashes.size) break;
    }
  }

  const existingProductByTxId = new Map();
  let existingLookupOk = true;
  if (missingProductTxIds.size > 0) {
    const txIdList = [...missingProductTxIds];
    for (let i = 0; i < txIdList.length; i += 80) {
      const chunk = txIdList
        .slice(i, i + 80)
        .map((id) => quotePostgrestInValue(id, 'awin-reconcile-existing-tx'))
        .join(',');
      const res = await fetchFn(
        `${supaUrl}/rest/v1/transactions?transaction_id=in.(${encodeURIComponent(chunk)})&product_id=not.is.null&select=transaction_id,product_id`,
        { headers: pgHeaders },
      );
      if (!res.ok) {
        existingLookupOk = false;
        break;
      }
      for (const r of await res.json()) {
        if (r?.transaction_id && r?.product_id) {
          existingProductByTxId.set(String(r.transaction_id), String(r.product_id));
        }
      }
    }
  }

  const promoIdByTxId = new Map();
  const resolvedRows = transactions.map((tx) => {
    if (!tx) return tx;
    if (tx.clickref2 && tx.transaction_id) {
      const promoRef = parsePromoClickRef2(tx.clickref2);
      if (promoRef) {
        const promoInfo = promoClickByClickId.get(promoRef.clickToken);
        if (
          promoInfo &&
          (!promoInfo.advertiserId || !tx.advertiser_id || promoInfo.advertiserId === String(tx.advertiser_id))
        ) {
          promoIdByTxId.set(String(tx.transaction_id), promoInfo.promotionId);
        }
      }
    }
    if (tx.product_id) return tx;
    let resolved = null;
    if (tx.clickref2) {
      const opaque = parseOpaqueClickRef2(tx.clickref2);
      if (opaque) {
        resolved = resolveVerifiedOpaquePidFromLookup(opaque, { productIdByClickId, productIdByHash16 });
      }
    }
    if (!resolved && tx.transaction_id && existingProductByTxId.has(String(tx.transaction_id))) {
      resolved = existingProductByTxId.get(String(tx.transaction_id));
    }
    return resolved ? { ...tx, product_id: resolved } : tx;
  });
  resolvedRows._existingProductByTxId = existingProductByTxId;
  resolvedRows._existingLookupOk = existingLookupOk;
  resolvedRows._promoIdByTxId = promoIdByTxId;
  return resolvedRows;
}

async function upsertTransactionsResilient(supaUrl, pgHeaders, rawTransactions, fetchFn = fetch) {
  const transactions = await resolveOpaqueTransactionReferences(supaUrl, pgHeaders, rawTransactions, fetchFn);
  const existingProductByTxId = new Map(transactions._existingProductByTxId || []);
  let existingLookupOk = transactions._existingLookupOk !== false;
  const candidatePids = [
    ...new Set(
      [...transactions.map((t) => t.product_id), ...existingProductByTxId.values()].filter(isValidPostgrestPrintableId),
    ),
  ];
  const existingPids = new Set();
  let pidLookupOk = true;
  for (let i = 0; i < candidatePids.length; i += 80) {
    const chunk = candidatePids.slice(i, i + 80).map((id) => quotePostgrestInValue(id, 'awin-reconcile')).join(',');
    const res = await fetchFn(
      `${supaUrl}/rest/v1/deals?product_id=in.(${encodeURIComponent(chunk)})&select=product_id`,
      { headers: pgHeaders },
    );
    if (!res.ok) {
      pidLookupOk = false;
      break;
    }
    for (const r of await res.json()) {
      if (r?.product_id) existingPids.add(r.product_id);
    }
  }

  // If a transaction supplied a raw product_id that no longer exists in `deals`, check whether
  // `transactions` already holds a valid established `product_id` before demoting to null.
  const staleRawTxIds = [
    ...new Set(
      transactions
        .filter(
          (tx) =>
            tx?.product_id &&
            pidLookupOk &&
            !existingPids.has(tx.product_id) &&
            tx.transaction_id &&
            isValidPostgrestPrintableId(String(tx.transaction_id)) &&
            !existingProductByTxId.has(String(tx.transaction_id)),
        )
        .map((tx) => String(tx.transaction_id)),
    ),
  ];
  if (staleRawTxIds.length > 0) {
    for (let i = 0; i < staleRawTxIds.length; i += 80) {
      const chunk = staleRawTxIds
        .slice(i, i + 80)
        .map((id) => quotePostgrestInValue(id, 'awin-reconcile-stale-tx'))
        .join(',');
      const res = await fetchFn(
        `${supaUrl}/rest/v1/transactions?transaction_id=in.(${encodeURIComponent(chunk)})&product_id=not.is.null&select=transaction_id,product_id`,
        { headers: pgHeaders },
      );
      if (!res.ok) {
        existingLookupOk = false;
        break;
      }
      const rows = await res.json();
      const extraPids = [];
      for (const r of rows) {
        if (r?.transaction_id && r?.product_id) {
          existingProductByTxId.set(String(r.transaction_id), String(r.product_id));
          if (!existingPids.has(String(r.product_id)) && isValidPostgrestPrintableId(String(r.product_id))) {
            extraPids.push(String(r.product_id));
          }
        }
      }
      if (extraPids.length > 0) {
        const extraChunk = extraPids.map((id) => quotePostgrestInValue(id, 'awin-reconcile-extra-deals')).join(',');
        const dRes = await fetchFn(
          `${supaUrl}/rest/v1/deals?product_id=in.(${encodeURIComponent(extraChunk)})&select=product_id`,
          { headers: pgHeaders },
        );
        if (dRes.ok) {
          for (const dr of await dRes.json()) {
            if (dr?.product_id) existingPids.add(dr.product_id);
          }
        } else {
          existingLookupOk = false;
        }
      }
    }
  }

  // Separate rows with a verified non-null `product_id` from rows without a verified `product_id`.
  // Omitting `product_id` on unresolved rows keeps batch keys uniform (no PGRST102), inserts SQL NULL
  // on brand-new transactions, and atomically preserves any established DB `product_id` on updates.
  const withProductId = [];
  const preserveExistingProductId = [];
  for (const tx of transactions) {
    let finalPid = tx.product_id && (!pidLookupOk || existingPids.has(tx.product_id)) ? tx.product_id : null;
    if (!finalPid && tx.transaction_id && existingProductByTxId.has(String(tx.transaction_id))) {
      const prevPid = existingProductByTxId.get(String(tx.transaction_id));
      if (!pidLookupOk || existingPids.has(prevPid)) {
        finalPid = prevPid;
      }
    }
    if (!finalPid || !existingLookupOk) {
      if (finalPid) {
        withProductId.push({ ...tx, product_id: finalPid });
      } else {
        const withoutPid = { ...tx };
        delete withoutPid.product_id;
        preserveExistingProductId.push(withoutPid);
      }
    } else {
      withProductId.push({ ...tx, product_id: finalPid });
    }
  }

  const postHeaders = {
    ...pgHeaders,
    'Content-Type': 'application/json',
    Prefer: 'resolution=merge-duplicates,return=minimal',
  };
  const endpoint = `${supaUrl}/rest/v1/transactions?on_conflict=transaction_id`;

  let committed = 0;
  let isolatedErrors = 0;
  for (const group of [withProductId, preserveExistingProductId]) {
    for (let i = 0; i < group.length; i += 200) {
      const chunk = group.slice(i, i + 200);
      const upRes = await fetchFn(endpoint, {
        method: 'POST',
        headers: postHeaders,
        body: JSON.stringify(chunk),
      });
      if (upRes.ok) {
        committed += chunk.length;
        continue;
      }
      const errText = await upRes.text();
      console.warn(`[reconcile] batch upsert failed (HTTP ${upRes.status}: ${errText.slice(0, 160)}) — isolating per row`);
      for (const row of chunk) {
        let rowRes = await fetchFn(endpoint, {
          method: 'POST',
          headers: postHeaders,
          body: JSON.stringify([row]),
        });
        if (!rowRes.ok) {
          const rowBody = await rowRes.text();
          let parsedErr = null;
          try {
            parsedErr = JSON.parse(rowBody);
          } catch {
            /* plain text error body */
          }
          const pgCode = parsedErr && typeof parsedErr === 'object' ? String(parsedErr.code || '') : '';
          const errDetail =
            parsedErr && typeof parsedErr === 'object'
              ? `${parsedErr.message || ''} ${parsedErr.details || ''} ${parsedErr.hint || ''}`
              : rowBody;
          const isProductFkViolation =
            errDetail.includes('transactions_product_id_fkey') ||
            ((pgCode ? pgCode === '23503' : /\b23503\b/.test(rowBody)) &&
              (/product_id/i.test(errDetail) || /foreign\s+key/i.test(errDetail)));
          if (row.product_id && isProductFkViolation) {
            const withoutPid = { ...row };
            delete withoutPid.product_id;
            rowRes = await fetchFn(endpoint, {
              method: 'POST',
              headers: postHeaders,
              body: JSON.stringify([withoutPid]),
            });
          }
          if (!rowRes.ok) {
            isolatedErrors++;
            console.error(`[reconcile] isolated tx ${row.transaction_id} failed: HTTP ${rowRes.status}`);
            continue;
          }
        }
        committed++;
      }
    }
  }
  return { committed, isolatedErrors };
}

async function main() {
  loadEnvLocal();
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const allRegions = argv.includes('--all-regions');
  const daysArg = argv.find((a) => a.startsWith('--days='));
  const days = Math.min(365, Math.max(1, Number.parseInt((daysArg || '--days=180').split('=')[1], 10) || 180));

  const token = process.env.AWIN_API_TOKEN || '';
  const publisherId = (process.env.AWIN_PUBLISHER_ID || '2951525').trim();
  const supaUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!token) {
    console.error('[reconcile] AWIN_API_TOKEN is required.');
    process.exit(1);
  }
  if (!dryRun && (!supaUrl || !srk)) {
    console.error('[reconcile] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required unless --dry-run is set.');
    process.exit(1);
  }

  const end = new Date();
  const start = new Date(end.getTime() - days * 86400_000);
  const windows = splitDateWindows(start, end, 31);
  const deduped = new Map();

  for (const dateType of ['transaction', 'validation']) {
    for (const w of windows) {
      const url =
        `https://api.awin.com/publishers/${publisherId}/transactions/` +
        `?startDate=${encodeURIComponent(w.start)}&endDate=${encodeURIComponent(w.end)}` +
        `&timezone=UTC&dateType=${dateType}`;
      const rows = await awinFetch(url, token);
      if (!Array.isArray(rows)) {
        throw new Error(`Unexpected non-array AWIN transactions payload (${typeof rows}) for ${dateType} ${w.start}`);
      }
      for (const raw of rows) {
        const norm = normalizeAwinTransaction(raw);
        if (norm) deduped.set(norm.transaction_id, norm);
      }
    }
  }

  const transactions = [...deduped.values()];
  console.log(`[reconcile] fetched ${transactions.length} unique AWIN transactions over ${days}d`);

  const joined = await awinFetch(
    `https://api.awin.com/publishers/${publisherId}/programmes?relationship=joined`,
    token,
  );
  if (!Array.isArray(joined)) {
    throw new Error(`Unexpected non-array AWIN joined programmes payload (${typeof joined})`);
  }
  const joinedList = joined.filter(
    (p) => allRegions || TARGET_REGIONS.has(String(p?.primaryRegion?.countryCode || '').toUpperCase()),
  );
  console.log(`[reconcile] inspecting programme KPIs & commission bounds for ${joinedList.length} joined programmes (allRegions=${allRegions})`);

  const programmeMetrics = [];
  for (const prog of joinedList) {
    try {
      const details = await awinFetch(
        `https://api.awin.com/publishers/${publisherId}/programmedetails?advertiserId=${prog.id}`,
        token,
      );
      let bounds = extractCommissionBounds(details, null);
      if (bounds.minPct == null && bounds.maxPct == null) {
        const groups = await awinFetch(
          `https://api.awin.com/publishers/${publisherId}/commissiongroups?advertiserId=${prog.id}`,
          token,
        ).catch(() => null);
        bounds = extractCommissionBounds(details, groups);
      }
      const kpi = details?.kpi || {};
      const epcAssessment = resolveProgrammeEpcAssessment(details, prog);
      programmeMetrics.push({
        programme_id: prog.id,
        commission_min_pct: bounds.minPct,
        commission_max_pct: bounds.maxPct,
        validation_days: finiteOrNull(kpi.validationDays),
        approval_rate: finiteOrNull(kpi.approvalPercentage),
        epc_eur: epcAssessment.epcEur,
        invalidate_epc_eur: epcAssessment.invalidateStoredEpc,
      });
    } catch (e) {
      console.warn(`[reconcile] skipped programmedetails for ${prog.id}: ${e.message}`);
    }
  }

  const clicksByAdv = new Map();
  const clicksByPromo = new Map();
  const promoIdByClickToken = new Map();
  const startIso = start.toISOString();
  if (supaUrl && srk) {
    const pgHeaders = { apikey: srk, Authorization: `Bearer ${srk}` };
    for (let from = 0; ; from += 1000) {
      const clkRes = await fetch(
        `${supaUrl}/rest/v1/outbound_clicks?created_at=gte.${encodeURIComponent(startIso)}&select=click_id,advertiser_id,slug&order=id.asc`,
        { headers: { ...pgHeaders, Range: `${from}-${from + 999}` } },
      );
      if (!clkRes.ok) {
        const errBody = (await clkRes.text().catch(() => '')).slice(0, 160);
        throw new Error(`outbound_clicks read failed at offset ${from}: HTTP ${clkRes.status} ${errBody}`);
      }
      const batch = await clkRes.json();
      for (const r of batch) {
        const k = r.advertiser_id ? String(r.advertiser_id) : 'unknown';
        clicksByAdv.set(k, (clicksByAdv.get(k) || 0) + 1);
        if (typeof r.slug === 'string' && r.slug.startsWith('promo:')) {
          const promoId = r.slug.slice('promo:'.length).trim();
          if (promoId) {
            clicksByPromo.set(promoId, (clicksByPromo.get(promoId) || 0) + 1);
            if (r.click_id) promoIdByClickToken.set(String(r.click_id), promoId);
          }
        }
      }
      if (batch.length < 1000) break;
    }

    if (!dryRun && transactions.length > 0) {
      const upRes = await upsertTransactionsResilient(supaUrl, pgHeaders, transactions);
      console.log(`[reconcile] transactions upsert: committed=${upRes.committed} isolatedErrors=${upRes.isolatedErrors}`);
      if (upRes.isolatedErrors > 0) {
        process.exitCode = 1;
      }
    }

    if (!dryRun && programmeMetrics.length > 0) {
      let patched = 0;
      let patchErrors = 0;
      for (const m of programmeMetrics) {
        const patchPayload = {};
        if (m.commission_min_pct != null) patchPayload.commission_min_pct = m.commission_min_pct;
        if (m.commission_max_pct != null) patchPayload.commission_max_pct = m.commission_max_pct;
        if (m.validation_days != null) patchPayload.validation_days = m.validation_days;
        if (m.approval_rate != null) patchPayload.approval_rate = m.approval_rate;
        if (m.invalidate_epc_eur) patchPayload.epc_eur = null;
        else if (m.epc_eur != null) patchPayload.epc_eur = m.epc_eur;
        if (Object.keys(patchPayload).length === 0) continue;

        const patchRes = await fetch(`${supaUrl}/rest/v1/affiliate_programmes?programme_id=eq.${m.programme_id}`, {
          method: 'PATCH',
          headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify(patchPayload),
        });
        if (patchRes.ok) patched++;
        else patchErrors++;
      }
      console.log(`[reconcile] updated affiliate_programmes KPIs: patched=${patched} errors=${patchErrors}`);
      if (patchErrors > 0) {
        process.exitCode = 1;
      }
    }
  }

  console.log(`[reconcile] programmeMetrics=${programmeMetrics.length} (with EPC=${programmeMetrics.filter((m) => m.epc_eur != null).length}, with commission%=${programmeMetrics.filter((m) => m.commission_max_pct != null).length})`);

  const ledger = summarizeLedger(transactions, clicksByAdv, { windowStartIso: startIso });
  console.log('\n[reconcile] Advertiser P&L Summary:');
  for (const r of ledger.slice(0, 25)) {
    const nonEurNote = r.nonEurCount > 0 ? ` nonEur=${r.nonEurCount}` : '';
    console.log(
      `  adv=${r.advertiserId.padEnd(8)} clicks=${String(r.clicks).padStart(4)} approved=€${r.approvedEur.toFixed(2)} pending=€${r.pendingEur.toFixed(2)} declined=€${r.declinedEur.toFixed(2)} epc=€${r.epcEur.toFixed(3)}${nonEurNote}`,
    );
  }
  const promoIdByTxId = new Map();
  for (const tx of transactions) {
    const ref = parsePromoClickRef2(tx.clickref2);
    if (ref && promoIdByClickToken.has(ref.clickToken) && tx.transaction_id) {
      promoIdByTxId.set(String(tx.transaction_id), promoIdByClickToken.get(ref.clickToken));
    }
  }
  const promoLedger = summarizePromotionLedger(transactions, promoIdByTxId, clicksByPromo);
  if (promoLedger.length > 0) {
    console.log('\n[reconcile] Promotion Click & Conversion Summary:');
    for (const pr of promoLedger.slice(0, 25)) {
      console.log(
        `  promo=${pr.promotionId.padEnd(16)} clicks=${String(pr.clicks).padStart(4)} txs=${String(pr.transactions).padStart(3)} approved=€${pr.approvedEur.toFixed(2)} pending=€${pr.pendingEur.toFixed(2)}`,
      );
    }
  }
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[reconcile] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = {
  finiteOrNull,
  splitDateWindows,
  mapStatus,
  parseOpaqueClickRef2,
  parsePromoClickRef2,
  normalizeAwinTransaction,
  resolveOpaqueTransactionReferences,
  summarizeLedger,
  summarizePromotionLedger,
  resolveProgrammeEpcAssessment,
  resolveProgrammeEpcEur,
  extractCommissionBounds,
  upsertTransactionsResilient,
};
