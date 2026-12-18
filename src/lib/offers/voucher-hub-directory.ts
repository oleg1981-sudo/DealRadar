import {
  partitionCompactHubPromotions,
  type CompactHubPromotionSummary,
} from '@/lib/offers/voucher-hub-cache';
import { slugify } from '@/lib/utils/slug';

export interface VoucherHubDirectoryEntry {
  slug: string;
  name: string;
  activeCount: number;
  revokedCount: number;
  bestTitle: string;
}

/**
 * Groups compact promotion summaries into the merchant voucher hubs the site publishes.
 * The `/de/gutscheine` directory and the `vouchers.xml` sitemap both read this one function, so
 * every listed hub is exactly the set of `/de/gutscheine/<slug>` pages that render as indexable
 * (at least one active or revoked promotion), and the two can never drift apart.
 */
export function buildVoucherHubDirectory(
  promos: readonly CompactHubPromotionSummary[],
  nowMs: number,
  fallbackName: (advertiserId: string) => string = (id) => id,
): VoucherHubDirectoryEntry[] {
  const groupedPromos = new Map<
    string,
    { slug: string; name: string; realName: string | null; rows: CompactHubPromotionSummary[] }
  >();
  for (const p of promos) {
    const key = p.advertiserId || slugify(p.advertiserName || 'merchant');
    const existing = groupedPromos.get(key);
    const realName = p.advertiserName || existing?.realName || null;
    const name = realName || fallbackName(p.advertiserId);
    // Use the stable numeric `advertiserId` as the URL slug whenever `advertiserName` is missing
    // so localized labels like "Händler 42" never generate dead `/gutscheine/handler-42` links.
    const slug = realName ? slugify(realName) : slugify(p.advertiserId || 'merchant');
    if (existing) {
      if (!existing.realName && p.advertiserName) {
        existing.realName = p.advertiserName;
        existing.name = p.advertiserName;
        existing.slug = slugify(p.advertiserName);
      }
      existing.rows.push(p);
    } else {
      groupedPromos.set(key, { slug, name, realName, rows: [p] });
    }
  }

  const byMerchant = new Map<string, VoucherHubDirectoryEntry>();
  for (const group of groupedPromos.values()) {
    if (!group.slug) continue;
    const { active, revoked } = partitionCompactHubPromotions(group.rows, nowMs);
    if (active.length === 0 && revoked.length === 0) continue;
    const meaningfulRevokedTitle =
      revoked[0]?.title && revoked[0].title.trim().toUpperCase() !== (revoked[0].code || '').trim().toUpperCase()
        ? revoked[0].title
        : null;
    const bestTitle = active[0]?.title ?? meaningfulRevokedTitle ?? group.name;
    const prev = byMerchant.get(group.slug);
    if (prev) {
      prev.activeCount += active.length;
      prev.revokedCount += revoked.length;
      if (prev.activeCount > 0 && active[0]?.title) prev.bestTitle = active[0].title;
    } else {
      byMerchant.set(group.slug, {
        slug: group.slug,
        name: group.name,
        activeCount: active.length,
        revokedCount: revoked.length,
        bestTitle,
      });
    }
  }

  return [...byMerchant.values()].sort((a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name));
}
