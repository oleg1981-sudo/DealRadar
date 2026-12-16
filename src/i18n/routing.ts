import { defineRouting } from 'next-intl/routing';
import { createNavigation } from 'next-intl/navigation';

export const LOCALES = ['en', 'de', 'fr', 'es', 'it', 'pl', 'nl', 'pt', 'sv', 'ro', 'da', 'fi', 'no'] as const;
export type Locale = (typeof LOCALES)[number];

export const routing = defineRouting({
  locales: LOCALES,
  defaultLocale: 'en',
  // Accept-Language auto-detection is on by default in the next-intl middleware.
  localePrefix: 'always', // URL structure: /[locale]/...
  // Emit canonical + hreflang exclusively via page metadata so paginated (?page=N),
  // faceted (noindex), and contentLocale-canonicalized PDPs never clash with HTTP headers.
  alternateLinks: false,
});

export const { Link, redirect, usePathname, useRouter } = createNavigation(routing);
