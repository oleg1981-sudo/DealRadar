import type { MerchantPromotion } from '@/lib/db/promotions.repo';

const PUBLISHER_NOTICE_RE =
  /(?:\bnew\s+tracking\s+links?\b|\btracking[-\s]*links?\b.*\buse\s+this\b|\buse\s+this\s+tracking\b|\bupdate\s+your\s+(?:tracking\s+)?links?\b|\baffiliate[-\s]*partner\s+update\b|\bnew\s+banners?\s+(?:available|uploaded|online)\b|\bneue\s+werbemittel\b|\bbanner[-\s]*update\b|\bcommission\s+(?:increase|update)\b|\bprovisions[-\s]*erh(?:[öo]|oe)hung\b|\bdeeplink[-\s]*generator\b)/i;

const CODELESS_SIGNUP_GATE_RE =
  /\b(?:newsletter[-\s]*(?:anmeldung|registrierung|abo\w*)|bei\s+anmeldung\s+zum\s+newsletter|sign\s*up\s+for\s+(?:our\s+)?newsletter|neukund\w*|first[-\s]+order)\b/i;

export function isPublisherInternalNotice(p: Pick<MerchantPromotion, 'title' | 'description' | 'terms'>): boolean {
  const hay = `${p.title || ''} ${p.description || ''} ${p.terms || ''}`;
  return PUBLISHER_NOTICE_RE.test(hay);
}

/**
 * Determines whether a promotion record is a genuine shopper-facing voucher or
 * quantifiable promotional offer (excluding internal publisher tracking-link
 * notices and unquantified/signup-gated blurbs).
 */
export function isShopperOfferPromotion(p: MerchantPromotion): boolean {
  if (!p.title || !p.title.trim()) return false;
  if (isPublisherInternalNotice(p)) return false;

  const hasCode = Boolean(p.code && p.code.trim());
  if (hasCode) return true;

  const fullText = `${p.title} ${p.description || ''} ${p.terms || ''}`;
  if (CODELESS_SIGNUP_GATE_RE.test(fullText)) return false;

  const hasQuantifiedDiscount =
    (p.discountType === 'percentage' && p.discountValue != null && p.discountValue > 0 && p.discountValue <= 70) ||
    (p.discountType === 'fixed' && p.discountValue != null && p.discountValue > 0) ||
    p.discountType === 'free_shipping';
  return hasQuantifiedDiscount;
}

export function partitionMerchantVoucherPromotions(matched: MerchantPromotion[], nowMs: number) {
  const revoked = matched.filter((p) => p.status === 'revoked' && !isPublisherInternalNotice(p));
  // Scope revocations by advertiserId:CODE so two advertisers sharing a slug never suppress each other's active codes.
  const revokedKeys = new Set(
    revoked
      .filter((p) => Boolean(p.code && p.code.trim()))
      .map((p) => `${p.advertiserId || ''}:${p.code!.trim().toUpperCase()}`),
  );
  const active = matched.filter(
    (p) =>
      p.status === 'active' &&
      isShopperOfferPromotion(p) &&
      (p.currency || 'EUR').trim().toUpperCase() === 'EUR' &&
      (!p.code || !revokedKeys.has(`${p.advertiserId || ''}:${p.code.trim().toUpperCase()}`)) &&
      (!p.startsAt || !Number.isFinite(Date.parse(p.startsAt)) || Date.parse(p.startsAt) <= nowMs) &&
      (!p.endsAt || !Number.isFinite(Date.parse(p.endsAt)) || Date.parse(p.endsAt) > nowMs),
  );
  // Put redeemable code vouchers ahead of code-less editorial sale campaigns.
  active.sort((a, b) => Number(Boolean(b.code?.trim())) - Number(Boolean(a.code?.trim())));
  return { active, revoked, revokedCodes: revokedKeys };
}
