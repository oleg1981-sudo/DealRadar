import { sitemapIndexWithStatus, XML_HEADERS } from '@/lib/seo/sitemaps';

// Deals ingest hourly out-of-band; regenerate so new chunks appear without a
// deploy. The index is tiny (one <sitemap> entry per 500 deals).
export const revalidate = 3600;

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
