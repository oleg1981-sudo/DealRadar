import { NextRequest, NextResponse } from 'next/server';
import { getDealByProductId, getDealBySlug, queryDeals } from '@/lib/db/deals.repo';
import { lookupDealsByGtin } from '@/lib/db/gtin';
import { queryPriceHistory } from '@/lib/db/price-history.repo';
import * as promotionsRepo from '@/lib/db/promotions.repo';
import { rateLimitPublicApi } from '@/lib/cache/redis';
import { isActiveCountry } from '@/lib/geo/countries';
import {
  computeVoucherSavings,
  isPromotionApplicableToDeal,
  resolveEffectivePromoCommercials,
  resolveVerifiedOffer,
} from '@/lib/offers/resolve-verified-offer';
import { dedupeRevokedPromotions, isShopperOfferPromotion } from '@/lib/offers/voucher-hub';
import { promotionGoHref } from '@/lib/offers/hub-promotion-presentation';
import { CATEGORY_SLUGS, type CategorySlug, type CountryCode } from '@/lib/providers/types';
import { dealCanonicalUrl } from '@/lib/seo/deal-url';
import { extractAdvertiserId } from '@/lib/utils/deal-yield';
import { clientIp } from '@/lib/utils/request-ip';
import { siteUrl } from '@/lib/utils/site-url';

export const runtime = 'nodejs';

const PROTOCOL_VERSION = '2025-03-26';
const DISCLOSURE =
  'DealRadar may earn a commission when users buy via /go/<slug> links, at no extra cost to the buyer.';

async function loadMerchantPromotionsStrict(advertiserId: string | null | undefined) {
  if (!advertiserId) return [];
  let hasResultFn = false;
  try {
    hasResultFn = typeof promotionsRepo.getPromotionsForMerchantResult === 'function';
  } catch {
    hasResultFn = false;
  }
  if (hasResultFn) {
    const res = await promotionsRepo.getPromotionsForMerchantResult(advertiserId);
    if (!res.ok) throw new Error('promotions_read_failed');
    return res.promotions;
  }
  return promotionsRepo.getPromotionsForMerchant(advertiserId);
}

async function loadAllPromotionsStrict() {
  let hasResultFn = false;
  try {
    hasResultFn = typeof promotionsRepo.getAllActiveAndRevokedPromotionsResult === 'function';
  } catch {
    hasResultFn = false;
  }
  if (hasResultFn) {
    const res = await promotionsRepo.getAllActiveAndRevokedPromotionsResult();
    if (!res.ok) throw new Error('promotions_read_failed');
    return res.promotions;
  }
  return promotionsRepo.getAllActiveAndRevokedPromotions();
}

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
      required: [],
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
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const trusted = new URL(siteUrl());
    return (
      parsed.origin === trusted.origin ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1'
    );
  } catch {
    return false;
  }
}

function corsHeadersFor(origin: string | null): Record<string, string> {
  const allowOrigin = origin && isAllowedOrigin(origin) ? origin : siteUrl();
  return {
    ...CORS_HEADERS,
    'Access-Control-Allow-Origin': allowOrigin,
    Vary: 'Origin',
  };
}

function rpcOk(id: unknown, result: unknown, origin: string | null = null) {
  return NextResponse.json(
    { jsonrpc: '2.0', id: id ?? null, result },
    { status: 200, headers: corsHeadersFor(origin) },
  );
}

