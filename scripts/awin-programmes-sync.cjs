// AWIN programme discovery + join-queue state machine (Tier 1 of the
// autonomous-affiliate pipeline). Runs daily from GitHub Actions:
//
//   1. Pulls every programme across all relationship states from the AWIN
//      Publisher API (GET /publishers/<id>/programmes; scheduled discovery is
//      read-only, while explicit operator-approved pending invitations can be
//      accepted via --accept-invitations --approved-ids=...).
//   2. Mirrors them into public.affiliate_programmes, recording relationship
//      TRANSITIONS (invitation appeared, application approved/rejected, ...).
//   3. Scores not-joined programmes against the deterministic join policy
//      below (edit the constants — the policy is versioned, reviewable code).
//   4. Opens/updates a GitHub issue digest when there is anything actionable
//      (GitHub emails you; no extra secrets needed). Resend email optional.
//
// Usage: node scripts/awin-programmes-sync.cjs [--dry-run]
// Env:   AWIN_API_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//        GITHUB_TOKEN + GITHUB_REPOSITORY (provided by Actions; digest issue)
//        RESEND_API_KEY + DIGEST_EMAIL (optional email copy)

const PUBLISHER_ID = '2951525';
const API = 'https://api.awin.com';
const RELATIONSHIPS = ['joined', 'pending', 'suspended', 'rejected', 'notjoined'];

// ── Join policy (deterministic, human-owned): tune these, commit, done. ─────
const SCORE = {
  country: { DE: 40, AT: 25, CH: 25, NL: 15, FR: 15, IT: 15, ES: 15, PL: 15, SE: 15, DK: 15, FI: 15, NO: 15, PT: 15, RO: 15, IE: 10, BE: 15, GB: 5 },
  currencyEUR: 15,
  categoryKeyword: 20, // name/description mentions one of our categories
  hasUrl: 5,
};
const APPLY_AT = 60;      // verdict "apply"    — goes into the digest
const CONSIDER_AT = 35;   // verdict "consider" — visible in the table only
const CATEGORY_KEYWORDS = [
  'electronic', 'elektronik', 'tech', 'computer', 'smart', 'kamera', 'camera',
  'fashion', 'mode', 'kleidung', 'schuhe', 'home', 'garten', 'garden', 'möbel',
  'sport', 'fitness', 'outdoor', 'beauty', 'kosmetik', 'pflege', 'food',
  'lebensmittel', 'toy', 'spielzeug', 'auto', 'automotive', 'kfz', 'buch',
  'book', 'reise', 'travel', 'werkzeug', 'tool', 'baumarkt', 'haushalt',
];

const IS_MAIN = require.main === module;

const TOKEN = process.env.AWIN_API_TOKEN || '';
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SRK = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const DRY = process.argv.includes('--dry-run');

const pgHeaders = {
  apikey: SRK, Authorization: `Bearer ${SRK}`, 'Content-Type': 'application/json',
};

function redactSecrets(text, extraToken = TOKEN) {
  let s = String(text || '');
  if (extraToken && extraToken.length >= 6) {
    s = s.split(extraToken).join('[REDACTED]');
    const suffix = extraToken.slice(-8);
    if (suffix.length >= 6) s = s.split(suffix).join('[REDACTED]');
  }
  if (SRK && SRK.length >= 8) {
    s = s.split(SRK).join('[REDACTED]');
  }
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\/apikey\/[0-9a-f]+/gi, '/apikey/[REDACTED]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[REDACTED-UUID]');
}

