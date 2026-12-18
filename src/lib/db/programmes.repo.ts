/**
 * Affiliate programme KPI repository — reads commercial KPIs
 * (`commission_min_pct`, `commission_max_pct`, `approval_rate`, `epc_eur`) for
 * joined programmes from `affiliate_programmes`.
 *
 * Intentionally avoids `server-only` and `next/cache` so routes and Vitest
 * suites can import it directly without Next.js runtime/mock boilerplate. Uses a
 * lightweight process-local 1-hour TTL cache and degrades gracefully to an
 * empty Map when Supabase is unconfigured or unreachable.
 */
import { createClient } from '@supabase/supabase-js';

export interface ProgrammeKpis {
  programmeId: string;
  commissionMinPct: number | null;
  commissionMaxPct: number | null;
  approvalRate: number | null;
  epcEur: number | null;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const REST_PAGE = 900;

export interface ProgrammeKpisReadResult {
  kpis: Map<string, ProgrammeKpis>;
  ok: boolean;
}

let cachedKpis: Map<string, ProgrammeKpis> | null = null;
let cachedAtMs = 0;
let inflight: Promise<ProgrammeKpisReadResult> | null = null;

function readSupabaseEnv(): { url: string; key: string } | null {
  const rawUrl = (process.env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').trim();
  if (!rawUrl || !key) return null;
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  return { url, key };
}

function toNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fromProgrammeRow(r: Record<string, unknown>): ProgrammeKpis | null {
  if (r.programme_id === null || r.programme_id === undefined) return null;
  const programmeId = String(r.programme_id).trim();
  if (!programmeId) return null;
  return {
    programmeId,
    commissionMinPct: toNullableNumber(r.commission_min_pct),
    commissionMaxPct: toNullableNumber(r.commission_max_pct),
    approvalRate: toNullableNumber(r.approval_rate),
    epcEur: toNullableNumber(r.epc_eur),
  };
}

export function resetProgrammeKpisCache(): void {
  cachedKpis = null;
  cachedAtMs = 0;
  inflight = null;
}

async function fetchJoinedProgrammeKpis(url: string, key: string): Promise<ProgrammeKpisReadResult> {
  const map = new Map<string, ProgrammeKpis>();
  try {
    const client = createClient(url, key, { auth: { persistSession: false } });
    for (let offset = 0; ; offset += REST_PAGE) {
      const { data, error } = await client
        .from('affiliate_programmes')
        .select('programme_id, commission_min_pct, commission_max_pct, approval_rate, epc_eur')
        .eq('relationship', 'joined')
        .order('programme_id', { ascending: true })
        .range(offset, offset + REST_PAGE - 1);

      if (error) {
        console.warn('[programmes.repo] KPI query warning:', error.message);
        return { kpis: cachedKpis ?? new Map(), ok: false };
      }

      const rows = (data ?? []) as Record<string, unknown>[];
      for (const row of rows) {
        const parsed = fromProgrammeRow(row);
        if (parsed) map.set(parsed.programmeId, parsed);
      }

      if (rows.length < REST_PAGE) break;
    }

    cachedKpis = map;
    cachedAtMs = Date.now();
    return { kpis: map, ok: true };
  } catch (err) {
    console.warn(
      '[programmes.repo] KPI query failed:',
      err instanceof Error ? err.message : String(err),
    );
    return { kpis: cachedKpis ?? new Map(), ok: false };
  }
}

export async function getJoinedProgrammeKpisResult(): Promise<ProgrammeKpisReadResult> {
  const env = readSupabaseEnv();
  if (!env) return { kpis: new Map(), ok: process.env.NODE_ENV !== 'production' };

  if (cachedKpis && Date.now() - cachedAtMs < CACHE_TTL_MS) {
    return { kpis: cachedKpis, ok: true };
  }

  if (!inflight) {
    inflight = fetchJoinedProgrammeKpis(env.url, env.key).finally(() => {
      inflight = null;
    });
  }

  return inflight;
}

export async function getJoinedProgrammeKpis(): Promise<Map<string, ProgrammeKpis>> {
  return (await getJoinedProgrammeKpisResult()).kpis;
}
