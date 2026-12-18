/**
 * POST /api/alerts — subscribe an email to a product's price-drop alert.
 * Body: { email, productId, productName, price, currency, locale }
 * Stored via alerts.repo; emails are sent later by the refresh job when the
 * product's sale price drops below `price`.
 */
import { NextRequest, NextResponse } from 'next/server';
import { createPriceAlert, countActiveAlerts, MAX_ALERTS_PER_EMAIL } from '@/lib/db/alerts.repo';
import { rateLimitAlerts } from '@/lib/cache/redis';
import { isEmailDeliveryConfigured } from '@/lib/email/config';
import { clientIp } from '@/lib/utils/request-ip';
import { isValidCanonicalProductId } from '@/lib/utils/product-id';
import { LOCALES, type Locale } from '@/i18n/routing';

export const runtime = 'nodejs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: NextRequest) {
  const { success } = await rateLimitAlerts(clientIp(req));
  if (!success) {
    return NextResponse.json({ error: 'rate_limited', message: 'Too many alert requests. Please try again in an hour.' }, { status: 429 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const productId = typeof body.productId === 'string' ? body.productId : '';
  const productName = typeof body.productName === 'string' ? body.productName.slice(0, 300) : '';
  const currency = typeof body.currency === 'string' ? body.currency : '';
  const price = Number(body.price);
  // Remember the subscriber's locale (validated against the allow-list) so their
  // price-drop email and unsubscribe page render in the right language.
  const locale = LOCALES.includes(body.locale as Locale) ? (body.locale as Locale) : undefined;

  if (!EMAIL_RE.test(email) || email.length > 254) {
    return NextResponse.json({ error: 'invalid_email' }, { status: 400 });
  }
  if (!isValidCanonicalProductId(productId) || !Number.isFinite(price) || price <= 0) {
    return NextResponse.json({ error: 'invalid_product' }, { status: 400 });
  }

  // Fail closed BEFORE storing personal data: without a working sender the Double-Opt-In
  // confirmation can never arrive, so accepting the address would be a dead promise.
  if (!isEmailDeliveryConfigured()) {
    return NextResponse.json({ error: 'alerts_unavailable' }, { status: 503 });
  }

  try {
    // Per-email cap: prevents abusing this open endpoint to flood a third
    // party's inbox with alert subscriptions (each would email on a price drop).
    if ((await countActiveAlerts(email)) >= MAX_ALERTS_PER_EMAIL) {
      return NextResponse.json({ error: 'too_many_alerts' }, { status: 429 });
    }
    await createPriceAlert({ email, productId, productName, targetPrice: price, currency, locale });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg === 'invalid_product') {
      return NextResponse.json({ error: 'invalid_product' }, { status: 400 });
    }
    if (msg === 'currency_mismatch') {
      return NextResponse.json({ error: 'currency_mismatch' }, { status: 400 });
    }
    console.error('[api/alerts]', e);
    if (
      msg.includes('Limit of 50 active') ||
      msg.includes('Limit of 10 pending') ||
      msg.includes('too_many_alerts')
    ) {
      return NextResponse.json({ error: 'too_many_alerts' }, { status: 429 });
    }
    return NextResponse.json({ error: 'internal' }, { status: 500 });
  }
}
