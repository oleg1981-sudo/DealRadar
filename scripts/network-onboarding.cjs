#!/usr/bin/env node
/**
 * Multi-Network Affiliate Onboarding Readiness & Checklist Tool
 *
 * Covers target DACH/EU affiliate networks: Adcell, Belboon, FinanceAds,
 * Impact.com, and CJ Affiliate.
 *
 * - Evaluates legal Imprint readiness (required before submitting network
 *   applications in DE/EU) matching src/app/[locale]/imprint/page.tsx.
 * - Checks configured environment credentials per network without logging or
 *   persisting raw secrets.
 * - Validates publisher profile / application payload readiness and outputs
 *   exact registration portals, API endpoints, Sub-ID/postback contracts, and
 *   an operator checklist.
 * - Persists a sanitized readiness snapshot to `ops_metrics`
 *   (`key = 'network_onboarding_status'`) when `--apply` and Supabase env vars
 *   are set.
 *
 * Usage: node scripts/network-onboarding.cjs [--apply] [--json]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const IS_MAIN = require.main === module;

const PLACEHOLDER_COMPANY = 'DealRadar Europe Ltd.';
const PLACEHOLDER_VAT = 'BE 0123.456.789';

const IMPRINT_REQUIRED_ENV_VARS = [
  'IMPRINT_COMPANY_NAME',
  'IMPRINT_ADDRESS_LINES',
  'IMPRINT_REPRESENTATIVE',
  'IMPRINT_EMAIL',
];

const TARGET_NETWORKS = [
  {
    id: 'adcell',
    name: 'Adcell',
    region: 'DACH',
    registrationUrl: 'https://www.adcell.de/affiliate-programm/anmeldung',
    apiBaseUrl: 'https://www.adcell.de/api/v2',
    docsUrl: 'https://www.adcell.de/api/v2/docs',
    primarySubIdParam: 'subid',
    tertiarySubIdParam: 'subid3',
    credentialGroups: [
      ['ADCELL_API_TOKEN'],
      ['ADCELL_LOGIN', 'ADCELL_PASSWORD'],
      ['ADCELL_USER', 'ADCELL_PASSWORD'],
    ],
    allEnvKeys: ['ADCELL_API_TOKEN', 'ADCELL_LOGIN', 'ADCELL_USER', 'ADCELL_PASSWORD', 'ADCELL_PUBLISHER_ID'],
    checklist: [
      'Confirm legal Imprint live at /de/imprint before publisher verification',
      'Register publisher profile with dealradar.me (Price Comparison / Content Deal Radar)',
      'Store ADCELL_LOGIN + ADCELL_PASSWORD (or ADCELL_API_TOKEN) in CI/Coolify secrets',
      'Configure S2S postback URL: /api/postbacks?network=adcell&subid={subid}&subid3={subid3}',
    ],
  },
  {
    id: 'belboon',
    name: 'Belboon',
    region: 'DACH / EU',
    registrationUrl: 'https://www.belboon.com/de/publisher/',
    apiBaseUrl: 'https://api.belboon.com',
    docsUrl: 'https://developer.belboon.com/',
    primarySubIdParam: 'subid',
    tertiarySubIdParam: 'subid3',
    credentialGroups: [
      ['BELBOON_API_TOKEN'],
      ['BELBOON_API_KEY'],
      ['BELBOON_USER', 'BELBOON_PASSWORD'],
    ],
    allEnvKeys: ['BELBOON_API_TOKEN', 'BELBOON_API_KEY', 'BELBOON_USER', 'BELBOON_PASSWORD', 'BELBOON_ADSPACE_ID'],
    checklist: [
      'Confirm legal Imprint live at /de/imprint and DACH privacy policy',
      'Create publisher account and register adspace dealradar.me',
      'Store BELBOON_API_TOKEN (or BELBOON_USER + BELBOON_PASSWORD) in CI/Coolify secrets',
      'Configure S2S postback URL: /api/postbacks?network=belboon&subid={subid}&subid3={subid3}',
    ],
  },
  {
    id: 'financeads',
    name: 'FinanceAds',
    region: 'DACH',
    registrationUrl: 'https://www.financeads.net/webmaster/',
    apiBaseUrl: 'https://www.financeads.net/api',
    docsUrl: 'https://www.financeads.net/webmaster/faq/',
    primarySubIdParam: 'subid',
    tertiarySubIdParam: 'subid3',
    credentialGroups: [
      ['FINANCEADS_API_TOKEN'],
      ['FINANCEADS_API_KEY'],
      ['FINANCEADS_PARTNER_ID', 'FINANCEADS_API_SECRET'],
    ],
    allEnvKeys: ['FINANCEADS_API_TOKEN', 'FINANCEADS_API_KEY', 'FINANCEADS_PARTNER_ID', 'FINANCEADS_API_SECRET'],
    checklist: [
      'Confirm legal Imprint + financial/affiliate transparency notice on dealradar.me',
      'Submit publisher application for dealradar.me (DACH comparison/deals)',
      'Store FINANCEADS_API_KEY or FINANCEADS_API_TOKEN in CI/Coolify secrets',
      'Configure S2S postback URL: /api/postbacks?network=financeads&subid={subid}&subid3={subid3}',
    ],
  },
  {
    id: 'impact',
    name: 'Impact.com',
    region: 'Global / EU / DACH',
    registrationUrl: 'https://app.impact.com/signup/partner-signup-v2.ihtml',
    apiBaseUrl: 'https://api.impact.com/Mediapartners',
    docsUrl: 'https://integrations.impact.com/impact-publisher/reference/overview',
    primarySubIdParam: 'subId1',
    tertiarySubIdParam: 'subId3',
    credentialGroups: [
      ['IMPACT_ACCOUNT_SID', 'IMPACT_AUTH_TOKEN'],
      ['IMPACT_API_TOKEN'],
    ],
    allEnvKeys: ['IMPACT_ACCOUNT_SID', 'IMPACT_AUTH_TOKEN', 'IMPACT_API_TOKEN', 'IMPACT_MEDIA_PARTNER_ID'],
    checklist: [
      'Confirm legal Imprint and domain ownership verification for dealradar.me',
      'Generate Account SID + Auth Token under Impact Settings -> API Access',
      'Store IMPACT_ACCOUNT_SID + IMPACT_AUTH_TOKEN in CI/Coolify secrets',
      'Configure webhook/postback mapping: subId1 (clickref) & subId3 (GA client|session)',
    ],
  },
  {
    id: 'cj',
    name: 'CJ Affiliate',
    region: 'Global / EU / DACH',
    registrationUrl: 'https://signup.cj.com/member/signup/publisher/',
    apiBaseUrl: 'https://commissions.api.cj.com/query',
    docsUrl: 'https://developers.cj.com/',
    primarySubIdParam: 'sid',
    tertiarySubIdParam: 'subid3',
    credentialGroups: [
      ['CJ_PERSONAL_ACCESS_TOKEN', 'CJ_PUBLISHER_CID'],
      ['CJ_API_TOKEN', 'CJ_PUBLISHER_CID'],
      ['CJ_PERSONAL_ACCESS_TOKEN'],
    ],
    allEnvKeys: ['CJ_PERSONAL_ACCESS_TOKEN', 'CJ_API_TOKEN', 'CJ_PUBLISHER_CID', 'CJ_WEBSITE_ID'],
    checklist: [
      'Confirm legal Imprint and promotional property metadata for dealradar.me',
      'Create Personal Access Token at CJ Developer Portal (developers.cj.com)',
      'Store CJ_PERSONAL_ACCESS_TOKEN + CJ_PUBLISHER_CID in CI/Coolify secrets',
      'Configure outbound `sid` parameter and Commission Detail GraphQL sync / postback',
    ],
  },
];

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

function cleanEnvValue(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function evaluateImprintReadiness(env = process.env) {
  const company = cleanEnvValue(env.IMPRINT_COMPANY_NAME);
  const addressLines = cleanEnvValue(env.IMPRINT_ADDRESS_LINES)
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  const representative = cleanEnvValue(env.IMPRINT_REPRESENTATIVE);
  const email = cleanEnvValue(env.IMPRINT_EMAIL);
  const vat = cleanEnvValue(env.IMPRINT_VAT_ID);

  const missing = [];
  if (!company || company === PLACEHOLDER_COMPANY) missing.push('IMPRINT_COMPANY_NAME');
  if (addressLines.length === 0) missing.push('IMPRINT_ADDRESS_LINES');
  if (!representative) missing.push('IMPRINT_REPRESENTATIVE');
  if (!email || !email.includes('@')) missing.push('IMPRINT_EMAIL');

  const placeholderVat = vat === PLACEHOLDER_VAT;
  if (placeholderVat) missing.push('IMPRINT_VAT_ID');

  return {
    ready: missing.length === 0,
    missing,
    hasPlaceholder: company === PLACEHOLDER_COMPANY || placeholderVat,
  };
}

function evaluateNetworkReadiness(env = process.env) {
  const imprint = evaluateImprintReadiness(env);
  const siteUrl = cleanEnvValue(env.NEXT_PUBLIC_SITE_URL || env.SITE_URL || 'https://dealradar.me').replace(/\/+$/, '');
  const webhookSecretConfigured = cleanEnvValue(env.WEBHOOK_SECRET).length > 0;
  const profileReady = imprint.ready && siteUrl.startsWith('https://');

  const networks = TARGET_NETWORKS.map((net) => {
    const configuredKeys = net.allEnvKeys.filter((k) => cleanEnvValue(env[k]).length > 0);
    const credentialsReady = net.credentialGroups.some((group) =>
      group.every((k) => cleanEnvValue(env[k]).length > 0),
    );
    const missingEnvGroups = credentialsReady
      ? []
      : net.credentialGroups.map((g) => g.filter((k) => cleanEnvValue(env[k]).length === 0));

    let status = 'blocked_imprint';
    if (imprint.ready && credentialsReady && webhookSecretConfigured) {
      status = 'ready';
    } else if (imprint.ready && credentialsReady) {
      status = 'credentials_ready_missing_webhook_secret';
    } else if (imprint.ready) {
      status = 'awaiting_network_credentials';
    }

    const postbackUrl = `${siteUrl}/api/postbacks?network=${net.id}&${net.primarySubIdParam}={subid}&${net.tertiarySubIdParam}={subid3}`;

    return {
      id: net.id,
      name: net.name,
      region: net.region,
      status,
      legalReady: imprint.ready,
      profileReady,
      credentialsReady,
      webhookSecretConfigured,
      configuredKeys,
      missingEnvGroups,
      registrationUrl: net.registrationUrl,
      apiBaseUrl: net.apiBaseUrl,
      docsUrl: net.docsUrl,
      subIdContract: {
        primary: net.primarySubIdParam,
        tertiary: net.tertiarySubIdParam,
      },
      postbackUrl,
      applicationPayload: {
        siteUrl,
        publisherName: imprint.ready ? cleanEnvValue(env.IMPRINT_COMPANY_NAME) : null,
        contactEmail: imprint.ready ? cleanEnvValue(env.IMPRINT_EMAIL) : null,
        primaryVerticals: ['electronics', 'home-garden', 'software', 'sports', 'health'],
        primaryMarkets: ['DE', 'AT', 'CH'],
        trafficChannels: ['SEO comparison', 'verified voucher alerts', 'JSON/MCP API widgets'],
        disclosurePolicy: 'PAngV § 11 + UWG § 7 DOI + [Anzeige] labelling',
      },
      checklist: net.checklist,
    };
  });

  const summary = {
    totalNetworks: networks.length,
    readyCount: networks.filter((n) => n.status === 'ready').length,
    credentialsReadyCount: networks.filter((n) => n.credentialsReady).length,
    awaitingCredentialsCount: networks.filter((n) => !n.credentialsReady).length,
    legalReady: imprint.ready,
    webhookSecretConfigured,
  };

  return {
    recordedAt: new Date().toISOString(),
    siteUrl,
    imprint,
    profileReady,
    webhookSecretConfigured,
    networks,
    summary,
  };
}

function formatReadinessReport(report) {
  const lines = [
    `[network-onboarding] DealRadar multi-network readiness (${report.siteUrl})`,
    `  Legal Imprint gate: ${report.imprint.ready ? 'READY' : `BLOCKED (missing: ${report.imprint.missing.join(', ')})`}`,
    `  Webhook HMAC secret (WEBHOOK_SECRET): ${report.webhookSecretConfigured ? 'CONFIGURED' : 'MISSING'}`,
    '',
  ];
  for (const net of report.networks) {
    lines.push(
      `- ${net.name} [${net.id}] (${net.region}) -> status=${net.status} | creds=${net.credentialsReady ? 'ok' : 'missing'} | subid=${net.subIdContract.primary}/${net.subIdContract.tertiary}`,
    );
    lines.push(`  Register: ${net.registrationUrl}`);
    lines.push(`  API Base: ${net.apiBaseUrl}`);
    lines.push(`  Postback: ${net.postbackUrl}`);
    if (!net.credentialsReady) {
      const options = net.missingEnvGroups.map((g) => g.join(' + ')).join(' OR ');
      lines.push(`  Required env: ${options}`);
    }
  }
  return lines.join('\n');
}

async function persistOnboardingStatus(report, env = process.env, fetchImpl = fetch) {
  const supaUrl = cleanEnvValue(env.SUPABASE_URL).replace(/\/+$/, '');
  const srk = cleanEnvValue(env.SUPABASE_SERVICE_ROLE_KEY);
  if (!supaUrl || !srk) {
    return { persisted: false, reason: 'missing_supabase_env' };
  }

  const sanitizedMeta = {
    recordedAt: report.recordedAt,
    siteUrl: report.siteUrl,
    legalReady: report.imprint.ready,
    missingImprintFields: report.imprint.missing,
    webhookSecretConfigured: report.webhookSecretConfigured,
    summary: report.summary,
    networks: report.networks.map((n) => ({
      id: n.id,
      name: n.name,
      status: n.status,
      credentialsReady: n.credentialsReady,
      configuredKeys: n.configuredKeys,
      subIdContract: n.subIdContract,
      registrationUrl: n.registrationUrl,
      apiBaseUrl: n.apiBaseUrl,
    })),
  };

  const res = await fetchImpl(`${supaUrl}/rest/v1/ops_metrics?on_conflict=key`, {
    method: 'POST',
    headers: {
      apikey: srk,
      Authorization: `Bearer ${srk}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify([
      {
        key: 'network_onboarding_status',
        value: report.summary.readyCount,
        recorded_at: report.recordedAt,
        meta: sanitizedMeta,
      },
    ]),
  });

  if (!res.ok) {
    throw new Error(`ops_metrics upsert failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  return { persisted: true };
}

async function runMain(argv = process.argv) {
  loadEnvLocal();
  const apply = argv.includes('--apply');
  const asJson = argv.includes('--json');

  const report = evaluateNetworkReadiness(process.env);
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReadinessReport(report));
  }

  if (apply) {
    const res = await persistOnboardingStatus(report, process.env);
    if (res.persisted) {
      console.log('[network-onboarding] persisted network_onboarding_status to ops_metrics.');
    } else {
      console.warn(`[network-onboarding] --apply skipped (${res.reason}).`);
    }
  }
  return report;
}

if (IS_MAIN) {
  runMain().catch((e) => {
    console.error(`[network-onboarding] FAILED: ${e.message}`);
    process.exit(1);
  });
}

module.exports = {
  TARGET_NETWORKS,
  IMPRINT_REQUIRED_ENV_VARS,
  evaluateImprintReadiness,
  evaluateNetworkReadiness,
  formatReadinessReport,
  persistOnboardingStatus,
  runMain,
};
