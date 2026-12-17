// Daily price snapshot — records the REAL price history the cardiogram shows.
//
// Writes one `price_history` row per deal per UTC day. Runs twice a day
// from the workflows, and both runs are idempotent upserts on (product_id, day):
//   - after the 03:00 UTC feed ingest  → snapshots feed prices (covers new deals)
//   - after the 05:00 UTC live verify  → same-day upsert, so the live-verified
//     price overwrites the feed price and wins the day
// Covers ALL rows, hidden included [FR-1.5, docs/specs/pdp-full-content]:
// hidden rows' snapshots are the price baseline the price-drop promotion
// route (Q-2) depends on. Growth math recorded in the spec todo: ~33k rows/day
// ≈ 1M/month; retention deliberately unlimited (history IS the product value),
// budget threshold to be revisited when check-budgets trips.
// History rows are never deleted — a deal that disappears
// keeps its recorded past, and the UI simply shows the days that exist.
//
// Dependency-free (Node built-ins + Supabase REST), like its siblings.
//
//   node scripts/snapshot-prices.cjs            # dry-run: report what would be written
//   node scripts/snapshot-prices.cjs --apply    # write today's snapshots
//
// Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
'use strict';

const fs = require('fs');
const path = require('path');
const { HIGH_EV_LEGACY_ALLOWLIST } = require('./lib/promo-match.cjs');

const IS_MAIN = require.main === module;
const APPLY = process.argv.includes('--apply');
const BATCH = 500;
const STALE_HIDDEN_DAYS = 7;

// Tolerate a SUPABASE_URL secret that's missing the scheme or has a trailing slash.
function normalizeBaseUrl(u) {
  u = (u || '').trim();
  if (!u) return u;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}

let BASE = '';
let KEY = '';
let SUPA = {};
if (IS_MAIN) {
  loadEnvLocal();
  BASE = normalizeBaseUrl(process.env.SUPABASE_URL);
  KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!BASE || !KEY) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.'); process.exit(1); }
  SUPA = { apikey: KEY, Authorization: `Bearer ${KEY}` };
}

function isFreshHiddenSnapshotCandidate(deal, allowlist = HIGH_EV_LEGACY_ALLOWLIST) {
  const pid = String(deal?.product_id || '');
  const mid = String(deal?.merchant_id || '');
  const sale = Number(deal?.sale_price);
  return pid.includes(':adv') || (Number.isFinite(sale) && sale >= 80) || allowlist.has(mid);
}

async function fetchPaged(baseUrl, headers, pathAndQuery, fetchFn = fetch) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetchFn(`${baseUrl}/rest/v1/${pathAndQuery}`, {
      headers: { ...headers, Range: `${from}-${from + 999}` },
    });
    if (!r.ok) throw new Error(`read deals failed: HTTP ${r.status} ${await r.text()}`);
    const batch = await r.json();
    out.push(...batch);
    if (batch.length < 1000) break;
  }
  return out;
}

async function fetchSnapshotDeals({ baseUrl = BASE, key = KEY, fetchFn = fetch, now = new Date() } = {}) {
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  const cols = 'product_id,sale_price,original_price,currency,merchant_id';
  const cutoff7d = new Date(now.getTime() - STALE_HIDDEN_DAYS * 24 * 3600 * 1000).toISOString();

  // Two flat PostgREST queries (leveraging deals_last_updated_idx) instead of
  // complex OR filters or sweeping >50k stale hidden orphan rows.
  const visible = await fetchPaged(
    baseUrl,
    headers,
    `deals?hidden=eq.false&select=${cols}&order=product_id.asc`,
    fetchFn,
  );
  const freshHidden = await fetchPaged(
    baseUrl,
    headers,
    `deals?hidden=eq.true&last_updated=gte.${encodeURIComponent(cutoff7d)}&select=${cols}&order=product_id.asc`,
    fetchFn,
  );
  const keptHidden = freshHidden.filter((d) => isFreshHiddenSnapshotCandidate(d));

  const byId = new Map();
  for (const d of visible) byId.set(d.product_id, d);
  for (const d of keptHidden) {
    if (!byId.has(d.product_id)) byId.set(d.product_id, d);
  }
  return {
    deals: [...byId.values()],
    visibleCount: visible.length,
    freshHiddenScanned: freshHidden.length,
    freshHiddenKept: keptHidden.length,
  };
}

function buildSnapshotRows(deals, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const recordedAt = now.toISOString();
  return deals.map((d) => ({
    product_id: d.product_id,
    day,
    sale_price: d.sale_price,
    original_price: d.original_price,
    currency: d.currency,
    recorded_at: recordedAt,
  }));
}

async function upsertBatch(rows, { baseUrl = BASE, key = KEY, fetchFn = fetch } = {}) {
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' };
  const r = await fetchFn(`${baseUrl}/rest/v1/price_history?on_conflict=product_id,day`, {
    method: 'POST',
    headers,
    body: JSON.stringify(rows),
  });
  if (!r.ok) throw new Error(`snapshot upsert failed: HTTP ${r.status} ${await r.text()}`);
}

async function main() {
  const t0 = Date.now();
  const now = new Date();
  const day = now.toISOString().slice(0, 10); // UTC day — both daily runs land on the same date
  const { deals, visibleCount, freshHiddenScanned, freshHiddenKept } = await fetchSnapshotDeals({ now });
  console.log(`[snapshot] visible=${visibleCount} fresh_hidden_scanned=${freshHiddenScanned} fresh_hidden_kept=${freshHiddenKept} covered=${deals.length} total=${deals.length} deals → price_history day=${day} (apply=${APPLY})`);

  const rows = buildSnapshotRows(deals, now);

  if (!APPLY) {
    rows.slice(0, 5).forEach((r) => console.log(`  ${r.product_id}: ${r.sale_price} ${r.currency} (was ${r.original_price})`));
    console.log('[snapshot] dry-run — no writes. Re-run with --apply to commit.');
    return;
  }
  let written = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    await upsertBatch(rows.slice(i, i + BATCH));
    written += Math.min(BATCH, rows.length - i);
  }
  console.log(`[snapshot] wrote ${written} rows in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (IS_MAIN) {
  main().catch((e) => { console.error('\n[snapshot] FAILED:', e.message); process.exit(1); });
}

module.exports = {
  fetchSnapshotDeals,
  isFreshHiddenSnapshotCandidate,
  buildSnapshotRows,
  upsertBatch,
  HIGH_EV_LEGACY_ALLOWLIST,
};

// ── tiny .env.local loader ─────────────────────────────────────────────────────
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
