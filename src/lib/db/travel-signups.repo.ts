/**
 * TravelDeal launch-notification repository — the only module that talks to the
 * `travel_signups` table. A row means "email me when this section goes live",
 * which is a one-shot announcement, not the per-product subscription that
 * `price_alerts` handles.
 *
 * Dev behaviour matches alerts.repo: with Supabase unconfigured the signup is
 * accepted and logged but not persisted, so the form works on an empty .env.
 */
import 'server-only';
import { supabase, supabaseConfigured } from './supabase';
import { sendEmail } from '../email/send';
import { buildTravelLaunchEmail } from '../email/travel-launch';
import { generateUnsubscribeToken, verifyUnsubscribeToken } from '../utils/crypto';
import { siteUrl } from '../utils/site-url';

const TABLE = 'travel_signups';

export interface TravelSignup {
  email: string;
  locale: string;
  /** Which TravelDeal category they signed up from — tells us what to build first. */
  sourceSlug: string | null;
}

export type SignupResult = 'created' | 'already_subscribed' | 'not_configured';

export async function createTravelSignup(s: TravelSignup): Promise<SignupResult> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('supabase_not_configured');
    }
    console.info(`[travel-signups] would store ${s.email} (locale=${s.locale}, from=${s.sourceSlug ?? '-'}) — Supabase not configured`);
    return 'not_configured';
  }

  const { error } = await supabase()
    .from(TABLE)
    .insert({ email: s.email, locale: s.locale, source_slug: s.sourceSlug });

  if (error) {
    // 23505 = unique_violation. Signing up twice is not an error to the person
    // doing it, and telling them "already subscribed" leaks nothing they did
    // not just type themselves.
    if (error.code === '23505') return 'already_subscribed';
    throw new Error(`[travel-signups] insert failed: ${error.message}`);
  }
  return 'created';
}

/**
 * GDPR retention sweep — deletes signups past the retention window and
 * already-notified rows past a shorter window. Mirrors purgeStaleAlerts():
 * the policy lives in the SQL function so both tables state it one way.
 * Called by the scheduled retention workflow via /api/purge-alerts.
 */
export async function purgeStaleTravelSignups(retentionDays = 365, notifiedDays = 30): Promise<number> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[travel-signups.repo] Supabase is required in production');
    }
    return 0;
  }
  const { data, error } = await supabase().rpc('purge_stale_travel_signups', {
    retention_days: retentionDays,
    notified_days: notifiedDays,
  });
  if (error) throw new Error(`[travel-signups.repo] purge failed: ${error.message}`);
  return Number(data ?? 0);
}

/**
 * Token scope for launch-list unsubscribes. generateUnsubscribeToken() signs
 * `email:scope`; price alerts pass a productId there, and this vertical has no
 * product, so it passes a constant instead. Distinct from any product id, so a
 * token minted for one list can never unsubscribe the other.
 */
export const TRAVEL_LAUNCH_SCOPE = 'travel-launch';

/** Cap on rows handled in a single dispatch, so one run cannot be unbounded. */
const DEFAULT_LIMIT = 500;
const REST_PAGE = 900;
const DELIVERY_CLAIM_TTL_MS = 15 * 60_000;
const FINALIZE_QUARANTINE_TTL_MS = 30 * 24 * 3600_000;

export type TravelUnsubscribeOutcome = 'ok' | 'invalid_token' | 'db_error';

export interface LaunchDispatch {
  dryRun: boolean;
  /** Pending (never-notified) rows this run considered. */
  recipients: number;
  sent: number;
  failed: number;
  skippedClaimed: number;
  byLocale: Record<string, number>;
  /** Dry runs only: one fully rendered email per distinct locale, to read. */
  samples: { locale: string; subject: string; html: string }[];
}

export function travelUnsubscribeUrl(email: string, locale: string): string {
  const token = generateUnsubscribeToken(email, TRAVEL_LAUNCH_SCOPE);
  const q = new URLSearchParams({ email, token, locale });
  return `${siteUrl()}/api/travel-notify/unsubscribe?${q.toString()}`;
}

