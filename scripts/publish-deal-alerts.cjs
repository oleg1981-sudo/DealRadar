#!/usr/bin/env node
/**
 * Outbound High-EV Deal & Voucher Alert Broadcaster
 * (Telegram / Discord / WhatsApp Cloud API / Opt-In Distribution Webhook).
 *
 * Anti-spam & compliance rules:
 * - Max 3 broadcasts per run (`MAX_BROADCASTS_PER_RUN = 3`), max 1 item per merchant.
 * - Strict quality floor: `sale_price >= 80 EUR` and (`discount_percent >= 15` or active promo).
 * - Mandatory `[Anzeige]` commercial disclosure + `/go/<slug>?c=alert` tracking link.
 * - Opt-in / owned channels ONLY — automated posting to community forums such as
 *   mydealz.de or Reddit is strictly prohibited.
 * - No-ops cleanly when channel credentials are unset.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  filterActivePromotions,
  isPromotionApplicableToDeal,
  computeVoucherSavings,
} = require('./lib/promo-match.cjs');

const IS_MAIN = require.main === module;
const MAX_BROADCASTS_PER_RUN = 3;
const ANTI_SPAM_POLICY = Object.freeze({
  maxBroadcastsPerRun: MAX_BROADCASTS_PER_RUN,
  maxPerMerchantPerRun: 1,
  minSalePriceEur: 80,
  minDiscountPercent: 15,
  requireDisclosure: '[Anzeige]',
  prohibitedCommunities: ['mydealz.de', 'reddit'],
});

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

function parseRecipientList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return [...new Set(
    raw
      .split(/[,;\n]/)
      .map((s) => s.trim().replace(/[^\d+]/g, '').replace(/^\+/, ''))
      .filter((s) => s.length >= 6),
  )];
}

function resolveBestApplicablePromo(deal, promoEntry, now = new Date()) {
  if (!promoEntry) return null;
  const list = Array.isArray(promoEntry) ? promoEntry : [promoEntry];
  const price = Number(deal?.sale_price);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  let best = null;
  let bestSavings = 0;
  for (const p of list) {
    if (!p || !p.code) continue;
    const status = String(p.status ?? 'active');
    if (status !== 'active') continue;
    const startsAt = p.starts_at ?? p.startsAt;
    const endsAt = p.ends_at ?? p.endsAt;
    if (startsAt && Number.isFinite(Date.parse(startsAt)) && Date.parse(startsAt) > nowMs) continue;
    if (endsAt && Number.isFinite(Date.parse(endsAt)) && Date.parse(endsAt) <= nowMs) continue;
    if (!isPromotionApplicableToDeal(deal, p)) continue;
    const savings = computeVoucherSavings(price, p);
    if (savings <= 0) continue;
    if (!best || savings > bestSavings) {
      best = p;
      bestSavings = savings;
    }
  }
  return best;
}

function selectPublishableDeals(deals, alreadySentSet = new Set(), promoByMerchant = new Map(), maxItems = 3, now = new Date()) {
  const cap = Math.min(MAX_BROADCASTS_PER_RUN, Math.max(0, Number(maxItems) || 0));
  if (!Array.isArray(deals) || cap === 0) return [];
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));

  const candidates = [];
  for (const d of deals) {
    if (!d || d.hidden || alreadySentSet.has(d.product_id)) continue;
    const outcome = d.last_verify_outcome ?? d.lastVerifyOutcome ?? null;
    if (outcome !== 'ok-live' && outcome !== 'no-discount') continue;
    const verifiedAt = d.last_verified ?? d.lastVerified ?? null;
    const verifiedMs = verifiedAt ? Date.parse(verifiedAt) : NaN;
    if (!Number.isFinite(verifiedMs) || verifiedMs < nowMs - 7 * 24 * 3600 * 1000 || verifiedMs > nowMs + 300_000) {
      continue;
    }
    const price = Number(d.sale_price);
    const discount = Number(d.discount_percent || 0);
    if (!Number.isFinite(price) || price < ANTI_SPAM_POLICY.minSalePriceEur) continue;
    const promoEntry = d.merchant_id ? promoByMerchant.get(String(d.merchant_id)) : null;
    const matchedPromo = resolveBestApplicablePromo(d, promoEntry, now);
    if (discount < ANTI_SPAM_POLICY.minDiscountPercent && !matchedPromo) continue;
    candidates.push({ deal: d, promo: matchedPromo });
  }

  candidates.sort(
    (a, b) =>
      Number(b.deal.discount_percent || 0) - Number(a.deal.discount_percent || 0) ||
      Number(b.deal.sale_price) - Number(a.deal.sale_price),
  );

  const seenMerchants = new Set();
  const selected = [];
  for (const item of candidates) {
    const diversityKey = String(item.deal.merchant_id || item.deal.shop_name || item.deal.product_id);
    if (seenMerchants.has(diversityKey)) continue;
    seenMerchants.add(diversityKey);
    selected.push(item);
    if (selected.length >= cap) break;
  }
  return selected;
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

function configuredDestinationKeys(channels) {
  const keys = [];
  if (channels?.tgToken && channels?.tgChat) keys.push('telegram');
  if (channels?.discordUrl) keys.push('discord');
  if (channels?.waToken && channels?.waPhoneId && Array.isArray(channels?.waRecipients)) {
    for (const to of channels.waRecipients) keys.push(`whatsapp:${to}`);
  }
  if (channels?.distributionWebhookUrl) keys.push('webhook');
  return keys;
}

async function broadcastItemDetailed(item, channels, siteBase, fetchImpl = fetch, alreadyDeliveredSet = new Set()) {
  const text = formatAlertMessage(item, siteBase);
  const slug = item.deal.slug || item.deal.product_id;
  const base = siteBase.replace(/\/+$/, '');
  const goUrl = `${base}/go/${encodeURIComponent(slug)}?c=alert`;
  const pdpUrl = `${base}/de/deal/${encodeURIComponent(slug)}`;
  const skipSet = alreadyDeliveredSet instanceof Set ? alreadyDeliveredSet : new Set(alreadyDeliveredSet || []);
  const succeeded = [];
  const failed = [];
  let attemptedCount = 0;

  if (channels.tgToken && channels.tgChat && !skipSet.has('telegram')) {
    attemptedCount++;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${channels.tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: channels.tgChat, text, disable_web_page_preview: false }),
      });
      if (res.ok) succeeded.push('telegram');
      else {
        failed.push('telegram');
        console.warn(`[publish-alerts] Telegram HTTP ${res.status}`);
      }
    } catch (err) {
      failed.push('telegram');
      console.warn(`[publish-alerts] Telegram error: ${err?.message || err}`);
    }
  }

  if (channels.discordUrl && !skipSet.has('discord')) {
    attemptedCount++;
    try {
      const res = await fetchImpl(channels.discordUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      });
      if (res.ok) succeeded.push('discord');
      else {
        failed.push('discord');
        console.warn(`[publish-alerts] Discord HTTP ${res.status}`);
      }
    } catch (err) {
      failed.push('discord');
      console.warn(`[publish-alerts] Discord error: ${err?.message || err}`);
    }
  }

  if (channels.waToken && channels.waPhoneId && Array.isArray(channels.waRecipients) && channels.waRecipients.length > 0) {
    for (const to of channels.waRecipients) {
      const destKey = `whatsapp:${to}`;
      if (skipSet.has(destKey)) continue;
      attemptedCount++;
      try {
        const res = await fetchImpl(`https://graph.facebook.com/v21.0/${encodeURIComponent(channels.waPhoneId)}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${channels.waToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { preview_url: true, body: text },
          }),
        });
        if (res.ok) succeeded.push(destKey);
        else {
          failed.push(destKey);
          console.warn(`[publish-alerts] WhatsApp (${to.slice(-4)}) HTTP ${res.status}`);
        }
      } catch (err) {
        failed.push(destKey);
        console.warn(`[publish-alerts] WhatsApp (${to.slice(-4)}) error: ${err?.message || err}`);
      }
    }
  }

  if (channels.distributionWebhookUrl && !skipSet.has('webhook')) {
    attemptedCount++;
    try {
      const res = await fetchImpl(channels.distributionWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'dealradar-alert',
          disclosure: ANTI_SPAM_POLICY.requireDisclosure,
          productId: item.deal.product_id,
          slug,
          productName: item.deal.product_name,
          shopName: item.deal.shop_name,
          salePrice: Number(item.deal.sale_price),
          currency: item.deal.currency || 'EUR',
          discountPercent: Number(item.deal.discount_percent || 0),
          voucherCode: item.promo?.code || null,
          goUrl,
          pdpUrl,
          text,
          publishedAt: new Date().toISOString(),
        }),
      });
      if (res.ok) succeeded.push('webhook');
      else {
        failed.push('webhook');
        console.warn(`[publish-alerts] Distribution webhook HTTP ${res.status}`);
      }
    } catch (err) {
      failed.push('webhook');
      console.warn(`[publish-alerts] Distribution webhook error: ${err?.message || err}`);
    }
  }

  return {
    deliveredCount: succeeded.length,
    attemptedCount,
    succeeded,
    failed,
  };
}

async function broadcastItem(item, channels, siteBase, fetchImpl = fetch, alreadyDeliveredSet = new Set()) {
  const res = await broadcastItemDetailed(item, channels, siteBase, fetchImpl, alreadyDeliveredSet);
  return res.deliveredCount;
}

async function runBroadcastCycle({
  deals,
  promos,
  prevMeta = null,
  channels,
  siteBase = 'https://dealradar.me',
  now = new Date(),
  fetchImpl = fetch,
  persistProgressFn = async () => {},
}) {
  const activeDestKeys = configuredDestinationKeys(channels);
  if (activeDestKeys.length === 0) {
    return { chosenCount: 0, broadcasted: 0, partialCount: 0, totalAttempted: 0, totalDelivered: 0, meta: prevMeta || { ids: [], byChannel: {} } };
  }

  const prevIds = Array.isArray(prevMeta?.ids) ? prevMeta.ids.map(String) : [];
  const rawByChannel = prevMeta?.byChannel && typeof prevMeta.byChannel === 'object' ? prevMeta.byChannel : {};
  const byChannel = {};
  for (const [pid, list] of Object.entries(rawByChannel)) {
    if (Array.isArray(list)) byChannel[pid] = [...new Set(list.map(String))];
  }

  const fullyCompletedSet = new Set();
  for (const pid of prevIds) {
    const sentDests = byChannel[pid];
    // Legacy entries with no per-channel map or entries that already reached every currently configured destination are complete.
    if (!sentDests || activeDestKeys.every((k) => sentDests.includes(k))) {
      fullyCompletedSet.add(pid);
    }
  }
  for (const [pid, sentDests] of Object.entries(byChannel)) {
    if (activeDestKeys.every((k) => sentDests.includes(k))) {
      fullyCompletedSet.add(pid);
    }
  }

  const promoByMerchant = filterActivePromotions(promos, now);
  const chosen = selectPublishableDeals(deals, fullyCompletedSet, promoByMerchant, MAX_BROADCASTS_PER_RUN, now);
  if (chosen.length === 0) {
    return { chosenCount: 0, broadcasted: 0, partialCount: 0, totalAttempted: 0, totalDelivered: 0, meta: { ids: prevIds, byChannel } };
  }

  const completedOrdered = [...fullyCompletedSet];
  let broadcasted = 0;
  let partialCount = 0;
  let totalAttempted = 0;
  let totalDelivered = 0;

  const buildSnapshotMeta = () => {
    const trimmedIds = completedOrdered.slice(-200);
    const keepKeys = new Set([...trimmedIds, ...Object.keys(byChannel).slice(-250)]);
    const trimmedByChannel = {};
    for (const k of keepKeys) {
      if (byChannel[k]) trimmedByChannel[k] = byChannel[k];
    }
    return { ids: trimmedIds, byChannel: trimmedByChannel };
  };

  for (const item of chosen) {
    const pid = String(item.deal.product_id);
    const alreadyForPid = new Set(byChannel[pid] || []);
    const detail = await broadcastItemDetailed(item, channels, siteBase, fetchImpl, alreadyForPid);
    totalAttempted += detail.attemptedCount;
    totalDelivered += detail.deliveredCount;

    if (detail.succeeded.length > 0) {
      const mergedDests = [...new Set([...alreadyForPid, ...detail.succeeded])];
      byChannel[pid] = mergedDests;
      if (activeDestKeys.every((k) => mergedDests.includes(k))) {
        if (!fullyCompletedSet.has(pid)) {
          fullyCompletedSet.add(pid);
          completedOrdered.push(pid);
        }
        broadcasted++;
      } else {
        partialCount++;
      }
      // Checkpoint immediately after each item with >=1 successful channel send so a later crash never causes duplicate resends.
      await persistProgressFn(buildSnapshotMeta(), completedOrdered.length);
    }
  }

  if (totalAttempted > 0 && totalDelivered === 0) {
    throw new Error(`All ${totalAttempted} configured broadcast delivery attempt(s) failed`);
  }

  return {
    chosenCount: chosen.length,
    broadcasted,
    partialCount,
    totalAttempted,
    totalDelivered,
    meta: buildSnapshotMeta(),
  };
}

async function main() {
  loadEnvLocal();
  const tgToken = process.env.TELEGRAM_BOT_TOKEN || '';
  const tgChat = process.env.TELEGRAM_CHAT_ID || '';
  const discordUrl = process.env.DISCORD_WEBHOOK_URL || '';
  const waToken = process.env.WHATSAPP_ACCESS_TOKEN || '';
  const waPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  const waRecipients = parseRecipientList(process.env.WHATSAPP_RECIPIENT_LIST || '');
  const distributionWebhookUrl = process.env.DISTRIBUTION_WEBHOOK_URL || '';
  const supaUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const siteBase = (process.env.NEXT_PUBLIC_SITE_URL || 'https://dealradar.me').replace(/\/+$/, '');

  const tgReady = Boolean(tgToken && tgChat);
  const waReady = Boolean(waToken && waPhoneId && waRecipients.length > 0);
  if (!tgReady && !discordUrl && !waReady && !distributionWebhookUrl) {
    console.log('[publish-alerts] No broadcast channel credentials configured (Telegram/Discord/WhatsApp/Webhook) — clean no-op.');
    return;
  }
  if (!supaUrl || !srk) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when broadcast channels are configured.');
  }

  const headers = { apikey: srk, Authorization: `Bearer ${srk}` };
  const [dealsRes, sentRes] = await Promise.all([
    fetch(`${supaUrl}/rest/v1/deals?country=eq.DE&hidden=eq.false&sale_price=gte.80&order=last_updated.desc&limit=100`, { headers }),
    fetch(`${supaUrl}/rest/v1/ops_metrics?key=eq.published_alert_ids&select=meta`, { headers }),
  ]);
  if (!dealsRes.ok) {
    throw new Error(`Failed to read candidate deals: HTTP ${dealsRes.status} ${await dealsRes.text()}`);
  }
  if (!sentRes.ok) {
    throw new Error(`Failed to read published_alert_ids history: HTTP ${sentRes.status} ${await sentRes.text()}`);
  }

  const promos = [];
  for (let from = 0; ; from += 900) {
    const promosRes = await fetch(
      `${supaUrl}/rest/v1/merchant_promotions?status=in.(active,revoked)&select=promotion_id,advertiser_id,code,title,description,terms,discount_type,discount_value,min_spend,starts_at,ends_at,status&order=promotion_id.asc`,
      { headers: { ...headers, Range: `${from}-${from + 899}` } },
    );
    if (!promosRes.ok) {
      throw new Error(`Failed to read merchant_promotions: HTTP ${promosRes.status} ${await promosRes.text()}`);
    }
    const page = await promosRes.json();
    promos.push(...page);
    if (page.length < 900) break;
  }

  const deals = await dealsRes.json();
  const sentJson = await sentRes.json();
  const prevMeta = sentJson?.[0]?.meta && typeof sentJson[0].meta === 'object' ? sentJson[0].meta : { ids: [] };

  const channels = {
    tgToken,
    tgChat,
    discordUrl,
    waToken,
    waPhoneId,
    waRecipients,
    distributionWebhookUrl,
  };

  const persistProgressFn = async (metaSnapshot, completedCount) => {
    const saveRes = await fetch(`${supaUrl}/rest/v1/ops_metrics?on_conflict=key`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([
        {
          key: 'published_alert_ids',
          value: completedCount,
          recorded_at: new Date().toISOString(),
          meta: metaSnapshot,
        },
      ]),
    });
    if (!saveRes.ok) {
      throw new Error(`Failed to persist published_alert_ids: HTTP ${saveRes.status} ${await saveRes.text()}`);
    }
  };

  const cycle = await runBroadcastCycle({
    deals,
    promos,
    prevMeta,
    channels,
    siteBase,
    now: new Date(),
    fetchImpl: fetch,
    persistProgressFn,
  });

  if (cycle.chosenCount === 0) {
    console.log('[publish-alerts] 0 new qualifying deals to broadcast.');
    return;
  }

  console.log(
    `[publish-alerts] broadcasted ${cycle.broadcasted}/${cycle.chosenCount} complete (${cycle.partialCount} partial retry-pending).`,
  );
}

if (IS_MAIN) {
  main().catch((e) => {
    console.error('[publish-alerts] FAILED:', e.message);
    process.exit(1);
  });
}

module.exports = {
  ANTI_SPAM_POLICY,
  MAX_BROADCASTS_PER_RUN,
  parseRecipientList,
  selectPublishableDeals,
  formatAlertMessage,
  configuredDestinationKeys,
  broadcastItem,
  broadcastItemDetailed,
  runBroadcastCycle,
};
