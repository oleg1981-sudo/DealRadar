/**
 * Price-alert repository — the only module that talks to the `price_alerts`
 * table. A subscription means "email me when this product drops below the price
 * I signed up at" (target_price = the sale price at subscribe time).
 *
 * Dev behaviour: with Supabase unconfigured, subscriptions are accepted but not
 * persisted (logged), and the notify pass is a no-op — so the UI flow works
 * with an empty .env.
 */
import 'server-only';
import { createTranslator } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { supabase, supabaseConfigured } from './supabase';
import { dealsByIds } from './deals.repo';
import { sendEmail } from '../email/send';
import { formatPrice } from '../utils/format';
import { generateConfirmToken, generateUnsubscribeToken } from '../utils/crypto';
import { decorateAffiliateUrl } from '../utils/affiliate';
import { siteUrl } from '../utils/site-url';
import { escapeHtml } from '../utils/escape-html';
import { isValidStoredDealId } from '../utils/product-id';
import { LOCALES, DEFAULT_LOCALE, type Locale } from '../i18n/config';
import type { NormalizedDeal } from '../providers/types';

function normalizeLocale(raw: string | null | undefined): Locale {
  const base = raw?.split(/[-_]/)[0]?.toLowerCase() ?? '';
  return (LOCALES as readonly string[]).includes(base) ? (base as Locale) : DEFAULT_LOCALE;
}

async function getEmailTranslator(rawLocale: string) {
  const locale = normalizeLocale(rawLocale);
  try {
    return await getTranslations({ locale, namespace: 'alertEmail' });
  } catch {
    const enMessages = (await import('@/messages/en.json')).default;
    const locMessages = locale === 'en' ? enMessages : (await import(`@/messages/${locale}.json`)).default;
    const messages = {
      ...enMessages,
      ...locMessages,
      alertEmail: { ...enMessages.alertEmail, ...(locMessages.alertEmail ?? {}) },
    };
    return createTranslator({ locale, messages, namespace: 'alertEmail' });
  }
}

const TABLE = 'price_alerts';

/** Cap on ids per PostgREST `.in()` — keeps the GET query-string well under any
 *  gateway URL length limit even for long provider-prefixed product_ids. */
const IN_CHUNK = 80;

/** Lease duration for an in-flight alert email delivery before another run may retry. */
const DELIVERY_CLAIM_TTL_MS = 15 * 60_000;

export interface AlertDispatchStats {
  sent: number;
  failed: number;
}

/** Cap active alerts per email — blocks using /api/alerts to email-bomb someone. */
export const MAX_ALERTS_PER_EMAIL = 50;

export interface PriceAlertInput {
  email: string;
  productId: string;
  productName: string;
  /** Notify once the product's sale price drops below this. */
  targetPrice: number;
  currency: string;
  /** Subscriber locale, for localized emails + unsubscribe page. */
  locale?: string;
}

/** Active confirmed (not-yet-notified) alert count for an email — matches DB trigger cap. */
export async function countActiveAlerts(email: string): Promise<number> {
  if (!supabaseConfigured()) return 0;
  const { count, error } = await supabase()
    .from(TABLE)
    .select('id', { count: 'exact', head: true })
    .eq('email', email)
    .eq('confirmed', true)
    .eq('notified', false);
  if (error) throw new Error(`[alerts.repo] count failed: ${error.message}`);
  return count ?? 0;
}

