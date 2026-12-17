import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { siteUrl } from '@/lib/utils/site-url';

export const revalidate = 3600;

interface Props {
  params: { locale: string };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const t = await getTranslations({ locale: params.locale, namespace: 'developersPage' });
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates: { canonical: `${siteUrl()}/de/developers` },
  };
}

export default async function DevelopersPage({ params }: Props) {
  setRequestLocale(params.locale);
  const t = await getTranslations({ locale: params.locale, namespace: 'developersPage' });
  const base = siteUrl();
  const codeTag = (chunks: React.ReactNode) => <code>{chunks}</code>;
  const strongTag = (chunks: React.ReactNode) => <strong>{chunks}</strong>;

  return (
    <div className="mx-auto max-w-4xl px-4 py-10 space-y-8">
      <header>
        <p className="text-xs font-semibold uppercase tracking-wider text-accent-hover">{t('eyebrow')}</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-zinc-900">{t('title')}</h1>
        <p className="mt-2 text-sm text-zinc-600">{t('subtitle')}</p>
      </header>

      <section className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">{t.rich('restHeading', { code: codeTag })}</h2>
        <p className="text-sm text-zinc-600">{t.rich('restBody', { code: codeTag })}</p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-4 text-xs text-zinc-100">
{`curl -sS "${base}/api/v1/offers?market=DE&q=Renogy&limit=5"
curl -sS "${base}/api/v1/offers?market=DE&gtin=0712345678901"`}
        </pre>
        <p className="text-xs text-zinc-500">
          {t('openapiLabel')}{' '}
          <a href="/openapi.json" className="font-medium text-accent underline">
            {base}/openapi.json
          </a>
        </p>
      </section>

      <section id="mcp" className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">{t.rich('mcpHeading', { code: codeTag })}</h2>
        <p className="text-sm text-zinc-600">{t.rich('mcpBody', { code: codeTag })}</p>
        <pre className="overflow-x-auto rounded-lg bg-zinc-900 p-4 text-xs text-zinc-100">
{`curl -sS -X POST "${base}/api/mcp" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}
        </pre>
      </section>

      <section className="rounded-2xl border border-zinc-200 bg-white p-6 space-y-3">
        <h2 className="text-lg font-bold text-zinc-900">{t('policiesHeading')}</h2>
        <ul className="list-disc pl-5 text-sm text-zinc-700 space-y-1.5">
          <li>{t.rich('markdownItem', { strong: strongTag, code: codeTag, dealPath: '/de/deal/<slug>' })}</li>
          <li>{t.rich('rateLimitsItem', { strong: strongTag, code: codeTag })}</li>
          <li>{t.rich('versioningItem', { strong: strongTag, code: codeTag })}</li>
          <li>{t.rich('affiliateItem', { strong: strongTag, code: codeTag, goPath: '/go/<slug>' })}</li>
        </ul>
        <div className="pt-2 flex flex-wrap gap-3 text-xs">
          <a href="/llms.txt" className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            llms.txt
          </a>
          <a href="/.well-known/ai-catalog.json" className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            ai-catalog.json
          </a>
          <Link href={`/${params.locale}/imprint`} className="rounded-lg border border-zinc-200 px-3 py-1.5 font-medium text-zinc-800 hover:bg-zinc-50">
            {t('imprintLink')}
          </Link>
        </div>
      </section>
    </div>
  );
}
