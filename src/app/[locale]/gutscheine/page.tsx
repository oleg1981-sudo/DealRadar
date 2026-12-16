import type { Metadata } from 'next';
import Link from 'next/link';
import { setRequestLocale } from 'next-intl/server';
import { getAllActiveAndRevokedPromotions } from '@/lib/db/promotions.repo';
import { slugify } from '@/lib/utils/slug';
import { localizedAlternates } from '@/lib/seo/alternates';

export const revalidate = 1800;

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return {
    title: 'Geprüfte Gutscheincodes & widerrufene Rabatte (DACH) | DealRadar',
    description:
      'Nur aktive AWIN-Partnercodes mit echtem Effektivpreis plus transparente Warnung bei widerrufenen Gutscheinen.',
    alternates: localizedAlternates(params.locale, '/gutscheine'),
  };
}

export default async function VouchersDirectoryPage({ params }: Props) {
  setRequestLocale(params.locale);
  const promos = await getAllActiveAndRevokedPromotions();
  const nowMs = Date.now();

  const byMerchant = new Map<
    string,
    { slug: string; name: string; activeCount: number; revokedCount: number; bestTitle: string }
  >();

  for (const p of promos) {
    const name = p.advertiserName || `Händler ${p.advertiserId}`;
    const slug = slugify(name);
    const existing = byMerchant.get(slug) ?? {
      slug,
      name,
      activeCount: 0,
      revokedCount: 0,
      bestTitle: p.title,
    };
    const isExpired = p.endsAt ? Date.parse(p.endsAt) < nowMs : false;
    if (p.status === 'active' && !isExpired) existing.activeCount++;
    if (p.status === 'revoked') existing.revokedCount++;
    byMerchant.set(slug, existing);
  }

  const merchants = [...byMerchant.values()].sort(
    (a, b) => b.activeCount - a.activeCount || a.name.localeCompare(b.name),
  );

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">Gutscheine & Widerruf-Transparenz</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">Geprüfte Gutscheincodes (DACH)</h1>
        <p className="mt-2 text-sm text-zinc-600">
          Alle Rabattcodes stammen aus verifizierten Partner-Feeds und werden bei Händler-Stornierungen sofort als widerrufen markiert.
        </p>
      </header>

      {merchants.length === 0 ? (
        <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-8 text-center text-sm text-zinc-600">
          Aktuell werden die Händler-Promotionen synchronisiert. Schau dir in der Zwischenzeit unsere{' '}
          <Link href={`/${params.locale}/setups`} className="font-semibold text-accent underline">
            kuratierten Hardware-Setups
          </Link>{' '}
          an.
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
                  {m.activeCount} aktiv
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-sm text-zinc-600">{m.bestTitle}</p>
              {m.revokedCount > 0 && (
                <p className="mt-2 text-xs text-zinc-500">{m.revokedCount} widerrufener Code dokumentiert</p>
              )}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
