// Shared SSRF-safe URL validator and manual-redirect HTTP fetcher for CLI verifiers.
// Dependency-free (Node built-ins only).
'use strict';

const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
];

function isSafePublicIpv4(ip) {
  const parts = String(ip).split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // multicast & reserved
  return true;
}

function expandIpv6(ip) {
  let addr = String(ip).toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);

  // Convert trailing dotted-quad (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  const v4Tail = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (v4Tail) {
    const octets = v4Tail[2].split('.').map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${v4Tail[1]}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : NaN));
  return nums.some((n) => !Number.isFinite(n)) ? null : nums;
}

function isSafePublicIpv6(ip) {
  const groups = expandIpv6(ip);
  if (!groups) return false;
  const allZero = groups.every((g) => g === 0);
  if (allZero) return false; // :: unspecified
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return false; // ::1

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
  const firstFiveZero = groups.slice(0, 5).every((g) => g === 0);
  if (firstFiveZero && (groups[5] === 0xffff || groups[5] === 0)) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return isSafePublicIpv4(`${a}.${b}.${c}.${d}`);
  }

  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return false; // fec0::/10 deprecated site-local
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (first === 0x2001 && groups[1] === 0x0000) return false; // 2001:0000::/32 Teredo tunneling
  if (first === 0x2001 && groups[1] === 0x0db8) return false; // 2001:db8::/32 documentation
  if (first === 0x2002) {
    // 2002::/16 6to4 embeds IPv4 in groups[1]..groups[2]
    const a = (groups[1] >> 8) & 0xff;
    const b = groups[1] & 0xff;
    const c = (groups[2] >> 8) & 0xff;
    const d = groups[2] & 0xff;
    return isSafePublicIpv4(`${a}.${b}.${c}.${d}`);
  }
  if (first === 0x0064 && groups[1] === 0xff9b) {
    // 64:ff9b::/96 NAT64 well-known prefix
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return isSafePublicIpv4(`${a}.${b}.${c}.${d}`);
  }
  return true;
}

function isSafePublicIp(ip) {
  const clean = String(ip || '').trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isSafePublicIpv4(clean);
  if (version === 6) return isSafePublicIpv6(clean);
  return false;
}

function normalizeHostname(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isSafePublicUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;

  const host = normalizeHostname(u.hostname);
  if (!host || host === 'localhost') return false;
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return false;

  // Reject integer/octal/hex IPv4 encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1).
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return false;
  if (/^[0-9.]+$/.test(host) && net.isIP(host) !== 4) return false;

  const ipVer = net.isIP(host);
  if (ipVer === 4) return isSafePublicIpv4(host);
  if (ipVer === 6 || host.includes(':')) return isSafePublicIpv6(host);

  return true;
}

const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const dnsSafetyCache = new Map(); // host -> { safe: boolean, expiresAt: number }

async function resolvePinnedPublicAddress(rawUrl, lookupFn = dns.promises.lookup, { bypassCache = false } = {}) {
  if (!isSafePublicUrl(rawUrl)) return { safe: false, address: null, family: null, isIpLiteral: false };
  const host = normalizeHostname(new URL(rawUrl).hostname);
  const ipVer = net.isIP(host);
  if (ipVer) {
    const ok = isSafePublicIp(host);
    return { safe: ok, address: ok ? host : null, family: ok ? ipVer : null, isIpLiteral: true };
  }

  const now = Date.now();
  const useCache = !bypassCache && lookupFn === dns.promises.lookup;
  if (useCache) {
    const hit = dnsSafetyCache.get(host);
    if (hit && hit.expiresAt > now) {
      return { safe: hit.safe, address: hit.address || null, family: hit.family || null, isIpLiteral: false };
    }
  }

  let records;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    return { safe: false, address: null, family: null, isIpLiteral: false };
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  const normalized = list
    .map((r) => {
      const addr = typeof r === 'string' ? r : r?.address;
      const fam = typeof r === 'object' && r?.family ? Number(r.family) : net.isIP(String(addr || ''));
      return { address: addr ? String(addr).trim() : '', family: fam === 6 ? 6 : 4 };
    })
    .filter((r) => Boolean(r.address));
  const safe = normalized.length > 0 && normalized.every((r) => isSafePublicIp(r.address));
  const primary = safe ? normalized[0] : null;
  if (lookupFn === dns.promises.lookup) {
    dnsSafetyCache.set(host, {
      safe,
      address: primary?.address ?? null,
      family: primary?.family ?? null,
      expiresAt: now + DNS_CACHE_TTL_MS,
    });
  }
  return {
    safe,
    address: primary?.address ?? null,
    family: primary?.family ?? null,
    isIpLiteral: false,
  };
}

