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

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  filterActivePromotions,
  isPromotionApplicableToDeal,
  computeVoucherSavings,
} = require('./lib/promo-match.cjs');

const IS_MAIN = require.main === module;
const MAX_BROADCASTS_PER_RUN = 3;
const MAX_CHANNEL_ATTEMPTS = 3;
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

function parseSecretList(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean))];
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
    const savings = computeVoucherSavings(price, p, deal?.currency || 'EUR');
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

const DEFAULT_DESTINATION_TIMEOUT_MS = 10_000;

function cleanWhatsappRecipient(recipient) {
  return String(recipient || '').trim().replace(/[^\d+]/g, '').replace(/^\+/, '');
}

function resolveWhatsappStableSalt(channels) {
  return (
    channels?.broadcastKeySalt ||
    process.env.BROADCAST_KEY_SALT ||
    channels?.serviceRoleKey ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    'dealradar-whatsapp-destination'
  );
}

function whatsappDestinationKey(recipient, channels) {
  const clean = cleanWhatsappRecipient(recipient);
  // Versioned (`v2_`) stable HMAC using `BROADCAST_KEY_SALT` / `SUPABASE_SERVICE_ROLE_KEY`, NEVER `WHATSAPP_ACCESS_TOKEN`,
  // so rotating expiring Meta bearer tokens never invalidates destination delivery history or replays alerts.
  const salt = resolveWhatsappStableSalt(channels);
  const digest = crypto.createHmac('sha256', String(salt)).update(clean).digest('hex').slice(0, 16);
  return `whatsapp:v2_${digest}`;
}

function buildLegacyWhatsappKeyMigrationMap(channels) {
  const map = new Map();
  const recipients = Array.isArray(channels?.waRecipients) ? channels.waRecipients : [];
  if (recipients.length === 0) return map;
  const candidateLegacySalts = [
    ...new Set(
      [
        channels?.waToken,
        process.env.WHATSAPP_ACCESS_TOKEN,
        ...(Array.isArray(channels?.legacyWaTokens) ? channels.legacyWaTokens : []),
        ...(Array.isArray(channels?.previousBroadcastKeySalts) ? channels.previousBroadcastKeySalts : []),
        channels?.broadcastKeySalt,
        process.env.BROADCAST_KEY_SALT,
        channels?.serviceRoleKey,
        process.env.SUPABASE_SERVICE_ROLE_KEY,
        'dealradar-whatsapp-destination',
      ]
        .filter((s) => s !== undefined && s !== null && String(s) !== '')
        .map(String),
    ),
  ];
  for (const r of recipients) {
    const clean = cleanWhatsappRecipient(r);
    if (!clean) continue;
    const v2Key = whatsappDestinationKey(clean, channels);
    for (const legacySalt of candidateLegacySalts) {
      const legacyDigest = crypto.createHmac('sha256', legacySalt).update(clean).digest('hex').slice(0, 16);
      map.set(`whatsapp:h_${legacyDigest}`.toLowerCase(), v2Key);
      // Also map `whatsapp:v2_<prevSaltDigest>` -> `v2Key` so introducing or rotating `BROADCAST_KEY_SALT`
      // after `SUPABASE_SERVICE_ROLE_KEY`-salted v2 checkpoints exist migrates without replaying alerts.
      map.set(`whatsapp:v2_${legacyDigest}`.toLowerCase(), v2Key);
    }
  }
  return map;
}

