import type { Metadata } from 'next';
import Link from 'next/link';
import { setRequestLocale } from 'next-intl/server';
import { CURATED_SETUPS } from '@/lib/tools/setups';
import { localizedAlternates } from '@/lib/seo/alternates';

export const revalidate = 3600;

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return {
    title: 'Geprüfte Hardware-Setups & Live-Preislisten (DACH) | DealRadar',
    description:
      'Gepflegte Hardware-Konfigurationen (UGREEN NASync, Hollyland Audio, Renogy LiFePO4, Ergonomie) mit verifizierten DACH-Preisen und Einbettungs-Widget.',
    alternates: localizedAlternates(params.locale, '/setups'),
  };
}

export default function SetupsIndexPage({ params }: Props) {
  setRequestLocale(params.locale);

  return (
    <div className="mx-auto max-w-4xl px-4 py-10">
      <header className="mb-8">
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">Kuratierte Konfigurationen & Embeds</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">Hardware-Setups mit Live-Preisen</h1>
        <p className="mt-2 text-sm text-zinc-600">
          Jede Setup-Seite bündelt verifizierte Händlerpreise, autorisierte AWIN-Gutscheine und ein kostenfreies HTML-Widget für Blogs & Videos.
        </p>
      </header>

      <div className="grid gap-5 sm:grid-cols-2">
        {CURATED_SETUPS.map((s) => (
          <Link
            key={s.slug}
            href={`/${params.locale}/setups/${s.slug}`}
            className="rounded-2xl border border-zinc-200 bg-white p-6 transition hover:border-accent"
          >
            <span className="text-xs font-medium text-zinc-500">{s.audience}</span>
            <h2 className="mt-1 text-lg font-bold text-zinc-900">{s.title}</h2>
            <p className="mt-2 text-sm text-zinc-600">{s.subtitle}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}
