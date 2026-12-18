import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gaPromoItemAttr } from '@/lib/analytics/items';

// Minimal deterministic React hook harness for Node Vitest (no jsdom required).
const hookState = vi.hoisted(() => ({
  states: [] as unknown[],
  stateIdx: 0,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.stateIdx++;
      if (!(idx in hookState.states)) {
        hookState.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.states[idx] =
          typeof next === 'function' ? (next as (prev: T) => T)(hookState.states[idx] as T) : next;
      };
      return [hookState.states[idx] as T, setState] as const;
    },
    useEffect: (fn: () => void | (() => void)) => {
      hookState.effects.push(fn);
    },
  };
});

import {
  copyCodeToClipboard,
  isVoucherExpiredAt,
  MAX_SET_TIMEOUT_MS,
  resolveLiveDealCtaState,
  resolveMerchantHubCardState,
  retargetPreservingAttribution,
  useVoucherExpired,
} from './voucher-client';

function resetHooks() {
  for (const c of hookState.cleanups) c();
  hookState.cleanups = [];
  hookState.states = [];
  hookState.effects = [];
  hookState.stateIdx = 0;
}

function runHookWithEffects<T>(fn: () => T): T {
  hookState.stateIdx = 0;
  hookState.effects = [];
  const res = fn();
  for (const eff of hookState.effects) {
    const cleanup = eff();
    if (typeof cleanup === 'function') hookState.cleanups.push(cleanup);
  }
  return res;
}

function rerenderHook<T>(fn: () => T): T {
  hookState.stateIdx = 0;
  hookState.effects = [];
  return fn();
}