function sanitizeDestinationKey(rawKey, channels, legacyMap = null) {
  const s = String(rawKey || '').trim();
  if (!s.startsWith('whatsapp:')) return s;
  const rest = s.slice('whatsapp:'.length);
  if (/^v2_[0-9a-f]{16}$/i.test(rest)) {
    const lower = `whatsapp:${rest.toLowerCase()}`;
    const lookup = legacyMap || buildLegacyWhatsappKeyMigrationMap(channels);
    // Migrate ONLY when cryptographically proven against a known historical salt and recipient preimage;
    // preserve unmatched v2 digests verbatim so temporarily removing a recipient never collapses delivery history.
    if (lookup.has(lower)) return lookup.get(lower);
    return lower;
  }
  if (/^h_[0-9a-f]{16}$/i.test(rest)) {
    const lookup = legacyMap || buildLegacyWhatsappKeyMigrationMap(channels);
    const lower = `whatsapp:${rest.toLowerCase()}`;
    if (lookup.has(lower)) return lookup.get(lower);
    return lower;
  }
  return whatsappDestinationKey(rest, channels);
}

function applyMonotonicCheckpoint(existingMeta, incomingMeta) {
  if (!incomingMeta || typeof incomingMeta !== 'object') return existingMeta;
  if (!existingMeta || typeof existingMeta !== 'object') return incomingMeta;
  const oldRev =
    typeof existingMeta.revision === 'number' && Number.isInteger(existingMeta.revision)
      ? existingMeta.revision
      : typeof existingMeta.revision === 'string' && /^\d+$/.test(existingMeta.revision)
        ? Number(existingMeta.revision)
        : NaN;
  const newRev =
    typeof incomingMeta.revision === 'number' && Number.isInteger(incomingMeta.revision)
      ? incomingMeta.revision
      : typeof incomingMeta.revision === 'string' && /^\d+$/.test(incomingMeta.revision)
        ? Number(incomingMeta.revision)
        : NaN;
  if (Number.isFinite(oldRev) && oldRev >= 0 && (!Number.isFinite(newRev) || newRev <= oldRev)) {
    return existingMeta;
  }
  return incomingMeta;
}

function configuredDestinationKeys(channels) {
  const keys = [];
  if (channels?.tgToken && channels?.tgChat) keys.push('telegram');
  if (channels?.discordUrl) keys.push('discord');
  if (channels?.waToken && channels?.waPhoneId && Array.isArray(channels?.waRecipients)) {
    for (const to of channels.waRecipients) keys.push(whatsappDestinationKey(to, channels));
  }
  if (channels?.distributionWebhookUrl) keys.push('webhook');
  return keys;
}

function isPermanentHttpFailure(status) {
  const code = Number(status);
  return Number.isFinite(code) && code >= 400 && code < 500 && code !== 408 && code !== 429;
}

function fetchWithDestinationTimeout(fetchImpl, url, init, timeoutMs = DEFAULT_DESTINATION_TIMEOUT_MS) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_DESTINATION_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`destination request timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([
    Promise.resolve().then(() => fetchImpl(url, { ...init, signal: ctrl.signal })),
    timeoutPromise,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function sendToSingleDestination(item, destKey, channels, siteBase, fetchImpl = fetch) {
  const text = formatAlertMessage(item, siteBase);
  const slug = item.deal.slug || item.deal.product_id;
  const base = siteBase.replace(/\/+$/, '');
  const goUrl = `${base}/go/${encodeURIComponent(slug)}?c=alert`;
  const pdpUrl = `${base}/de/deal/${encodeURIComponent(slug)}`;
  const timeoutMs = Number(channels?.requestTimeoutMs) > 0 ? Number(channels.requestTimeoutMs) : DEFAULT_DESTINATION_TIMEOUT_MS;

  try {
    let res;
    if (destKey === 'telegram') {
      res = await fetchWithDestinationTimeout(
        fetchImpl,
        `https://api.telegram.org/bot${channels.tgToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: channels.tgChat, text, disable_web_page_preview: false }),
        },
        timeoutMs,
      );
      if (!res.ok) console.warn(`[publish-alerts] Telegram HTTP ${res.status}`);
    } else if (destKey === 'discord') {
      res = await fetchWithDestinationTimeout(
        fetchImpl,
        channels.discordUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: text }),
        },
        timeoutMs,
      );
      if (!res.ok) console.warn(`[publish-alerts] Discord HTTP ${res.status}`);
    } else if (destKey === 'webhook') {
      res = await fetchWithDestinationTimeout(
        fetchImpl,
        channels.distributionWebhookUrl,
        {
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
        },
        timeoutMs,
      );
      if (!res.ok) console.warn(`[publish-alerts] Distribution webhook HTTP ${res.status}`);
    } else if (destKey.startsWith('whatsapp:')) {
      const to = (channels.waRecipients || []).find((r) => whatsappDestinationKey(r, channels) === destKey);
      if (!to) return { ok: false, permanent: true };
      res = await fetchWithDestinationTimeout(
        fetchImpl,
        `https://graph.facebook.com/v21.0/${encodeURIComponent(channels.waPhoneId)}/messages`,
        {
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
        },
        timeoutMs,
      );
      if (!res.ok) console.warn(`[publish-alerts] WhatsApp (${to.slice(-4)}) HTTP ${res.status}`);
    } else {
      return { ok: false, permanent: true };
    }
    if (res.ok) return { ok: true, permanent: false };
    return { ok: false, permanent: isPermanentHttpFailure(res.status) };
  } catch (err) {
    console.warn(`[publish-alerts] ${destKey} error: ${err?.message || err}`);
    return { ok: false, permanent: false };
  }
}