async function awinGet(relationship) {
  const url = `${API}/publishers/${PUBLISHER_ID}/programmes?relationship=${encodeURIComponent(relationship)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    const snippet = redactSecrets((await res.text()).slice(0, 200));
    throw new Error(`AWIN ${relationship}: HTTP ${res.status} ${snippet}`);
  }
  return res.json();
}

const BLOCKED_PROGRAMME_IDS = new Set([19024, 131962]);
const BLOCKED_TEXT_RE = /(?:\b(?:erotic|erotik|sextoy|sexshop|adult|cbd|cannabis|thc|hanf|casino|sportsbook|gl[üu]cksspiel|sportwetten|rezeptpflichtig|escort)\b|hanfsamen|cannabis\s*seeds?|blimburn|growshop|vape|vaper|e-zigarette|nikotin|tobacco|tabak)/i;
const HIGH_TICKET_HARDWARE_RE = /\b(nas|lifepo4|solar|powerstation|wechselrichter|ergonom|b[üu]rostuhl|gaming\s*stuhl|e-bike|navimow|m[äa]hroboter|objektiv|gimbal|kamera|saugroboter|kaffeevollautomat|espressomaschine|airfryer)\b/i;
const LOW_EV_PARTS_RE = /\b(ersatzteil|handyh[üu]lle|schutzfolie|kleinteil|spare\s*part)\b/i;

function isBlockedProgramme(programmeOrName, description = '') {
  if (programmeOrName && typeof programmeOrName === 'object') {
    const pid = Number(programmeOrName.programme_id ?? programmeOrName.advertiserId ?? programmeOrName.id ?? 0);
    const text = `${programmeOrName.name || programmeOrName.advertiserName || ''} ${programmeOrName.description || ''}`;
    return (pid > 0 && BLOCKED_PROGRAMME_IDS.has(pid)) || BLOCKED_TEXT_RE.test(text);
  }
  return BLOCKED_TEXT_RE.test(`${programmeOrName || ''} ${description || ''}`);
}

function parseAcceptIds(argv = process.argv) {
  const ids = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    let raw = '';
    if (arg.startsWith('--approved-ids=')) {
      raw = arg.slice('--approved-ids='.length);
    } else if (arg === '--approved-ids' && i + 1 < argv.length) {
      raw = String(argv[i + 1] || '');
      i++;
    }
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  return [...ids];
}

function estimateProgrammeEconomics(p) {
  const ratePct = Number(p.commission_max_pct ?? p.commission_min_pct ?? p.raw?.commissionRange?.[0]?.max ?? 0);
  const aovEur = Number(p.est_aov ?? 0);
  const approvalRate = Number(p.approval_rate ?? 80) / 100;
  if (!Number.isFinite(ratePct) || ratePct <= 0 || !Number.isFinite(aovEur) || aovEur <= 0) {
    return { ratePct: ratePct > 0 ? ratePct : null, expectedNetEur: null };
  }
  const expectedNetEur = Number((((aovEur / 1.19) * (ratePct / 100)) * approvalRate).toFixed(2));
  return { ratePct, expectedNetEur };
}

function policy(p) {
  const pid = Number(p.programme_id ?? p.id ?? 0);
  const text = `${p.name || ''} ${p.description || ''}`.toLowerCase();
  if (isBlockedProgramme({ programme_id: pid, name: p.name, description: p.description })) {
    return { score: 0, verdict: 'skip' };
  }

  let score = 0;
  score += SCORE.country[p.country_code] ?? 0;
  if (p.currency_code === 'EUR') score += SCORE.currencyEUR;
  if (CATEGORY_KEYWORDS.some((k) => text.includes(k))) score += SCORE.categoryKeyword;
  if (p.display_url) score += SCORE.hasUrl;

  if (HIGH_TICKET_HARDWARE_RE.test(text)) score += 15;
  if (LOW_EV_PARTS_RE.test(text)) score -= 25;

  const { ratePct, expectedNetEur } = estimateProgrammeEconomics(p);
  if (ratePct !== null && ratePct < 1) score -= 40;
  if (expectedNetEur !== null) {
    if (expectedNetEur >= 20) score += 25;
    else if (expectedNetEur >= 8) score += 15;
    else if (expectedNetEur < 2) score -= 20;
  }

  score = Math.max(0, score);
  const verdict = score >= APPLY_AT ? 'apply' : score >= CONSIDER_AT ? 'consider' : 'skip';
  return { score, verdict };
}

function normalizeInvitation(a) {
  const rawCountries = [a?.primaryRegion?.countryCode, a?.countryCode, a?.country]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim().toUpperCase());
  const rawCurrencies = [a?.currencyCode, a?.currency]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim().toUpperCase());
  const uniqCountries = [...new Set(rawCountries)];
  const uniqCurrencies = [...new Set(rawCurrencies)];
  return {
    id: Number(a?.id ?? a?.advertiserId ?? 0),
    name: String(a?.name ?? a?.advertiserName ?? '').trim(),
    description: String(a?.description ?? ''),
    country: uniqCountries.length === 1 ? uniqCountries[0] : null,
    currency: uniqCurrencies.length === 1 ? uniqCurrencies[0] : null,
    rawCountries: uniqCountries,
    rawCurrencies: uniqCurrencies,
    displayUrl: a?.displayUrl || a?.url || null,
    raw: a,
  };
}

function evaluateInvitation(inv, details = null) {
  const rawRanges = Array.isArray(details?.commissionRange) ? details.commissionRange : [];
  const pctRanges = rawRanges.filter((r) => String(r?.type || '').toLowerCase() === 'percentage');
  const pctValues = pctRanges
    .flatMap((r) => [Number(r?.max), Number(r?.min)])
    .filter((n) => Number.isFinite(n) && n > 0);
  const verifiedRatePct = pctValues.length > 0 ? Math.max(...pctValues) : null;
  const hasDetails = Boolean(details && typeof details === 'object' && verifiedRatePct !== null);

  const desc = `${inv.description || ''} ${details?.programmeInfo?.description || details?.description || ''}`.trim();
  const observedCountries = new Set(
    [
      inv.country,
      inv.countryCode,
      ...(Array.isArray(inv.rawCountries) ? inv.rawCountries : []),
      inv.raw?.country,
      inv.raw?.countryCode,
      inv.raw?.primaryRegion?.countryCode,
      details?.programmeInfo?.primaryRegion?.countryCode,
      details?.programmeInfo?.countryCode,
      details?.primaryRegion?.countryCode,
      details?.countryCode,
    ]
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v).trim().toUpperCase()),
  );
  const epcField = details?.kpi?.epc;
  const aovField = details?.kpi?.averageOrderValue;
  // Collect EVERY currency alias independently (never short-circuiting with `??`) across both normalized and raw invitation
  // payloads so conflicting fields such as `{ currency: "GBP", currencyCode: "EUR" }` always flag `metadataConflict: true`.
  const observedCurrencies = new Set(
    [
      inv.currency,
      inv.currencyCode,
      ...(Array.isArray(inv.rawCurrencies) ? inv.rawCurrencies : []),
      inv.raw?.currency,
      inv.raw?.currencyCode,
      details?.programmeInfo?.currencyCode,
      details?.programmeInfo?.currency,
      details?.currencyCode,
      details?.currency,
      details?.kpi?.currency,
      details?.kpi?.currencyCode,
      typeof epcField === 'object' && epcField !== null ? epcField.currency : null,
      typeof epcField === 'object' && epcField !== null ? epcField.currencyCode : null,
      typeof aovField === 'object' && aovField !== null ? aovField.currency : null,
      typeof aovField === 'object' && aovField !== null ? aovField.currencyCode : null,
      ...rawRanges.flatMap((r) => [r?.currency, r?.currencyCode]),
    ]
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v).trim().toUpperCase()),
  );
  const countryConflict = observedCountries.size > 1;
  const currencyConflict = observedCurrencies.size > 1;
  const metadataConflict = countryConflict || currencyConflict;
  const resolvedCountry = observedCountries.size === 1 ? [...observedCountries][0] : null;
  const resolvedCurrency = observedCurrencies.size === 1 ? [...observedCurrencies][0] : null;

  const aovRaw = details?.kpi?.averageOrderValue;
  const apprRaw = details?.kpi?.approvalPercentage;
  const candidate = {
    programme_id: inv.id,
    name: inv.name,
    description: desc,
    country_code: resolvedCountry,
    currency_code: resolvedCurrency,
    display_url: inv.displayUrl,
    commission_max_pct: verifiedRatePct ?? undefined,
    est_aov: aovRaw != null && aovRaw !== '' && Number(aovRaw) > 0 ? Number(aovRaw) : undefined,
    approval_rate: apprRaw != null && apprRaw !== '' && Number(apprRaw) > 0 ? Number(apprRaw) : undefined,
    raw: { commissionRange: pctRanges },
  };
  const blocked = isBlockedProgramme(candidate);
  const { score, verdict } = policy(candidate);
  const econ = estimateProgrammeEconomics(candidate);
  const economicOk = Boolean(
    hasDetails &&
      !metadataConflict &&
      !blocked &&
      resolvedCountry &&
      SCORE.country[resolvedCountry] !== undefined &&
      resolvedCurrency === 'EUR' &&
      verifiedRatePct !== null &&
      verifiedRatePct >= 1 &&
      (verdict === 'apply' || verdict === 'consider'),
  );
  return {
    id: inv.id,
    name: inv.name,
    country: resolvedCountry,
    currency: resolvedCurrency,
    detailsVerified: hasDetails,
    metadataConflict,
    blocked,
    score,
    verdict,
    ratePct: verifiedRatePct,
    expectedNetEur: econ.expectedNetEur,
    economicOk,
    termsSummary: details?.programmeInfo?.termsAndConditions ? String(details.programmeInfo.termsAndConditions).slice(0, 240) : null,
  };
}

async function fetchPendingInvitations(token = TOKEN, fetchImpl = fetch) {
  const PAGE = 50;
  const MAX_INVITATIONS = 500;
  const seen = new Map();
  let hitCap = false;
  for (let offset = 0; offset < MAX_INVITATIONS; offset += PAGE) {
    const url =
      offset === 0
        ? `${API}/public/v1/publishers/${PUBLISHER_ID}/advertisers?partnershipStatus=INVITE_PENDING&limit=${PAGE}`
        : `${API}/public/v1/publishers/${PUBLISHER_ID}/advertisers?partnershipStatus=INVITE_PENDING&limit=${PAGE}&offset=${offset}`;
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) {
      const snippet = redactSecrets((await res.text()).slice(0, 200), token);
      throw new Error(`INVITE_PENDING fetch failed: HTTP ${res.status} ${snippet}`);
    }
    const json = await res.json();
    const list = Array.isArray(json?.results)
      ? json.results
      : Array.isArray(json?.advertisers)
        ? json.advertisers
        : Array.isArray(json)
          ? json
          : [];
    let addedOnPage = 0;
    for (const raw of list) {
      const norm = normalizeInvitation(raw);
      if (norm.id > 0 && !seen.has(norm.id)) {
        seen.set(norm.id, norm);
        addedOnPage++;
      }
    }
    if (list.length < PAGE || addedOnPage === 0) break;
    if (offset + PAGE >= MAX_INVITATIONS) hitCap = true;
  }
  if (hitCap) {
    console.warn(`[awin-sync] WARNING: INVITE_PENDING pagination reached ${MAX_INVITATIONS}-record cap — additional invitations may remain queued`);
  }
  return [...seen.values()];
}

async function fetchProgrammeDetails(advertiserId, token = TOKEN, fetchImpl = fetch) {
  const url = `${API}/publishers/${PUBLISHER_ID}/programmedetails?advertiserId=${encodeURIComponent(String(advertiserId))}`;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
    if (!res.ok) return { ok: false, status: res.status, data: null };
    return { ok: true, status: res.status, data: await res.json() };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function probeAcceptInvitationEndpoint(advertiserId, token = TOKEN, fetchImpl = fetch) {
  const url = `${API}/public/v1/publishers/${PUBLISHER_ID}/advertisers/${encodeURIComponent(String(advertiserId))}/accept-invitation`;
  const res = await fetchImpl(url, {
    method: 'OPTIONS',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const allow = res.headers?.get?.('allow') || '';
  const contentType = res.headers?.get?.('content-type') || '';
  const bodySnippet = (await res.text().catch(() => '')).slice(0, 300);
  return { url, status: res.status, allow, contentType, bodySnippet };
}

function isUpstreamDetailsFailureStatus(status) {
  const code = Number(status);
  return !code || code >= 500 || code === 401 || code === 403 || code === 429;
}

async function verifyInvitations({ token = TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('AWIN_API_TOKEN is required for --verify-invitations');
  const pending = await fetchPendingInvitations(token, fetchImpl);
  const shortlist = [];
  const blocked = [];
  const rejected = [];
  const unavailable = [];
  let hasUpstreamError = false;
  let endpointProbe = null;

  for (const inv of pending) {
    if (isBlockedProgramme(inv)) {
      blocked.push({ id: inv.id, name: inv.name, country: inv.country, reason: 'blocked_category_or_id' });
      continue;
    }
    const detailsRes = await fetchProgrammeDetails(inv.id, token, fetchImpl);
    if (!endpointProbe) {
      endpointProbe = await probeAcceptInvitationEndpoint(inv.id, token, fetchImpl);
    }
    if (!detailsRes.ok || !detailsRes.data) {
      const entry = {
        id: inv.id,
        name: inv.name,
        country: inv.country,
        reason: 'details_unavailable',
        httpStatus: detailsRes.status,
      };
      unavailable.push(entry);
      rejected.push(entry);
      if (isUpstreamDetailsFailureStatus(detailsRes.status)) {
        hasUpstreamError = true;
        process.exitCode = 1;
      }
      continue;
    }
    const evaluated = evaluateInvitation(inv, detailsRes.data);
    if (evaluated.blocked) {
      blocked.push({ id: inv.id, name: inv.name, country: inv.country, reason: 'blocked_terms' });
    } else if (!evaluated.economicOk) {
      rejected.push({
        ...evaluated,
        reason: evaluated.metadataConflict ? 'metadata_conflict' : 'economic_gate_failed',
      });
    } else {
      shortlist.push(evaluated);
    }
  }

  console.log(
    `[awin-sync] --verify-invitations: ${pending.length} pending · ${shortlist.length} brand-safe shortlist · ${blocked.length} blocked · ${unavailable.length} unavailable · ${rejected.length - unavailable.length} economic-skip`,
  );
  if (endpointProbe) {
    console.log(`[awin-sync] OPTIONS accept-invitation probe: status=${endpointProbe.status} allow="${endpointProbe.allow}" contentType="${endpointProbe.contentType}" body="${endpointProbe.bodySnippet}"`);
  }
  for (const item of shortlist) {
    console.log(`  SHORTLIST #${item.id} ${item.name} (${item.country}, score=${item.score}, verdict=${item.verdict}, rate=${item.ratePct ?? 'n/a'}%)`);
  }
  for (const item of blocked) {
    console.log(`  BLOCKED   #${item.id} ${item.name} (${item.reason})`);
  }
  return { total: pending.length, shortlist, blocked, rejected, unavailable, hasUpstreamError, endpointProbe };
}