export async function createPriceAlert(a: PriceAlertInput): Promise<void> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[alerts.repo] Supabase is required in production');
    }
    console.warn(`[alerts.repo] Supabase not configured — alert not persisted: ${a.email} → ${a.productId}`);
    return;
  }
  const cleanPid = typeof a.productId === 'string' ? a.productId.trim() : '';
  if (!isValidStoredDealId(cleanPid)) {
    throw new Error('invalid_product');
  }
  const normalizedEmail = a.email.toLowerCase().trim();
  const canonicalDeals = await dealsByIds([cleanPid]);
  const canonicalDeal = canonicalDeals.find((d) => d.productId === cleanPid) ?? null;
  if (!canonicalDeal) {
    throw new Error('invalid_product');
  }

  const resolvedCurrency = (canonicalDeal.currency || 'EUR').trim().toUpperCase();
  const submittedCurrency = typeof a.currency === 'string' ? a.currency.trim().toUpperCase() : '';
  if (submittedCurrency && submittedCurrency !== resolvedCurrency) {
    throw new Error('currency_mismatch');
  }

  const existingRes = await supabase()
    .from(TABLE)
    .select('id, confirmed, confirmed_at, notified, target_price, currency')
    .eq('email', normalizedEmail)
    .eq('product_id', canonicalDeal.productId);

  if (existingRes?.error) {
    throw new Error(`[alerts.repo] existing lookup failed: ${existingRes.error.message}`);
  }

  const existingRow = (existingRes?.data ?? [])[0] as
    | {
        id?: unknown;
        confirmed?: boolean;
        confirmed_at?: string | null;
        notified?: boolean;
        target_price?: number | string | null;
        currency?: string | null;
      }
    | undefined;
  const activeConfirmed = existingRow?.confirmed === true && existingRow?.notified !== true;

  // Never allow an unauthenticated re-submit to overwrite an active confirmed subscriber's target_price.
  if (activeConfirmed) {
    return;
  }

  const nowIso = new Date().toISOString();
  const resolvedProductName = canonicalDeal.productName.slice(0, 300);
  const requestedTargetPrice =
    Number.isFinite(a.targetPrice) && a.targetPrice > 0
      ? Math.min(a.targetPrice, canonicalDeal.salePrice)
      : canonicalDeal.salePrice;
  const existingPendingCurrencyMatches =
    !existingRow?.currency ||
    String(existingRow.currency).trim().toUpperCase() === String(resolvedCurrency).trim().toUpperCase();
  const existingPendingTarget =
    existingRow?.confirmed === false &&
    existingPendingCurrencyMatches &&
    Number.isFinite(Number(existingRow.target_price)) &&
    Number(existingRow.target_price) > 0 &&
    Number(existingRow.target_price) <= canonicalDeal.salePrice
      ? Number(existingRow.target_price)
      : null;
  const resolvedTargetPrice = existingPendingTarget ?? requestedTargetPrice;

  const rowPayload = {
    email: normalizedEmail,
    product_id: canonicalDeal.productId,
    product_name: resolvedProductName,
    target_price: resolvedTargetPrice,
    currency: resolvedCurrency,
    locale: a.locale ?? null,
    notified: false,
    notified_at: null,
    delivery_claimed_at: null,
    confirmed: false,
    confirmed_at: null,
    created_at: nowIso,
  };

  if (existingRow) {
    // Either renewing an unconfirmed pending row (refreshes created_at against 14d purge without racing a concurrent confirm)
    // or re-arming a previously notified row via fresh Double-Opt-In (.eq('notified', true) protects active rows).
    let upd = supabase()
      .from(TABLE)
      .update(rowPayload)
      .eq('email', normalizedEmail)
      .eq('product_id', canonicalDeal.productId);
    upd = existingRow.confirmed === true ? upd.eq('notified', true) : upd.eq('confirmed', false);
    const updRes = typeof (upd as { select?: unknown }).select === 'function' ? await upd.select('id') : await upd;
    if (updRes.error) throw new Error(`[alerts.repo] update failed: ${updRes.error.message}`);
    if (Array.isArray((updRes as { data?: unknown[] }).data) && (updRes as { data: unknown[] }).data.length === 0) {
      return;
    }
  } else {
    const upQ = supabase()
      .from(TABLE)
      .upsert(rowPayload, { onConflict: 'email,product_id', ignoreDuplicates: true });
    const upRes = typeof (upQ as { select?: unknown }).select === 'function' ? await upQ.select('id') : await upQ;
    if (upRes.error) throw new Error(`[alerts.repo] upsert failed: ${upRes.error.message}`);
    if (Array.isArray((upRes as { data?: unknown[] }).data) && (upRes as { data: unknown[] }).data.length === 0) {
      return;
    }
  }

  const locale = a.locale || 'de';
  const token = generateConfirmToken(normalizedEmail, canonicalDeal.productId);
  const confirmUrl = `${siteUrl()}/api/alerts/confirm?email=${encodeURIComponent(normalizedEmail)}&productId=${encodeURIComponent(canonicalDeal.productId)}&token=${token}&locale=${encodeURIComponent(locale)}`;
  const t = await getEmailTranslator(locale);
  const safeName = escapeHtml(resolvedProductName);
  const targetFormatted = escapeHtml(formatPrice(resolvedTargetPrice, resolvedCurrency, locale));
  const heading = escapeHtml(t('confirmHeading'));
  const body = t('confirmBody', { productName: `<strong>${safeName}</strong>`, price: targetFormatted });
  const cta = escapeHtml(t('confirmCta'));
  const ignore = escapeHtml(t('confirmIgnore'));

  const sent = await sendEmail({
    to: normalizedEmail,
    subject: t('confirmSubject', { productName: resolvedProductName }),
    html: `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">${heading}</h2>
  <p style="margin:0 0 12px">${body}</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">${cta}</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">${ignore}</p>
</div>`,
  });
  if (!sent && (Boolean(process.env.RESEND_API_KEY) || process.env.NODE_ENV === 'production')) {
    throw new Error('[alerts.repo] confirmation email delivery failed');
  }
}

