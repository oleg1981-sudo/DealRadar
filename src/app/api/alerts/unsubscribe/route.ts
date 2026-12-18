import { NextRequest, NextResponse } from 'next/server';
import { verifyUnsubscribeToken } from '@/lib/utils/crypto';
import { supabase, supabaseConfigured } from '@/lib/db/supabase';
import { getTranslations } from 'next-intl/server';
import { routing } from '@/i18n/routing';
import { unsubscribePageHtml } from '@/lib/email/unsubscribe-page';

export const runtime = 'nodejs';

type UnsubscribeOutcome = 'ok' | 'invalid_token' | 'db_error';

/** Verify the HMAC token and (idempotently) delete the subscription. */
async function unsubscribe(email: string, productId: string, token: string): Promise<UnsubscribeOutcome> {
  if (!verifyUnsubscribeToken(email, productId, token)) return 'invalid_token';
  if (!supabaseConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      console.error('[unsubscribe] unsubscribe failed: Supabase is not configured in production');
      return 'db_error';
    }
    return 'ok';
  }
  try {
    const { error } = await supabase()
      .from('price_alerts')
      .delete()
      .eq('email', email.toLowerCase().trim())
      .eq('product_id', productId);
    if (error) {
      console.error('[unsubscribe] DB deletion failed:', error.message);
      return 'db_error';
    }
    return 'ok'; // idempotent: success even if the row was already gone
  } catch (err) {
    console.error('[unsubscribe] DB deletion threw:', err instanceof Error ? err.message : String(err));
    return 'db_error';
  }
}

function pickLocale(raw: string | null): string {
  return raw && (routing.locales as readonly string[]).includes(raw) ? raw : routing.defaultLocale;
}

/** Render a localized HTML card page. */
async function renderHtmlPage(
  locale: string,
  kind: 'success' | 'error' | 'temporary' | 'confirm',
): Promise<string> {
  let title = '';
  let body = '';
  let buttonText = '';

  try {
    if (kind === 'temporary') {
      const tErr = await getTranslations({ locale, namespace: 'error' });
      title = tErr('title');
      body = tErr('body');
      buttonText = tErr('retry');
    } else {
      const t = await getTranslations({ locale, namespace: 'unsubscribe' });
      if (kind === 'success') {
        title = t('successTitle');
        body = t('successBody');
      } else if (kind === 'error') {
        title = t('errorTitle');
        body = t('errorBody');
      } else {
        title = t('confirmTitle');
        body = t('confirmBody');
        buttonText = t('confirmButton');
      }
    }
  } catch {
    // Fallback translations if next-intl fails
    if (kind === 'success') {
      title = 'Unsubscribed successfully';
      body = 'You will no longer receive price-drop alerts for this deal.';
    } else if (kind === 'temporary') {
      title = 'Something went wrong';
      body = 'We could not complete your request right now. Please try again.';
      buttonText = 'Try again';
    } else if (kind === 'error') {
      title = 'Invalid or expired unsubscribe link';
      body = 'We could not verify the security token. The link may be incomplete or expired.';
    } else {
      title = 'Confirm Unsubscribe';
      body = 'Click the button below to confirm that you want to unsubscribe from price-drop alerts for this deal.';
      buttonText = 'Confirm Unsubscribe';
    }
  }

  return unsubscribePageHtml({ locale, title, body, buttonText: buttonText || undefined });
}

/**
 * GET - renders a one-button confirmation page.
 * Prefetch scanners hitting GET will see the form but won't change state.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const email = searchParams.get('email') || '';
  const productId = searchParams.get('productId') || '';
  const token = searchParams.get('token') || '';
  const locale = pickLocale(searchParams.get('locale'));

  const validToken = verifyUnsubscribeToken(email, productId, token);
  const pageHtml = await renderHtmlPage(locale, validToken ? 'confirm' : 'error');

  return new NextResponse(pageHtml, {
    status: validToken ? 200 : 400,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

/**
 * POST - performs the unsubscribe action.
 * Supports both RFC 8058 One-Click (plain text return) and browser form submission (HTML return).
 */
export async function POST(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const email = searchParams.get('email') || '';
  const productId = searchParams.get('productId') || '';
  const token = searchParams.get('token') || '';
  const locale = pickLocale(searchParams.get('locale'));

  let isOneClick = false;
  try {
    const text = await req.clone().text();
    if (text === 'List-Unsubscribe=One-Click') {
      isOneClick = true;
    }
  } catch {
    // ignore
  }

  const outcome = await unsubscribe(email, productId, token);
  const status = outcome === 'ok' ? 200 : outcome === 'invalid_token' ? 400 : 500;
  const cacheHeaders = outcome === 'db_error' ? { 'Cache-Control': 'private, no-store' } : undefined;

  if (isOneClick) {
    const text =
      outcome === 'ok' ? 'unsubscribed' : outcome === 'invalid_token' ? 'invalid token' : 'temporary error';
    return new NextResponse(text, {
      status,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...cacheHeaders },
    });
  }

  const pageKind = outcome === 'ok' ? 'success' : outcome === 'invalid_token' ? 'error' : 'temporary';
  const pageHtml = await renderHtmlPage(locale, pageKind);
  return new NextResponse(pageHtml, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...cacheHeaders },
  });
}
