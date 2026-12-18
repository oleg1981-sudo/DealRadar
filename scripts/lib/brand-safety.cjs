// Product- and promotion-level brand-safety policy shared by the feed ingest, the promotion pipeline,
// the web app, and (as the identical regex source) the `public.deals` database trigger.
//
// Programme-level blocking (scripts/awin-programmes-sync.cjs) keeps restricted ADVERTISERS out, but a joined,
// legitimate merchant (e.g. an online pharmacy) can still list restricted ITEMS: CBD/cannabis products,
// nicotine and vaping goods, tobacco, or adult items. Those must never be published or promoted here.
//
// The pattern is written once in a dialect both JavaScript (flag `i`) and PostgreSQL ARE (`~*`) evaluate
// identically: explicit letter/digit boundaries instead of `\b`, ASCII stems, and no lookbehind.
// supabase/schema.sql embeds RESTRICTED_PRODUCT_PATTERN verbatim; src/lib/ingest/brand-safety.test.ts
// fails if the two ever diverge.
'use strict';

const RESTRICTED_PRODUCT_PATTERN =
  '(^|[^a-z0-9äöüß])(cbd|cannabidiol|cannabis[a-zäöüß]*|thc|hhc|kratom|e-?zigarette[a-zäöüß]*|[a-zäöüß]*zigarette(?!n?anz)[a-zäöüß]*|[a-zäöüß]*zigarren?[a-zäöüß]*|e-?liquid[a-zäöüß]*|vape[a-zäöüß]*|vaper[a-zäöüß]*|nikotin[a-zäöüß]*|[a-zäöüß]*tabak[a-zäöüß]*|erotik[a-zäöüß]*|sextoy[a-zäöüß]*)($|[^a-z0-9äöüß])';

const RESTRICTED_PRODUCT_RE = new RegExp(RESTRICTED_PRODUCT_PATTERN, 'i');

function isRestrictedProductText(...parts) {
  const text = parts
    .filter((p) => p !== null && p !== undefined)
    .map((p) => String(p))
    .join(' ');
  return text.length > 0 && RESTRICTED_PRODUCT_RE.test(text);
}

module.exports = {
  RESTRICTED_PRODUCT_PATTERN,
  RESTRICTED_PRODUCT_RE,
  isRestrictedProductText,
};