export async function confirmPriceAlert(email: string, productId: string): Promise<boolean> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[alerts.repo] Supabase is required in production');
    }
    return true;
  }
  const cleanPid = typeof productId === 'string' ? productId.trim() : '';
  if (!isValidStoredDealId(cleanPid)) return false;
  const q = supabase()
    .from(TABLE)
    .update({ confirmed: true, confirmed_at: new Date().toISOString() })
    .eq('email', email.toLowerCase().trim())
    .eq('product_id', cleanPid);
  const res = typeof (q as { select?: unknown }).select === 'function' ? await q.select('id') : await q;
  if (res.error) throw new Error(`[alerts.repo] confirm failed: ${res.error.message}`);
  if (Array.isArray((res as { data?: unknown[] }).data)) {
    return ((res as { data: unknown[] }).data.length ?? 0) > 0;
  }
  return true;
}

/**
 * GDPR retention sweep — deletes subscriptions past the retention window and
 * notified rows past a shorter window. Delegates to the SQL function so the
 * policy lives in one place. Called by the scheduled retention workflow.
 */
export async function purgeStaleAlerts(retentionDays = 365, notifiedDays = 30): Promise<number> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[alerts.repo] Supabase is required in production');
    }
    return 0;
  }
  const { data, error } = await supabase().rpc('purge_stale_price_alerts', {
    retention_days: retentionDays,
    notified_days: notifiedDays,
  });
  if (error) throw new Error(`[alerts.repo] purge failed: ${error.message}`);
  return Number(data ?? 0);
}

const FINALIZE_QUARANTINE_TTL_MS = 30 * 24 * 3600_000;

