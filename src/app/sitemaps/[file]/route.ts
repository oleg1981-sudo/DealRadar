import { supabaseConfigured } from '@/lib/db/supabase';
import { staticSitemap, dealChunks, dealsSitemap, XML_HEADERS } from '@/lib/seo/sitemaps';
import { CURATED_SETUPS, resolveSetupItems } from '@/lib/tools/setups';
import { siteUrl } from '@/lib/utils/site-url';

// Child sitemaps of the /sitemap.xml index: static.xml + deals-N.xml (1-based).
export const revalidate = 3600;

export async function GET(_req: Request, { params }: { params: { file: string } }) {
  const { file } = params;

  if (file === 'static.xml') {
    let activeSetupSlugs: Set<string> | undefined;
    if (supabaseConfigured()) {
      try {
        const base = siteUrl();
        const checks = await Promise.all(
          CURATED_SETUPS.map(async (s) => {
            const items = await resolveSetupItems(s, base, 'setup');
            return items.some((i) => i.deal !== null) ? s.slug : null;
          }),
        );
        activeSetupSlugs = new Set(checks.filter((slug): slug is string => Boolean(slug)));
      } catch {
        activeSetupSlugs = undefined;
      }
    }
    return new Response(staticSitemap(activeSetupSlugs), { headers: XML_HEADERS });
  }

  const m = /^deals-(\d{1,4})\.xml$/.exec(file);
  if (m) {
    const chunks = await dealChunks();
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < chunks.length) {
      return new Response(dealsSitemap(chunks[idx]), { headers: XML_HEADERS });
    }
  }

  return new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}