/**
 * Send the launch announcement to everyone who asked for it, then flip their
 * row so it can never go twice — the consent collected was for ONE message.
 *
 * `notified` is flipped only after the send succeeds, so a transport failure
 * leaves the row pending for the next run rather than silently dropping a
 * person. The reverse (flip first) would lose them permanently.
 *
 * With `dryRun` nothing is sent and nothing is flipped: it reports who WOULD be
 * mailed and returns one rendered email per locale so the copy can be read
 * before any of it reaches a real inbox.
 */
export async function notifyTravelLaunch(
  opts: { dryRun?: boolean; limit?: number } = {},
): Promise<LaunchDispatch> {
  const dryRun = opts.dryRun ?? false;
  const limit = opts.limit && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const out: LaunchDispatch = {
    dryRun,
    recipients: 0,
    sent: 0,
    failed: 0,
    skippedClaimed: 0,
    byLocale: {},
    samples: [],
  };
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('supabase_not_configured');
    }
    return out;
  }

  const selectStaleIso = new Date(Date.now() - DELIVERY_CLAIM_TTL_MS).toISOString();
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < limit; offset += REST_PAGE) {
    const pageSize = Math.min(REST_PAGE, limit - offset);
    let q = supabase()
      .from(TABLE)
      .select('id, email, locale, source_slug')
      .eq('notified', false);
    // Filter out actively leased or post-send quarantined rows BEFORE `.range()` / `.limit()`
    // so leased/quarantined rows never starve subsequent eligible recipients.
    if (typeof (q as { or?: unknown }).or === 'function') {
      q = (q as { or: (f: string) => typeof q }).or(
        `delivery_claimed_at.is.null,delivery_claimed_at.lt.${selectStaleIso}`,
      );
    }
    q = q.order('created_at', { ascending: true }).order('id', { ascending: true });
    const hasRange = typeof (q as { range?: unknown }).range === 'function';
    const { data, error } = hasRange
      ? await q.range(offset, offset + pageSize - 1)
      : await q.limit(pageSize);
    if (error) throw new Error(`[travel-signups.repo] pending query failed: ${error.message}`);
    const page = data ?? [];
    rows.push(...page);
    if (!hasRange || page.length < pageSize) break;
  }

  out.recipients = rows.length;
  const sampled = new Set<string>();

  for (const row of rows) {
    const email = row.email as string;
    const locale = (row.locale as string) || 'en';
    out.byLocale[locale] = (out.byLocale[locale] ?? 0) + 1;

    const { subject, html } = await buildTravelLaunchEmail({
      locale,
      sourceSlug: (row.source_slug as string | null) ?? null,
      unsubUrl: travelUnsubscribeUrl(email, locale),
    });

    if (dryRun) {
      if (!sampled.has(locale)) {
        sampled.add(locale);
        out.samples.push({ locale, subject, html });
      }
      continue;
    }

    // Atomically claim the row before sending so concurrent dispatchers cannot double-send
    // and rows unsubscribed (deleted) after pagination are never mailed.
    const claimNow = new Date();
    const claimIso = claimNow.toISOString();
    const staleClaimIso = new Date(claimNow.getTime() - DELIVERY_CLAIM_TTL_MS).toISOString();
    let claimQ = supabase()
      .from(TABLE)
      .update({ delivery_claimed_at: claimIso })
      .eq('id', row.id)
      .eq('notified', false);
    if (typeof (claimQ as { or?: unknown }).or === 'function') {
      claimQ = (claimQ as { or: (f: string) => typeof claimQ }).or(
        `delivery_claimed_at.is.null,delivery_claimed_at.lt.${staleClaimIso}`,
      );
    }
    const claimRes =
      typeof (claimQ as { select?: unknown }).select === 'function' ? await claimQ.select('id') : await claimQ;
    if (claimRes?.error) {
      console.error(`[travel-signups.repo] failed to claim ${String(row.id)}:`, claimRes.error.message);
      out.failed++;
      continue;
    }
    const claimed = (claimRes as { data?: unknown[] }).data;
    if (Array.isArray(claimed) && claimed.length === 0) {
      out.skippedClaimed++;
      continue;
    }

    const ok = await sendEmail({
      to: email,
      subject,
      html,
      idempotencyKey: `travel-launch:${String(row.id)}`,
      // RFC 8058 one-click. Not legally mandated on its own, but Gmail and
      // Yahoo require it of bulk senders, and ePrivacy Art. 13(2) requires the
      // opt-out this header exposes.
      headers: {
        'List-Unsubscribe': `<${travelUnsubscribeUrl(email, locale)}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });

    if (ok) {
      let finalized = false;
      let lastErr = 'unknown error';
      for (let attempt = 0; attempt < 3; attempt++) {
        const updQ = supabase()
          .from(TABLE)
          .update({ notified: true, notified_at: new Date().toISOString(), delivery_claimed_at: null })
          .eq('id', row.id)
          .eq('notified', false)
          .eq('delivery_claimed_at', claimIso);
        const updRes =
          typeof (updQ as { select?: unknown }).select === 'function' ? await updQ.select('id') : await updQ;
        const affected = (updRes as { data?: unknown[] }).data;
        if (!updRes?.error && (!Array.isArray(affected) || affected.length > 0)) {
          finalized = true;
          break;
        }
        lastErr = updRes?.error?.message ?? '0 rows updated';
        if (!updRes?.error) break;
      }
      if (finalized) {
        out.sent++;
      } else {
        console.error(
          `[travel-signups.repo] sent email for ${String(row.id)} but failed to mark notified=true: ${lastErr}`,
        );
        try {
          const quarantineIso = new Date(Date.now() + FINALIZE_QUARANTINE_TTL_MS).toISOString();
          const quarQ = supabase()
            .from(TABLE)
            .update({ delivery_claimed_at: quarantineIso })
            .eq('id', row.id)
            .eq('notified', false)
            .eq('delivery_claimed_at', claimIso);
          const quarRes =
            typeof (quarQ as { select?: unknown }).select === 'function' ? await quarQ.select('id') : await quarQ;
          const quarAffected = (quarRes as { data?: unknown[] }).data;
          if (quarRes?.error || (Array.isArray(quarAffected) && quarAffected.length === 0)) {
            console.error(
              `[travel-signups.repo] failed to quarantine unfinalized row ${String(row.id)}:`,
              quarRes?.error?.message ?? '0 rows updated',
            );
          }
        } catch (err) {
          console.error(
            `[travel-signups.repo] exception quarantining unfinalized row ${String(row.id)}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
        out.failed++;
      }
    } else {
      out.failed++;
      try {
        await supabase()
          .from(TABLE)
          .update({ delivery_claimed_at: null })
          .eq('id', row.id)
          .eq('notified', false)
          .eq('delivery_claimed_at', claimIso);
      } catch {
        // Best-effort lease release.
      }
    }
  }

  return out;
}

