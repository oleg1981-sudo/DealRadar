/**
 * POST /api/refresh — scheduled provider sync. Protected by CRON_SECRET.
 *
 * This is what keeps the 30-minute freshness guarantee: a cron (Vercel cron,
 * GitHub Action, or the docker-compose `cron` service) hits this route every
 * 15 minutes; it fans out across countries × categories, pulls from providers
 * via the registry, and upserts into Supabase. User-facing routes never call
 * upstream APIs directly.
 *
 * Body (optional): { "countries": ["DE","FR"], "categories": ["electronics"] }
 */
import { revalidateTag } from 'next/cache';
import { NextRequest, NextResponse } from 'next/server';
import { fetchDealsAcrossProviders, initProviders } from '@/lib/providers/registry';
import { upsertDeals, updateHistoricalLows } from '@/lib/db/deals.repo';
import { notifyPriceDrops, notifyPendingAlerts } from '@/lib/db/alerts.repo';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode } from '@/lib/providers/types';
import { ACTIVE_COUNTRIES } from '@/lib/geo/countries';
import { timingSafeEqualStr } from '@/lib/utils/crypto';
import { rateLimitRefresh } from '@/lib/cache/redis';
import { clientIp } from '@/lib/utils/request-ip';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  // Defense-in-depth beyond the CRON_SECRET check below: a leaked/brute-forced
  // secret still can't hammer this expensive full-provider-fan-out endpoint.
  const { success } = await rateLimitRefresh(clientIp(req));
  if (!success) {
    return NextResponse.json({ error: 'rate_limited', message: 'Too many refresh requests. Try again later.' }, { status: 429 });
  }

  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get('authorization');
  if (!secret || !auth || !timingSafeEqualStr(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: { countries?: CountryCode[]; categories?: CategorySlug[]; revalidateOnly?: boolean; tags?: string[] } = {};
  try { body = await req.json(); } catch { /* empty body = full sync */ }

  if (body.revalidateOnly) {
    const allowedTags = new Set(['promotions', 'deals']);
    const applied: string[] = [];
    for (const tag of Array.isArray(body.tags) ? body.tags : ['promotions', 'deals']) {
      if (allowedTags.has(tag)) {
        revalidateTag(tag);
        applied.push(tag);
      }
    }
    return NextResponse.json({ ok: true, revalidatedTags: applied });
  }

  const countries = body.countries ?? [...ACTIVE_COUNTRIES];
  const categories = body.categories ?? [...CATEGORY_SLUGS];
  const summary: Record<string, number> = {};
  let notified = 0;
  let skippedMock = 0;

  // Only REAL provider data may reach the system-of-record. Providers without
  // credentials fall back to mock; persisting that would pollute the deals table
  // (and fire alert emails on fake prices). AWIN is excluded here too — it's
  // feed-ingested out of band (scripts/ingest-awin.cjs), so it returns [] on the
  // query path. When a provider gets real credentials, its isMock flips false
  // and it starts persisting automatically.
  const health = await initProviders();
  // dummyjson reports isMock:false (it IS a real HTTP API) but its catalogue is
  // synthetic — it must never be persisted. It's excluded from production
  // registries anyway; this guards a dev machine with CRON_SECRET set locally.
  const isReal = (source: string) => source !== 'dummyjson' && health.get(source)?.isMock === false;

  // Fan out (country × category) through a bounded worker pool so a full sync
  // (16 countries × 10 categories = 160 tasks) runs in parallel without
  // unleashing 160 simultaneous upstream chains. JS is single-threaded, so the
  // shared cursor/accumulators mutate only at synchronous points — race-free.
  const tasks: { country: CountryCode; category: CategorySlug }[] = [];
  for (const country of countries) {
    summary[country] = 0;
    for (const category of categories) tasks.push({ country, category });
  }
  const concurrency = Math.max(1, Math.min(Number(process.env.REFRESH_CONCURRENCY) || 6, tasks.length || 1));

  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const { country, category } = tasks[cursor++];
      try {
        const deals = await fetchDealsAcrossProviders({ country, category, limit: 100 });
        const realDeals = deals.filter((d) => isReal(d.source));
        skippedMock += deals.length - realDeals.length;
        // Resolve BEFORE the compound-assign: `x += await …` captures x's value
        // pre-await, so concurrent workers would clobber each other's counts.
        const upserted = await upsertDeals(realDeals);
        const emailed = await notifyPriceDrops(realDeals);
        summary[country] += upserted;
        notified += emailed;
      } catch (e) {
        console.error(`[api/refresh] ${country}/${category} failed:`, e);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  await updateHistoricalLows();

  // Reconcile ALL pending price alerts against current DB prices. Prices are
  // mostly updated out-of-band (AWIN feed ingest + live-shop verifier, both in
  // GitHub Actions), so this daily pass — not the per-provider loop above — is
  // what actually delivers alert emails.
  try {
    notified += await notifyPendingAlerts();
  } catch (e) {
    console.error('[api/refresh] alert reconciliation failed:', e);
  }

  return NextResponse.json({ ok: true, upserted: summary, skippedMock, alertsSent: notified, at: new Date().toISOString() });
}
