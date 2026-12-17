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

function inferDiscount(text) {
  const s = String(text || '');
  const pct = s.match(/(\d{1,2}(?:[.,]\d)?)\s*%/);
  if (pct) return { type: 'percentage', value: Number(pct[1].replace(',', '.')) };
  const eur = s.match(/(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:€|EUR)/i);
  if (eur) return { type: 'fixed', value: Number(eur[1].replace(',', '.')) };
  if (/versandkostenfrei|free shipping/i.test(s)) return { type: 'free_shipping', value: 0 };
  return { type: null, value: null };
}

function normalizePromotion(raw, nowIso = new Date().toISOString()) {
  const promotionId = String(raw.promotionId ?? raw.id ?? '').trim();
  const advertiserId = String(raw.advertiser?.id ?? raw.advertiserId ?? '').trim();
  if (!promotionId || !advertiserId) return null;

  const rawCode = raw.voucher?.code ?? raw.voucherCode ?? null;
  const code = rawCode ? String(rawCode).trim() : null;
  const title = String(raw.title || '').trim();
  if (!title) return null;

  const inferred = inferDiscount(`${title} ${raw.description || ''}`);
  const endsAt = raw.endDate || raw.endsAt || null;
  const isExpired = endsAt ? Date.parse(endsAt) < Date.parse(nowIso) : false;
  const advName = raw.advertiser?.name ?? raw.advertiserName ?? null;

  return {
    promotion_id: promotionId,
    advertiser_id: advertiserId,
    advertiser_name: advName ? String(advName).trim() : null,
    code,
    title,
    description: raw.description ? String(raw.description).slice(0, 2000) : null,
    discount_type: raw.discountType || inferred.type,
    discount_value: raw.discountValue ?? inferred.value,
    min_spend: raw.minSpend != null ? Number(raw.minSpend) : null,
    currency: 'EUR',
    attributable: Boolean(raw.voucher?.exclusive || raw.voucher?.attributable || raw.exclusive),
    deeplink: raw.urlTracking || raw.url || null,
    terms: raw.terms ? String(raw.terms).slice(0, 2000) : null,
    starts_at: raw.startDate || raw.startsAt || null,
    ends_at: endsAt,
    status: isExpired ? 'expired' : 'active',
    source: 'awin_api',
    updated_at: nowIso,
  };
}

function mergeWithRevocations(incoming, existingRevokedRows = [], explicitRevocations = new Map(), nowIso = new Date().toISOString()) {
  const revokedIds = new Set();
  const revokedKeys = new Map(explicitRevocations);

  for (const r of existingRevokedRows) {
    if (r.status !== 'revoked') continue;
    if (r.promotion_id) revokedIds.add(String(r.promotion_id));
    if (r.advertiser_id && r.code) {
      revokedKeys.set(`${String(r.advertiser_id)}:${String(r.code).toUpperCase()}`, true);
    }
  }

  const out = [];
  const seenKeys = new Set();
  for (const p of incoming) {
    const key = p.code ? `${p.advertiser_id}:${p.code.toUpperCase()}` : null;
    if (key) seenKeys.add(key);
    const isRevoked = revokedIds.has(p.promotion_id) || (key ? revokedKeys.has(key) : false);
    out.push({
      ...p,
      status: isRevoked ? 'revoked' : p.status,
      updated_at: nowIso,
    });
  }

  // Emit explicit tombstone rows for revoked codes not present in the live feed.
  for (const key of revokedKeys.keys()) {
    if (seenKeys.has(key)) continue;
    const [adv, code] = key.split(':');
    const existing = existingRevokedRows.find(
      (r) => String(r.advertiser_id) === adv && String(r.code || '').toUpperCase() === code,
    );
    if (existing) continue;
    out.push({
      promotion_id: `revoked:${adv}:${code}`,
      advertiser_id: adv,
      advertiser_name: null,
      code,
      title: `Code ${code} cancelled`,
      description: 'Promotion withdrawn by advertiser.',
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

  return out;
}

async function fetchAwinPromotions(publisherId, token) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const res = await fetch(`https://api.awin.com/publisher/${publisherId}/promotions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filters: {
          membership: 'joined',
          regionCodes: ['DE'],
          status: 'active',
          type: 'all',
        },
        pagination: { page, pageSize: 200 },
      }),
    });
    if (!res.ok) throw new Error(`AWIN promotions HTTP ${res.status} ${await res.text()}`);
    const payload = await res.json();
    const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
    for (const item of list) all.push(item);
    if (list.length < 200) break;
  }
  return all;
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
    console.warn('[promotions] AWIN_API_TOKEN not set — exiting cleanly with no API sync.');
    return;
  }

  const nowIso = new Date().toISOString();
  const raw = await fetchAwinPromotions(publisherId, token);
  const normalized = raw.map((r) => normalizePromotion(r, nowIso)).filter(Boolean);

  let existingRevoked = [];
  const pgHeaders = { apikey: srk, Authorization: `Bearer ${srk}` };
  if (supaUrl && srk) {
    const revRes = await fetch(`${supaUrl}/rest/v1/merchant_promotions?status=eq.revoked&select=promotion_id,advertiser_id,code,status`, {
      headers: pgHeaders,
    });
    if (revRes.ok) existingRevoked = await revRes.json();
  }

  const merged = mergeWithRevocations(normalized, existingRevoked, explicitRevocations, nowIso);
  console.log(`[promotions] fetched=${normalized.length} merged=${merged.length} revoked=${merged.filter((r) => r.status === 'revoked').length} dryRun=${dryRun}`);

  if (dryRun || !supaUrl || !srk) return;

  for (let i = 0; i < merged.length; i += 200) {
    const chunk = merged.slice(i, i + 200);
    const res = await fetch(`${supaUrl}/rest/v1/merchant_promotions?on_conflict=promotion_id`, {
      method: 'POST',
      headers: { ...pgHeaders, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) throw new Error(`promotions upsert failed: HTTP ${res.status} ${await res.text()}`);
  }
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[promotions] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = { normalizePromotion, parseRevokeArgs, mergeWithRevocations };
