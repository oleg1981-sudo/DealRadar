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
import { supabase, supabaseConfigured } from './supabase';
import { dealsByIds } from './deals.repo';
import { sendEmail } from '../email/send';
import { formatPrice } from '../utils/format';
import { generateConfirmToken, generateUnsubscribeToken } from '../utils/crypto';
import { decorateAffiliateUrl } from '../utils/affiliate';
import { siteUrl } from '../utils/site-url';
import { escapeHtml } from '../utils/escape-html';
import type { NormalizedDeal } from '../providers/types';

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

/** Active (not-yet-notified) alert count for an email — for the per-email cap. */
export async function countActiveAlerts(email: string): Promise<number> {
  if (!supabaseConfigured()) return 0;
  const { count, error } = await supabase()
    .from(TABLE)
    .select('id', { count: 'exact', head: true })
    .eq('email', email)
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
  const { error } = await supabase().from(TABLE).upsert(
    {
      email: normalizedEmail,
      product_id: a.productId,
      product_name: a.productName,
      target_price: a.targetPrice,
      currency: a.currency,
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
  const token = generateConfirmToken(normalizedEmail, a.productId);
  const confirmUrl = `${siteUrl()}/api/alerts/confirm?email=${encodeURIComponent(normalizedEmail)}&productId=${encodeURIComponent(a.productId)}&token=${token}&locale=${encodeURIComponent(locale)}`;
  const isDe = locale.startsWith('de');
  const safeName = escapeHtml(a.productName);
  const targetFormatted = escapeHtml(formatPrice(a.targetPrice, a.currency, locale));

  await sendEmail({
    to: normalizedEmail,
    subject: isDe
      ? `Bitte bestätige deinen Preisalarm: ${a.productName}`
      : `Confirm your price alert: ${a.productName}`,
    html: isDe
      ? `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">Preisalarm bestätigen</h2>
  <p style="margin:0 0 12px">Bitte bestätige deine E-Mail-Adresse für den Preisalarm zu <strong>${safeName}</strong> (aktuell ${targetFormatted}).</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">Preisalarm aktivieren</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">Falls du diesen Preisalarm nicht angefordert hast, kannst du diese E-Mail ignorieren.</p>
</div>`
      : `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">Confirm your price alert</h2>
  <p style="margin:0 0 12px">Click below to activate your price-drop alert for <strong>${safeName}</strong> (target below ${targetFormatted}).</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">Activate price alert</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">If you didn't request this alert, you can safely ignore this email.</p>
</div>`,
  }).catch(() => false);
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
    if (!deal || deal.salePrice >= Number(row.target_price)) continue;

    const recipientEmail = row.email as string;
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

    const isDe = locale.startsWith('de');
    const ok = await sendEmail({
      to: recipientEmail,
      subject: isDe ? `Preissenkung: ${deal.productName}` : `Price drop: ${deal.productName}`,
      html: priceDropEmail(deal, Number(row.target_price), unsubUrl, ctaUrl, locale),
      headers: unsubUrl
        ? { 'List-Unsubscribe': `<${unsubUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : undefined,
    });
    if (ok) {
      await supabase()
        .from(TABLE)
        .update({ notified: true, notified_at: new Date().toISOString() })
        .eq('id', row.id);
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
): string {
  const now = formatPrice(deal.salePrice, deal.currency, locale);
  const was = formatPrice(targetPrice, deal.currency, locale);
  const name = escapeHtml(deal.productName);
  const shop = escapeHtml(deal.shopName);
  const isDe = locale.startsWith('de');
  const unsubFooter = unsubUrl
    ? ` · <a href="${escapeHtml(unsubUrl)}" style="color:#71717a">${isDe ? 'Abmelden' : 'Unsubscribe'}</a>`
    : '';
  if (isDe) {
    return `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">Gute Nachrichten — der Preis ist gefallen</h2>
  <p style="margin:0 0 12px"><strong>${name}</strong> kostet jetzt <strong>${now}</strong> (zuvor ${was}) bei ${shop}.</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(ctaUrl)}" rel="noopener noreferrer nofollow sponsored" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">Zum Angebot</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">Du erhältst diese Nachricht wegen deines bestätigten Preisalarms auf DealRadar.${unsubFooter}</p>
</div>`;
  }
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;color:#18181b">
  <h2 style="margin:0 0 12px">Good news — the price dropped 🎉</h2>
  <p style="margin:0 0 12px"><strong>${name}</strong> is now <strong>${now}</strong> (was ${was}) at ${shop}.</p>
  <p style="margin:0 0 20px"><a href="${escapeHtml(ctaUrl)}" rel="noopener noreferrer nofollow sponsored" style="display:inline-block;background:#EA580C;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:500">View the deal</a></p>
  <p style="color:#71717a;font-size:12px;margin:0">You're receiving this because you set a price alert on DealRadar.${unsubFooter}</p>
</div>`;
}
