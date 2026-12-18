'use client';

import { type MouseEvent, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import {
  copyCodeToClipboard,
  isVoucherExpiredAt,
  resolveLiveDealCtaState,
  retargetPreservingAttribution,
  useVoucherExpired,
} from '@/components/deals/voucher-client';

export interface DealGoButtonProps {
  href: string;
  regularHref: string;
  label: string;
  regularLabel?: string;
  voucherCode: string | null;
  voucherEndsAt?: string | null;
  copiedLabel: string;
  analyticsSource: string;
  analyticsList: string;
  analyticsItem?: string;
  className: string;
  /** Optional external expiry override when a parent component synchronizes price + CTA state. */
  voucherExpiredOverride?: boolean;
  onVoucherExpired?: () => void;
}

/**
 * Outbound affiliate CTA that automatically copies any active verified voucher code to the
 * shopper's clipboard on click so users never arrive at the merchant checkout without the code.
 * Evaluates live `voucherEndsAt` synchronously on click and across scheduled timers/visibility
 * transitions so idle tabs never copy an expired code or keep stale voucher labels.
 */
export function DealGoButton({
  href,
  regularHref,
  label,
  regularLabel,
  voucherCode,
  voucherEndsAt = null,
  copiedLabel,
  analyticsSource,
  analyticsList,
  analyticsItem,
  className,
  voucherExpiredOverride,
  onVoucherExpired,
}: DealGoButtonProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [localVoucherExpired, setLocalVoucherExpired] = useVoucherExpired(
    voucherCode && voucherExpiredOverride === undefined ? voucherEndsAt : null,
  );

  const voucherExpired = voucherExpiredOverride ?? localVoucherExpired;
  const { activeCode, activeHref, activeLabel, activeAnalyticsSource } = resolveLiveDealCtaState({
    voucherCode,
    voucherExpired,
    voucherHref: href,
    regularHref,
    voucherLabel: label,
    regularLabel: regularLabel ?? label,
    copiedLabel,
    copied,
    analyticsSource,
  });

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!activeCode) return;
    if (isVoucherExpiredAt(voucherEndsAt)) {
      if (voucherExpiredOverride === undefined) {
        setLocalVoucherExpired(true);
      }
      onVoucherExpired?.();
      // Switch the clicked anchor synchronously to the regular non-voucher offer URL before navigation,
      // keeping any analytics attribution parameters added earlier in this click's capture phase.
      if (e.currentTarget) {
        e.currentTarget.href = retargetPreservingAttribution(e.currentTarget.href, regularHref);
        if (e.currentTarget.dataset) {
          e.currentTarget.dataset.analyticsSource = analyticsSource;
        }
      }
      return;
    }
    void copyCodeToClipboard(activeCode).then((ok) => {
      if (ok) {
        setCopyFailed(false);
        setCopied(true);
        setTimeout(() => setCopied(false), 3000);
      } else {
        setCopied(false);
        setCopyFailed(true);
      }
    });
  };

  return (
    <a
      href={activeHref}
      onClick={handleClick}
      target="_blank"
      rel="noopener noreferrer nofollow sponsored"
      data-analytics-event="cta_go_to_deal"
      data-analytics-source={activeAnalyticsSource}
      data-analytics-list={analyticsList}
      data-analytics-item={analyticsItem}
      className={className}
    >
      <span>{activeLabel}</span>
      {activeCode && (
        <span
          className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-xs font-bold tracking-wide select-all ${
            copyFailed ? 'bg-amber-200 text-zinc-900 ring-1 ring-white' : 'bg-white/20'
          }`}
        >
          {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
          {activeCode}
        </span>
      )}
      <ExternalLink className="h-3.5 w-3.5 opacity-80" aria-hidden />
    </a>
  );
}
