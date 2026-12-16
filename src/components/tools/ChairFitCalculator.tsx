'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { CHAIR_SPECS, evaluateChairFit } from '@/lib/tools/chair-specs';
import { formatPrice } from '@/lib/utils/format';
import { SponsoredBadge } from '@/components/deals/SponsoredBadge';

export interface LiveChairOffer {
  searchKey: string;
  slug: string;
  title: string;
  effectivePrice: number;
  currency: string;
  voucherCode: string | null;
}

export function ChairFitCalculator({
  locale,
  liveOffers,
}: {
  locale: string;
  liveOffers: LiveChairOffer[];
}) {
  const [deskClearanceCm, setDeskClearanceCm] = useState(66);
  const [userHeightCm, setUserHeightCm] = useState(178);
  const [deskDepthCm, setDeskDepthCm] = useState(75);

  const results = useMemo(
    () => evaluateChairFit({ deskClearanceCm, userHeightCm, deskDepthCm }, CHAIR_SPECS),
    [deskClearanceCm, userHeightCm, deskDepthCm],
  );

  const findOfferFor = (searchQuery: string): LiveChairOffer | undefined => {
    const tokens = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);
    return liveOffers.find((o) => tokens.every((t) => o.title.toLowerCase().includes(t)));
  };

  return (
    <div className="space-y-8">
      <div className="grid gap-6 rounded-2xl border border-zinc-200 bg-zinc-50 p-6 sm:grid-cols-3">
        <label className="block text-sm">
          <span className="font-semibold text-zinc-900">Tisch-Unterkante: {deskClearanceCm} cm</span>
          <input
            type="range"
            min={58}
            max={82}
            value={deskClearanceCm}
            onChange={(e) => setDeskClearanceCm(Number(e.target.value))}
            className="mt-2 w-full accent-orange-600"
          />
          <span className="mt-1 block text-xs text-zinc-500">Boden bis Unterseite Tischplatte / Zarge</span>
        </label>

        <label className="block text-sm">
          <span className="font-semibold text-zinc-900">Körpergröße: {userHeightCm} cm</span>
          <input
            type="range"
            min={150}
            max={205}
            value={userHeightCm}
            onChange={(e) => setUserHeightCm(Number(e.target.value))}
            className="mt-2 w-full accent-orange-600"
          />
          <span className="mt-1 block text-xs text-zinc-500">Für Sitzhöhe (~25,5% Körpergröße) & Rückenlehne</span>
        </label>

        <label className="block text-sm">
          <span className="font-semibold text-zinc-900">Schreibtisch-Tiefe: {deskDepthCm} cm</span>
          <input
            type="range"
            min={50}
            max={100}
            value={deskDepthCm}
            onChange={(e) => setDeskDepthCm(Number(e.target.value))}
            className="mt-2 w-full accent-orange-600"
          />
          <span className="mt-1 block text-xs text-zinc-500">Beinfreiheit unter dem Schreibtisch</span>
        </label>
      </div>

      <div className="space-y-4">
        {results.map(({ spec, fitsUnderDesk, clearanceDeltaCm, ergoSeatMatch, heightMatch, depthFit }) => {
          const offer = findOfferFor(spec.searchQuery);
          return (
            <div
              key={spec.id}
              className={`rounded-2xl border p-5 transition ${
                fitsUnderDesk ? 'border-emerald-200 bg-white' : 'border-zinc-200 bg-zinc-50/70 opacity-80'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        fitsUnderDesk ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                      }`}
                    >
                      {fitsUnderDesk
                        ? `Passt unter Tisch (+${clearanceDeltaCm} cm Spielraum)`
                        : `Armlehne klemmt (${clearanceDeltaCm} cm)`}
                    </span>
                    <span className="text-xs font-medium text-zinc-500">{spec.brand}</span>
                  </div>
                  <h2 className="mt-2 text-lg font-bold text-zinc-900">{spec.name}</h2>
                  <p className="mt-1 text-sm text-zinc-600">{spec.notesDe}</p>
                  <ul className="mt-3 flex flex-wrap gap-3 text-xs text-zinc-600">
                    <li>Armlehne: {spec.armrestMinCm}–{spec.armrestMaxCm} cm</li>
                    <li>Sitzhöhe: {spec.seatHeightMinCm}–{spec.seatHeightMaxCm} cm {ergoSeatMatch ? '✓' : '·'}</li>
                    <li>Größe: {spec.recommendedMinHeightCm}–{spec.recommendedMaxHeightCm} cm {heightMatch ? '✓' : '·'}</li>
                    <li>Tiefe ab {spec.seatDepthCm + 8} cm {depthFit ? '✓' : '·'}</li>
                  </ul>
                </div>

                <div className="flex flex-col items-end gap-2">
                  {offer ? (
                    <>
                      <div className="text-right">
                        <span className="text-xl font-bold text-zinc-900">
                          {formatPrice(offer.effectivePrice, offer.currency, locale)}
                        </span>
                        {offer.voucherCode && (
                          <p className="text-xs font-medium text-amber-700">Mit Code {offer.voucherCode}</p>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <SponsoredBadge />
                        <Link
                          href={`/${locale}/deal/${offer.slug}`}
                          className="rounded-lg border border-zinc-200 px-3 py-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                        >
                          Preisverlauf
                        </Link>
                        <a
                          href={`/go/${encodeURIComponent(offer.slug)}?c=tool`}
                          target="_blank"
                          rel="noopener noreferrer nofollow sponsored"
                          className="rounded-lg bg-accent-hover px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-deep"
                        >
                          Zum Angebot
                        </a>
                      </div>
                    </>
                  ) : (
                    <Link
                      href={`/${locale}/search?q=${encodeURIComponent(spec.brand)}`}
                      className="rounded-lg border border-zinc-200 px-3.5 py-2 text-xs font-semibold text-zinc-800 hover:bg-zinc-100"
                    >
                      Aktuelle {spec.brand}-Angebote prüfen
                    </Link>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
