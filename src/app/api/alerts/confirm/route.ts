import { NextRequest, NextResponse } from 'next/server';
import { createTranslator } from 'next-intl';
import { getTranslations } from 'next-intl/server';
import { verifyConfirmToken } from '@/lib/utils/crypto';
import { confirmPriceAlert } from '@/lib/db/alerts.repo';
import { LOCALES, DEFAULT_LOCALE, type Locale } from '@/lib/i18n/config';
import { unsubscribePageHtml } from '@/lib/email/unsubscribe-page';

export const runtime = 'nodejs';

function pickLocale(raw: string | null): Locale {
  const base = raw?.split(/[-_]/)[0]?.toLowerCase() ?? '';
  return (LOCALES as readonly string[]).includes(base) ? (base as Locale) : DEFAULT_LOCALE;
}

async function getConfirmTranslator(locale: Locale) {
  try {
    return await getTranslations({ locale, namespace: 'alertConfirm' });
  } catch {
    const enMessages = (await import('@/messages/en.json')).default;
    const locMessages = locale === 'en' ? enMessages : (await import(`@/messages/${locale}.json`)).default;
    const messages = {
      ...enMessages,
      ...locMessages,
      alertConfirm: { ...enMessages.alertConfirm, ...(locMessages.alertConfirm ?? {}) },
    };
    return createTranslator({ locale, messages, namespace: 'alertConfirm' });
  }
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

async function invalidHtml(locale: Locale) {
  const t = await getConfirmTranslator(locale);
  return unsubscribePageHtml({
    locale,
    title: t('invalidTitle'),
    body: t('invalidBody'),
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
    return new NextResponse(await invalidHtml(locale), { status: 400, headers: HEADERS });
  }

  const t = await getConfirmTranslator(locale);
  const html = unsubscribePageHtml({
    locale,
    title: t('promptTitle'),
    body: t('promptBody'),
    buttonText: t('promptCta'),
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
    return new NextResponse(await invalidHtml(locale), { status: 400, headers: HEADERS });
  }

  try {
    const confirmed = await confirmPriceAlert(email, productId);
    if (!confirmed) {
      return new NextResponse(await invalidHtml(locale), { status: 404, headers: HEADERS });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (msg.includes('Limit of 50 active')) {
      return new NextResponse(await invalidHtml(locale), { status: 429, headers: HEADERS });
    }
    throw e;
  }

  const t = await getConfirmTranslator(locale);
  const html = unsubscribePageHtml({
    locale,
    title: t('successTitle'),
    body: t('successBody'),
  });

  return new NextResponse(html, { status: 200, headers: HEADERS });
}
