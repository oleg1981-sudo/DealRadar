/**
 * Transactional email readiness. Production must never accept an email
 * address (price alerts, launch notifications) that it cannot deliver the
 * Double-Opt-In confirmation to; development keeps the logged no-op sender.
 */
import 'server-only';

export function isEmailDeliveryConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV !== 'production') return true;
  return Boolean(env.RESEND_API_KEY?.trim());
}
