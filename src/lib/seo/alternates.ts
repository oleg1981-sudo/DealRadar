import { LOCALES, routing } from '@/i18n/routing';
import { siteUrl } from '@/lib/utils/site-url';

/**
 * Build consistent canonical + hreflang alternates for pages whose copy is
 * genuinely localized per locale (home, categories, legal pages).
 * Pass `path` as `''` for home or `'/imprint'`, `'/category/electronics'`, etc.
 */
export function localizedAlternates(locale: string, path: string, query = '') {
  const base = siteUrl();
  const suffix = `${path}${query}`;
  const canonical = `${base}/${locale}${suffix}`;
  const languages: Record<string, string> = Object.fromEntries(
    LOCALES.map((l) => [l, `${base}/${l}${suffix}`]),
  );
  languages['x-default'] = `${base}/${routing.defaultLocale}${suffix}`;
  return { canonical, languages };
}
