'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink, Ticket } from 'lucide-react';
import { formatPrice } from '@/lib/utils/format';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';

export async function copyCodeToClipboard(code: string): Promise<boolean> {
  if (!code) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(code);
      return true;
    } catch {
      // Fall through to synchronous textarea fallback for mobile Safari / in-app webviews.
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const copied = document.execCommand('copy');
      document.body.removeChild(ta);
      return copied;
    } catch {
      return false;
    }
  }
  return false;
}

export interface VoucherBoxProps {
  code: string;
  title: string;
  effectivePrice?: number | null;
  savingsEur?: number | null;
  currency: string;
  locale: string;
  goHref: string;
  shopName: string;
  endsAt: string | null;
  terms: string | null;
  analyticsItem?: string;
  analyticsList?: string;
  labels: {
    heading: string;
    effectivePrice: string;
    copyAndGo: string;
    copied: string;
    validUntil: string;
  };
}

export function VoucherBox({
  code,
  title,
  effectivePrice = null,
  savingsEur = null,
  currency,
  locale,
  goHref,
  endsAt,
  terms,
  analyticsItem,
  analyticsList,
  labels,
}: VoucherBoxProps) {
  const [copied, setCopied] = useState(false);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (!endsAt) {
      setExpired(false);
      return;
    }
    const endMs = Date.parse(endsAt);
    if (!Number.isFinite(endMs)) {
      setExpired(false);
      return;
    }
    const remainingMs = endMs - Date.now();
    if (remainingMs <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    const delay = Math.min(remainingMs, 2_147_483_647);
    const timer = setTimeout(() => setExpired(true), delay);
    return () => clearTimeout(timer);
  }, [endsAt]);

  if (expired) {
    return null;
  }

  const handleCopy = async () => {
    const ok = await copyCodeToClipboard(code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    }
  };

  const formattedExpiry = endsAt
    ? new Date(endsAt).toLocaleDateString(locale, {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'Europe/Berlin',
      })
    : null;

  const hasEffectivePrice = effectivePrice != null && Number.isFinite(effectivePrice);
  const hasSavingsBadge = savingsEur != null && Number.isFinite(savingsEur) && savingsEur > 0;

  return (
    <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-sm text-zinc-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-semibold text-amber-900">
          <Ticket className="h-4 w-4 text-amber-700" aria-hidden />
          <span>{labels.heading}</span>
        </div>
        {hasSavingsBadge && (
          <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
            -{formatPrice(savingsEur, currency, locale)}
          </span>
        )}
        <SponsoredBadge />
      </div>
      <p className="mt-1 font-medium text-zinc-900">{title}</p>
      {(hasEffectivePrice || formattedExpiry) && (
        <p className="mt-1 text-xs text-zinc-700">
          {hasEffectivePrice && (
            <>
              {labels.effectivePrice}: <strong>{formatPrice(effectivePrice, currency, locale)}</strong>
            </>
          )}
          {hasEffectivePrice && formattedExpiry ? ' · ' : ''}
          {formattedExpiry ? `${labels.validUntil} ${formattedExpiry}` : ''}
        </p>
      )}
      {terms && <p className="mt-1 text-xs text-zinc-600">{terms}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            void handleCopy();
          }}
          title={code}
          aria-label={`${labels.copyAndGo}: ${code}`}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed border-amber-400 bg-white px-3 py-1.5 font-mono text-sm font-bold tracking-wide text-zinc-900 transition hover:border-amber-600 hover:bg-amber-50"
        >
          <span>{code}</span>
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden />
          ) : (
            <Copy className="h-3.5 w-3.5 text-amber-700" aria-hidden />
          )}
        </button>
        <a
          href={goHref}
          onClick={() => {
            void handleCopy();
          }}
          target="_blank"
          rel="noopener noreferrer nofollow sponsored"
          data-analytics-event="cta_go_to_deal"
          data-analytics-source="voucher"
          data-analytics-list={analyticsList ?? 'pdp'}
          data-analytics-item={analyticsItem}
          className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-amber-800"
        >
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
          <span>{copied ? labels.copied : labels.copyAndGo}</span>
          <ExternalLink className="h-3 w-3 opacity-80" aria-hidden />
        </a>
        <span className="sr-only" role="status" aria-live="polite">
          {copied ? `${labels.copied}: ${code}` : ''}
        </span>
      </div>
    </div>
  );
}
