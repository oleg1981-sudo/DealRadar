#!/usr/bin/env node
/**
 * Outbound High-EV Deal & Voucher Alert Broadcaster (Telegram / Discord).
 *
 * Selects newly promoted DACH hardware deals (sale_price >= 80 EUR with >=15%
 * discount or active AWIN voucher), deduplicates against previously announced
 * IDs in ops_metrics, and posts concise German notifications when webhook / bot
 * credentials are configured. No-ops cleanly when secrets are unset.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const IS_MAIN = require.main === module;

function loadEnvLocal() {
  const p = path.join(process.cwd(), '.env.local');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

function selectPublishableDeals(deals, alreadySentSet = new Set(), promoByMerchant = new Map(), maxItems = 3) {
  const candidates = [];
  for (const d of deals) {
    if (d.hidden || alreadySentSet.has(d.product_id)) continue;
    const price = Number(d.sale_price);
    const discount = Number(d.discount_percent || 0);
    const hasPromo = d.merchant_id && promoByMerchant.has(String(d.merchant_id));
    if (!Number.isFinite(price) || price < 80) continue;
    if (discount < 15 && !hasPromo) continue;
    candidates.push({ deal: d, promo: hasPromo ? promoByMerchant.get(String(d.merchant_id)) : null });
  }
  return candidates
    .sort((a, b) => Number(b.deal.discount_percent || 0) - Number(a.deal.discount_percent || 0) || Number(b.deal.sale_price) - Number(a.deal.sale_price))
    .slice(0, maxItems);
}

function formatAlertMessage({ deal, promo }, siteBase = 'https://dealradar.me') {
  const slug = deal.slug || deal.product_id;
  const goUrl = `${siteBase.replace(/\/+$/, '')}/go/${encodeURIComponent(slug)}?c=alert`;
  const pdpUrl = `${siteBase.replace(/\/+$/, '')}/de/deal/${encodeURIComponent(slug)}`;
  const voucherPart = promo?.code ? `\nGutschein-Code: ${promo.code} (${promo.title})` : '';
  return [
    `[Anzeige] ${deal.product_name}`,
    `Preis: ${Number(deal.sale_price).toFixed(2)} ${deal.currency || 'EUR'}${Number(deal.discount_percent) > 0 ? ` (-${deal.discount_percent}%)` : ''} bei ${deal.shop_name}`,
    voucherPart,
    `Direkt zum Angebot: ${goUrl}`,
    `Preisverlauf & Details: ${pdpUrl}`,
  ]
    .filter(Boolean)
    .join('\n');
}

async function main() {
  loadEnvLocal();
  const tgToken = process.env.TELEGRAM_BOT_TOKEN || '';
  const tgChat = process.env.TELEGRAM_CHAT_ID || '';
  const discordUrl = process.env.DISCORD_WEBHOOK_URL || '';
  const supaUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const siteBase = (process.env.NEXT_PUBLIC_SITE_URL || 'https://dealradar.me').replace(/\/+$/, '');

  if (!tgToken && !discordUrl) {
    console.log('[publish-alerts] No TELEGRAM_BOT_TOKEN or DISCORD_WEBHOOK_URL set — clean no-op.');
    return;
  }
  if (!supaUrl || !srk) {
    console.warn('[publish-alerts] SUPABASE_URL/KEY not set — skipping.');
    return;
  }

  const headers = { apikey: srk, Authorization: `Bearer ${srk}` };
  const [dealsRes, promosRes, sentRes] = await Promise.all([
    fetch(`${supaUrl}/rest/v1/deals?country=eq.DE&hidden=eq.false&sale_price=gte.80&order=last_updated.desc&limit=100`, { headers }),
    fetch(`${supaUrl}/rest/v1/merchant_promotions?status=eq.active&select=advertiser_id,code,title`, { headers }),
    fetch(`${supaUrl}/rest/v1/ops_metrics?key=eq.published_alert_ids&select=meta`, { headers }),
  ]);

  const deals = dealsRes.ok ? await dealsRes.json() : [];
  const promos = promosRes.ok ? await promosRes.json() : [];
  const sentJson = sentRes.ok ? await sentRes.json() : [];
  const prevIds = Array.isArray(sentJson?.[0]?.meta?.ids) ? sentJson[0].meta.ids : [];
  const sentSet = new Set(prevIds);

  const promoByMerchant = new Map();
  for (const p of promos) {
    if (p.code && !promoByMerchant.has(String(p.advertiser_id))) {
      promoByMerchant.set(String(p.advertiser_id), p);
    }
  }

  const chosen = selectPublishableDeals(deals, sentSet, promoByMerchant, 3);
  if (chosen.length === 0) {
    console.log('[publish-alerts] 0 new qualifying deals to broadcast.');
    return;
  }

  for (const item of chosen) {
    const text = formatAlertMessage(item, siteBase);
    if (tgToken && tgChat) {
      await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: tgChat, text, disable_web_page_preview: false }),
      });
    }
    if (discordUrl) {
      await fetch(discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      });
    }
    sentSet.add(item.deal.product_id);
  }

  await fetch(`${supaUrl}/rest/v1/ops_metrics?on_conflict=key`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([
      {
        key: 'published_alert_ids',
        value: sentSet.size,
        recorded_at: new Date().toISOString(),
        meta: { ids: [...sentSet].slice(-200) },
      },
    ]),
  });

  console.log(`[publish-alerts] broadcasted ${chosen.length} qualifying high-EV deals.`);
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[publish-alerts] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = { selectPublishableDeals, formatAlertMessage };