async function isResolvedHostSafe(rawUrl, lookupFn = dns.promises.lookup, opts = {}) {
  const res = await resolvePinnedPublicAddress(rawUrl, lookupFn, opts);
  return res.safe;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

function decompressBufferBounded(rawBuf, encoding, maxBytes) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity' || !rawBuf || rawBuf.length === 0) return { ok: true, buffer: rawBuf };
  return new Promise((resolve) => {
    let stream;
    if (enc === 'gzip' || enc === 'x-gzip') stream = zlib.createGunzip();
    else if (enc === 'deflate') stream = zlib.createInflate();
    else if (enc === 'br') stream = zlib.createBrotliDecompress();
    else {
      resolve({ ok: false, error: `decompress:unsupported-encoding:${enc}` });
      return;
    }
    const out = [];
    let total = 0;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (maxBytes > 0 && total > maxBytes) {
        stream.destroy();
        finish({ ok: false, error: 'response-too-large' });
        return;
      }
      out.push(chunk);
    });
    stream.on('end', () => finish({ ok: true, buffer: Buffer.concat(out) }));
    stream.on('error', (err) => finish({ ok: false, error: `decompress:${err.message}` }));
    stream.end(rawBuf);
  });
}

function requestWithPinnedAddress(targetUrl, pinned, { headers = {}, timeoutMs = 15000, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, discardBody = false } = {}) {
  return new Promise((resolve) => {
    const u = new URL(targetUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const hostHeader = u.host;
    const sniHost = normalizeHostname(u.hostname);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const pinnedLookup = (_hostname, opts, cb) => {
      const actualOpts = typeof opts === 'function' ? {} : (opts || {});
      const callback = typeof opts === 'function' ? opts : cb;
      if (actualOpts.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };

    const reqHeaders = {
      'Accept-Encoding': 'gzip, deflate, br',
      ...headers,
      Host: hostHeader,
    };

    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: sniHost,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers: reqHeaders,
        lookup: pinned.isIpLiteral ? undefined : pinnedLookup,
        servername: isHttps && !pinned.isIpLiteral ? sniHost : undefined,
        agent: false,
      },
      (incoming) => {
        try {
          const status = Number(incoming.statusCode || 0);
          if (!Number.isInteger(status) || status < 200 || status > 599) {
            incoming.resume();
            incoming.destroy();
            finish({ res: null, error: `http-${status}` });
            return;
          }
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(incoming.headers || {})) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else {
              resHeaders.set(k, String(v));
            }
          }

          if (REDIRECT_STATUSES.has(status) || NULL_BODY_STATUSES.has(status) || discardBody) {
            incoming.resume();
            incoming.destroy();
            const emptyRes = new Response(null, { status, headers: resHeaders });
            Object.defineProperty(emptyRes, 'url', { value: targetUrl, configurable: true });
            finish({ res: emptyRes, error: null });
            return;
          }

          const declaredLen = Number.parseInt(resHeaders.get('content-length') || '', 10);
          if (Number.isFinite(declaredLen) && maxBytes > 0 && declaredLen > maxBytes) {
            incoming.destroy();
            finish({ res: null, error: 'response-too-large' });
            return;
          }

        const chunks = [];
        let wireTotal = 0;
        incoming.on('data', (chunk) => {
          wireTotal += chunk.length;
          if (maxBytes > 0 && wireTotal > maxBytes) {
            incoming.destroy();
            req.destroy();
            finish({ res: null, error: 'response-too-large' });
            return;
          }
          chunks.push(chunk);
        });
        incoming.on('end', async () => {
          try {
            const wireBuf = Buffer.concat(chunks);
            const contentEncoding = resHeaders.get('content-encoding') || '';
            const decomp = await decompressBufferBounded(wireBuf, contentEncoding, maxBytes);
            if (!decomp.ok) {
              finish({ res: null, error: decomp.error });
              return;
            }
            if (contentEncoding) {
              resHeaders.delete('content-encoding');
              resHeaders.delete('content-length');
            }
            const bodyArg = NULL_BODY_STATUSES.has(status) ? null : decomp.buffer;
            const finalRes = new Response(bodyArg, { status, headers: resHeaders });
            Object.defineProperty(finalRes, 'url', { value: targetUrl, configurable: true });
            finish({ res: finalRes, error: null });
          } catch (err) {
            finish({ res: null, error: `fetch:${err?.message || err}` });
          }
        });
          incoming.on('error', (err) => finish({ res: null, error: `fetch:${err.message}` }));
        } catch (err) {
          try { incoming.destroy(); } catch { /* ignore */ }
          finish({ res: null, error: `fetch:${err?.message || err}` });
        }
      },
    );

    req.on('socket', (sock) => {
      sock.on('connect', () => {
        if (sock.remoteAddress && !isSafePublicIp(sock.remoteAddress)) {
          req.destroy();
          finish({ res: null, error: 'unsafe-socket-ip' });
        }
      });
    });

    req.on('error', (err) => finish({ res: null, error: `fetch:${err.message}` }));

    const timer = setTimeout(() => {
      req.destroy();
      finish({ res: null, error: 'fetch:timeout' });
    }, timeoutMs);

    req.end();
  });
}

