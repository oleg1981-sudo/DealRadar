import { NextRequest, NextResponse } from 'next/server';
import { verifyConfirmToken } from '@/lib/utils/crypto';
import { confirmPriceAlert } from '@/lib/db/alerts.repo';
import { routing } from '@/i18n/routing';
import { unsubscribePageHtml } from '@/lib/email/unsubscribe-page';

export const runtime = 'nodejs';

function pickLocale(raw: string | null): string {
  return raw && (routing.locales as readonly string[]).includes(raw) ? raw : routing.defaultLocale;
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function invalidHtml(locale: string) {
  const isDe = locale.startsWith('de');
  return unsubscribePageHtml({
    locale,
    title: isDe ? 'Bestätigungslink ungültig' : 'Invalid confirmation link',
    body: isDe
      ? 'Der Bestätigungslink ist abgelaufen oder unvollständig. Bitte richte den Preisalarm erneut ein.'
      : 'We could not verify this confirmation link. Please subscribe again on the deal page.',
  });
}

/**
 * GET — renders a one-button confirmation form without mutating DB state so
 * automated email prefetch scanners (SafeLinks, Apple MPP) cannot forge human DOI.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const email = searchParams.get('email') || '';
  const productId = searchParams.get('productId') || '';
  const token = searchParams.get('token') || '';
  const locale = pickLocale(searchParams.get('locale'));

  if (!verifyConfirmToken(email, productId, token)) {
    return new NextResponse(invalidHtml(locale), { status: 400, headers: HEADERS });
  }

  const isDe = locale.startsWith('de');
  const html = unsubscribePageHtml({
    locale,
    title: isDe ? 'Preisalarm bestätigen' : 'Confirm your price alert',
    body: isDe
      ? 'Klicke auf den Button, um deine E-Mail-Adresse für diesen Preisalarm verbindlich zu bestätigen.'
      : 'Click the button below to confirm your email address and activate this price alert.',
    buttonText: isDe ? 'Preisalarm jetzt aktivieren' : 'Activate price alert',
  });

  return new NextResponse(html, { status: 200, headers: HEADERS });
}

/**
 * POST — verifies the HMAC DOI token and persists confirmation in Supabase.
 */
export async function POST(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const email = searchParams.get('email') || '';
  const productId = searchParams.get('productId') || '';
  const token = searchParams.get('token') || '';
  const locale = pickLocale(searchParams.get('locale'));

  if (!verifyConfirmToken(email, productId, token)) {
    return new NextResponse(invalidHtml(locale), { status: 400, headers: HEADERS });
  }

  await confirmPriceAlert(email, productId);

  const isDe = locale.startsWith('de');
  const html = unsubscribePageHtml({
    locale,
    title: isDe ? 'Preisalarm bestätigt' : 'Price alert confirmed',
    body: isDe
      ? 'Dein Preisalarm ist jetzt aktiv. Wir benachrichtigen dich, sobald der Preis sinkt.'
      : 'Your price alert is now active. We will email you when the price drops.',
  });

  return new NextResponse(html, { status: 200, headers: HEADERS });
}
