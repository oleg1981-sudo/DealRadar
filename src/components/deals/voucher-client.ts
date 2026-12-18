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

/**
 * Synchronous selection-based copy. Runs entirely inside the click handler's user activation, before a
 * `target="_blank"` navigation moves focus to the merchant tab, which is what makes it reliable on iOS
 * Safari and in-app webviews where the asynchronous Clipboard API can reject once the document loses focus.
 */
function copyViaSelection(code: string): boolean {
  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return false;
  const previouslyFocused = (document.activeElement as HTMLElement | null | undefined) ?? null;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement('textarea');
    ta.value = code;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    // 16px prevents iOS Safari from zooming while the hidden field holds focus.
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, code.length);
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (ta && ta.parentNode) {
      ta.parentNode.removeChild(ta);
    }
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
      try {
        previouslyFocused.focus({ preventScroll: true });
      } catch {
        // Focus restoration is best-effort.
      }
    }
  }
}

/**
 * Copies a voucher code from inside a click handler. Call it synchronously in the handler (never after an
 * `await`): the selection copy completes immediately, and the Clipboard API fallback is started while the
 * document still holds focus and transient user activation.
 */
export function copyCodeToClipboard(code: string): Promise<boolean> {
  if (!code) return Promise.resolve(false);
  if (copyViaSelection(code)) return Promise.resolve(true);
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      return navigator.clipboard.writeText(code).then(
        () => true,
        () => false,
      );
    } catch {
      return Promise.resolve(false);
    }
  }
  return Promise.resolve(false);
}

const TERTIARY_ATTRIBUTION_PARAMS = ['clickref3', 'custom3', 'epi3', 'subid3'] as const;

/**
 * Re-targets an outbound link while keeping the consent-gated analytics attribution parameters that
 * `Analytics.tsx` appended to it during the capture phase of the same click.
 */
export function retargetPreservingAttribution(fromHref: string, toHref: string): string {
  try {
    const origin = typeof window !== 'undefined' && window.location ? window.location.origin : 'https://dealradar.me';
    const from = new URL(fromHref, origin);
    const to = new URL(toHref, origin);
    for (const key of TERTIARY_ATTRIBUTION_PARAMS) {
      const value = from.searchParams.get(key);
      if (value && !to.searchParams.has(key)) to.searchParams.set(key, value);
    }
    return to.toString();
  } catch {
    return toHref;
  }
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
