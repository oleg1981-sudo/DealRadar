// Image health helpers for scripts/check-deal-images.cjs.
//
// Most feed images arrive wrapped in the AWIN image proxy
// (images2.productserve.com/?url=ssl:merchant.example/path.jpg&...). The proxy
// answers 200 with a grey "No image available" bitmap when the merchant's file
// is gone, so probing the proxy URL proves nothing. The verdict comes from the
// merchant's own URL instead.
'use strict';

const PROXY_HOST_RE = /(^|\.)productserve\.com$/i;

/** URL whose response decides whether a feed image is alive. */
function imageProbeTarget(imageUrl) {
  let u;
  try { u = new URL(String(imageUrl || '')); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!PROXY_HOST_RE.test(u.hostname)) return u.toString();
  const inner = u.searchParams.get('url');
  if (!inner) return u.toString();
  if (/^https?:\/\//i.test(inner)) return inner;
  const m = /^(ssl|nossl):(.+)$/i.exec(inner);
  if (!m) return u.toString();
  return `${m[1].toLowerCase() === 'ssl' ? 'https' : 'http'}://${m[2].replace(/^\/+/, '')}`;
}

/**
 * true = the image exists, false = it is definitely gone, null = inconclusive
 * (blocked, rate-limited, timed out, server error). Only definite answers
 * change what the site shows; an inconclusive probe never hides an image.
 */
function classifyImageProbe({ status, contentType, error }) {
  if (error || !Number.isInteger(status)) return null;
  if (status === 404 || status === 410) return false;
  if (status >= 200 && status < 300) {
    const ct = String(contentType || '').toLowerCase();
    // A 200 HTML page is a redirect to the shop's homepage or a soft 404.
    if (ct.startsWith('text/html')) return false;
    return true;
  }
  return null;
}

/** A redirect to the shop's front page is how many platforms answer a deleted file. */
function isRootRedirect(location) {
  try {
    const u = new URL(location);
    return (u.pathname === '/' || u.pathname === '') && !u.search;
  } catch {
    return false;
  }
}

const MAX_HOPS = 5;

/**
 * Follows redirects one hop at a time (each hop re-validated by safeFetch) so a
 * redirect to the front page counts as "gone" even when that page is behind
 * bot protection and would itself answer 403.
 */
async function probeImage(target, safeFetchFn, { headers, timeoutMs } = {}) {
  let url = target;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const { res, url: next, error } = await safeFetchFn(url, { headers, timeoutMs, discardBody: true, maxRedirects: 0 });
    if (error === 'too-many-redirects') {
      if (isRootRedirect(next)) return false;
      url = next;
      continue;
    }
    return classifyImageProbe({
      status: res ? res.status : null,
      contentType: res ? res.headers.get('content-type') : null,
      error,
    });
  }
  return null;
}

module.exports = { imageProbeTarget, classifyImageProbe, isRootRedirect, probeImage };
