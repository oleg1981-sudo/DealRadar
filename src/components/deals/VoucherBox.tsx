'use client';

import { type MouseEvent, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Ticket } from 'lucide-react';
import { formatPrice } from '@/lib/utils/format';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';
import {
  copyCodeToClipboard,
  isVoucherExpiredAt,
  selectElementText,
  useVoucherExpired,
} from '@/components/deals/voucher-client';

export { copyCodeToClipboard } from '@/components/deals/voucher-client';

export interface VoucherBoxProps {
  code: string;
  title: string;
  effectivePrice?: number | null;
  savingsEur?: number | null;
  /** Product the quoted effective price belongs to; required whenever the box is not already on that product's page. */
  exampleProductName?: string | null;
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
  exampleProductName = null,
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
  const [copyFailed, setCopyFailed] = useState(false);
  const [expired, setExpired] = useVoucherExpired(endsAt);
  const codeTextRef = useRef<HTMLSpanElement | null>(null);

  if (expired) {
    return null;
  }

  const handleCopy = async () => {
    if (isVoucherExpiredAt(endsAt)) {
      setExpired(true);
      return;
    }
    const ok = await copyCodeToClipboard(code);
    if (ok) {
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } else {
      setCopied(false);
      setCopyFailed(true);
      selectElementText(codeTextRef.current);
    }
  };

  const handleCodeButtonClick = () => {
    if (isVoucherExpiredAt(endsAt)) {
      setExpired(true);
      return;
    }
    void handleCopy();
  };

  const handleLinkClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (isVoucherExpiredAt(endsAt)) {
      e.preventDefault();
      setExpired(true);
      return;
    }
    void handleCopy();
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
          <Ticket className="h-4 w-4 shrink-0 text-amber-700" aria-hidden />
          <span>{labels.heading}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {hasSavingsBadge && (
            <span className="rounded-md bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
              -{formatPrice(savingsEur, currency, locale)}
            </span>
          )}
          <SponsoredBadge />
        </div>
      </div>
      <p className="mt-1 font-medium text-zinc-900">{title}</p>
      {(hasEffectivePrice || formattedExpiry) && (
        <p className="mt-1 text-xs text-zinc-700">
          {hasEffectivePrice && (
            <>
              {labels.effectivePrice}
              {exampleProductName ? ` (${exampleProductName})` : ''}: <strong>{formatPrice(effectivePrice, currency, locale)}</strong>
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
          onClick={handleCodeButtonClick}
          title={code}
          aria-label={`${labels.copyAndGo}: ${code}`}
          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-dashed bg-white px-3 py-1.5 font-mono text-sm font-bold tracking-wide text-zinc-900 transition hover:border-amber-600 hover:bg-amber-50 ${
            copyFailed ? 'border-amber-700 ring-2 ring-amber-500/60 select-all' : 'border-amber-400'
          }`}
        >
          <span ref={codeTextRef} className="select-all">
            {code}
          </span>
          {copied ? (
            <Check className="h-3.5 w-3.5 text-emerald-700" aria-hidden />
          ) : (
            <Copy className="h-3.5 w-3.5 text-amber-700" aria-hidden />
          )}
        </button>
        <a
          href={goHref}
          onClick={handleLinkClick}
          target="_blank"
          rel="noopener noreferrer nofollow sponsored"
          data-analytics-event="cta_go_to_deal"
          data-analytics-source="voucher"
          data-analytics-list={analyticsList ?? 'pdp'}
          data-analytics-item={analyticsItem}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent-hover px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-accent-deep"
        >
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
          <span>{copied ? labels.copied : labels.copyAndGo}</span>
          <ExternalLink className="h-3 w-3 opacity-80" aria-hidden />
        </a>
        {copyFailed && (
          <span
            role="status"
            aria-live="polite"
            className="rounded-md border border-amber-300 bg-white px-2 py-1 font-mono text-xs font-semibold text-amber-900 select-all"
          >
            {code}
          </span>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {copied ? `${labels.copied}: ${code}` : copyFailed ? code : ''}
        </span>
      </div>
    </div>
  );
}
