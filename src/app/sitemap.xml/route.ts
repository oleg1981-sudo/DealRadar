import { sitemapIndexWithStatus, XML_HEADERS } from '@/lib/seo/sitemaps';

// Dynamic route handler (never Next.js RouteHandler ISR `revalidate = 3600`, which caches
// returned 503 responses in Next 14). Healthy snapshots are cached in-memory and via CDN s-maxage.
export const dynamic = 'force-dynamic';

export async function GET() {
  const { xml, complete } = await sitemapIndexWithStatus();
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
  return new Response(xml, { headers: XML_HEADERS });
}