async function acceptInvitations({ token = TOKEN, approvedIds = parseAcceptIds(process.argv), dryRun = DRY, fetchImpl = fetch } = {}) {
  if (!token) throw new Error('AWIN_API_TOKEN is required for --accept-invitations');
  if (!Array.isArray(approvedIds) || approvedIds.length === 0) {
    throw new Error('Refusing --accept-invitations without explicit --approved-ids=<comma-list> (AWIN Publisher Terms §3.7.4)');
  }
  const pending = await fetchPendingInvitations(token, fetchImpl);
  const pendingById = new Map(pending.map((p) => [p.id, p]));
  const results = [];

  for (const id of approvedIds) {
    const inv = pendingById.get(id);
    if (!inv) {
      results.push({ id, status: 'skipped', reason: 'not_in_invite_pending' });
      console.warn(`[awin-sync] SKIP #${id}: not found in INVITE_PENDING`);
      continue;
    }
    if (isBlockedProgramme(inv)) {
      results.push({ id, name: inv.name, status: 'rejected', reason: 'blocked_programme' });
      console.warn(`[awin-sync] REJECT #${id} (${inv.name}): matches brand-safety blocklist`);
      continue;
    }
    const detailsRes = await fetchProgrammeDetails(inv.id, token, fetchImpl);
    if (!detailsRes.ok || !detailsRes.data) {
      results.push({
        id,
        name: inv.name,
        status: 'rejected',
        reason: 'details_unavailable',
        httpStatus: detailsRes.status,
      });
      console.warn(`[awin-sync] REJECT #${id} (${inv.name}): programmedetails unavailable (HTTP ${detailsRes.status})`);
      if (isUpstreamDetailsFailureStatus(detailsRes.status)) {
        process.exitCode = 1;
      }
      continue;
    }
    const evaluated = evaluateInvitation(inv, detailsRes.data);
    if (evaluated.blocked) {
      results.push({ id, name: inv.name, status: 'rejected', reason: 'blocked_terms' });
      console.warn(`[awin-sync] REJECT #${id} (${inv.name}): programme details matched blocked vertical`);
      continue;
    }
    if (!evaluated.economicOk) {
      results.push({
        id,
        name: inv.name,
        status: 'rejected',
        reason: evaluated.metadataConflict ? 'metadata_conflict' : 'economic_gate_failed',
      });
      console.warn(`[awin-sync] REJECT #${id} (${inv.name}): failed economic floor, metadata conflict, or missing terms`);
      continue;
    }
    const url = `${API}/public/v1/publishers/${PUBLISHER_ID}/advertisers/${encodeURIComponent(String(id))}/accept-invitation`;
    if (dryRun) {
      results.push({ id, name: inv.name, status: 'dry-run', url });
      console.log(`[awin-sync] DRY-RUN accept #${id} (${inv.name}) -> POST ${url}`);
      continue;
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    });
    const body = redactSecrets((await res.text().catch(() => '')).slice(0, 300), token);
    if (!res.ok) {
      results.push({ id, name: inv.name, status: 'error', httpStatus: res.status, body });
      console.error(`[awin-sync] ACCEPT FAILED #${id} (${inv.name}): HTTP ${res.status} ${body}`);
      process.exitCode = 1;
    } else {
      results.push({ id, name: inv.name, status: 'accepted', httpStatus: res.status, body });
      console.log(`[awin-sync] ACCEPTED #${id} (${inv.name}): HTTP ${res.status}`);
    }
  }
  return results;
}

