import { isIP } from 'node:net';
import type { NextRequest } from 'next/server';

function normalizeRateLimitBucket(raw: string): string {
  const clean = raw.trim().replace(/^\[|\]$/g, '');
  if (!clean) return 'anon';
  const v4Mapped = clean.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (v4Mapped && isIP(v4Mapped[1]) === 4) {
    return v4Mapped[1];
  }
  if (isIP(clean) === 6) {
    let addr = clean.toLowerCase();
    const lastColon = addr.lastIndexOf(':');
    if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
      const v4 = addr.slice(lastColon + 1);
      if (isIP(v4) === 4) {
        const octets = v4.split('.').map((n) => Number.parseInt(n, 10));
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
      }
    }
    const [leftRaw, rightRaw] = addr.split('::');
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
    const right = rightRaw !== undefined ? (rightRaw ? rightRaw.split(':').filter(Boolean) : []) : [];
    const fillCount = rightRaw !== undefined ? Math.max(0, 8 - left.length - right.length) : 0;
    const groups = [...left, ...Array.from({ length: fillCount }, () => '0'), ...right].map((g) =>
      g.padStart(4, '0'),
    );
    if (groups.length === 8) {
      return `${groups[0]}:${groups[1]}:${groups[2]}:${groups[3]}::/64`;
    }
  }
  return clean;
}

/**
 * Best trustworthy client IP for rate-limiting.
 *
 * The first `x-forwarded-for` hop is client-controlled (spoofable), so it must
 * never be trusted directly. We prefer platform-injected, edge-observed headers,
 * then `x-real-ip`, and only fall back to the LAST `x-forwarded-for` hop — the
 * one appended by the nearest trusted proxy — never the client-supplied first.
 *
 * IPv6 addresses are normalized to their `/64` prefix (and `::ffff:` IPv4-mapped
 * addresses unwrapped) so residential/cloud `/64` interface rotation shares a
 * single rate-limit bucket.
 */
export function clientIp(req: NextRequest): string {
  const cf = req.headers.get('cf-connecting-ip');
  if (cf && cf.trim()) return normalizeRateLimitBucket(cf);

  const nf = req.headers.get('x-nf-client-connection-ip');
  if (nf && nf.trim()) return normalizeRateLimitBucket(nf);

  const real = req.headers.get('x-real-ip');
  if (real && real.trim()) return normalizeRateLimitBucket(real);

  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const hops = xff.split(',').map((s) => s.trim()).filter(Boolean);
    if (hops.length) return normalizeRateLimitBucket(hops[hops.length - 1]);
  }

  return 'anon';
}
