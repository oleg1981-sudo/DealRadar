import { NextRequest, NextResponse } from 'next/server';
import { getDealBySlug, queryDeals } from '@/lib/db/deals.repo';
import { lookupDealsByGtin } from '@/lib/db/gtin';
import { queryPriceHistory } from '@/lib/db/price-history.repo';
import { getAllActiveAndRevokedPromotions, getPromotionsForMerchant } from '@/lib/db/promotions.repo';
import { rateLimitDeals } from '@/lib/cache/redis';
import { isActiveCountry } from '@/lib/geo/countries';
import { resolveVerifiedOffer } from '@/lib/offers/resolve-verified-offer';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode } from '@/lib/providers/types';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const PROTOCOL_VERSION = '2025-03-26';
const DISCLOSURE =
  'DealRadar may earn a commission when users buy via /go/<slug> links, at no extra cost to the buyer.';

const TOOLS = [
  {
    name: 'find_exact_offer',
    description:
      'Find a verified DE offer by slug, GTIN/EAN, or keyword query with PAngV reference basis, active voucher math, and referral go_url.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Exact DealRadar product slug' },
        gtin: { type: 'string', description: '8-14 digit EAN/GTIN barcode' },
        query: { type: 'string', description: 'Product name or brand query' },
        market: { type: 'string', default: 'DE', description: 'Target market (currently DE)' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'compare_observed_prices',
    description:
      'Inspect observed 90-day daily price history points, verified 90-day low status (>=21 observed days), and checked timestamp for a deal.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'DealRadar product slug' },
        product_id: { type: 'string', description: 'Direct provider product_id (fallback when slug is omitted)' },
      },
      required: ['slug'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'check_voucher',
    description:
      'Check active authorized AWIN voucher codes and recently revoked/cancelled codes for a merchant ID or product slug.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'DealRadar product slug' },
        merchant: { type: 'string', description: 'Advertiser/merchant ID or shop name' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'compare_variants',
    description: 'Compare up to 10 verified offers matching a hardware query, category, and optional max price in EUR.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Product/model query' },
        category: { type: 'string', enum: [...CATEGORY_SLUGS] },
        max_price: { type: 'number', description: 'Maximum sale price in EUR' },
        limit: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  'MCP-Protocol-Version': PROTOCOL_VERSION,
  'RateLimit-Limit': '60',
  'RateLimit-Policy': '60;w=60',
};

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true; // Non-browser MCP clients do not send Origin
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function rpcOk(id: unknown, result: unknown) {
  return NextResponse.json({ jsonrpc: '2.0', id: id ?? null, result }, { status: 200, headers: CORS_HEADERS });
}

function rpcErr(id: unknown, code: number, message: string, httpStatus = 200, extraHeaders?: Record<string, string>) {
  return NextResponse.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    { status: httpStatus, headers: { ...CORS_HEADERS, ...extraHeaders } },
  );
}