async function fetchExisting() {
  const out = new Map();
  for (let from = 0; ; from += 1000) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/affiliate_programmes?select=programme_id,relationship,policy_verdict&order=programme_id.asc`,
      { headers: { ...pgHeaders, Range: `${from}-${from + 999}` } },
    );
    if (!res.ok) throw new Error(`PostgREST read: ${res.status}`);
    const page = await res.json();
    for (const r of page) out.set(r.programme_id, r);
    if (page.length < 1000) break;
  }
  return out;
}

async function upsert(rows) {
  // PostgREST requires IDENTICAL key sets within one request (PGRST102).
  // Rows that transitioned carry an extra `relationship_changed_at` key the
  // others must not have (null would clobber stored timestamps on merge) —
  // so batch per key-signature.
  const bySignature = new Map();
  for (const r of rows) {
    const sig = Object.keys(r).sort().join(',');
    if (!bySignature.has(sig)) bySignature.set(sig, []);
    bySignature.get(sig).push(r);
  }
  for (const group of bySignature.values()) {
    for (let i = 0; i < group.length; i += 500) {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/affiliate_programmes?on_conflict=programme_id`, {
        method: 'POST',
        headers: { ...pgHeaders, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(group.slice(i, i + 500)),
      });
      if (!res.ok) throw new Error(`PostgREST upsert: ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
  }
}

// ── coverage watchdog (ingest-v2 P0-5) ─────────────────────────────────────────
// Reconciles feed-list actives × last-ingest results × per-advertiser DB counts
// so a joined advertiser contributing zero products (or a stale/broken feed)
// becomes a 🔴 digest line instead of a months-long silent gap. Pure logic in
// scripts/lib/coverage.cjs; everything here is best-effort data plumbing.
const { parseCsv, buildCoverageReport, formatCoverage, coverageFingerprint } = require('./lib/coverage.cjs');

/** One retry with a short backoff: a single 04:30 blip must not become a red. */
async function withRetry(label, fn) {
  try { return await fn(); }
  catch (e) {
    console.warn(`[awin-sync] ${label} failed (${e.message}) — retrying once`);
    await new Promise((r) => setTimeout(r, 5000));
    return fn();
  }
}

async function fetchFeedList() {
  const feedUrl = process.env.AWIN_FEED_URL || '';
  const key = (feedUrl.match(/\/apikey\/([0-9a-f]+)/i) || [])[1];
  if (!key) throw new Error('AWIN_FEED_URL missing/unparseable — cannot reach the feed list');
  const res = await fetch(`https://ui.awin.com/productdata-darwin-download/publisher/${PUBLISHER_ID}/${key}/1/feedList`);
  if (!res.ok) throw new Error(`feed list: HTTP ${res.status}`);
  return parseCsv(await res.text());
}

async function fetchDealAttribution() {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/deals?source=eq.awin&select=product_id,merchant_id,shop_name,hidden,image_url,gallery&order=product_id`,
      { headers: { ...pgHeaders, Range: `${from}-${from + 999}` } },
    );
    if (!res.ok) throw new Error(`deals read: HTTP ${res.status}`);
    const rows = await res.json();
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

async function fetchIngestSummary() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/ops_metrics?key=eq.awin_ingest_summary&select=meta,recorded_at`,
    { headers: pgHeaders },
  );
  // A failing READ is a check failure (throw → honest ⚠️ message), NOT
  // "summaryMissing" — that state must only ever mean the ingest didn't persist.
  if (!res.ok) throw new Error(`ops_metrics read: HTTP ${res.status}`);
  const rows = await res.json();
  if (!rows.length || !rows[0].meta) return null;
  // The ingest runs daily at 03:00, this sync at 04:30 — a healthy summary is
  // ~1.5h old. Anything past ~27h means LAST NIGHT'S ingest didn't persist
  // (crashed before the write) — that must red on the FIRST miss, not the second.
  const age = Date.now() - Date.parse(rows[0].recorded_at);
  return age > 27 * 3600000 ? null : rows[0].meta;
}

