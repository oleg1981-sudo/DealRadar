// Bounded storage pruning for stale hidden orphan deals and orphaned
// price_history rows (R3.5).
//
// Invokes SQL RPCs `public.purge_stale_orphan_deals` and
// `public.purge_orphan_price_history` in bounded batches (<= 5,000 rows/call)
// until 0 rows remain or the wall-clock guard (--max-seconds, default 45s) is
// reached so runs stay safely under Supabase's 60s statement timeout and
// GitHub Actions job limits.
//
//   node scripts/prune-stale-deals.cjs             # dry-run (default, no writes)
//   node scripts/prune-stale-deals.cjs --apply     # execute bounded purge loops
//   node scripts/prune-stale-deals.cjs --apply --stale-days=7 --retain-days=90 --batch-limit=5000 --max-seconds=45
//
// Required env (when executed as CLI): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
'use strict';

const fs = require('fs');
const path = require('path');

const IS_MAIN = require.main === module;
const DEFAULT_STALE_DAYS = 7;
const DEFAULT_RETAIN_DAYS = 90;
const DEFAULT_BATCH_LIMIT = 5000;
const MAX_BATCH_LIMIT = 10000;
const DEFAULT_MAX_SECONDS = 45;

function normalizeBaseUrl(u) {
  let s = String(u || '').trim();
  if (!s) return s;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s.replace(/\/+$/, '');
}

function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function readFlagValue(argv, name) {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? '');
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === name && i + 1 < argv.length) return String(argv[i + 1] ?? '');
  }
  return undefined;
}

function parseArgs(argv = []) {
  const apply = argv.includes('--apply') && !argv.includes('--dry-run');
  return {
    apply,
    staleDays: clampInt(readFlagValue(argv, '--stale-days'), DEFAULT_STALE_DAYS, 1, 3650),
    retainDays: clampInt(readFlagValue(argv, '--retain-days'), DEFAULT_RETAIN_DAYS, 1, 3650),
    batchLimit: clampInt(readFlagValue(argv, '--batch-limit'), DEFAULT_BATCH_LIMIT, 1, MAX_BATCH_LIMIT),
    maxSeconds: clampInt(readFlagValue(argv, '--max-seconds'), DEFAULT_MAX_SECONDS, 1, 300),
  };
}

/**
 * Execute a bounded RPC purge loop until a batch deletes 0 rows or the shared
 * wall-clock budget (maxSeconds from startedAtMs) is exhausted.
 */
async function runBatchLoop({
  label,
  batchLimit = DEFAULT_BATCH_LIMIT,
  maxSeconds = DEFAULT_MAX_SECONDS,
  startedAtMs = Date.now(),
  nowFn = Date.now,
  invokeBatch,
}) {
  const clampedLimit = clampInt(batchLimit, DEFAULT_BATCH_LIMIT, 1, MAX_BATCH_LIMIT);
  const budgetMs = clampInt(maxSeconds, DEFAULT_MAX_SECONDS, 1, 300) * 1000;
  let deleted = 0;
  let batches = 0;
  let stoppedByGuard = false;

  while (true) {
    if (nowFn() - startedAtMs >= budgetMs) {
      stoppedByGuard = true;
      break;
    }
    const rawCount = await invokeBatch(clampedLimit);
    const count = Number(rawCount ?? 0);
    if (!Number.isFinite(count) || count < 0) {
      throw new Error(`[prune] ${label} returned invalid row count: ${rawCount}`);
    }
    batches++;
    deleted += count;
    if (count === 0) {
      break;
    }
  }

  return { label, deleted, batches, stoppedByGuard };
}