/**
 * Verify an unsubscribe token and delete the row. Deleting rather than flagging
 * is deliberate: the person asked to be off the list, and a launch signup holds
 * nothing worth keeping once they have — which also serves GDPR Art. 17.
 * Idempotent: a valid token succeeds even if the row is already gone.
 */
export async function unsubscribeTravelSignupWithOutcome(
  email: string,
  token: string,
): Promise<TravelUnsubscribeOutcome> {
  if (!verifyUnsubscribeToken(email, TRAVEL_LAUNCH_SCOPE, token)) return 'invalid_token';
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[travel-signups] unsubscribe failed: Supabase is not configured in production');
      return 'db_error';
    }
    return 'ok';
  }
  try {
    const { error } = await supabase()
      .from(TABLE)
      .delete()
      .eq('email', email.toLowerCase().trim());
    if (error) {
      console.error('[travel-signups] unsubscribe delete failed:', error.message);
      return 'db_error';
    }
    return 'ok';
  } catch (err) {
    console.error('[travel-signups] unsubscribe delete threw:', err instanceof Error ? err.message : String(err));
    return 'db_error';
  }
}

export async function unsubscribeTravelSignup(email: string, token: string): Promise<boolean> {
  return (await unsubscribeTravelSignupWithOutcome(email, token)) === 'ok';
}