async function releaseDeliveryClaim(alertId: unknown, claimIso: string): Promise<void> {
  try {
    const relRes = await supabase()
      .from(TABLE)
      .update({ delivery_claimed_at: null })
      .eq('id', alertId)
      .eq('notified', false)
      .eq('delivery_claimed_at', claimIso);
    if (relRes?.error) {
      console.error(`[alerts.repo] failed to release delivery claim for ${String(alertId)}: ${relRes.error.message}`);
    }
  } catch (err) {
    console.error(
      `[alerts.repo] exception releasing delivery claim for ${String(alertId)}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function finalizeDeliveredAlert(alertId: unknown, claimIso: string): Promise<boolean> {
  let lastMessage = 'unknown error';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const doneQ = supabase()
        .from(TABLE)
        .update({ notified: true, notified_at: new Date().toISOString(), delivery_claimed_at: null })
        .eq('id', alertId)
        .eq('notified', false)
        .eq('delivery_claimed_at', claimIso);
      const doneRes =
        typeof (doneQ as { select?: unknown }).select === 'function' ? await doneQ.select('id') : await doneQ;
      if (!doneRes?.error) {
        const affected = (doneRes as { data?: unknown[] }).data;
        if (!Array.isArray(affected) || affected.length > 0) {
          return true;
        }
        lastMessage = '0 rows updated (lease lost or already finalized)';
        break;
      }
      lastMessage = doneRes.error.message;
    } catch (err) {
      lastMessage = err instanceof Error ? err.message : String(err);
    }
  }

  console.error(`[alerts.repo] sent alert ${String(alertId)} but failed to finalize notified=true: ${lastMessage}`);
  // Quarantine the lease far into the future so an unfinalized delivered email cannot re-send 15 minutes later.
  try {
    const quarantineIso = new Date(Date.now() + FINALIZE_QUARANTINE_TTL_MS).toISOString();
    const quarQ = supabase()
      .from(TABLE)
      .update({ delivery_claimed_at: quarantineIso })
      .eq('id', alertId)
      .eq('notified', false)
      .eq('delivery_claimed_at', claimIso);
    const quarRes =
      typeof (quarQ as { select?: unknown }).select === 'function' ? await quarQ.select('id') : await quarQ;
    const quarAffected = (quarRes as { data?: unknown[] }).data;
    if (quarRes?.error || (Array.isArray(quarAffected) && quarAffected.length === 0)) {
      console.error(
        `[alerts.repo] failed to quarantine unfinalized alert ${String(alertId)}:`,
        quarRes?.error?.message ?? '0 rows updated',
      );
    }
  } catch (err) {
    console.error(
      `[alerts.repo] exception quarantining unfinalized alert ${String(alertId)}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  return false;
}

/**
 * After a refresh, email subscribers whose product is now cheaper than the
 * price they signed up at, then mark those alerts notified. Returns sent and
 * failed delivery counts so cron callers can surface provider outages.
 */
export async function notifyPriceDropsWithStats(deals: NormalizedDeal[]): Promise<AlertDispatchStats> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[alerts.repo] Supabase is required in production');
    }
    return { sent: 0, failed: 0 };
  }
  if (deals.length === 0) return { sent: 0, failed: 0 };

  const byId = new Map(deals.map((d) => [d.productId, d]));
  const ids = [...byId.keys()];
  const SUB_PAGE = 900;
  const data: {
    id: unknown;
    email: unknown;
    target_price: unknown;
    currency?: unknown;
    product_id: unknown;
    locale: unknown;
    created_at?: unknown;
  }[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const idSlice = ids.slice(i, i + IN_CHUNK);
    for (let offset = 0; ; offset += SUB_PAGE) {
      let q = supabase()
        .from(TABLE)
        .select('id, email, target_price, currency, product_id, locale, created_at')
        .in('product_id', idSlice)
        .eq('confirmed', true)
        .eq('notified', false)
        .order('id', { ascending: true });
      const hasRange = typeof (q as { range?: unknown }).range === 'function';
      if (hasRange) q = q.range(offset, offset + SUB_PAGE - 1);
      const { data: rows, error } = await q;
      if (error) throw new Error(`[alerts.repo] query failed: ${error.message}`);
      const page = rows ?? [];
      data.push(...page);
      if (!hasRange || page.length < SUB_PAGE) break;
    }
  }

  const appUrl = siteUrl();
  let sent = 0;
  let failed = 0;
  for (const row of data ?? []) {
    const deal = byId.get(row.product_id as string);
    const targetPrice = Number(row.target_price);
    const recipientEmail = typeof row.email === 'string' ? row.email.trim() : '';
    if (!deal || !recipientEmail || !Number.isFinite(targetPrice)) continue;
    // Strict currency match prevents mixed-currency feeds (e.g. USD 90 vs EUR 100) from firing false alerts.
    if (row.currency && String(row.currency).trim().toUpperCase() !== String(deal.currency || 'EUR').trim().toUpperCase()) {
      continue;
    }
    if (deal.salePrice >= targetPrice) continue;

    // Acquire an expiring delivery lease BEFORE sending while keeping `notified = false`
    // so the row stays counted against the 50-active-alert cap until delivery succeeds.
    // Bind `target_price` and subscription generation (`created_at` / `currency`) into the atomic claim
    // so an in-flight worker can never consume a subscription rearmed at a different threshold.
    const claimNow = new Date();
    const claimIso = claimNow.toISOString();
    const staleClaimIso = new Date(claimNow.getTime() - DELIVERY_CLAIM_TTL_MS).toISOString();
    let claimQ = supabase()
      .from(TABLE)
      .update({ delivery_claimed_at: claimIso })
      .eq('id', row.id)
      .eq('confirmed', true)
      .eq('notified', false)
      .eq('target_price', row.target_price);
    if (row.created_at !== undefined && row.created_at !== null) {
      claimQ = claimQ.eq('created_at', row.created_at);
    }
    if (row.currency !== undefined && row.currency !== null) {
      claimQ = claimQ.eq('currency', row.currency);
    }
    if (typeof (claimQ as { or?: unknown }).or === 'function') {
      claimQ = (claimQ as { or: (f: string) => typeof claimQ }).or(
        `delivery_claimed_at.is.null,delivery_claimed_at.lt.${staleClaimIso}`,
      );
    }
    const claimRes =
      typeof (claimQ as { select?: unknown }).select === 'function'
        ? await claimQ.select('id, target_price, currency, created_at')
        : await claimQ;
    if (claimRes.error) {
      console.error(`[alerts.repo] failed to claim alert ${String(row.id)}: ${claimRes.error.message}`);
      failed++;
      continue;
    }
    const claimedRows = (claimRes as { data?: Record<string, unknown>[] }).data;
    if (Array.isArray(claimedRows)) {
      if (claimedRows.length === 0) {
        continue;
      }
      const claimed = claimedRows[0];
      const claimedTarget = claimed?.target_price !== undefined ? Number(claimed.target_price) : targetPrice;
      const claimedCurrency =
        claimed?.currency !== undefined && claimed?.currency !== null
          ? String(claimed.currency).trim().toUpperCase()
          : row.currency
            ? String(row.currency).trim().toUpperCase()
            : '';
      if (
        !Number.isFinite(claimedTarget) ||
        deal.salePrice >= claimedTarget ||
        (claimedCurrency && claimedCurrency !== String(deal.currency || 'EUR').trim().toUpperCase())
      ) {
        await releaseDeliveryClaim(row.id, claimIso);
        continue;
      }
    }

    let ok = false;
    try {
      const locale = (row.locale as string) || 'en';
      const token = generateUnsubscribeToken(recipientEmail, deal.productId);
      const unsubUrl = `${appUrl}/api/alerts/unsubscribe?email=${encodeURIComponent(recipientEmail)}&productId=${encodeURIComponent(deal.productId)}&token=${token}&locale=${encodeURIComponent(locale)}`;
      const ctaUrl = deal.slug
        ? `${appUrl}/go/${encodeURIComponent(deal.slug)}?c=alert`
        : decorateAffiliateUrl({
            shopUrl: deal.shopUrl,
            source: deal.source,
            country: deal.country,
            category: deal.category,
            productId: deal.productId,
            channel: 'alert',
          });

      const t = await getEmailTranslator(locale);
      ok = await sendEmail({
        to: recipientEmail,
        subject: t('dropSubject', { productName: deal.productName }),
        html: priceDropEmail(deal, targetPrice, unsubUrl, ctaUrl, locale, t),
        idempotencyKey: `price-alert:${String(row.id)}:${String(row.created_at ?? '')}`,
        headers: unsubUrl
          ? { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
          : undefined,
      });
    } catch (err) {
      console.error(
        `[alerts.repo] exception preparing/sending alert ${String(row.id)}:`,
        err instanceof Error ? err.message : String(err),
      );
      ok = false;
    }

    if (ok) {
      const finalized = await finalizeDeliveredAlert(row.id, claimIso);
      if (finalized) {
        sent++;
      } else {
        failed++;
      }
    } else {
      failed++;
      await releaseDeliveryClaim(row.id, claimIso);
    }
  }
  return { sent, failed };
}