async function pruneStaleDeals({
  apply = false,
  staleDays = DEFAULT_STALE_DAYS,
  retainDays = DEFAULT_RETAIN_DAYS,
  batchLimit = DEFAULT_BATCH_LIMIT,
  maxSeconds = DEFAULT_MAX_SECONDS,
  callRpc,
  countStaleDeals,
  nowFn = Date.now,
} = {}) {
  const opts = {
    apply: Boolean(apply),
    staleDays: clampInt(staleDays, DEFAULT_STALE_DAYS, 1, 3650),
    retainDays: clampInt(retainDays, DEFAULT_RETAIN_DAYS, 1, 3650),
    batchLimit: clampInt(batchLimit, DEFAULT_BATCH_LIMIT, 1, MAX_BATCH_LIMIT),
    maxSeconds: clampInt(maxSeconds, DEFAULT_MAX_SECONDS, 1, 300),
  };

  if (!opts.apply) {
    const estimatedStaleDeals = typeof countStaleDeals === 'function'
      ? await countStaleDeals(opts.staleDays)
      : null;
    return {
      apply: false,
      dryRun: true,
      ...opts,
      estimatedStaleDeals,
      deals: { label: 'purge_stale_orphan_deals', deleted: 0, batches: 0, stoppedByGuard: false },
      priceHistory: { label: 'purge_orphan_price_history', deleted: 0, batches: 0, stoppedByGuard: false },
    };
  }

  if (typeof callRpc !== 'function') {
    throw new Error('[prune] callRpc function is required in --apply mode');
  }

  const startedAtMs = nowFn();
  const deals = await runBatchLoop({
    label: 'purge_stale_orphan_deals',
    batchLimit: opts.batchLimit,
    maxSeconds: opts.maxSeconds,
    startedAtMs,
    nowFn,
    invokeBatch: (limit) => callRpc('purge_stale_orphan_deals', {
      p_stale_days: opts.staleDays,
      p_batch_limit: limit,
    }),
  });

  const priceHistory = await runBatchLoop({
    label: 'purge_orphan_price_history',
    batchLimit: opts.batchLimit,
    maxSeconds: opts.maxSeconds,
    startedAtMs,
    nowFn,
    invokeBatch: (limit) => callRpc('purge_orphan_price_history', {
      p_retain_days: opts.retainDays,
      p_batch_limit: limit,
    }),
  });

  return {
    apply: true,
    dryRun: false,
    ...opts,
    elapsedMs: Math.max(0, nowFn() - startedAtMs),
    deals,
    priceHistory,
  };
}

function createSupabaseHelpers(baseUrl, serviceRoleKey) {
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
  };

  async function callRpc(fnName, params) {
    const res = await fetch(`${baseUrl}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      throw new Error(`RPC ${fnName} failed: HTTP ${res.status} ${await res.text()}`);
    }
    return res.json();
  }

  async function countStaleDeals(staleDays) {
    const cutoff = new Date(Date.now() - staleDays * 86400e3).toISOString();
    const res = await fetch(
      `${baseUrl}/rest/v1/deals?hidden=eq.true&first_published_at=is.null&last_updated=lt.${encodeURIComponent(cutoff)}&select=product_id`,
      {
        method: 'HEAD',
        headers: { ...headers, Prefer: 'count=exact' },
      },
    );
    if (!res.ok) {
      throw new Error(`Dry-run stale deals count failed: HTTP ${res.status}`);
    }
    const range = res.headers.get('content-range') || '';
    const total = Number.parseInt(range.split('/')[1] || '', 10);
    return Number.isFinite(total) ? total : null;
  }

  return { callRpc, countStaleDeals };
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

if (IS_MAIN) {
  loadEnvLocal();
  const baseUrl = normalizeBaseUrl(process.env.SUPABASE_URL);
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!baseUrl || !serviceRoleKey) {
    console.error('[prune] SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
    process.exit(1);
  }

  const cliOpts = parseArgs(process.argv.slice(2));
  const { callRpc, countStaleDeals } = createSupabaseHelpers(baseUrl, serviceRoleKey);

  pruneStaleDeals({
    ...cliOpts,
    callRpc,
    countStaleDeals,
  })
    .then((result) => {
      if (result.dryRun) {
        console.log(
          `[prune] dry-run (staleDays=${result.staleDays}, retainDays=${result.retainDays}, batchLimit=${result.batchLimit}, maxSeconds=${result.maxSeconds}) — estimated stale hidden deals=${result.estimatedStaleDeals ?? 'unknown'}. Re-run with --apply to execute.`,
        );
        return;
      }
      console.log(
        `[prune] deals deleted=${result.deals.deleted} batches=${result.deals.batches} guard=${result.deals.stoppedByGuard}; ` +
        `price_history deleted=${result.priceHistory.deleted} batches=${result.priceHistory.batches} guard=${result.priceHistory.stoppedByGuard} ` +
        `in ${(result.elapsedMs / 1000).toFixed(1)}s`,
      );
    })
    .catch((err) => {
      console.error('\n[prune] FAILED:', err.message);
      process.exit(1);
    });
}

module.exports = {
  DEFAULT_STALE_DAYS,
  DEFAULT_RETAIN_DAYS,
  DEFAULT_BATCH_LIMIT,
  MAX_BATCH_LIMIT,
  DEFAULT_MAX_SECONDS,
  normalizeBaseUrl,
  clampInt,
  parseArgs,
  runBatchLoop,
  pruneStaleDeals,
};
