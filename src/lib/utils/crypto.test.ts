import { describe, it, expect } from 'vitest';
import {
  generateUnsubscribeToken,
  verifyUnsubscribeToken,
  generateConfirmToken,
  verifyConfirmToken,
  timingSafeEqualStr,
} from './crypto';

describe('unsubscribe tokens', () => {
  it('verifies a freshly generated token', () => {
    const tok = generateUnsubscribeToken('User@Example.com', 'kelkoo:123');
    expect(verifyUnsubscribeToken('User@Example.com', 'kelkoo:123', tok)).toBe(true);
  });

  it('is email-case-insensitive (signup lowercases)', () => {
    const tok = generateUnsubscribeToken('user@example.com', 'kelkoo:123');
    expect(verifyUnsubscribeToken('USER@EXAMPLE.COM', 'kelkoo:123', tok)).toBe(true);
  });

  it('rejects a tampered productId', () => {
    const tok = generateUnsubscribeToken('user@example.com', 'kelkoo:123');
    expect(verifyUnsubscribeToken('user@example.com', 'kelkoo:999', tok)).toBe(false);
  });

  it('rejects an empty or malformed token (fails closed)', () => {
    expect(verifyUnsubscribeToken('user@example.com', 'kelkoo:123', '')).toBe(false);
    expect(verifyUnsubscribeToken('user@example.com', 'kelkoo:123', 'not-hex')).toBe(false);
  });
});

describe('timingSafeEqualStr', () => {
  it('returns true for identical strings', () => {
    expect(timingSafeEqualStr('Bearer secret', 'Bearer secret')).toBe(true);
  });

  it('returns false for different strings of equal length', () => {
    expect(timingSafeEqualStr('Bearer secre1', 'Bearer secre2')).toBe(false);
  });

  it('returns false for different lengths', () => {
    expect(timingSafeEqualStr('short', 'longer-string')).toBe(false);
  });

  it('returns false for non-string inputs', () => {
    // @ts-expect-error intentionally passing wrong types
    expect(timingSafeEqualStr(undefined, 'x')).toBe(false);
  });
});

describe('DOI confirm tokens (7-day expiry)', () => {
  it('verifies fresh timestamped confirm tokens and rejects expired (>7d) or tampered tokens', () => {
    const t0 = 1_800_000_000;
    const tok = generateConfirmToken('User@Example.de', 'awin:DE:adv1:1', t0);
    expect(tok).toContain('.');
    expect(verifyConfirmToken('user@example.de', 'awin:DE:adv1:1', tok, t0 + 3600)).toBe(true);
    expect(verifyConfirmToken('user@example.de', 'awin:DE:adv1:1', tok, t0 + 8 * 86_400)).toBe(false);
    expect(verifyConfirmToken('other@example.de', 'awin:DE:adv1:1', tok, t0 + 60)).toBe(false);
  });
});
