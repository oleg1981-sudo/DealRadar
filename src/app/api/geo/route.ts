/**
 * GET /api/geo            → IP-based lookup (ipapi.co, server-side only)
 * GET /api/geo?lat=&lon=  → reverse lookup for browser geolocation coords
 *
 * Privacy: the client IP is forwarded to ipapi.co from the server; no
 * third-party request ever originates in the user's browser. Coordinates are
 * used transiently and never stored server-side.
 */
import { isIP } from 'node:net';
import { NextRequest, NextResponse } from 'next/server';
import { DEFAULT_COUNTRY, isActiveCountry, isSupportedCountry, resolveActiveCountry } from '@/lib/geo/countries';
import { rateLimitDeals } from '@/lib/cache/redis';
import { clientIp } from '@/lib/utils/request-ip';

export const runtime = 'nodejs';

function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 0) return false;
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 169 && b === 254) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) return isPublicIp(ip.slice(7));
  if (lower === '::1' || lower === '::') return false;
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('ff') || /^fe[89ab][0-9a-f]:/.test(lower)) {
    return false;
  }
  return true;
}

export async function GET(req: NextRequest) {
  const ip = clientIp(req);
  const { success } = await rateLimitDeals(`geo:${ip}`);
  if (!success) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 });
  }

  const rawLat = req.nextUrl.searchParams.get('lat');
  const rawLon = req.nextUrl.searchParams.get('lon');

  try {
    if (rawLat !== null || rawLon !== null) {
      const latStr = rawLat?.trim() ?? '';
      const lonStr = rawLon?.trim() ?? '';
      const lat = latStr ? Number(latStr) : Number.NaN;
      const lon = lonStr ? Number(lonStr) : Number.NaN;
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        lat < -90 ||
        lat > 90 ||
        lon < -180 ||
        lon > 180
      ) {
        return NextResponse.json({ error: 'invalid_coordinates' }, { status: 400 });
      }
      const res = await fetch(
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lon))}&localityLanguage=en`,
        { next: { revalidate: 3600 } },
      );
      if (res.ok) {
        const d = (await res.json()) as { countryCode?: string; city?: string };
        const rawCode = (d.countryCode ?? '').trim().toUpperCase();
        const active = isSupportedCountry(rawCode) && isActiveCountry(rawCode);
        return NextResponse.json({
          country: active ? resolveActiveCountry(rawCode) : DEFAULT_COUNTRY,
          city: active ? d.city || null : null,
        });
      }
    }

    const url = isPublicIp(ip)
      ? `https://ipapi.co/${encodeURIComponent(ip)}/json/`
      : 'https://ipapi.co/json/';
    const res = await fetch(url, {
      headers: { 'User-Agent': 'dealradar/1.0' },
      next: { revalidate: 0 },
    });
    if (res.ok) {
      const d = (await res.json()) as { country_code?: string; city?: string };
      const rawCode = (d.country_code ?? '').trim().toUpperCase();
      const active = isSupportedCountry(rawCode) && isActiveCountry(rawCode);
      return NextResponse.json({
        country: active ? resolveActiveCountry(rawCode) : DEFAULT_COUNTRY,
        city: active ? d.city || null : null,
      });
    }
  } catch (e) {
    console.error('[api/geo]', e);
  }
  return NextResponse.json({ country: DEFAULT_COUNTRY, city: null });
}