/** remotePatterns tripwire [FR-2.2]: any deal image host outside the shared
 *  allowlist can't be optimized by next/image — SmartImage degrades it to a
 *  plain <img>, and a non-Shopify host also means the verifier can't promote
 *  that advertiser. Matcher + list live in scripts/lib/image-hosts.cjs. */
const { uncoveredImageHosts } = require('./lib/image-hosts.cjs');

/** Capture-cycle staleness [FR-3.5]: no successful verify capture sweep within
 *  36h (resilient to the observed ~2.5h GitHub cron lateness) is a red. */
async function captureStaleness() {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/fetch_outcomes?select=last_seen&order=last_seen.desc&limit=1`,
    { headers: pgHeaders },
  );
  if (!res.ok) return { red: true, detail: `fetch_outcomes read failed: HTTP ${res.status}` };
  const rows = await res.json();
  if (!rows.length) return { red: true, detail: 'no capture-cycle evidence yet (fetch_outcomes empty — verify capture has never completed)' };
  const ageH = (Date.now() - Date.parse(rows[0].last_seen)) / 3600e3;
  if (ageH > 36) return { red: true, detail: `last capture cycle ${ageH.toFixed(0)}h ago (>36h)` };
  return { red: false, detail: `last capture cycle ${ageH.toFixed(1)}h ago` };
}

/** Returns { section, reds, fingerprint } — never throws. */
async function coverageSection(joinedProgrammes) {
  try {
    const [feedRows, dealRows, ingestSummary] = await Promise.all([
      withRetry('feed list', fetchFeedList),
      withRetry('deal attribution', fetchDealAttribution),
      withRetry('ingest summary', fetchIngestSummary),
    ]);
    const report = buildCoverageReport({ feedRows, dealRows, joinedProgrammes, ingestSummary, now: new Date(), extraLanguages: ['English'], marketCountry: 'DE' });
    let section = formatCoverage(report, { extraLanguages: ['English'], marketCountry: 'DE' });
    let reds = report.reds;
    const fpExtra = [];
    const uncovered = uncoveredImageHosts(dealRows);
    if (uncovered.size) {
      const list = [...uncovered.entries()].map(([h, n]) => `${h} (${n} rows)`).join(', ');
      // Since the SmartImage fallback landed these degrade (plain <img>, no
      // optimization) instead of crashing the PDP — still act, don't overstate.
      section += `\n- 🔴 **image hosts outside the next/image allowlist** (scripts/lib/image-hosts.json) — served unoptimized via the SmartImage fallback: ${list}`;
      reds++;
      fpExtra.push(`remotepatterns:${[...uncovered.keys()].sort().join(',')}`);
    }
    const cap = await captureStaleness();
    if (cap.red) {
      section += `\n- 🔴 **content-capture cycle stale** [FR-3.5]: ${cap.detail}`;
      reds++;
      fpExtra.push('capture-stale');
    }
    const fingerprint = [coverageFingerprint(report), ...fpExtra].join('|');
    return { section, reds, fingerprint };
  } catch (e) {
    return {
      section: `## Feed coverage (watchdog)\n⚠️ **Coverage check failed** (after retry): ${e.message} — coverage state UNKNOWN this run.`,
      reds: 1,
      fingerprint: `check-failed:${e.message}`,
    };
  }
}