async function runTool(name: string, args: Record<string, unknown>) {
  const base = siteUrl();
  if (name === 'find_exact_offer') {
    const market = String(args.market ?? 'DE').toUpperCase();
    if (!isActiveCountry(market)) {
      return { error: 'unsupported_market', supported: ['DE'], isToolError: true };
    }
    const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const gtin = typeof args.gtin === 'string' ? args.gtin.replace(/[^\d]/g, '') : '';
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    let deal = slug ? await getDealBySlug(slug, market as CountryCode) : null;
    if (!deal && gtin) {
      const gtinMatches = await lookupDealsByGtin(gtin, market as CountryCode);
      deal = gtinMatches[0] ?? null;
    }
    if (!deal && query) {
      const pool = await queryDeals({ country: market as CountryCode, q: query, limit: 10 });
      deal = pool[0] ?? null;
    }
    if (!deal) return { found: false, offers: [] };
    const [history, promos] = await Promise.all([
      queryPriceHistory(deal.productId).catch(() => []),
      deal.merchantId ? getPromotionsForMerchant(deal.merchantId).catch(() => []) : Promise.resolve([]),
    ]);
    const offer = resolveVerifiedOffer({ deal, history, promotions: promos, baseUrl: base });
    return {
      found: true,
      product_id: deal.productId,
      slug: deal.slug,
      title: deal.productName,
      shop_name: deal.shopName,
      gtin: deal.eanCode || deal.upcCode || null,
      sale_price: deal.salePrice,
      effective_price: offer.effectivePrice,
      currency: deal.currency,
      reference_basis: offer.referenceBasis,
      observed_days: offer.observedDays,
      is_verified_historical_low: offer.isVerifiedHistoricalLow,
      checked_at: offer.checkedAt,
      best_voucher: offer.bestVoucher,
      canonical_url: dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country),
      go_url: offer.goUrl('mcp'),
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'compare_observed_prices') {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const deal = slug ? await getDealBySlug(slug) : null;
    const pid = deal?.productId || (typeof args.product_id === 'string' ? args.product_id.trim() : '');
    if (!pid) return { found: false, points: [] };
    const history = await queryPriceHistory(pid).catch(() => []);
    const offer = deal ? resolveVerifiedOffer({ deal, history, promotions: [], baseUrl: base }) : null;
    const prices = history.map((h) => h.salePrice);
    return {
      found: true,
      product_id: pid,
      slug: deal?.slug ?? slug,
      observed_days: new Set(history.map((h) => h.day)).size,
      min_observed: prices.length ? Math.min(...prices) : null,
      max_observed: prices.length ? Math.max(...prices) : null,
      is_verified_historical_low: offer?.isVerifiedHistoricalLow ?? false,
      points: history.slice(-30),
      go_url: offer?.goUrl('mcp') ?? null,
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'check_voucher') {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const merchantArg = typeof args.merchant === 'string' ? args.merchant.trim() : '';
    const deal = slug ? await getDealBySlug(slug) : null;
    const advertiserId = deal?.merchantId || (/^\d+$/.test(merchantArg) ? merchantArg : '');
    let promos = advertiserId
      ? await getPromotionsForMerchant(advertiserId).catch(() => [])
      : await getAllActiveAndRevokedPromotions().catch(() => []);
    if (!advertiserId && merchantArg) {
      const needle = merchantArg.toLowerCase();
      promos = promos.filter((p) => (p.advertiserName || '').toLowerCase().includes(needle));
    }
    const nowMs = Date.now();
    const active = promos.filter(
      (p) => p.status === 'active' && (!p.endsAt || Date.parse(p.endsAt) > nowMs),
    );
    const revoked = promos.filter((p) => p.status === 'revoked');
    return {
      merchant: merchantArg || deal?.shopName || advertiserId || 'all',
      active_count: active.length,
      active_promotions: active.slice(0, 15),
      revoked_promotions: revoked.slice(0, 10),
      go_url: deal?.slug ? `${base}/go/${encodeURIComponent(deal.slug)}?c=mcp` : null,
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'compare_variants') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const category =
      typeof args.category === 'string' && CATEGORY_SLUGS.includes(args.category as CategorySlug)
        ? (args.category as CategorySlug)
        : undefined;
    const maxPrice = typeof args.max_price === 'number' && Number.isFinite(args.max_price) ? args.max_price : undefined;
    const limit = typeof args.limit === 'number' ? Math.min(10, Math.max(1, Math.floor(args.limit))) : 5;
    const deals = await queryDeals({
      country: 'DE',
      q: query || undefined,
      category,
      maxPrice,
      limit,
      sort: 'price-asc',
    });
    return {
      count: deals.length,
      variants: deals.slice(0, limit).map((d) => ({
        slug: d.slug,
        title: d.productName,
        shop_name: d.shopName,
        sale_price: d.salePrice,
        discount_percent: d.discountPercent,
        currency: d.currency,
        canonical_url: dealCanonicalUrl(base, d.slug ?? d.productId, d.country),
        go_url: `${base}/go/${encodeURIComponent(d.slug ?? d.productId)}?c=mcp`,
      })),
      disclosure: DISCLOSURE,
    };
  }

  throw new Error(`unknown_tool:${name}`);
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

/**
 * MCP Streamable HTTP spec: endpoints that do not offer an outbound SSE stream
 * MUST return 405 Method Not Allowed on GET with Allow: POST, OPTIONS.
 */
export async function GET() {
  return new NextResponse(
    JSON.stringify({
      type: 'https://dealradar.me/de/developers#mcp',
      title: 'Method Not Allowed',
      status: 405,
      code: 'method_not_allowed',
      detail: 'This Streamable HTTP MCP endpoint accepts JSON-RPC 2.0 requests via POST.',
      resolution: 'Send a POST request with Content-Type: application/json and method "initialize" or "tools/list".',
    }),
    {
      status: 405,
      headers: {
        ...CORS_HEADERS,
        Allow: 'POST, OPTIONS',
        'Content-Type': 'application/problem+json; charset=utf-8',
      },
    },
  );
}

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req.headers.get('origin'))) {
    return new NextResponse(
      JSON.stringify({
        type: 'https://dealradar.me/de/developers#mcp',
        title: 'Forbidden Origin',
        status: 403,
        code: 'invalid_origin',
        detail: 'The Origin header is invalid or unsupported.',
        resolution: 'Send a valid http/https Origin header or omit it from server-side MCP clients.',
      }),
      { status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/problem+json; charset=utf-8' } },
    );
  }

  const { success } = await rateLimitDeals(clientIp(req));
  if (!success) {
    return rpcErr(null, -32029, 'Rate limit exceeded', 429, { 'Retry-After': '60' });
  }

  let body: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return rpcErr(null, -32700, 'Parse error', 400);
  }

  const { id, method, params } = body ?? {};

  // MCP Streamable HTTP spec: JSON-RPC notifications (no id) MUST return 202 Accepted with no body.
  const isNotification =
    id === undefined || (typeof method === 'string' && method.startsWith('notifications/'));
  if (isNotification && method !== 'initialize' && method !== 'tools/list' && method !== 'tools/call' && method !== 'ping') {
    return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
  }
  if (method === 'notifications/initialized') {
    return new NextResponse(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === 'initialize') {
    return rpcOk(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'dealradar-mcp', version: '1.0.0' },
    });
  }
  if (method === 'ping') {
    return rpcOk(id, {});
  }
  if (method === 'tools/list') {
    return rpcOk(id, { tools: TOOLS });
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '');
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const payload = await runTool(toolName, args);
      if ('isToolError' in payload && payload.isToolError) {
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError: true,
        });
      }
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('unknown_tool:')) return rpcErr(id, -32601, `Tool not found: ${toolName}`);
      return rpcOk(id, {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
      });
    }
  }

  return rpcErr(id, -32601, `Method not found: ${String(method)}`);
}