async function broadcastItemDetailed(item, channels, siteBase, fetchImpl = fetch, alreadyDeliveredSet = new Set()) {
  const skipSet = alreadyDeliveredSet instanceof Set ? alreadyDeliveredSet : new Set(alreadyDeliveredSet || []);
  const targets = configuredDestinationKeys(channels).filter((k) => !skipSet.has(k));
  const succeeded = [];
  const failed = [];
  const permanentFailed = [];
  await Promise.all(
    targets.map(async (destKey) => {
      const res = await sendToSingleDestination(item, destKey, channels, siteBase, fetchImpl);
      if (res.ok) succeeded.push(destKey);
      else {
        failed.push(destKey);
        if (res.permanent) permanentFailed.push(destKey);
      }
    }),
  );
  return {
    deliveredCount: succeeded.length,
    attemptedCount: targets.length,
    succeeded,
    failed,
    permanentFailed,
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
  const legacyWaMap = buildLegacyWhatsappKeyMigrationMap(channels);
  const checkpointTimeoutMs =
    Number(channels?.checkpointTimeoutMs) > 0 ? Number(channels.checkpointTimeoutMs) : DEFAULT_DESTINATION_TIMEOUT_MS;

  let nextRevision = Math.max(0, Math.floor(Number(prevMeta?.revision) || 0));

  const persistWithTimeout = (snap, count) => {
    const ctrl = new AbortController();
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error(`checkpoint persistence timed out after ${checkpointTimeoutMs}ms`));
      }, checkpointTimeoutMs);
    });
    return Promise.race([Promise.resolve().then(() => persistProgressFn(snap, count, ctrl.signal)), timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const prevIds = Array.isArray(prevMeta?.ids) ? prevMeta.ids.map(String) : [];
  const rawByChannel = prevMeta?.byChannel && typeof prevMeta.byChannel === 'object' ? prevMeta.byChannel : {};
  const rawAttempts = prevMeta?.attempts && typeof prevMeta.attempts === 'object' ? prevMeta.attempts : {};
  const rawAbandoned = prevMeta?.abandoned && typeof prevMeta.abandoned === 'object' ? prevMeta.abandoned : {};
  const byChannel = {};
  const attempts = {};
  const abandoned = {};
  let sanitizedLegacyKeys = false;
  for (const [pid, list] of Object.entries(rawByChannel)) {
    if (Array.isArray(list)) {
      byChannel[pid] = [
        ...new Set(
          list.map((k) => {
            const clean = sanitizeDestinationKey(k, channels, legacyWaMap);
            if (clean !== k) sanitizedLegacyKeys = true;
            return clean;
          }),
        ),
      ];
    }
  }
  for (const [pid, mapObj] of Object.entries(rawAttempts)) {
    if (mapObj && typeof mapObj === 'object' && !Array.isArray(mapObj)) {
      attempts[pid] = {};
      for (const [rawDest, count] of Object.entries(mapObj)) {
        const cleanDest = sanitizeDestinationKey(rawDest, channels, legacyWaMap);
        if (cleanDest !== rawDest) sanitizedLegacyKeys = true;
        const n = Math.max(0, Math.floor(Number(count) || 0));
        if (n > 0) attempts[pid][cleanDest] = Math.max(attempts[pid][cleanDest] || 0, n);
      }
    }
  }
  for (const [pid, list] of Object.entries(rawAbandoned)) {
    if (Array.isArray(list)) {
      abandoned[pid] = [
        ...new Set(
          list.map((k) => {
            const clean = sanitizeDestinationKey(k, channels, legacyWaMap);
            if (clean !== k) sanitizedLegacyKeys = true;
            return clean;
          }),
        ),
      ];
    }
  }

  // Reconcile unmigrated legacy `whatsapp:h_<16hex>` records WITHOUT ever deleting unresolved `whatsapp:h_*` hashes:
  // - Absent recipients (`[A, B] -> [A] -> [A, B]`) retain their `whatsapp:h_*` digest in `byChannel` and migrate
  //   automatically to `whatsapp:v2_*` when restored to the active roster.
  // - Only when NO `whatsapp:v2_*` digest matched on `pid` (e.g. an unprovided rotated historical token), protect
  //   active recipients against duplicate delivery while keeping all historical `whatsapp:h_*` digests intact.
  const activeWaDestKeys = activeDestKeys.filter((k) => k.startsWith('whatsapp:v2_'));
  if (activeWaDestKeys.length > 0) {
    for (const [pid, list] of Object.entries(byChannel)) {
      const hasUnmigratedLegacyHash = list.some((k) => /^whatsapp:h_[0-9a-f]{16}$/i.test(k));
      if (!hasUnmigratedLegacyHash) continue;
      const hasAnyProvenV2Wa = list.some((k) => /^whatsapp:v2_[0-9a-f]{16}$/i.test(k));
      if (hasAnyProvenV2Wa) continue;
      const unresolvedActiveWa = activeWaDestKeys.filter((k) => !list.includes(k));
      if (unresolvedActiveWa.length === 0) continue;
      sanitizedLegacyKeys = true;
      if (prevIds.includes(pid)) {
        byChannel[pid] = [...new Set([...list, ...unresolvedActiveWa])];
      } else {
        abandoned[pid] = [...new Set([...(abandoned[pid] || []), ...unresolvedActiveWa])];
      }
    }
  }

  if (activeDestKeys.length === 0) {
    const disabledSnapshot = {
      revision: ++nextRevision,
      ids: prevIds.slice(-200),
      byChannel,
      attempts,
      abandoned,
    };
    if (sanitizedLegacyKeys) {
      await persistWithTimeout(disabledSnapshot, disabledSnapshot.ids.length);
    }
    return {
      chosenCount: 0,
      broadcasted: 0,
      partialCount: 0,
      totalAttempted: 0,
      totalDelivered: 0,
      meta: prevMeta ? (sanitizedLegacyKeys ? disabledSnapshot : prevMeta) : { ids: [], byChannel: {} },
    };
  }

  const isDoneForDest = (pid, dest) => {
    if (prevIds.includes(pid) && !byChannel[pid] && !abandoned[pid]) return true;
    const sentList = byChannel[pid] || [];
    if (sentList.includes(dest)) return true;
    const abList = abandoned[pid] || [];
    if (abList.includes(dest)) return true;
    const prevTries = attempts[pid]?.[dest] || 0;
    if (prevTries >= MAX_CHANNEL_ATTEMPTS) return true;
    return false;
  };

  const fullyCompletedSet = new Set();
  const candidateHistoryPids = new Set([...prevIds, ...Object.keys(byChannel), ...Object.keys(abandoned)]);
  for (const pid of candidateHistoryPids) {
    if (activeDestKeys.every((k) => isDoneForDest(pid, k))) {
      fullyCompletedSet.add(pid);
    }
  }

  const promoByMerchant = filterActivePromotions(promos, now);
  // Select up to MAX_BROADCASTS_PER_RUN per active destination independently so a failing
  // destination never starves healthy destinations from broadcasting fresh deals, while strictly
  // preserving <= 3 messages per destination per run and <= 1 per merchant per destination.
  const workByPid = new Map(); // pid -> { item, targetDests: Set<string> }
  const queueByDest = new Map(); // dest -> item[]
  for (const dest of activeDestKeys) {
    const doneForThisDest = new Set();
    for (const d of deals || []) {
      const pid = String(d?.product_id || '');
      if (pid && isDoneForDest(pid, dest)) doneForThisDest.add(pid);
    }
    const destChosen = selectPublishableDeals(deals, doneForThisDest, promoByMerchant, MAX_BROADCASTS_PER_RUN, now);
    queueByDest.set(dest, destChosen);
    for (const item of destChosen) {
      const pid = String(item.deal.product_id);
      const existing = workByPid.get(pid);
      if (existing) {
        existing.targetDests.add(dest);
      } else {
        workByPid.set(pid, { item, targetDests: new Set([dest]) });
      }
    }
  }

  const completedOrdered = [...fullyCompletedSet];
  const buildSnapshotMeta = () => {
    const trimmedIds = completedOrdered.slice(-200);
    const keepKeys = new Set([
      ...trimmedIds,
      ...Object.keys(byChannel).slice(-250),
      ...Object.keys(attempts).slice(-250),
      ...Object.keys(abandoned).slice(-250),
    ]);
    const trimmedByChannel = {};
    const trimmedAttempts = {};
    const trimmedAbandoned = {};
    for (const k of keepKeys) {
      if (byChannel[k]?.length) trimmedByChannel[k] = byChannel[k];
      if (attempts[k] && Object.keys(attempts[k]).length) trimmedAttempts[k] = attempts[k];
      if (abandoned[k]?.length) trimmedAbandoned[k] = abandoned[k];
    }
    return {
      revision: ++nextRevision,
      ids: trimmedIds,
      byChannel: trimmedByChannel,
      attempts: trimmedAttempts,
      abandoned: trimmedAbandoned,
    };
  };

  const chosenEntries = [...workByPid.values()];
  if (chosenEntries.length === 0) {
    const idleMeta = buildSnapshotMeta();
    if (sanitizedLegacyKeys) {
      await persistWithTimeout(idleMeta, completedOrdered.length);
    }
    return {
      chosenCount: 0,
      broadcasted: 0,
      partialCount: 0,
      totalAttempted: 0,
      totalDelivered: 0,
      meta: idleMeta,
    };
  }

  let totalAttempted = 0;
  let totalDelivered = 0;
  const succeededPids = new Set();

  let persistChain = Promise.resolve();
  let checkpointFailedError = null;
  const enqueuePersist = () => {
    persistChain = persistChain.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const latestSnap = buildSnapshotMeta();
          const latestCount = completedOrdered.length;
          await persistWithTimeout(latestSnap, latestCount);
          checkpointFailedError = null;
          return;
        } catch (err) {
          checkpointFailedError = err instanceof Error ? err : new Error(String(err));
        }
      }
    });
    return persistChain;
  };

  // Run an independent delivery queue per destination concurrently with bounded per-request timeouts
  // and self-healing serialized checkpoint persistence so one transient DB failure never wedges future
  // checkpoints, while an unrecoverable checkpoint failure stops starting new sends immediately.
  await Promise.all(
    activeDestKeys.map(async (dest) => {
      const queue = queueByDest.get(dest) || [];
      for (const item of queue) {
        if (checkpointFailedError) break;
        const pid = String(item.deal.product_id);
        totalAttempted++;
        const res = await sendToSingleDestination(item, dest, channels, siteBase, fetchImpl);
        if (res.ok) {
          totalDelivered++;
          succeededPids.add(pid);
          byChannel[pid] = [...new Set([...(byChannel[pid] || []), dest])];
        } else {
          if (!attempts[pid]) attempts[pid] = {};
          const nextTries = (attempts[pid][dest] || 0) + 1;
          attempts[pid][dest] = nextTries;
          if (res.permanent || nextTries >= MAX_CHANNEL_ATTEMPTS) {
            abandoned[pid] = [...new Set([...(abandoned[pid] || []), dest])];
          }
        }
        if (activeDestKeys.every((k) => isDoneForDest(pid, k)) && !fullyCompletedSet.has(pid)) {
          fullyCompletedSet.add(pid);
          completedOrdered.push(pid);
        }
        await enqueuePersist();
      }
    }),
  );
  await persistChain;
  if (checkpointFailedError) {
    try {
      await persistWithTimeout(buildSnapshotMeta(), completedOrdered.length);
      checkpointFailedError = null;
    } catch (err) {
      checkpointFailedError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (checkpointFailedError) {
    throw checkpointFailedError;
  }

  let broadcasted = 0;
  let partialCount = 0;
  for (const { item } of chosenEntries) {
    const pid = String(item.deal.product_id);
    if (!succeededPids.has(pid)) continue;
    const nowComplete = activeDestKeys.every((k) => isDoneForDest(pid, k));
    if (nowComplete && (byChannel[pid] || []).length === activeDestKeys.length) {
      broadcasted++;
    } else {
      partialCount++;
    }
  }

  if (totalAttempted > 0 && totalDelivered === 0) {
    throw new Error(`All ${totalAttempted} configured broadcast delivery attempt(s) failed`);
  }

  return {
    chosenCount: chosenEntries.length,
    broadcasted,
    partialCount,
    totalAttempted,
    totalDelivered,
    meta: buildSnapshotMeta(),
  };
}

async function main(opts = {}) {
  if (!opts.skipEnvLoad) loadEnvLocal();
  const env = opts.env || process.env;
  const fetchFn = opts.fetchImpl || fetch;
  const tgToken = env.TELEGRAM_BOT_TOKEN || '';
  const tgChat = env.TELEGRAM_CHAT_ID || '';
  const discordUrl = env.DISCORD_WEBHOOK_URL || '';
  const waToken = env.WHATSAPP_ACCESS_TOKEN || '';
  const waPhoneId = env.WHATSAPP_PHONE_NUMBER_ID || '';
  const waRecipients = parseRecipientList(env.WHATSAPP_RECIPIENT_LIST || '');
  const distributionWebhookUrl = env.DISTRIBUTION_WEBHOOK_URL || '';
  const supaUrl = (env.SUPABASE_URL || '').replace(/\/+$/, '');
  const srk = env.SUPABASE_SERVICE_ROLE_KEY || '';
  const siteBase = (env.NEXT_PUBLIC_SITE_URL || 'https://dealradar.me').replace(/\/+$/, '');

  const channels = {
    tgToken,
    tgChat,
    discordUrl,
    waToken,
    waPhoneId,
    waRecipients,
    broadcastKeySalt: env.BROADCAST_KEY_SALT || '',
    previousBroadcastKeySalts: parseSecretList(env.PREVIOUS_BROADCAST_KEY_SALTS || ''),
    legacyWaTokens: parseSecretList(env.WHATSAPP_PREVIOUS_ACCESS_TOKENS || env.LEGACY_WHATSAPP_TOKENS || ''),
    serviceRoleKey: srk,
    distributionWebhookUrl,
  };

  const headers = srk ? { apikey: srk, Authorization: `Bearer ${srk}` } : null;
  const persistProgressFn = async (metaSnapshot, completedCount, signal) => {
    if (signal?.aborted) {
      throw new Error('checkpoint persistence aborted before send');
    }
    const saveRes = await fetchFn(`${supaUrl}/rest/v1/ops_metrics?on_conflict=key`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      signal,
      body: JSON.stringify([
        {
          key: 'published_alert_ids',
          value: completedCount,
          recorded_at: new Date().toISOString(),
          meta: metaSnapshot,
        },
      ]),
    });
    if (signal?.aborted) {
      throw new Error('checkpoint persistence aborted after send');
    }
    if (!saveRes.ok) {
      throw new Error(`Failed to persist published_alert_ids: HTTP ${saveRes.status} ${await saveRes.text()}`);
    }
  };

  const tgReady = Boolean(tgToken && tgChat);
  const waReady = Boolean(waToken && waPhoneId && waRecipients.length > 0);
  if (!tgReady && !discordUrl && !waReady && !distributionWebhookUrl) {
    // Even when delivery channels are disabled, sanitize any legacy plaintext destination identifiers in storage.
    if (supaUrl && srk) {
      const sentRes = await fetchFn(`${supaUrl}/rest/v1/ops_metrics?key=eq.published_alert_ids&select=meta`, { headers });
      if (!sentRes.ok) {
        throw new Error(`Failed to read published_alert_ids history: HTTP ${sentRes.status} ${await sentRes.text()}`);
      }
      const sentJson = await sentRes.json();
      const prevMeta = sentJson?.[0]?.meta && typeof sentJson[0].meta === 'object' ? sentJson[0].meta : null;
      if (prevMeta) {
        await runBroadcastCycle({
          deals: [],
          promos: [],
          prevMeta,
          channels,
          siteBase,
          now: new Date(),
          fetchImpl: fetchFn,
          persistProgressFn,
        });
      }
    }
    console.log('[publish-alerts] No broadcast channel credentials configured (Telegram/Discord/WhatsApp/Webhook) — clean no-op.');
    return;
  }
  if (!supaUrl || !srk) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when broadcast channels are configured.');
  }

  const [dealsRes, sentRes] = await Promise.all([
    fetchFn(`${supaUrl}/rest/v1/deals?country=eq.DE&hidden=eq.false&sale_price=gte.80&order=last_updated.desc&limit=100`, { headers }),
    fetchFn(`${supaUrl}/rest/v1/ops_metrics?key=eq.published_alert_ids&select=meta`, { headers }),
  ]);
  if (!dealsRes.ok) {
    throw new Error(`Failed to read candidate deals: HTTP ${dealsRes.status} ${await dealsRes.text()}`);
  }
  if (!sentRes.ok) {
    throw new Error(`Failed to read published_alert_ids history: HTTP ${sentRes.status} ${await sentRes.text()}`);
  }

  const promos = [];
  for (let from = 0; ; from += 900) {
    const promosRes = await fetchFn(
      `${supaUrl}/rest/v1/merchant_promotions?status=in.(active,revoked)&select=promotion_id,advertiser_id,code,title,description,terms,discount_type,discount_value,min_spend,currency,starts_at,ends_at,status&order=promotion_id.asc`,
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

  const cycle = await runBroadcastCycle({
    deals,
    promos,
    prevMeta,
    channels,
    siteBase,
    now: new Date(),
    fetchImpl: fetchFn,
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
  MAX_CHANNEL_ATTEMPTS,
  parseRecipientList,
  whatsappDestinationKey,
  applyMonotonicCheckpoint,
  selectPublishableDeals,
  formatAlertMessage,
  configuredDestinationKeys,
  broadcastItem,
  broadcastItemDetailed,
  runBroadcastCycle,
  main,
};