// ── managed alert issue: one living issue, updated on change, closed on clear ──
const ALERT_LABEL = 'awin-coverage-alert';
const FP_RE = /<!-- watchdog-fingerprint: (.*?) -->/;

async function ghApi(method, path, body) {
  const gh = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!gh || !repo) return null;
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${gh}`, Accept: 'application/vnd.github+json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      console.warn(`[awin-sync] github ${method} ${path}: HTTP ${res.status}`);
      return { __ghError: true, status: res.status };
    }
    return res.json();
  } catch (err) {
    console.warn(`[awin-sync] github ${method} ${path} threw: ${redactSecrets(err?.message || err)}`);
    return { __ghError: true, status: 0 };
  }
}

/** Create/update/close the single coverage-alert issue. Deduped by red-set
 *  fingerprint: identical reds tomorrow → no writes, no notification noise. */
async function syncAlertIssue(coverage) {
  const open = await ghApi('GET', `/issues?labels=${ALERT_LABEL}&state=open&per_page=1`);
  if (open && open.__ghError) return;
  const existing = Array.isArray(open) && open[0] ? open[0] : null;
  const body = `${coverage.section}\n\n_Updated ${new Date().toISOString().slice(0, 16)}Z by the coverage watchdog._\n<!-- watchdog-fingerprint: ${coverage.fingerprint} -->`;

  if (coverage.reds === 0) {
    if (existing) {
      await ghApi('POST', `/issues/${existing.number}/comments`, { body: '🟢 All coverage alerts resolved — closing.' });
      await ghApi('PATCH', `/issues/${existing.number}`, { state: 'closed' });
      console.log(`[awin-sync] coverage clear — closed alert issue #${existing.number}`);
    }
    return;
  }
  if (!existing) {
    const created = await ghApi('POST', '/issues', {
      title: `🔴 AWIN coverage alerts (${coverage.reds})`, body, labels: [ALERT_LABEL],
    });
    if (created && !created.__ghError) console.log(`[awin-sync] opened coverage alert issue #${created.number}`);
    return;
  }
  const prevFp = (existing.body || '').match(FP_RE)?.[1];
  if (prevFp === coverage.fingerprint) {
    console.log(`[awin-sync] coverage reds unchanged — no issue update (#${existing.number})`);
    return;
  }
  await ghApi('PATCH', `/issues/${existing.number}`, { title: `🔴 AWIN coverage alerts (${coverage.reds})`, body });
  await ghApi('POST', `/issues/${existing.number}/comments`, { body: `Red set changed:\n\n${coverage.section}` });
  console.log(`[awin-sync] updated coverage alert issue #${existing.number}`);
}

