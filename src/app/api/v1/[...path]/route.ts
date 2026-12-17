import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function GET() {
  return new NextResponse(
    JSON.stringify({
      type: 'https://dealradar.me/de/developers#endpoint_not_found',
      title: 'Endpoint Not Found',
      status: 404,
      code: 'endpoint_not_found',
      detail: 'The requested /api/v1 endpoint does not exist.',
      resolution: 'Check https://dealradar.me/openapi.json or query GET /api/v1/offers?market=DE.',
    }),
    {
      status: 404,
      headers: {
        'Content-Type': 'application/problem+json; charset=utf-8',
        'RateLimit-Limit': '60',
        'RateLimit-Policy': '60;w=60',
        'API-Version': '1.0.0',
      },
    },
  );
}