/**
 * Fetch a URL with per-hop URL + DNS SSRF validation, socket-pinned DNS IP
 * connection (eliminating TTL-0 DNS rebinding), response size ceiling, and
 * bounded manual redirects.
 * Returns `{ res, url }` on completion or `{ res: null, url, error }` when blocked/failed.
 */
async function safeFetch(rawUrl, {
  headers = {},
  timeoutMs = 15000,
  maxRedirects = 5,
  maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
  discardBody = false,
  fetchFn = fetch,
  lookupFn = dns.promises.lookup,
} = {}) {
  let currentUrl = String(rawUrl || '');
  const usePinnedTransport = fetchFn === fetch;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isSafePublicUrl(currentUrl)) {
      return { res: null, url: currentUrl, error: hop === 0 ? 'unsafe-url' : 'unsafe-redirect' };
    }
    const pinned = await resolvePinnedPublicAddress(currentUrl, lookupFn, { bypassCache: true });
    if (!pinned.safe || !pinned.address) {
      return { res: null, url: currentUrl, error: hop === 0 ? 'unsafe-dns' : 'unsafe-redirect-dns' };
    }

    if (usePinnedTransport) {
      const { res, error } = await requestWithPinnedAddress(currentUrl, pinned, {
        headers,
        timeoutMs,
        maxBytes,
        discardBody,
      });
      if (!res || error) {
        return { res: null, url: currentUrl, error: error || 'fetch:failed' };
      }
      if (REDIRECT_STATUSES.has(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return { res: null, url: currentUrl, error: 'empty-redirect' };
        try {
          currentUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { res: null, url: currentUrl, error: 'bad-redirect-url' };
        }
        continue;
      }
      return { res, url: currentUrl, error: null };
    }

    let res;
    try {
      res = await fetchFn(currentUrl, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      return { res: null, url: currentUrl, error: `fetch:${e.message}` };
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const loc = res.headers?.get ? res.headers.get('location') : null;
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (!loc) return { res: null, url: currentUrl, error: 'empty-redirect' };
      try {
        currentUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { res: null, url: currentUrl, error: 'bad-redirect-url' };
      }
      continue;
    }

    const finalUrl = res.url || currentUrl;
    if (!isSafePublicUrl(finalUrl)) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { res: null, url: finalUrl, error: 'unsafe-redirect' };
    }
    if (!Number.isInteger(res.status) || res.status < 200 || res.status > 599) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { res: null, url: finalUrl, error: `http-${res.status}` };
    }
    if (discardBody || NULL_BODY_STATUSES.has(res.status)) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      const emptyRes = new Response(null, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      Object.defineProperty(emptyRes, 'url', { value: finalUrl, configurable: true });
      return { res: emptyRes, url: finalUrl, error: null };
    }
    const declaredLen = res.headers?.get ? Number.parseInt(res.headers.get('content-length') || '', 10) : NaN;
    if (Number.isFinite(declaredLen) && maxBytes > 0 && declaredLen > maxBytes) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { res: null, url: finalUrl, error: 'response-too-large' };
    }
    if (maxBytes > 0 && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > maxBytes) {
              try { await reader.cancel(); } catch { /* ignore */ }
              return { res: null, url: finalUrl, error: 'response-too-large' };
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
      } catch (e) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { res: null, url: finalUrl, error: `fetch:${e.message}` };
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      const boundedRes = new Response(Buffer.concat(chunks), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      Object.defineProperty(boundedRes, 'url', { value: finalUrl, configurable: true });
      return { res: boundedRes, url: finalUrl, error: null };
    }
    return { res, url: finalUrl, error: null };
  }
  return { res: null, url: currentUrl, error: 'too-many-redirects' };
}

module.exports = {
  isSafePublicIp,
  isSafePublicUrl,
  isResolvedHostSafe,
  resolvePinnedPublicAddress,
  decompressBufferBounded,
  requestWithPinnedAddress,
  safeFetch,
};
