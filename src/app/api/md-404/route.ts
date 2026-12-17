import { NextRequest, NextResponse } from 'next/server';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const base = siteUrl();
  const requested = (req.nextUrl.searchParams.get('path') || '/').slice(0, 200);
  const md = [
    '# 404 Not Found',
    '',
    `The requested resource \`${requested}\` does not exist on DealRadar.`,
    '',
    '## Helpful Discovery Links',
    '',
    `- Agent instructions: ${base}/llms.txt`,
    `- XML sitemap index: ${base}/sitemap.xml`,
    `- OpenAPI 3.1 specification: ${base}/openapi.json`,
    `- Developer & MCP documentation: ${base}/de/developers`,
    `- Verified offers REST API: ${base}/api/v1/offers?market=DE`,
    '',
  ].join('\n');

  return new NextResponse(md, {
    status: 404,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      Vary: 'Accept',
      'Cache-Control': 'no-store',
    },
  });
}
