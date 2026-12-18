'use client';

import { useEffect } from 'react';

interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  execute: (args?: Record<string, unknown>) => Promise<unknown> | unknown;
}

interface ModelContextLike {
  registerTool?: (tool: WebMcpTool, options?: { signal?: AbortSignal }) => void;
  unregisterTool?: (name: string) => void;
}

export interface WebMcpBridgeProps {
  productId: string;
  slug: string;
  productName: string;
  shopName: string;
  salePrice: number;
  originalPrice: number;
  effectivePrice: number;
  currency: string;
  referenceBasis: string | null;
  observedDays: number;
  isVerifiedHistoricalLow: boolean;
  checkedAt: string;
  verifiedAt?: string | null;
  availability?: 'in_stock' | 'unavailable';
  voucherCode: string | null;
  voucherEndsAt?: string | null;
  goUrl: string | null;
  regularGoUrl?: string | null;
}

export function computeWebMcpOfferPayload(props: WebMcpBridgeProps, nowMs = Date.now()) {
  const {
    productId,
    slug,
    productName,
    shopName,
    salePrice,
    originalPrice,
    effectivePrice,
    currency,
    referenceBasis,
    observedDays,
    isVerifiedHistoricalLow,
    checkedAt,
    verifiedAt = null,
    availability = 'in_stock',
    voucherCode,
    voucherEndsAt = null,
    goUrl,
    regularGoUrl = null,
  } = props;
  const endsMs = voucherEndsAt ? Date.parse(voucherEndsAt) : NaN;
  const voucherExpired = Boolean(voucherCode) && Number.isFinite(endsMs) && endsMs <= nowMs;
  const liveEffectivePrice = voucherExpired ? salePrice : effectivePrice;
  const liveVoucherCode = voucherExpired ? null : voucherCode;
  const activeGoUrl = voucherExpired ? (regularGoUrl ?? goUrl) : goUrl;

  return {
    product_id: productId,
    slug,
    product_name: productName,
    shop_name: shopName,
    sale_price: salePrice,
    original_price: originalPrice,
    effective_price: liveEffectivePrice,
    currency,
    reference_basis: referenceBasis,
    observed_days: observedDays,
    is_verified_historical_low: isVerifiedHistoricalLow,
    checked_at: checkedAt,
    verified_at: verifiedAt,
    availability,
    voucher_code: liveVoucherCode,
    go_url: availability === 'in_stock' ? activeGoUrl : null,
  };
}

export function WebMcpBridge(props: WebMcpBridgeProps) {
  const {
    productId,
    slug,
    productName,
    shopName,
    salePrice,
    originalPrice,
    effectivePrice,
    currency,
    referenceBasis,
    observedDays,
    isVerifiedHistoricalLow,
    checkedAt,
    verifiedAt = null,
    availability = 'in_stock',
    voucherCode,
    voucherEndsAt = null,
    goUrl,
    regularGoUrl = null,
  } = props;
  useEffect(() => {
    // Prefer W3C WebML CG 2026 draft document.modelContext; fall back to early navigator.modelContext builds.
    const docCtx = (document as Document & { modelContext?: ModelContextLike }).modelContext;
    const navCtx = (navigator as Navigator & { modelContext?: ModelContextLike }).modelContext;
    const ctx = docCtx ?? navCtx;
    if (!ctx?.registerTool) return;

    const controller = new AbortController();
    const offerToolName = 'get_current_offer';
    const historyToolName = 'get_price_history';

    try {
      ctx.registerTool(
        {
          name: offerToolName,
          description: `Return verified price, voucher, PAngV reference basis, and referral URL for ${productName}.`,
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
          execute: () => ({
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  computeWebMcpOfferPayload(
                    {
                      productId,
                      slug,
                      productName,
                      shopName,
                      salePrice,
                      originalPrice,
                      effectivePrice,
                      currency,
                      referenceBasis,
                      observedDays,
                      isVerifiedHistoricalLow,
                      checkedAt,
                      verifiedAt,
                      availability,
                      voucherCode,
                      voucherEndsAt,
                      goUrl,
                      regularGoUrl,
                    },
                    Date.now(),
                  ),
                ),
              },
            ],
          }),
        },
        { signal: controller.signal },
      );

      ctx.registerTool(
        {
          name: historyToolName,
          description: `Fetch recorded 90-day daily price history points for ${productName}.`,
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
          execute: async () => {
            const res = await fetch(`/api/price-history?productId=${encodeURIComponent(productId)}`);
            const data = res.ok ? await res.json() : { error: `HTTP ${res.status}`, points: [] };
            return {
              content: [{ type: 'text', text: JSON.stringify(data) }],
            };
          },
        },
        { signal: controller.signal },
      );
    } catch {
      // Experimental WebMCP surfaces can vary across browsers — degrade silently.
    }

    return () => {
      controller.abort();
      try {
        ctx.unregisterTool?.(offerToolName);
        ctx.unregisterTool?.(historyToolName);
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [
    productId,
    slug,
    productName,
    shopName,
    salePrice,
    originalPrice,
    effectivePrice,
    currency,
    referenceBasis,
    observedDays,
    isVerifiedHistoricalLow,
    checkedAt,
    verifiedAt,
    availability,
    voucherCode,
    voucherEndsAt,
    goUrl,
    regularGoUrl,
  ]);

  return null;
}