function rpcErr(
  id: unknown,
  code: number,
  message: string,
  httpStatus = 200,
  extraHeaders?: Record<string, string>,
  origin: string | null = null,
) {
  return NextResponse.json(
    { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
    { status: httpStatus, headers: { ...corsHeadersFor(origin), ...extraHeaders } },
  );
}

const MAX_MCP_BODY_BYTES = 32_768;
const MAX_ARG_LEN = 200;
const BARE_GEO_OR_LEGAL_TOKEN_RE = /^(?:de|at|ch|eu|uk|us|gb|fr|nl|be|it|es|pl|se|dk|no|fi|cz|hu|ro|gmbh|ag|kg|inc|ltd|llc)$/i;

function matchesMerchantNameWord(candidate: string | null | undefined, needleRaw: string): boolean {
  const hay = (candidate || '').trim().toLowerCase();
  const needle = needleRaw.trim().toLowerCase();
  if (!hay || !needle) return false;
  if (hay === needle) return true;
  // Never match bare country suffixes ("DE", "AT") or legal suffixes ("GmbH") as generic word tokens across unrelated shops.
  if (BARE_GEO_OR_LEGAL_TOKEN_RE.test(needle)) return false;
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9äöüß])${esc}(?:$|[^a-z0-9äöüß])`, 'i').test(hay);
}

async function readBoundedUtf8Body(req: NextRequest, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  if (!req.body) {
    const text = await req.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false };
    return { ok: true, text };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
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
    if (slug.length > MAX_ARG_LEN || gtin.length > 32 || query.length > MAX_ARG_LEN) {
      return { error: 'argument_too_long', max_length: MAX_ARG_LEN, isToolError: true };
    }
    let deal = slug ? await getDealBySlug(slug, market as CountryCode) : null;
    if (!deal && gtin) {
      const gtinMatches = await lookupDealsByGtin(gtin, market as CountryCode);
      deal = gtinMatches.find((d) => !d.hidden) ?? null;
    }
    if (!deal && query) {
      const pool = await queryDeals({ country: market as CountryCode, q: query, limit: 10 });
      deal = pool.find((d) => !d.hidden) ?? null;
    }
    if (!deal) return { found: false, offers: [] };
    const [history, promos] = await Promise.all([
      queryPriceHistory(deal.productId, 90, deal.currency),
      (deal.merchantId || extractAdvertiserId(deal))
        ? loadMerchantPromotionsStrict(deal.merchantId || extractAdvertiserId(deal))
        : Promise.resolve([]),
    ]);
    const offer = resolveVerifiedOffer({ deal, history, promotions: promos, baseUrl: base });
    return {
      found: true,
      product_id: deal.productId,
      slug: deal.slug,
      title: deal.productName,
      shop_name: deal.shopName,
      gtin: deal.eanCode || deal.upcCode || null,
      availability: deal.hidden ? 'out_of_stock' : 'in_stock',
      sale_price: deal.salePrice,
      effective_price: deal.hidden ? deal.salePrice : offer.effectivePrice,
      currency: deal.currency,
      reference_basis: offer.referenceBasis,
      observed_days: offer.observedDays,
      is_verified_historical_low: offer.isVerifiedHistoricalLow,
      checked_at: offer.checkedAt,
      verified_at: offer.verifiedAt,
      best_voucher: deal.hidden ? null : offer.bestVoucher,
      canonical_url: dealCanonicalUrl(base, deal.slug ?? deal.productId, deal.country),
      go_url: deal.hidden ? null : offer.goUrl('mcp'),
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'compare_observed_prices') {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const rawPid = typeof args.product_id === 'string' ? args.product_id.trim() : '';
    if (slug.length > MAX_ARG_LEN || rawPid.length > MAX_ARG_LEN) {
      return { error: 'argument_too_long', max_length: MAX_ARG_LEN, isToolError: true };
    }
    let deal = slug ? await getDealBySlug(slug) : null;
    if (!deal && rawPid && typeof getDealByProductId === 'function') {
      deal = await getDealByProductId(rawPid);
    }
    // Require a resolved deal so history is strictly scoped to its canonical currency.
    if (!deal) return { found: false, points: [] };
    const pid = deal.productId;
    const history = await queryPriceHistory(pid, 90, deal.currency);
    const offer = resolveVerifiedOffer({ deal, history, promotions: [], baseUrl: base });
    const prices = history.map((h) => h.salePrice);
    return {
      found: true,
      product_id: pid,
      slug: deal.slug ?? (slug || null),
      currency: deal.currency,
      observed_days: new Set(history.map((h) => h.day)).size,
      min_observed: prices.length ? Math.min(...prices) : null,
      max_observed: prices.length ? Math.max(...prices) : null,
      is_verified_historical_low: offer.isVerifiedHistoricalLow,
      points: history.slice(-30),
      go_url: !deal.hidden ? offer.goUrl('mcp') : null,
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'check_voucher') {
    const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
    const merchantArg = typeof args.merchant === 'string' ? args.merchant.trim() : '';
    if (slug.length > MAX_ARG_LEN || merchantArg.length > MAX_ARG_LEN) {
      return { error: 'argument_too_long', max_length: MAX_ARG_LEN, isToolError: true };
    }
    if (!slug && !merchantArg) {
      return { error: 'missing_target', detail: 'Pass either slug or merchant.', isToolError: true };
    }
    const deal = slug ? await getDealBySlug(slug) : null;
    if (slug && !deal) {
      return {
        found: false,
        error: 'deal_not_found',
        merchant: null,
        active_count: 0,
        active_promotions: [],
        revoked_promotions: [],
        go_url: null,
        disclosure: DISCLOSURE,
      };
    }

    const dealAdvId = deal ? (deal.merchantId || extractAdvertiserId(deal) || '') : '';
    const advertiserId = deal ? dealAdvId : (/^\d+$/.test(merchantArg) ? merchantArg : '');
    if (deal && !advertiserId) {
      return {
        found: true,
        merchant: deal.shopName || null,
        active_count: 0,
        active_promotions: [],
        revoked_promotions: [],
        go_url: deal.slug && !deal.hidden ? `${base}/go/${encodeURIComponent(deal.slug)}?c=mcp` : null,
        disclosure: DISCLOSURE,
      };
    }

    let promos = advertiserId
      ? await loadMerchantPromotionsStrict(advertiserId)
      : await loadAllPromotionsStrict();
    if (!advertiserId && merchantArg) {
      const needleLower = merchantArg.toLowerCase();
      const exactAdvIds = new Set(
        promos
          .filter((p) => (p.advertiserName || '').trim().toLowerCase() === needleLower)
          .map((p) => p.advertiserId)
          .filter(Boolean),
      );
      if (exactAdvIds.size > 0) {
        // Strict exact priority: do NOT re-admit partial/word matches (e.g. "Shop DE" or "Dell Outlet") when exact "Shop" / "Dell" matched.
        promos = promos.filter(
          (p) =>
            (p.advertiserId && exactAdvIds.has(p.advertiserId)) ||
            (!p.advertiserId && (p.advertiserName || '').trim().toLowerCase() === needleLower),
        );
      } else {
        const matchedAdvIds = new Set(
          promos
            .filter((p) => matchesMerchantNameWord(p.advertiserName, merchantArg))
            .map((p) => p.advertiserId)
            .filter(Boolean),
        );
        if (matchedAdvIds.size === 0 && !BARE_GEO_OR_LEGAL_TOKEN_RE.test(merchantArg)) {
          const shopDeals = await queryDeals({ country: 'DE', q: merchantArg, limit: 10 });
          for (const d of shopDeals) {
            if (matchesMerchantNameWord(d.shopName, merchantArg)) {
              const aid = d.merchantId || extractAdvertiserId(d);
              if (aid) matchedAdvIds.add(aid);
            }
          }
        }
        promos = promos.filter(
          (p) =>
            (p.advertiserId && matchedAdvIds.has(p.advertiserId)) ||
            (!p.advertiserId && matchesMerchantNameWord(p.advertiserName, merchantArg)),
        );
      }
    }
    const nowMs = Date.now();
    const { revoked, revokedCodes } = dedupeRevokedPromotions(promos);
    const active = deal?.hidden
      ? []
      : promos
          .filter(
            (p) =>
              p.status === 'active' &&
              Boolean(p.code && p.code.trim()) &&
              isShopperOfferPromotion(p) &&
              !revokedCodes.has(`${p.advertiserId || ''}:${p.code!.trim().toUpperCase()}`) &&
              (!p.startsAt || !Number.isFinite(Date.parse(p.startsAt)) || Date.parse(p.startsAt) <= nowMs) &&
              (!p.endsAt || !Number.isFinite(Date.parse(p.endsAt)) || Date.parse(p.endsAt) > nowMs) &&
              (deal
                ? computeVoucherSavings(deal.salePrice, p, deal.currency) > 0 && isPromotionApplicableToDeal(deal, p)
                : (p.currency || 'EUR').trim().toUpperCase() === 'EUR'),
          )
          .map((p) => {
            const commercials = resolveEffectivePromoCommercials(p);
            const { deeplink: _deeplink, ...publicFields } = p;
            void _deeplink;
            return {
              ...publicFields,
              discountType: commercials.discountType,
              discountValue: commercials.discountValue,
              minSpend: commercials.effectiveMinSpend ?? p.minSpend,
              // Every outbound voucher link goes through the first-party redirector, which re-validates
              // revocation and expiry on click and carries reconcilable attribution; raw network deeplinks
              // are never exposed to agents.
              go_url:
                deal?.slug && !deal.hidden
                  ? `${base}/go/${encodeURIComponent(deal.slug)}?c=mcp`
                  : promotionGoHref(base, p.promotionId, 'mcp'),
            };
          });
    const publicRevoked = revoked.map((p) => {
      const { deeplink: _deeplink, ...publicFields } = p;
      void _deeplink;
      return publicFields;
    });
    const resolvedMerchantLabel =
      deal?.shopName ||
      active[0]?.advertiserName ||
      promos.find((p) => p.advertiserName)?.advertiserName ||
      merchantArg ||
      advertiserId ||
      null;
    return {
      found: true,
      merchant: resolvedMerchantLabel,
      active_count: active.length,
      active_promotions: active.slice(0, 15),
      revoked_promotions: publicRevoked.slice(0, 10),
      go_url: deal?.slug && !deal.hidden ? `${base}/go/${encodeURIComponent(deal.slug)}?c=mcp` : (active[0]?.go_url ?? null),
      disclosure: DISCLOSURE,
    };
  }

  if (name === 'compare_variants') {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length > MAX_ARG_LEN) {
      return { error: 'argument_too_long', max_length: MAX_ARG_LEN, isToolError: true };
    }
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

export async function OPTIONS(req: NextRequest) {
  const origin = req.headers.get('origin');
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(null, { status: 403, headers: corsHeadersFor(null) });
  }
  return new NextResponse(null, { status: 204, headers: corsHeadersFor(origin) });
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
  const origin = req.headers.get('origin');
  if (!isAllowedOrigin(origin)) {
    return new NextResponse(
      JSON.stringify({
        type: 'https://dealradar.me/de/developers#mcp',
        title: 'Forbidden Origin',
        status: 403,
        code: 'invalid_origin',
        detail: 'The Origin header is invalid or unsupported.',
        resolution: 'Send requests from https://dealradar.me, localhost, or omit Origin from server-side MCP clients.',
      }),
      { status: 403, headers: { ...corsHeadersFor(null), 'Content-Type': 'application/problem+json; charset=utf-8' } },
    );
  }

  const { success } = await rateLimitPublicApi(clientIp(req));
  if (!success) {
    return rpcErr(null, -32029, 'Rate limit exceeded', 429, { 'Retry-After': '60' }, origin);
  }

  const contentLen = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(contentLen) && contentLen > MAX_MCP_BODY_BYTES) {
    return rpcErr(null, -32600, 'Payload too large', 413, undefined, origin);
  }

  let parsedBody: unknown;
  try {
    const bounded = await readBoundedUtf8Body(req, MAX_MCP_BODY_BYTES);
    if (!bounded.ok) {
      return rpcErr(null, -32600, 'Payload too large', 413, undefined, origin);
    }
    parsedBody = JSON.parse(bounded.text);
  } catch {
    return rpcErr(null, -32700, 'Parse error', 400, undefined, origin);
  }

  if (
    !parsedBody ||
    typeof parsedBody !== 'object' ||
    Array.isArray(parsedBody) ||
    (parsedBody as { jsonrpc?: unknown }).jsonrpc !== '2.0' ||
    typeof (parsedBody as { method?: unknown }).method !== 'string'
  ) {
    return rpcErr(null, -32600, 'Invalid Request', 400, undefined, origin);
  }

  const body = parsedBody as { jsonrpc: string; id?: unknown; method: string; params?: Record<string, unknown> };
  const { id, method, params } = body;

  // MCP Streamable HTTP spec: JSON-RPC notifications (notifications/* with no id) return 202 Accepted with no body.
  if (id === undefined && method.startsWith('notifications/')) {
    return new NextResponse(null, { status: 202, headers: corsHeadersFor(origin) });
  }
  if (id === undefined) {
    return rpcErr(null, -32600, 'Invalid Request: missing id for non-notification method', 400, undefined, origin);
  }

  if (method === 'initialize') {
    return rpcOk(
      id,
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'dealradar-mcp', version: '1.0.0' },
      },
      origin,
    );
  }
  if (method === 'ping') {
    return rpcOk(id, {}, origin);
  }
  if (method === 'tools/list') {
    return rpcOk(id, { tools: TOOLS }, origin);
  }
  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '');
    const args = (params?.arguments ?? {}) as Record<string, unknown>;
    try {
      const payload = await runTool(toolName, args);
      if ('isToolError' in payload && payload.isToolError) {
        return rpcOk(
          id,
          {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: true,
          },
          origin,
        );
      }
      return rpcOk(
        id,
        {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        },
        origin,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('unknown_tool:')) return rpcErr(id, -32601, `Tool not found: ${toolName}`, 200, undefined, origin);
      console.warn('[api/mcp] tool execution error:', msg);
      return rpcOk(
        id,
        {
          content: [{ type: 'text', text: JSON.stringify({ error: 'tool_execution_failed' }) }],
          isError: true,
        },
        origin,
      );
    }
  }

  return rpcErr(id, -32601, `Method not found: ${String(method)}`, 200, undefined, origin);
}
