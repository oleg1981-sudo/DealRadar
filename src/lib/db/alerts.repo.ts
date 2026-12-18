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
 *  URL length limit (a full 1000-id `.in()` would be a multi-KB URL → 414). */
const IN_CHUNK = 200;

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
    console.warn(`[alerts.repo] Supabase not configured — alert not persisted: ${a.email} → ${a.productId}`);
    return;
  }
  const normalizedEmail = a.email.toLowerCase().trim();
  const [canonicalDeals, existingRes] = await Promise.all([
    dealsByIds([a.productId]),
    supabase()
      .from(TABLE)
      .select('confirmed, confirmed_at')
      .eq('email', normalizedEmail)
      .eq('product_id', a.productId),
  ]);

  if (existingRes?.error) {
    throw new Error(`[alerts.repo] existing lookup failed: ${existingRes.error.message}`);
  }

  const canonicalDeal = canonicalDeals[0] ?? null;
  if (!canonicalDeal) {
    throw new Error('invalid_product');
  }

  const existingRow = (existingRes?.data ?? [])[0] as { confirmed?: boolean; confirmed_at?: string | null } | undefined;
  const alreadyConfirmed = existingRow?.confirmed === true;

  // Never allow an unauthenticated re-submit to overwrite a confirmed subscriber's target_price or reset notified.
  if (alreadyConfirmed) {
    return;
  }

  const resolvedProductName = canonicalDeal.productName.slice(0, 300);
  const resolvedCurrency = canonicalDeal.currency || 'EUR';
  const resolvedTargetPrice =
    Number.isFinite(a.targetPrice) && a.targetPrice > 0
      ? Math.min(a.targetPrice, canonicalDeal.salePrice)
      : canonicalDeal.salePrice;

  const { error } = await supabase().from(TABLE).upsert(
    {
      email: normalizedEmail,
      product_id: canonicalDeal.productId,
      product_name: resolvedProductName,
      target_price: resolvedTargetPrice,
      currency: resolvedCurrency,
      locale: a.locale ?? null,
      notified: false,
      notified_at: null,
      confirmed: false,
      confirmed_at: null,
    },
    { onConflict: 'email,product_id' },
  );
  if (error) throw new Error(`[alerts.repo] upsert failed: ${error.message}`);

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
  if (!supabaseConfigured()) return true;
  const { error } = await supabase()
    .from(TABLE)
    .update({ confirmed: true, confirmed_at: new Date().toISOString() })
    .eq('email', email.toLowerCase().trim())
    .eq('product_id', productId);
  if (error) throw new Error(`[alerts.repo] confirm failed: ${error.message}`);
  return true;
}

/**
 * GDPR retention sweep — deletes subscriptions past the retention window and
 * notified rows past a shorter window. Delegates to the SQL function so the
 * policy lives in one place. Called by the scheduled retention workflow.
 */
export async function purgeStaleAlerts(retentionDays = 365, notifiedDays = 30): Promise<number> {
  if (!supabaseConfigured()) return 0;
  const { data, error } = await supabase().rpc('purge_stale_price_alerts', {
    retention_days: retentionDays,
    notified_days: notifiedDays,
  });
  if (error) throw new Error(`[alerts.repo] purge failed: ${error.message}`);
  return Number(data ?? 0);
}

/**
 * After a refresh, email subscribers whose product is now cheaper than the
 * price they signed up at, then mark those alerts notified. No-op unless
 * Supabase is configured. Returns the number of emails dispatched.
 */
export async function notifyPriceDrops(deals: NormalizedDeal[]): Promise<number> {
  if (!supabaseConfigured() || deals.length === 0) return 0;

  const byId = new Map(deals.map((d) => [d.productId, d]));
  // Chunk the id set: notifyPendingAlerts can pass up to 1000 ids, and a single
  // `.in()` with all of them is a multi-KB GET URL that risks a 414 at the edge.
  const ids = [...byId.keys()];
  const data: { id: unknown; email: unknown; target_price: unknown; product_id: unknown; locale: unknown }[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data: rows, error } = await supabase()
      .from(TABLE)
      .select('id, email, target_price, product_id, locale')
      .in('product_id', ids.slice(i, i + IN_CHUNK))
      .eq('confirmed', true)
      .eq('notified', false);
    if (error) throw new Error(`[alerts.repo] query failed: ${error.message}`);
    if (rows) data.push(...rows);
  }

  const appUrl = siteUrl();
  let sent = 0;
  for (const row of data ?? []) {
    const deal = byId.get(row.product_id as string);
    const targetPrice = Number(row.target_price);
    const recipientEmail = typeof row.email === 'string' ? row.email.trim() : '';
    if (!deal || !recipientEmail || !Number.isFinite(targetPrice) || deal.salePrice >= targetPrice) continue;
    const locale = (row.locale as string) || 'en';
    const token = generateUnsubscribeToken(recipientEmail, deal.productId);
    const unsubUrl = `${appUrl}/api/alerts/unsubscribe?email=${encodeURIComponent(recipientEmail)}&productId=${encodeURIComponent(deal.productId)}&token=${token}&locale=${encodeURIComponent(locale)}`;
    // Monetized outbound CTA — the price-drop click is the highest-value click,
    // so it must carry our affiliate sub-id like every other deal link.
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
    const ok = await sendEmail({
      to: recipientEmail,
      subject: t('dropSubject', { productName: deal.productName }),
      html: priceDropEmail(deal, Number(row.target_price), unsubUrl, ctaUrl, locale, t),
      headers: unsubUrl
        ? { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : undefined,
    });
    if (ok) {
      const { error: ackErr } = await supabase()
        .from(TABLE)
        .update({ notified: true, notified_at: new Date().toISOString() })
        .eq('id', row.id)
        .eq('notified', false);
      if (ackErr) {
        console.error(`[alerts.repo] failed to mark alert ${String(row.id)} notified: ${ackErr.message}`);
        continue;
      }
      sent++;
    }
  }
  return sent;
}

/**
 * Reconcile ALL pending alerts against current DB prices and email matches.
 * Called by the daily cron — this is the ONLY notification trigger, because
 * prices are updated out-of-band (feed ingest + live-shop verifier), not by a
 * per-deal code path that could notify inline.
 */
export async function notifyPendingAlerts(): Promise<number> {
  if (!supabaseConfigured()) return 0;
  const REST_PAGE = 1000;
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
  if (ids.size === 0) return 0;
  return notifyPriceDrops(await dealsByIds([...ids]));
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