describe('Voucher client expiry, clipboard cleanup, synchronized CTA/price state, and promo analytics', () => {
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origNav = globalThis.navigator;

  beforeEach(() => {
    vi.useFakeTimers();
    resetHooks();
  });

  afterEach(() => {
    resetHooks();
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true, writable: true });
  });

  it('reschedules >24.8-day timers cleanly without premature expiry and re-checks on visibilitychange / focus', () => {
    const startMs = Date.parse('2026-12-01T00:00:00.000Z');
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const endsAt = new Date(startMs + thirtyDaysMs).toISOString();
    vi.setSystemTime(startMs);

    const docListeners = new Map<string, Set<() => void>>();
    Object.defineProperty(globalThis, 'document', {
      value: {
        addEventListener: (ev: string, cb: () => void) => {
          if (!docListeners.has(ev)) docListeners.set(ev, new Set());
          docListeners.get(ev)!.add(cb);
        },
        removeEventListener: (ev: string, cb: () => void) => docListeners.get(ev)?.delete(cb),
      },
      configurable: true,
      writable: true,
    });

    const useEvalHook = () => useVoucherExpired(endsAt);
    expect(runHookWithEffects(useEvalHook)[0]).toBe(false);

    // Advance by MAX_SET_TIMEOUT_MS (~24.85 days): 444,516,353 ms remain -> MUST NOT expire yet!
    vi.advanceTimersByTime(MAX_SET_TIMEOUT_MS);
    expect(rerenderHook(useEvalHook)[0]).toBe(false);

    // Advance past the remaining 5.15 days -> MUST expire now!
    vi.advanceTimersByTime(thirtyDaysMs - MAX_SET_TIMEOUT_MS + 10);
    expect(rerenderHook(useEvalHook)[0]).toBe(true);

    // Visibility resume immediately retires a voucher whose clock jumped past endsAt while suspended
    resetHooks();
    vi.setSystemTime(startMs);
    const shortEndsAt = new Date(startMs + 60_000).toISOString();
    const useEvalShort = () => useVoucherExpired(shortEndsAt);
    expect(runHookWithEffects(useEvalShort)[0]).toBe(false);
    vi.setSystemTime(startMs + 60_001);
    for (const cb of docListeners.get('visibilitychange') ?? []) cb();
    expect(rerenderHook(useEvalShort)[0]).toBe(true);
  });

  it('detects expiry 1ms past endsAt synchronously and reverts BOTH price and button label/URL together', () => {
    const startMs = Date.parse('2026-12-18T12:00:00.000Z');
    const endsAt = new Date(startMs + 5000).toISOString();
    expect(isVoucherExpiredAt(endsAt, startMs + 4999)).toBe(false);
    expect(isVoucherExpiredAt(endsAt, startMs + 5000)).toBe(true);
    expect(isVoucherExpiredAt(endsAt, startMs + 5001)).toBe(true);

    const activeCta = resolveLiveDealCtaState({
      voucherCode: 'SAVE',
      voucherExpired: false,
      voucherHref: 'https://dealradar.me/go/slug?c=voucher',
      regularHref: 'https://dealradar.me/go/slug?c=web',
      voucherLabel: 'Code kopieren & zum Shop',
      regularLabel: 'Zu Shop DE',
      copiedLabel: 'Code kopiert',
      copied: false,
      analyticsSource: 'pdp',
    });
    expect(activeCta).toEqual({
      activeCode: 'SAVE',
      activeHref: 'https://dealradar.me/go/slug?c=voucher',
      activeLabel: 'Code kopieren & zum Shop',
      activeAnalyticsSource: 'voucher',
    });

    const expiredCta = resolveLiveDealCtaState({
      voucherCode: 'SAVE',
      voucherExpired: true,
      voucherHref: 'https://dealradar.me/go/slug?c=voucher',
      regularHref: 'https://dealradar.me/go/slug?c=web',
      voucherLabel: 'Code kopieren & zum Shop',
      regularLabel: 'Zu Shop DE',
      copiedLabel: 'Code kopiert',
      copied: false,
      analyticsSource: 'pdp',
    });
    expect(expiredCta).toEqual({
      activeCode: null,
      activeHref: 'https://dealradar.me/go/slug?c=web',
      activeLabel: 'Zu Shop DE',
      activeAnalyticsSource: 'pdp',
    });

    const activeCard = resolveMerchantHubCardState({
      formattedEffectivePrice: '90,00 €',
      formattedBasePrice: '100,00 €',
      hasVoucherDiscount: true,
      voucherCode: 'SOFA10',
      voucherExpired: false,
      voucherHref: 'https://dealradar.me/go/sofa?c=voucher',
      regularHref: 'https://dealradar.me/go/sofa?c=web',
      voucherLabel: 'Code kopieren & zum Shop',
      regularLabel: 'Zum Angebot',
      copiedLabel: 'Code kopiert',
      copied: false,
    });
    expect(activeCard.displayPrice).toBe('90,00 €');
    expect(activeCard.showStrikeBasePrice).toBe(true);
    expect(activeCard.cta.activeLabel).toBe('Code kopieren & zum Shop');

    const expiredCard = resolveMerchantHubCardState({
      formattedEffectivePrice: '90,00 €',
      formattedBasePrice: '100,00 €',
      hasVoucherDiscount: true,
      voucherCode: 'SOFA10',
      voucherExpired: true,
      voucherHref: 'https://dealradar.me/go/sofa?c=voucher',
      regularHref: 'https://dealradar.me/go/sofa?c=web',
      voucherLabel: 'Code kopieren & zum Shop',
      regularLabel: 'Zum Angebot',
      copiedLabel: 'Code kopiert',
      copied: false,
    });
    expect(expiredCard.displayPrice).toBe('100,00 €');
    expect(expiredCard.showStrikeBasePrice).toBe(false);
    expect(expiredCard.cta.activeLabel).toBe('Zum Angebot');
    expect(expiredCard.cta.activeHref).toBe('https://dealradar.me/go/sofa?c=web');
    expect(expiredCard.cta.activeCode).toBeNull();
  });

  it('cleans up temporary textarea even when execCommand throws and emits non-fabricated promo analytics metadata', async () => {
    const appended: unknown[] = [];
    const body = {
      appendChild: (node: { parentNode: unknown }) => {
        node.parentNode = body;
        appended.push(node);
      },
      removeChild: (node: { parentNode: unknown }) => {
        const idx = appended.indexOf(node);
        if (idx >= 0) appended.splice(idx, 1);
        node.parentNode = null;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('clipboard denied');
          },
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        body,
        createElement: () => ({
          value: '',
          style: {},
          parentNode: null,
          setAttribute: () => {},
          focus: () => {},
          select: () => {},
        }),
        execCommand: () => {
          throw new Error('execCommand crashed');
        },
      },
      configurable: true,
      writable: true,
    });

    const copied = await copyCodeToClipboard('FAILSAFE');
    expect(copied).toBe(false);
    expect(appended).toHaveLength(0); // textarea cleaned up in finally

    const promoAttr = JSON.parse(
      gaPromoItemAttr({ promotionId: '4082575', title: '10% Rabatt auf alles', currency: 'EUR' }, 'Evercross'),
    );
    expect(promoAttr).toEqual({
      item_id: 'promo:4082575',
      item_name: '10% Rabatt auf alles',
      item_brand: 'Evercross',
      item_category: 'voucher',
      affiliate_network: 'awin',
      currency: 'EUR',
    });
    expect('price' in promoAttr).toBe(false);
  });

  it('copies synchronously inside the click before the async Clipboard API, and keeps attribution when re-targeting', async () => {
    const calls: string[] = [];
    const body = {
      appendChild: (node: { parentNode: unknown }) => {
        node.parentNode = body;
      },
      removeChild: (node: { parentNode: unknown }) => {
        node.parentNode = null;
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async () => { calls.push('clipboard'); } } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'document', {
      value: {
        body,
        activeElement: null,
        createElement: () => ({
          value: '',
          style: {},
          parentNode: null,
          setAttribute: () => {},
          focus: () => {},
          select: () => {},
          setSelectionRange: () => {},
        }),
        execCommand: () => {
          calls.push('execCommand');
          return true;
        },
      },
      configurable: true,
      writable: true,
    });
    // The synchronous copy has already happened by the time the call returns (no await needed).
    const pending = copyCodeToClipboard('SYNC1');
    expect(calls).toEqual(['execCommand']);
    expect(await pending).toBe(true);

    expect(
      retargetPreservingAttribution(
        'https://dealradar.me/go/slug?c=voucher&clickref3=GA1.1.123.456_789',
        'https://dealradar.me/go/slug?c=web',
      ),
    ).toBe('https://dealradar.me/go/slug?c=web&clickref3=GA1.1.123.456_789');
    expect(retargetPreservingAttribution('https://dealradar.me/go/slug?c=voucher', '/go/slug?c=web')).toBe(
      'https://dealradar.me/go/slug?c=web',
    );
  });
});
