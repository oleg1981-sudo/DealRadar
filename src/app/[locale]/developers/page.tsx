import type { Metadata } from 'next';
import Link from 'next/link';
import { setRequestLocale } from 'next-intl/server';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 3600;

interface Props {
  params: { locale: string };
}

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: 'DealRadar API, MCP Server & Agent Documentation',
    description:
      'Public read-only REST API (/api/v1/offers), Streamable HTTP MCP endpoint (/api/mcp), Accept: text/markdown negotiation, rate limits, and versioning policy for DealRadar.',
    alternates: { canonical: `${siteUrl()}/de/developers` },
  };
}

export default function DevelopersPage({ params }: Props) {
  setRequestLocale(params.locale);
  const base = siteUrl();

  return (
    <div className="mx-auto max-w-4xl px-4 py-10 space-y-8">
      <header>
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">Public Read-Only API & MCP</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">
          DealRadar API & Streamable HTTP MCP Documentation
        </h1>
        <p className="mt-2 text-sm text-zinc-600">
          Zero-CAPTCHA programmatic access to verified DACH (DE) product prices, 90-day observed price histories, and authorized merchant voucher codes. No API key required.
        </p>
      </header>

      <section className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">
          1. REST Offers API (<code>/api/v1/offers</code>)
        </h2>
        <p className="text-sm text-zinc-600">
          Query active German offers by exact EAN/GTIN, product slug, keyword, category, or merchant. Supports weak <code>ETag</code> caching (<code>304 Not Modified</code>) and RFC 9457 <code>application/problem+json</code> errors.
        </p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-4 text-xs text-zinc-100">
{`curl -sS "${base}/api/v1/offers?market=DE&q=Renogy&limit=5"
curl -sS "${base}/api/v1/offers?market=DE&gtin=0712345678901"`}
        </pre>
        <p className="text-xs text-zinc-500">
          OpenAPI 3.1 schema:{' '}
          <a href="/openapi.json" className="font-medium text-accent underline">
            {base}/openapi.json
          </a>
        </p>
      </section>

      <section id="mcp" className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">
          2. Streamable HTTP MCP Server (<code>/api/mcp</code>)
        </h2>
        <p className="text-sm text-zinc-600">
          Stateless JSON-RPC 2.0 MCP endpoint exposing four read-only tools (<code>find_exact_offer</code>,{' '}
          <code>compare_observed_prices</code>, <code>check_voucher</code>, <code>compare_variants</code>). Notifications return HTTP <code>202 Accepted</code> with an empty body; <code>GET /api/mcp</code> returns <code>405 Method Not Allowed</code> per Streamable HTTP spec.
        </p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-4 text-xs text-zinc-100">
{`curl -sS -X POST "${base}/api/mcp" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}
        </pre>
      </section>

      <section className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">3. Markdown Negotiation, Rate Limits & Versioning</h2>
        <ul className="list-disc pl-5 text-sm text-zinc-700 space-y-1.5">
          <li>
            <strong>Markdown negotiation:</strong> Send <code>Accept: text/markdown</code> to <code>/</code> or any{' '}
            <code>/de/deal/&lt;slug&gt;</code> page (or append <code>/md</code>). Responses include <code>Vary: Accept</code>.
          </li>
          <li>
            <strong>Rate limits:</strong> 60 requests per minute per IP (<code>RateLimit-Limit</code>,{' '}
            <code>RateLimit-Policy</code>, and <code>Retry-After</code> on HTTP 429).
          </li>
          <li>
            <strong>Versioning & deprecation:</strong> Breaking changes ship under <code>/api/v2/</code> with at least 90 days of{' '}
            <code>Deprecation</code> and <code>Sunset</code> headers on <code>/api/v1/</code>.
          </li>
          <li>
            <strong>Affiliate disclosure:</strong> Outbound purchase links (<code>/go/&lt;slug&gt;</code>) carry referral attribution at no extra cost to buyers.
          </li>
        </ul>
        <div className="pt-2 flex flex-wrap gap-3 text-xs">
          <a href="/llms.txt" className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            llms.txt
          </a>
          <a href="/.well-known/ai-catalog.json" className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            ai-catalog.json
          </a>
          <Link href={`/${params.locale}/imprint`} className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            Imprint / Contact
          </Link>
        </div>
      </section>
    </div>
  );
}