export async function notifyPriceDrops(deals: NormalizedDeal[]): Promise<number> {
  return (await notifyPriceDropsWithStats(deals)).sent;
}

/**
 * Reconcile ALL pending alerts against current DB prices and email matches.
 * Called by the daily cron — this is the ONLY notification trigger, because
 * prices are updated out-of-band (feed ingest + live-shop verifier), not by a
 * per-deal code path that could notify inline.
 */
export async function notifyPendingAlertsWithStats(): Promise<AlertDispatchStats> {
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[alerts.repo] Supabase is required in production');
    }
    return { sent: 0, failed: 0 };
  }
  const REST_PAGE = 900;
  const ids = new Set<string>();
  for (let offset = 0; ; offset += REST_PAGE) {
    const { data, error } = await supabase()
      .from(TABLE)
      .select('product_id')
      .eq('confirmed', true)
      .eq('notified', false)
      .order('id', { ascending: true })
      .range(offset, offset + REST_PAGE - 1);
    if (error) throw new Error(`[alerts.repo] pending query failed: ${error.message}`);
    const page = data ?? [];
    for (const r of page) ids.add(r.product_id as string);
    if (page.length < REST_PAGE) break;
  }
  if (ids.size === 0) return { sent: 0, failed: 0 };
  return notifyPriceDropsWithStats(await dealsByIds([...ids]));
}

export async function notifyPendingAlerts(): Promise<number> {
  return (await notifyPendingAlertsWithStats()).sent;
}

function priceDropEmail(
  deal: NormalizedDeal,
  targetPrice: number,
  unsubUrl: string | null,
  ctaUrl: string,
  locale: string,
  t: Awaited<ReturnType<typeof getEmailTranslator>>,
): string {
  const now = escapeHtml(formatPrice(deal.salePrice, deal.currency, locale));
  const was = escapeHtml(formatPrice(targetPrice, deal.currency, locale));
  const name = escapeHtml(deal.productName);
  const shop = escapeHtml(deal.shopName);
  const unsubFooter = unsubUrl
    ? ` · <a href="${escapeHtml(unsubUrl)}" style="color:#71717a">${escapeHtml(t('unsubscribe'))}</a>`
    : '';
  const heading = escapeHtml(t('dropHeading'));
  const body = t('dropBody', {
    productName: `<strong>${name}</strong>`,
    now: `<strong>${now}</strong>`,
    was,
    shop,
  });
  const cta = escapeHtml(t('dropCta'));
  const reason = escapeHtml(t('dropReason'));
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">${heading}</h2>
  <p style="margin:0 0 12px">${body}</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(ctaUrl)}" rel="noopener noreferrer nofollow sponsored" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">${cta}</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">${reason}${unsubFooter}</p>
</div>`;
}
