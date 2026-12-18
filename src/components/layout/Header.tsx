import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/routing';
import { SearchBar } from '@/components/search/SearchBar';
import { LocationPicker } from './LocationPicker';
import { Radar, Ticket } from 'lucide-react';

/** Top bar: logo (left), search (center), voucher hub + location/language picker (right).
 *  Language moved INTO LocationPicker — it used to be a separate control here
 *  on desktop and in the footer on mobile, i.e. at the bottom of the page.
 *  The voucher hub link lives here (not only in the footer) because verified
 *  codes are the main reason a shopper returns before checking out. */
export function Header() {
  const t = useTranslations('footer');
  return (
    <header className="sticky top-0 z-40 border-b border-zinc-100 bg-white/95 backdrop-blur">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-3 px-4">
        <Link href="/" className="flex shrink-0 items-center gap-1.5" aria-label="DealRadar — home">
          <Radar className="h-6 w-6 text-accent" aria-hidden />
          <span className="hidden text-lg font-semibold tracking-tight sm:inline">
            Deal<span className="text-accent">Radar</span>
          </span>
        </Link>

        <div className="flex flex-1 justify-center">
          <SearchBar />
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Link
            href="/gutscheine"
            className="inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-accent-soft hover:text-accent-hover"
            aria-label={t('vouchers')}
          >
            <Ticket className="h-4 w-4 text-accent" aria-hidden />
            <span className="hidden md:inline">{t('vouchers')}</span>
          </Link>
          <LocationPicker />
        </div>
      </div>
    </header>
  );
}