/** [EC-12] Monthly proof the alert channel actually fires: keep a closed
 *  `alert-test` issue fresher than 30 days (created+closed in one pass). */
async function ensureAlertTestFresh() {
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const recent = await ghApi('GET', `/issues?labels=alert-test&state=all&since=${since}&per_page=5`);
  if (recent && recent.__ghError) return;
  if (Array.isArray(recent) && recent.some((i) => Date.parse(i.created_at) > Date.now() - 30 * 86400e3)) return;
  const created = await ghApi('POST', '/issues', {
    title: `alert-test ${new Date().toISOString().slice(0, 10)}`,
    body: 'Automated alert-channel test fire [EC-12, docs/specs/pdp-full-content]. Auto-closed — no action needed.',
    labels: ['alert-test'],
  });
  if (created && !created.__ghError) {
    await ghApi('PATCH', `/issues/${created.number}`, { state: 'closed' });
    console.log(`[awin-sync] alert-test fired: issue #${created.number} (created+closed)`);
  }
}

/** Upsert one rolling `awin-join-queue` digest issue instead of opening a
 *  brand-new issue on every run (mirrors syncAlertIssue above). */
async function githubIssue(title, body) {
  const gh = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!gh || !repo) { console.warn('[awin-sync] no GITHUB_TOKEN/REPOSITORY — digest printed only'); return; }
  const open = await ghApi('GET', '/issues?labels=awin-join-queue&state=open&per_page=1');
  if (open && open.__ghError) {
    console.warn('[awin-sync] skipping digest issue creation because open-issue check failed');
    return;
  }
  const existing = Array.isArray(open) && open[0] ? open[0] : null;
  if (existing) {
    await ghApi('PATCH', `/issues/${existing.number}`, { title, body });
    console.log(`[awin-sync] updated digest issue #${existing.number}`);
    return;
  }
  const created = await ghApi('POST', '/issues', { title, body, labels: ['awin-join-queue'] });
  console.log(`[awin-sync] digest issue: ${created && !created.__ghError ? `#${created.number}` : 'failed'}`);
}

