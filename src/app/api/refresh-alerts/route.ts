/**
 * POST /api/refresh-alerts — dispatch price-drop emails for deals written by the
 * out-of-band ingestion pipeline (e.g. scripts/ingest-awin.cjs). The main
 * /api/refresh path only sees per-query providers; AWIN deals arrive via the
 * ingest script, so without this pass feed-ingested price drops never notify
 * (audit GAP-2 / FR-ING-8). Protected by CRON_SECRET.
 *
 * Body (optional): { "sinceMinutes": number }  — default 1440 (24h).
 */
import { NextRequest, NextResponse } from 'next/server';
import { countRecentlyUpdatedDeals, updateHistoricalLows } from '@/lib/db/deals.repo';
import { notifyPendingAlertsWithStats } from '@/lib/db/alerts.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { timingSafeEqualStr } from '@/lib/utils/crypto';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get('authorization');
  if (!secret || !auth || !timingSafeEqualStr(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const isProd = process.env.NODE_ENV === 'production';
  if (isProd && !supabaseConfigured()) {
    return NextResponse.json(
      { ok: false, error: 'database_unconfigured' },
      { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }

  let sinceMinutes = 1440;
  try {
    const body = await req.json();
    if (typeof body?.sinceMinutes === 'number' && Number.isFinite(body.sinceMinutes) && body.sinceMinutes > 0) {
      sinceMinutes = Math.min(43_200, Math.max(1, Math.floor(body.sinceMinutes)));
    }
  } catch {
    /* empty body = default window */
  }

  const sinceIso = new Date(Date.now() - sinceMinutes * 60_000).toISOString();
  try {
    const [historicalLowsOk, scanned] = await Promise.all([
      updateHistoricalLows(),
      countRecentlyUpdatedDeals(sinceIso),
    ]);

    const emailConfigured = Boolean(process.env.RESEND_API_KEY?.trim());
    if (isProd && !emailConfigured) {
      return NextResponse.json(
        {
          ok: false,
          error: 'email_unconfigured',
          historicalLowsOk,
          scanned,
          alertsSent: 0,
          alertsFailed: 0,
          at: new Date().toISOString(),
        },
        { status: 503, headers: { 'Cache-Control': 'private, no-store' } },
      );
    }

    const { sent: alertsSent, failed: alertsFailed } = await notifyPendingAlertsWithStats();
    const ok = historicalLowsOk && alertsFailed === 0;
    const status = !historicalLowsOk ? 500 : alertsFailed > 0 ? 502 : 200;

    return NextResponse.json(
      {
        ok,
        historicalLowsOk,
        scanned,
        alertsSent,
        alertsFailed,
        at: new Date().toISOString(),
      },
      { status, headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (e) {
    console.error('[api/refresh-alerts]', e);
    return NextResponse.json(
      { ok: false, error: 'internal' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}
