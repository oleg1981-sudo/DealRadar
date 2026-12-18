import type { MerchantPromotion } from '@/lib/db/promotions.repo';
import {
  hasUnverifiableOversizedTerms,
  isForeignRestrictedEurPromo,
  isRestrictedPromotionOrProduct,
  MULTI_BUY_BUNDLE_RE,
  NEW_CUSTOMER_ONLY_RE,
  resolveEffectivePromoCommercials,
} from '@/lib/offers/resolve-verified-offer';

const PUBLISHER_NOTICE_RE =
  /(?:\bnew\s+tracking\s+links?\b|\btracking[-\s]*links?\b.*\buse\s+this\b|\buse\s+this\s+tracking\b|\bupdate\s+your\s+(?:tracking\s+)?links?\b|\baffiliate[-\s]*partner\s+update\b|\bnew\s+banners?\s+(?:available|uploaded|online)\b|\bneue\s+werbemittel\b|\bbanner[-\s]*update\b|\bcommission\s+(?:increase|update)\b|\bprovisions[-\s]*erh(?:[öo]|oe)hung\b|\bdeeplink[-\s]*generator\b)/i;

export function isPublisherInternalNotice(p: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>): boolean {
  const hay = `${p.title || ''}\n${p.description || ''}\n${p.terms || ''}`;
  return PUBLISHER_NOTICE_RE.test(hay);
}

/**
 * Determines whether a promotion record is a genuine shopper-facing voucher or
 * quantifiable promotional offer (excluding internal publisher tracking-link
 * notices and unquantified/signup-gated/multi-buy blurbs).
 */
export function isShopperOfferPromotion(p: MerchantPromotion): boolean {
  if (!p.title || !p.title.trim()) return false;
  if (isPublisherInternalNotice(p)) return false;
  if (hasUnverifiableOversizedTerms(p)) return false;
  if (isRestrictedPromotionOrProduct(p.title, p.description)) return false;

  const fullText = [p.title, p.description || '', p.terms || ''].filter(Boolean).join('\n');
  if (isForeignRestrictedEurPromo(p, fullText)) {
    return false;
  }
  // Apply shared newsletter / new-customer / multi-buy exclusions to BOTH coded and codeless promotions
  // so restricted codes never inflate active voucher counts or display as generally eligible offers.
  if (NEW_CUSTOMER_ONLY_RE.test(fullText) || MULTI_BUY_BUNDLE_RE.test(fullText)) {
    return false;
  }

  const commercials = resolveEffectivePromoCommercials(p);
  if (!commercials.eligible) {
    return false;
  }

  const hasCode = Boolean(p.code && p.code.trim());
  if (hasCode) return true;

  const hasQuantifiedDiscount =
    (commercials.discountType === 'percentage' &&
      commercials.discountValue != null &&
      commercials.discountValue > 0 &&
      commercials.discountValue <= 70) ||
    (commercials.discountType === 'fixed' && commercials.discountValue != null && commercials.discountValue > 0) ||
    commercials.discountType === 'free_shipping';
  return hasQuantifiedDiscount;
}

export function dedupeRevokedPromotions(rows: MerchantPromotion[]): {
  revoked: MerchantPromotion[];
  revokedCodes: Set<string>;
} {
  const rawRevoked = rows.filter((p) => p.status === 'revoked' && !isPublisherInternalNotice(p));
  const revokedKeys = new Set<string>();
  const byKey = new Map<string, MerchantPromotion>();
  for (const p of rawRevoked) {
    const codeUpper = p.code?.trim().toUpperCase() || '';
    if (codeUpper) {
      const key = `${p.advertiserId || ''}:${codeUpper}`;
      revokedKeys.add(key);
      const prev = byKey.get(key);
      const isTombstone = p.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(p.title || '');
      const prevIsTombstone =
        prev != null &&
        (prev.source === 'revocation_tombstone' || /^code\s+.+\s+cancelled$/i.test(prev.title || ''));
      if (!prev || (prevIsTombstone && !isTombstone)) {
        // Strip legacy English tombstone prose ("Code X cancelled") so non-English hubs never render untranslated English.
        const sanitized = isTombstone ? { ...p, title: codeUpper, description: null } : p;
        byKey.set(key, sanitized);
      }
    } else {
      byKey.set(`id:${p.promotionId}`, p);
    }
  }
  return { revoked: [...byKey.values()], revokedCodes: revokedKeys };
}

export function partitionMerchantVoucherPromotions(matched: MerchantPromotion[], nowMs: number) {
  const { revoked, revokedCodes } = dedupeRevokedPromotions(matched);
  const active = matched.filter(
    (p) =>
      p.status === 'active' &&
      isShopperOfferPromotion(p) &&
      (p.currency || 'EUR').trim().toUpperCase() === 'EUR' &&
      (!p.code || !revokedCodes.has(`${p.advertiserId || ''}:${p.code.trim().toUpperCase()}`)) &&
      (!p.startsAt || !Number.isFinite(Date.parse(p.startsAt)) || Date.parse(p.startsAt) <= nowMs) &&
      (!p.endsAt || !Number.isFinite(Date.parse(p.endsAt)) || Date.parse(p.endsAt) > nowMs),
  );
  // Put redeemable code vouchers ahead of code-less editorial sale campaigns.
  active.sort((a, b) => Number(Boolean(b.code?.trim())) - Number(Boolean(a.code?.trim())));
  return { active, revoked, revokedCodes };
}
