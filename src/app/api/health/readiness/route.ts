// Launch-readiness probe for operator-owned configuration that the code cannot supply itself:
// the legal operator identity (imprint / GDPR controller) and transactional email delivery
// (Double-Opt-In price alerts). Polled daily by .github/workflows/compliance-readiness.yml so a
// missing or reverted production setting fails loudly instead of silently degrading the site.
import { isEmailDeliveryConfigured } from '@/lib/email/config';
import { isOperatorIdentityConfigured } from '@/lib/legal/operator';

export const dynamic = 'force-dynamic';

export async function GET() {
  const checks = {
    operatorIdentity: isOperatorIdentityConfigured(),
    emailDelivery: isEmailDeliveryConfigured(),
  };
  const ok = Object.values(checks).every(Boolean);
  return Response.json({ ok, checks }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}
