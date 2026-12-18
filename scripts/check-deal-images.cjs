#!/usr/bin/env node
// Probes product images that listings would show and records which ones are
// dead, so cards never display the image proxy's "No image available" bitmap.
//
// Queue: visible deals whose image URL was never checked (or changed since the
// last check), then the oldest checks past RECHECK_DAYS. Verdicts are stored
// against the exact URL probed (public.record_deal_image_checks), and the
// deals.has_usable_image column turns them into what the site renders.
//
// Run: node scripts/check-deal-images.cjs [--apply] [--limit=2500] [--concurrency=12]
// Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
'use strict';

const fs = require('fs');
const path = require('path');
const { safeFetch } = require('./lib/safe-fetch.cjs');
const { imageProbeTarget, probeImage } = require('./lib/image-health.cjs');

const APPLY = process.argv.includes('--apply');
const argNum = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  const n = hit ? Number.parseInt(hit.split('=')[1], 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
const LIMIT = argNum('limit', 2500);
const CONCURRENCY = argNum('concurrency', 12);
const RECHECK_DAYS = 14;
const FETCH_TIMEOUT_MS = 12000;
const REST_PAGE = 900;
const RPC_CHUNK = 300;
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
};

loadEnvLocal();
const BASE = normalizeBaseUrl(process.env.SUPABASE_URL);
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!BASE || !KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  process.exit(1);
}
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function readQueue() {
  const cutoff = new Date(Date.now() - RECHECK_DAYS * 86400000).toISOString();
  const params = new URLSearchParams({
    select: 'product_id,shop_name,image_url',
    hidden: 'eq.false',
    image_url: 'not.is.null',
    or: `(image_check_due.eq.true,image_checked_at.lt."${cutoff}")`,
    order: 'image_check_due.desc,variant_primary.desc,discount_percent.desc,image_checked_at.asc.nullsfirst,product_id.asc',
  });
  const out = [];
  for (let from = 0; from < LIMIT; from += REST_PAGE) {
    const to = Math.min(from + REST_PAGE, LIMIT) - 1;
    const r = await fetch(`${BASE}/rest/v1/deals?${params}`, { headers: { ...H, Range: `${from}-${to}` } });
    if (!r.ok) throw new Error(`queue read failed: HTTP ${r.status} ${await r.text()}`);
    const batch = await r.json();
    out.push(...batch);
    if (batch.length < to - from + 1) break;
  }
  return out;
}

function probe(target) {
  return probeImage(target, safeFetch, { headers: HEADERS, timeoutMs: FETCH_TIMEOUT_MS });
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function record(rows) {
  let written = 0;
  for (let i = 0; i < rows.length; i += RPC_CHUNK) {
    const r = await fetch(`${BASE}/rest/v1/rpc/record_deal_image_checks`, {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_rows: rows.slice(i, i + RPC_CHUNK) }),
    });
    if (!r.ok) throw new Error(`record failed: HTTP ${r.status} ${await r.text()}`);
    written += Number(await r.json()) || 0;
  }
  return written;
}

(async () => {
  const queue = await readQueue();
  // Size variants usually share one image file: probe each target once.
  const targets = [...new Set(queue.map((d) => imageProbeTarget(d.image_url)).filter(Boolean))];
  const verdicts = new Map();
  const results = await mapLimit(targets, CONCURRENCY, probe);
  targets.forEach((t, i) => verdicts.set(t, results[i]));

  const rows = [];
  const deadByShop = new Map();
  const totals = { ok: 0, dead: 0, inconclusive: 0 };
  for (const d of queue) {
    const target = imageProbeTarget(d.image_url);
    const ok = target ? verdicts.get(target) ?? null : null;
    if (ok === true) totals.ok++;
    else if (ok === false) {
      totals.dead++;
      deadByShop.set(d.shop_name, (deadByShop.get(d.shop_name) ?? 0) + 1);
    } else totals.inconclusive++;
    rows.push({ product_id: d.product_id, image_url: d.image_url, ok });
  }

  console.log(`[images] queued=${queue.length} probed=${targets.length} ok=${totals.ok} dead=${totals.dead} inconclusive=${totals.inconclusive}`);
  for (const [shop, n] of [...deadByShop.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`::warning::${shop}: ${n} product image(s) are gone at the source and are hidden from listings until the feed ships a working URL.`);
  }

  if (!APPLY) {
    console.log('[images] dry run: no changes written (pass --apply).');
    return;
  }
  const written = await record(rows);
  console.log(`[images] recorded ${written} verdict(s).`);
})().catch((e) => {
  console.error(`[images] ${e.message}`);
  process.exit(1);
});

function normalizeBaseUrl(u) {
  u = (u || '').trim();
  if (!u) return u;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}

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
