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
  registerTool?: (tool: WebMcpTool) => void;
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
  voucherCode: string | null;
  goUrl: string;
}

export function WebMcpBridge(props: WebMcpBridgeProps) {
  useEffect(() => {
    const navCtx = (navigator as Navigator & { modelContext?: ModelContextLike }).modelContext;
    const docCtx = (document as Document & { modelContext?: ModelContextLike }).modelContext;
    const ctx = navCtx ?? docCtx;
    if (!ctx?.registerTool) return;

    const offerToolName = 'get_current_offer';
    const historyToolName = 'get_price_history';

    try {
      ctx.registerTool({
        name: offerToolName,
        description: `Return verified price, voucher, PAngV reference basis, and referral URL for ${props.productName}.`,
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        execute: () => ({
          product_id: props.productId,
          slug: props.slug,
          product_name: props.productName,
          shop_name: props.shopName,
          sale_price: props.salePrice,
          original_price: props.originalPrice,
          effective_price: props.effectivePrice,
          currency: props.currency,
          reference_basis: props.referenceBasis,
          observed_days: props.observedDays,
          is_verified_historical_low: props.isVerifiedHistoricalLow,
          checked_at: props.checkedAt,
          voucher_code: props.voucherCode,
          go_url: props.goUrl,
        }),
      });

      ctx.registerTool({
        name: historyToolName,
        description: `Fetch recorded 90-day daily price history points for ${props.productName}.`,
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        execute: async () => {
          const res = await fetch(`/api/price-history?productId=${encodeURIComponent(props.productId)}`);
          if (!res.ok) return { error: `HTTP ${res.status}`, points: [] };
          return res.json();
        },
      });
    } catch {
      // Experimental WebMCP surfaces can vary across browsers — degrade silently.
    }

    return () => {
      try {
        ctx.unregisterTool?.(offerToolName);
        ctx.unregisterTool?.(historyToolName);
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [props]);

  return null;
}
