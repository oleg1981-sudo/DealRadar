import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { MerchantPromotion } from '@/lib/db/promotions.repo';

vi.mock('server-only', () => ({}));

import { isShopperOfferPromotion } from '@/lib/offers/voucher-hub';

const req = createRequire(import.meta.url);
const { RESTRICTED_PRODUCT_PATTERN, isRestrictedProductText } = req('../../../scripts/lib/brand-safety.cjs');
const { normalizeRow } = req('../../../scripts/ingest-awin.cjs');
const ROOT = path.resolve(__dirname, '../../..');

describe('product- and promotion-level brand safety', () => {
  it('blocks CBD/cannabis, nicotine/vaping, tobacco and adult items while keeping lawful look-alikes', () => {
    for (const restricted of [
      'Cannabis Gel mit 1.000 mg CBD – kühlend + 10 ml Cannabisöl gratis',
      'CBD-Öl 10% Vollspektrum',
      'Cannabidiol Tropfen 30 ml',
      'E-Zigarette Starter Set',
      'Nikotinbeutel Mint',
      'Vape Pen 2ml',
      'Pfeifentabak Vanille 50g',
      'Zigarettenpapier King Size',
      'Erotik Massageöl',
      'THC-freies Hanfspray',
    ]) {
      expect(isRestrictedProductText(restricted), restricted).toBe(true);
    }
    for (const allowed of [
      'Hanföl Kapseln 60 Stück',
      'Elpixol Algenöl 1000mg Kapseln',
      'Shark Thermo Cup THC100',
      'Abcbd Steckdosenleiste',
      'Kratzbaum für Katzen',
      'Tabaluga Kinderbuch',
      'Kfz Zigarettenanzünder Adapter 12V',
      'Powerstation 1024Wh mit Zigarettenanzünder-Ausgang',
    ]) {
      expect(isRestrictedProductText(allowed), allowed).toBe(false);
    }
  });

  it('embeds the identical pattern in the database trigger and its backfill so no write path can publish restricted rows', () => {
    const schema = fs.readFileSync(path.join(ROOT, 'supabase/schema.sql'), 'utf8');
    const literal = `'${RESTRICTED_PRODUCT_PATTERN}'`;
    expect(schema).toContain('create trigger trigger_deals_brand_safety');
    expect(schema.split(`product_name ~* ${literal}`).length - 1).toBe(2);
    // Fires before first-publication stamping (PostgreSQL orders same-timing triggers by name).
    expect('trigger_deals_brand_safety' < 'trigger_deals_first_published').toBe(true);
  });

  it('never ingests restricted feed rows and never promotes restricted promotions', () => {
    const row: Record<string, string> = {
      in_stock: '1',
      product_name: 'Cannabis Gel mit 1.000 mg CBD',
      search_price: '19.90',
      rrp_price: '29.90',
      currency: 'EUR',
      aw_product_id: '123',
      merchant_id: '81425',
      merchant_name: 'Mediakos DE',
      aw_deep_link: 'https://www.awin1.com/pclick.php?p=1&a=2951525&m=81425',
    };
    expect(normalizeRow((k: string) => row[k] ?? '', () => ({}))).toBeNull();

    const promo: MerchantPromotion = {
      promotionId: 'cbd-1',
      advertiserId: '81425',
      advertiserName: 'Mediakos DE',
      code: null,
      title: 'Cannabis Gel mit 1.000 mg CBD – kühlend + 10 ml Cannabisöl gratis',
      description: null,
      discountType: 'percentage',
      discountValue: 20,
      minSpend: null,
      currency: 'EUR',
      attributable: false,
      deeplink: null,
      terms: 'Solange der Vorrat reicht.',
      startsAt: null,
      endsAt: null,
      status: 'active',
      source: 'awin_api',
    };
    expect(isShopperOfferPromotion(promo)).toBe(false);
    expect(isShopperOfferPromotion({ ...promo, title: '20% Rabatt auf Algenöl Kapseln' })).toBe(true);
  });
});
