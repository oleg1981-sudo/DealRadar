'use client';

import { useEffect, useState } from 'react';

export const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export function isVoucherExpiredAt(
  endsAt: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!endsAt) return false;
  const endMs = Date.parse(endsAt);
  return Number.isFinite(endMs) && endMs <= nowMs;
}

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
  if (typeof document !== 'undefined' && document.body) {
    let ta: HTMLTextAreaElement | null = null;
    try {
      ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      return Boolean(document.execCommand('copy'));
    } catch {
      return false;
    } finally {
      if (ta && ta.parentNode) {
        ta.parentNode.removeChild(ta);
      }
    }
  }
  return false;
}

export function selectElementText(el: Element | null): void {
  if (!el || typeof window === 'undefined' || typeof document === 'undefined') return;
  try {
    const selection = window.getSelection?.();
    if (!selection || typeof document.createRange !== 'function') return;
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // Selection API unavailable in restricted environment.
  }
}

/**
 * Live client-side voucher expiry state with safe 32-bit timer rescheduling
 * (so >24.8-day vouchers never expire early) and visibility/focus re-evaluation
 * (so waking an idle tab immediately retires expired codes).
 */
export function useVoucherExpired(
  endsAt: string | null | undefined,
): [boolean, (expired: boolean) => void] {
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const scheduleCheck = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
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
      if (remainingMs > MAX_SET_TIMEOUT_MS) {
        timer = setTimeout(scheduleCheck, MAX_SET_TIMEOUT_MS);
      } else {
        timer = setTimeout(() => {
          if (Date.now() >= endMs) {
            setExpired(true);
          } else {
            scheduleCheck();
          }
        }, remainingMs);
      }
    };

    scheduleCheck();

    const onResume = () => scheduleCheck();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onResume);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onResume);
    }
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onResume);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onResume);
      }
    };
  }, [endsAt]);

  return [expired, setExpired];
}

export interface LiveDealCtaState {
  activeCode: string | null;
  activeHref: string;
  activeLabel: string;
  activeAnalyticsSource: string;
}

export function resolveLiveDealCtaState(input: {
  voucherCode: string | null;
  voucherExpired: boolean;
  voucherHref: string;
  regularHref: string;
  voucherLabel: string;
  regularLabel: string;
  copiedLabel: string;
  copied: boolean;
  analyticsSource: string;
}): LiveDealCtaState {
  const activeCode = input.voucherCode && !input.voucherExpired ? input.voucherCode : null;
  return {
    activeCode,
    activeHref: activeCode ? input.voucherHref : input.regularHref,
    activeLabel: activeCode ? (input.copied ? input.copiedLabel : input.voucherLabel) : input.regularLabel,
    activeAnalyticsSource: activeCode ? 'voucher' : input.analyticsSource,
  };
}

export function resolveMerchantHubCardState(input: {
  formattedEffectivePrice: string;
  formattedBasePrice: string;
  hasVoucherDiscount: boolean;
  voucherCode: string | null;
  voucherExpired: boolean;
  voucherHref: string;
  regularHref: string;
  voucherLabel: string;
  regularLabel: string;
  copiedLabel: string;
  copied: boolean;
}) {
  const voucherActive = Boolean(input.voucherCode && !input.voucherExpired);
  const showDiscountedPrice = voucherActive && input.hasVoucherDiscount;
  return {
    voucherActive,
    displayPrice: showDiscountedPrice ? input.formattedEffectivePrice : input.formattedBasePrice,
    showStrikeBasePrice: showDiscountedPrice && input.formattedEffectivePrice !== input.formattedBasePrice,
    cta: resolveLiveDealCtaState({
      voucherCode: input.voucherCode,
      voucherExpired: input.voucherExpired,
      voucherHref: input.voucherHref,
      regularHref: input.regularHref,
      voucherLabel: input.voucherLabel,
      regularLabel: input.regularLabel,
      copiedLabel: input.copiedLabel,
      copied: input.copied,
      analyticsSource: 'voucher_hub_product',
    }),
  };
}
