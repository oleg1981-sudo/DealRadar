import { supabaseConfigured } from '@/lib/db/supabase';
import { isOperatorIdentityConfigured } from '@/lib/legal/operator';
import { loadFreshHubPromotions } from '@/lib/offers/voucher-hub-cache';
import { buildVoucherHubDirectory } from '@/lib/offers/voucher-hub-directory';
import { staticSitemap, dealChunksWithStatus, dealsSitemap, vouchersSitemap, XML_HEADERS } from '@/lib/seo/sitemaps';
import { CURATED_SETUPS, resolveSetupItems } from '@/lib/tools/setups';
import { siteUrl } from '@/lib/utils/site-url';

// Child sitemaps of the /sitemap.xml index: static.xml + vouchers.xml + deals-N.xml (1-based).
// Use force-dynamic so Next 14 RouteHandler ISR never caches a fail-closed 503 or degraded static.xml.
export const dynamic = 'force-dynamic';

const NO_STORE_TEXT_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'CDN-Cache-Control': 'no-store',
};

export async function GET(_req: Request, { params }: { params: { file: string } }) {
  const { file } = params;

  if (file === 'vouchers.xml') {
    try {
      const nowMs = Date.now();
      const hubs = buildVoucherHubDirectory(await loadFreshHubPromotions(nowMs), nowMs);
      return new Response(vouchersSitemap(hubs.map((h) => h.slug)), { headers: XML_HEADERS });
    } catch (err) {
      console.error('[sitemaps] vouchers.xml failed:', err instanceof Error ? err.message : String(err));
      return new Response('service unavailable', { status: 503, headers: NO_STORE_TEXT_HEADERS });
    }
  }

  if (file === 'static.xml') {
    let activeSetupSlugs: Set<string> | undefined;
    let setupProbeFailed = false;
    if (supabaseConfigured()) {
      try {
        const base = siteUrl();
        const checks = await Promise.all(
          CURATED_SETUPS.map(async (s) => {
            const items = await resolveSetupItems(s, base, 'setup');
            if (items.some((i) => i.hadError)) setupProbeFailed = true;
            return items.some((i) => i.deal !== null) ? s.slug : null;
          }),
        );
        const populated = new Set(checks.filter((slug): slug is string => Boolean(slug)));
        // Preserve a healthy empty `Set` (so `noindex` setup pages are omitted from `static.xml`),
        // falling back to `undefined` + `no-store` strictly when an actual database lookup failed.
        if (!setupProbeFailed) {
          activeSetupSlugs = populated;
        } else {
          activeSetupSlugs = undefined;
        }
      } catch {
        setupProbeFailed = true;
        activeSetupSlugs = undefined;
      }
    }
    const headers = setupProbeFailed
      ? { ...XML_HEADERS, 'Cache-Control': 'private, no-store', 'CDN-Cache-Control': 'no-store' }
      : XML_HEADERS;
    return new Response(staticSitemap(activeSetupSlugs, { imprintIndexable: isOperatorIdentityConfigured() }), {
      headers,
    });
  }

  const m = /^deals-(\d{1,4})\.xml$/.exec(file);
  if (m) {
    const { chunks, complete } = await dealChunksWithStatus();
    if (!complete) {
      return new Response('service unavailable', {
        status: 503,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'CDN-Cache-Control': 'no-store',
        },
      });
    }
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < chunks.length) {
      return new Response(dealsSitemap(chunks[idx]), { headers: XML_HEADERS });
    }
  }

  return new Response('not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' },
  });
}
