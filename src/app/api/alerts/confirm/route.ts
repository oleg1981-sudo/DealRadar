import { NextRequest, NextResponse } from 'next/server';
import { verifyConfirmToken } from '@/lib/utils/crypto';
import { confirmPriceAlert } from '@/lib/db/alerts.repo';
import { routing } from '@/i18n/routing';
import { unsubscribePageHtml } from '@/lib/email/unsubscribe-page';

export const runtime = 'nodejs';

function pickLocale(raw: string | null): string {
  return raw && (routing.locales as readonly string[]).includes(raw) ? raw : routing.defaultLocale;
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const email = searchParams.get('email') || '';
  const productId = searchParams.get('productId') || '';
  const token = searchParams.get('token') || '';
  const locale = pickLocale(searchParams.get('locale'));
  const isDe = locale.startsWith('de');

  if (!verifyConfirmToken(email, productId, token)) {
    const html = unsubscribePageHtml({
      locale,
      title: isDe ? 'Bestätigungslink ungültig' : 'Invalid confirmation link',
      body: isDe
        ? 'Der Bestätigungslink ist abgelaufen oder unvollständig. Bitte richte den Preisalarm erneut ein.'
        : 'We could not verify this confirmation link. Please subscribe again on the deal page.',
    });
    return new NextResponse(html, {
      status: 400,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' },
    });
  }

  await confirmPriceAlert(email, productId);

  const html = unsubscribePageHtml({
    locale,
    title: isDe ? 'Preisalarm bestätigt' : 'Price alert confirmed',
    body: isDe
      ? 'Dein Preisalarm ist jetzt aktiv. Wir benachrichtigen dich, sobald der Preis sinkt.'
      : 'Your price alert is now active. We will email you when the price drops.',
  });

  return new NextResponse(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' },
  });
}
