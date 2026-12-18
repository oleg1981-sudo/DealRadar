/**
 * Single source of truth for the site operator's legal identity
 * (§ 5 DDG / § 18 Abs. 2 MStV provider identification and the GDPR Art. 13
 * controller). The imprint page, the privacy controller block, the static
 * sitemap and the readiness probe all read it here, so a missing or
 * placeholder identity is handled identically everywhere: fail closed, never
 * invent identifiers.
 */
import 'server-only';

const PLACEHOLDER_COMPANY = 'DealRadar Europe Ltd.';
const PLACEHOLDER_VAT = 'BE 0123.456.789';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface OperatorInfo {
  name: string;
  legalForm: string | null;
  address: string[];
  representative: string;
  email: string;
  phoneOrContact: string | null;
  register: string | null;
  vat: string | null;
  mstvResponsible: string | null;
}

let warnedUnconfigured = false;

/** Returns the configured operator identity, or null when any mandatory field is absent or a placeholder. */
export function getOperatorInfo(env: NodeJS.ProcessEnv = process.env): OperatorInfo | null {
  const name = env.IMPRINT_COMPANY_NAME?.trim() || '';
  const address = (env.IMPRINT_ADDRESS_LINES?.trim() || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  const representative = env.IMPRINT_REPRESENTATIVE?.trim() || '';
  const email = env.IMPRINT_EMAIL?.trim() || '';
  const vat = env.IMPRINT_VAT_ID?.trim() || null;

  const incomplete =
    !name ||
    name === PLACEHOLDER_COMPANY ||
    address.length === 0 ||
    !representative ||
    !EMAIL_RE.test(email) ||
    vat === PLACEHOLDER_VAT;

  if (incomplete) {
    if (!warnedUnconfigured && env === process.env) {
      warnedUnconfigured = true;
      console.warn('[legal] IMPRINT_* env vars incomplete or placeholder — imprint served as noindex notice');
    }
    return null;
  }

  return {
    name,
    legalForm: env.IMPRINT_LEGAL_FORM?.trim() || null,
    address,
    representative,
    email,
    phoneOrContact: env.IMPRINT_PHONE_OR_CONTACT?.trim() || null,
    register: env.IMPRINT_REGISTER?.trim() || null,
    vat,
    mstvResponsible: env.IMPRINT_MSTV_RESPONSIBLE?.trim() || null,
  };
}

export function isOperatorIdentityConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getOperatorInfo(env) !== null;
}