async function runMain(argv = process.argv) {
  if (argv.includes('--verify-invitations')) {
    return verifyInvitations();
  }
  if (argv.includes('--accept-invitations')) {
    return acceptInvitations({ approvedIds: parseAcceptIds(argv), dryRun: argv.includes('--dry-run') });
  }
  if (!TOKEN) { console.error('[awin-sync] AWIN_API_TOKEN is required'); process.exit(1); }
  if (!DRY && (!SUPABASE_URL || !SRK)) { console.error('[awin-sync] SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY required'); process.exit(1); }

  const now = new Date().toISOString();
  const fetched = [];
  for (const rel of RELATIONSHIPS) {
    try {
      const list = await awinGet(rel);
      console.log(`[awin-sync] ${rel}: ${list.length} programmes`);
      for (const p of list) {
        fetched.push({
          programme_id: p.id,
          network: 'awin',
          name: p.name,
          description: (p.description || '').slice(0, 2000),
          display_url: p.displayUrl || null,
          logo_url: p.logoUrl || null,
          country_code: p.primaryRegion?.countryCode || null,
          currency_code: p.currencyCode || null,
          relationship: rel,
          last_seen: now,
          raw: p,
        });
      }
    } catch (e) {
      const msg = redactSecrets(e.message);
      console.error(`[awin-sync] ERROR ${msg}`);
      process.exitCode = 1;
    }
  }
  if (fetched.length === 0) { console.error('[awin-sync] nothing fetched — aborting'); process.exit(1); }

  for (const row of fetched) {
    const { score, verdict } = policy(row);
    row.policy_score = score;
    row.policy_verdict = row.relationship === 'notjoined' ? verdict : 'n/a';
  }

  if (DRY) {
    const apply = fetched.filter((r) => r.policy_verdict === 'apply');
    console.log(`[awin-sync] DRY RUN — total ${fetched.length}, apply-verdict ${apply.length}`);
    for (const r of apply.slice(0, 15)) console.log(`  APPLY ${r.programme_id} ${r.name} (${r.country_code}, score ${r.policy_score})`);
    return;
  }

  const existing = await fetchExisting();
  const events = [];
  const newRecommendations = [];
  for (const row of fetched) {
    const prev = existing.get(row.programme_id);
    if (prev && prev.relationship !== row.relationship) {
      row.relationship_changed_at = now;
      events.push(`- **${row.name}** (#${row.programme_id}): \`${prev.relationship}\` → \`${row.relationship}\``);
    }
    if (!prev && row.policy_verdict === 'apply') {
      newRecommendations.push(row);
    }
  }
  await upsert(fetched);
  console.log(`[awin-sync] upserted ${fetched.length} · transitions ${events.length} · new apply-recs ${newRecommendations.length}`);

  // First-ever sync seeds the whole 21k-programme directory — thousands match
  // the policy at once. That is table data, not digest material: a digest is
  // only useful when it lists a reviewable handful. Past the seed run, "new"
  // means genuinely-new-in-the-directory (a trickle).
  const SEED_THRESHOLD = 50;
  const isSeedRun = newRecommendations.length > SEED_THRESHOLD;

  // Coverage watchdog (P0-5): computed every run. Alerts live in ONE managed
  // issue (created on red, updated only when the red set changes, closed on
  // clear) — the daily digest carries the section as context when it posts.
  // Joined set for coverage comes from the DB (persisted source of truth),
  // UNIONED with this run's fetch: a programme missing from a transient API
  // page (BrightCHAMPS #114656, 64-vs-16 audit 2026-07-23) must still be
  // reconciled — the fetch alone silently dropped it from classification.
  const joinedById = new Map(fetched.filter((r) => r.relationship === 'joined')
    .map((r) => [String(r.programme_id), { programme_id: r.programme_id, name: r.name }]));
  try {
    for (let from = 0; ; from += 1000) {
      const dbRes = await fetch(
        `${SUPABASE_URL}/rest/v1/affiliate_programmes?relationship=eq.joined&select=programme_id,name&order=programme_id.asc`,
        { headers: { ...pgHeaders, Range: `${from}-${from + 999}` } },
      );
      if (!dbRes.ok) {
        throw new Error(`HTTP ${dbRes.status}`);
      }
      const page = await dbRes.json();
      for (const r of page) {
        if (!joinedById.has(String(r.programme_id))) joinedById.set(String(r.programme_id), r);
      }
      if (page.length < 1000) break;
    }
  } catch (e) { console.warn('[awin-sync] DB joined-set read failed — coverage uses fetch-only set:', redactSecrets(e.message)); }
  const joined = [...joinedById.values()];
  const coverage = await coverageSection(joined);
  await ensureAlertTestFresh();
  console.log(`[awin-sync] coverage: ${coverage.reds} red flag(s) [${coverage.fingerprint.slice(0, 80)}]`);
  await syncAlertIssue(coverage);

  if (events.length > 0 || newRecommendations.length > 0) {
    let invitePendingLines = [];
    try {
      const invList = await fetchPendingInvitations(TOKEN);
      invitePendingLines = invList
        .filter((a) => a.id && !isBlockedProgramme({ programme_id: a.id, name: a.name, description: a.description }))
        .slice(0, 15)
        .map(
          (a) =>
            `- **${a.name}** (#${a.id}, ${a.country || 'UNKNOWN'}) — review in [AWIN Invitations](https://ui.awin.com/awin/affiliate/${PUBLISHER_ID}/navigation/merchants)`,
        );
    } catch (invErr) {
      console.warn(`[awin-sync] pending-invitations digest lookup failed: ${redactSecrets(invErr?.message || invErr)}`);
    }
    const top = newRecommendations.sort((a, b) => b.policy_score - a.policy_score);
    const recLines = top
      .slice(0, 15)
      .map((r) => `- **${r.name}** (#${r.programme_id}, ${r.country_code}, score ${r.policy_score}) — ${r.display_url || 'no url'}`);
    const recSection = isSeedRun
      ? `## Initial directory seed\n${newRecommendations.length} of ${fetched.length} programmes match the join policy. They are queryable in \`affiliate_programmes\` (policy_verdict='apply', ordered by policy_score). Top 15:\n${recLines.join('\n')}\n\nFuture digests will list only genuinely new programmes.`
      : recLines.length
        ? `## New programmes matching the join policy\n${recLines.join('\n')}\n\nJoin via the [Advertiser Directory](https://ui.awin.com/awin/affiliate/${PUBLISHER_ID}/navigation/merchants) (search by name).`
        : '';
    const inviteSection = invitePendingLines.length
      ? `## Pending AWIN Invitations (Brand-Safe Shortlist)\n${invitePendingLines.join('\n')}`
      : '';
    const body = [
      `AWIN join-queue digest — ${now.slice(0, 10)} (publisher ${PUBLISHER_ID})`,
      '',
      events.length ? `## Relationship changes\n${events.join('\n')}` : '',
      inviteSection,
      recSection,
      coverage.section,
      '',
      '_Generated by awin-programmes-sync. Policy: scripts/awin-programmes-sync.cjs. The join click is deliberately human._',
    ].filter(Boolean).join('\n');
    await githubIssue(
      isSeedRun
        ? `AWIN join queue: initial seed — ${newRecommendations.length} policy matches in directory (${now.slice(0, 10)})`
        : `AWIN join queue: ${events.length} change(s), ${newRecommendations.length} recommendation(s) — ${now.slice(0, 10)}`,
      body,
    );
  } else {
    console.log('[awin-sync] nothing actionable — no digest.');
  }
}

if (IS_MAIN) {
  runMain().catch((e) => {
    console.error(`[awin-sync] FAILED: ${redactSecrets(e.message)}`);
    process.exit(1);
  });
}

module.exports = {
  policy,
  BLOCKED_PROGRAMME_IDS,
  BLOCKED_TEXT_RE,
  estimateProgrammeEconomics,
  isBlockedProgramme,
  parseAcceptIds,
  normalizeInvitation,
  evaluateInvitation,
  fetchPendingInvitations,
  verifyInvitations,
  acceptInvitations,
  runMain,
};
