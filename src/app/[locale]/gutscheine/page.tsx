import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_cache } from 'next/cache';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { getAllActiveAndRevokedPromotionsResult, type MerchantPromotion } from '@/lib/db/promotions.repo';
import { supabaseConfigured } from '@/lib/db/supabase';
import { partitionMerchantVoucherPromotions } from '@/lib/offers/voucher-hub';
import { slugify } from '@/lib/utils/slug';
import { siteUrl } from '@/lib/utils/site-url';

export const dynamic = 'force-dynamic';

// Cache ONLY healthy (`ok: true`) raw promotion reads for 180s to prevent per-request full-table amplification,
// while throwing on `!ok` (never caching failures) and keeping `Date.now()` expiry filtering dynamic per request.
async function readHealthyAllPromotions(): Promise<MerchantPromotion[]> {
  const res = await getAllActiveAndRevokedPromotionsResult();
  if (!res.ok) {
    throw new Error('[vouchers-hub] promotions query failed');
  }
  return res.promotions;
}

const getCachedHealthyAllPromotions = unstable_cache(
  readHealthyAllPromotions,
  ['vouchers-hub-all-promotions'],
  { revalidate: 180, tags: ['promotions'] },
);

async function loadAllPromotionsForHub(): Promise<MerchantPromotion[]> {
  if (!supabaseConfigured()) {
    return (await getAllActiveAndRevokedPromotionsResult()).promotions;
  }
  try {
    return await getCachedHealthyAllPromotions();
  } catch (err) {
    if (err instanceof Error && err.message.includes('incrementalCache missing')) {
      return readHealthyAllPromotions();
    }
    throw err;
  }
}

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/gutscheine` },
  };
}

export default async function VouchersDirectoryPage({ params }: Props) {
  headers();
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'vouchersHub' });
  const promos = await loadAllPromotionsForHub();
  const nowMs = Date.now();

  const groupedPromos = new Map<
    string,
    { slug: string; name: string; realName: string | null; rows: MerchantPromotion[] }
  >();
  for (const p of promos) {
    const key = p.advertiserId || slugify(p.advertiserName || 'merchant');
    const existing = groupedPromos.get(key);
    const realName = p.advertiserName || existing?.realName || null;
    const name = realName || t('merchantFallback', { id: p.advertiserId });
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

  const byMerchant = new Map<
    string,
    { slug: string; name: string; activeCount: number; revokedCount: number; bestTitle: string }
  >();

  for (const group of groupedPromos.values()) {
    const { active, revoked } = partitionMerchantVoucherPromotions(group.rows, nowMs);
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

  const merchants = [...byMerchant.values()].sort(
    (a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name),
  );

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t('subtitle')}</p>
      </header>

      {merchants.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-8 text-center text-sm text-zinc-600">
          {t.rich('emptyState', {
            link: (chunks) => (
              <Link href={`/${params.locale}/setups`} className="font-semibold text-accent underline">
                {chunks}
              </Link>
            ),
          })}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {merchants.map((m) => (
            <Link
              key={m.slug}
              href={`/${params.locale}/gutscheine/${m.slug}`}
              className="rounded-2xl border border-zinc-200 bg-white p-5 transition hover:border-accent"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-lg font-bold text-zinc-900">{m.name}</h2>
                <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                  {t('activeCount', { count: m.activeCount })}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-sm text-zinc-600">{m.bestTitle}</p>
              {m.revokedCount > 0 && (
                <p className="mt-2 text-xs text-zinc-500">{t('revokedCount', { count: m.revokedCount })}</p>
              )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
