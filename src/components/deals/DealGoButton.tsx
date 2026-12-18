'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { copyCodeToClipboard } from '@/components/deals/VoucherBox';

export interface DealGoButtonProps {
  href: string;
  regularHref: string;
  label: string;
  voucherCode: string | null;
  voucherEndsAt?: string | null;
  copiedLabel: string;
  analyticsSource: string;
  analyticsList: string;
  analyticsItem?: string;
  className: string;
}

/**
 * Outbound affiliate CTA that automatically copies any active verified voucher code to the
 * shopper's clipboard on click so users never arrive at the merchant checkout without the code.
 * Respects live client-side `voucherEndsAt` expiration so an idle tab never copies an expired code.
 */
export function DealGoButton({
  href,
  regularHref,
  label,
  voucherCode,
  voucherEndsAt = null,
  copiedLabel,
  analyticsSource,
  analyticsList,
  analyticsItem,
  className,
}: DealGoButtonProps) {
  const [copied, setCopied] = useState(false);
  const [voucherExpired, setVoucherExpired] = useState(false);

  useEffect(() => {
    if (!voucherCode || !voucherEndsAt) {
      setVoucherExpired(false);
      return;
    }
    const endMs = Date.parse(voucherEndsAt);
    if (!Number.isFinite(endMs)) {
      setVoucherExpired(false);
      return;
    }
    const remainingMs = endMs - Date.now();
    if (remainingMs <= 0) {
      setVoucherExpired(true);
      return;
    }
    setVoucherExpired(false);
    const timer = setTimeout(() => setVoucherExpired(true), Math.min(remainingMs, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [voucherCode, voucherEndsAt]);

  const activeCode = voucherCode && !voucherExpired ? voucherCode : null;
  const activeHref = activeCode ? href : regularHref;

  const handleClick = () => {
    if (!activeCode) return;
    void copyCodeToClipboard(activeCode).then((ok) => {
      if (ok) {
        setCopied(true);
        setTimeout(() => setCopied(false), 3000);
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
      data-analytics-source={activeCode ? 'voucher' : analyticsSource}
      data-analytics-list={analyticsList}
      data-analytics-item={analyticsItem}
      className={className}
    >
      <span>{copied && activeCode ? copiedLabel : label}</span>
      {activeCode && (
        <span className="inline-flex items-center gap-1 rounded bg-white/20 px-2 py-0.5 font-mono text-xs font-bold tracking-wide">
          {copied ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
          {activeCode}
        </span>
      )}
      <ExternalLink className="h-3.5 w-3.5 opacity-80" aria-hidden />
    </a>
  );
}
