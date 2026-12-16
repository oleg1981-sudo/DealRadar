# DealRadar — Production Recovery & Ops Runbook

Owner-side external actions required after merging code fixes to `oleg1981-sudo/DealRadar` (`main`).

---

## 1. Re-enable GitHub Actions Workflows & Prevent 60-Day Silence (P0)

Six scheduled workflows on `oleg1981-sudo/DealRadar` were automatically disabled by GitHub after 60 days without commits (`2026-10-08` → `2026-12-08`):

```bash
for wf in \
  ingest-awin.yml \
  verify-awin.yml \
  awin-programmes-sync.yml \
  cost-guardrail.yml \
  purge-alerts.yml \
  uptime.yml
do
  gh workflow enable "$wf" -R oleg1981-sudo/DealRadar
done
```

**External uptime fallback:** Configure an independent monitor (e.g., Cloudflare Health Checks, UptimeRobot, or Better Stack) hitting `GET https://dealradar.me/api/health/deep` every 5–15 minutes and alerting on non-`200` so a future GitHub inactivity disablement never silences outage alerts.

---

## 2. Rotate Expired `AWIN_API_TOKEN` & Verify Secrets (P0)

1. Generate a fresh AWIN Publisher API token for Publisher `2951525`.
2. Update GitHub repository secret `AWIN_API_TOKEN` on `oleg1981-sudo/DealRadar`.
3. Verify `APP_URL` (`https://dealradar.me`) and `CRON_SECRET` are set in GitHub Actions Secrets (required by `uptime.yml` and the post-verify `/api/refresh-alerts` alert/historical-low step in `verify-awin.yml`).
4. Trigger a manual run to restore programme sync, coverage watchdog, and end-to-end alert verification:

```bash
gh workflow run awin-programmes-sync.yml -R oleg1981-sudo/DealRadar
```

---

## 3. Apply Schema Updates & Backfill 2026-12-08 Miscategorized Rows (P1)

1. Run the `Apply DB schema` workflow (or `pnpm db:migrate`) after merging so Postgres receives:
   - Updated `update_historical_lows_batch()` (90-day day-index filter, `LEFT JOIN` to also clear stale >90d lows, and `IS DISTINCT FROM` write guard)
   - Updated `sitemap_deals()` (strips HTML tags via `regexp_replace` and compares plain `description` vs stripped `description_html`)
   - New `indexnow_changed_deals()` RPC (`content_changed_at`, server-computed `is_indexable`, active markets only)
   - Note: `supabase/schema.sql` intentionally omits `price_history_day_idx` so `apply-schema` does not take a blocking table lock on the 7.55M-row `price_history` table during live writes. Create that index online manually via `psql` outside a transaction:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS price_history_day_idx ON public.price_history (day);
```
2. Inspect and backfill existing `deals` rows for the 2026-12-08 uncategorized merchants before running `Ingest AWIN feed`:

```sql
-- Verify current category distribution first
SELECT shop_name, category, count(*) AS rows
FROM public.deals
WHERE shop_name IN ('Subside Sports (DE)', 'VETEXPERT Tiergesundheit AT', 'Glamory')
GROUP BY shop_name, category
ORDER BY shop_name, rows DESC;

-- Backfill confirmed verticals
UPDATE public.deals SET category = 'sports'  WHERE shop_name = 'Subside Sports (DE)' AND category = 'electronics';
UPDATE public.deals SET category = 'pets'    WHERE shop_name = 'VETEXPERT Tiergesundheit AT' AND category = 'electronics';
UPDATE public.deals SET category = 'fashion' WHERE shop_name = 'Glamory' AND category = 'electronics';
```

3. Re-run `Ingest AWIN feed` and `Cost guardrail`:

```bash
gh workflow run ingest-awin.yml -R oleg1981-sudo/DealRadar
gh workflow run cost-guardrail.yml -R oleg1981-sudo/DealRadar
```

---

## 4. Cloudflare Dashboard Configuration (P1)

1. **Managed `robots.txt` / AI Crawl Control:** Disable Cloudflare's prepended Managed `robots.txt` injection (`# BEGIN Cloudflare Managed content`, which currently overrides `src/app/robots.ts` by emitting `User-agent: * / Allow: /` and `User-agent: Amazonbot / Disallow: /`), or reconcile its bot settings with `src/app/robots.ts` (`Amazonbot` allowed, training bots disallowed). Note that `src/app/robots.ts` intentionally leaves `?brand=`, `?shop=`, and `?sort=` crawlable so Googlebot can observe their `noindex, follow` directives, while disallowing `/*?*seed=`, `/*?*_rsc=`, and `/*/search`.
2. **`www.dealradar.me` canonical redirect (primary at edge):** Add a Cloudflare Redirect Rule (`301`) for `https://www.dealradar.me/*` → `https://dealradar.me/$1` as the primary canonical redirect (`src/middleware.ts` is hardened to check only exact `Host` vs `siteUrl().hostname` with `no-store` cache headers as fallback).
3. **Browser Cache TTL:** In the `/*/deal/*` Cache Rule, set Browser Cache TTL to **Respect existing headers** (instead of Cloudflare's default 4h `max-age=14400` overriding the 1h origin TTL).
4. **RSC / Edge Cache Isolation:** Keep `next.config.mjs` + `src/middleware.ts` (`CDN-Cache-Control: no-store` on `RSC: 1` / `Next-Router-Prefetch: 1`) deployed, and in Cloudflare Cache Rules ensure cache eligibility does not cache responses carrying `RSC: 1` or non-200 status codes.

---

## 5. Coolify Runtime Environment Variables (P0 Legal + Security)

Set the following runtime variables in Coolify (no rebuild required for `IMPRINT_*` or `TRAVELDEAL_ENABLED`):

- **Legal Impressum (`§ 5 DDG` — mandatory before EU launch):** Note that `/imprint` now fails closed with `noindex, nofollow` and a pending notice until all four required variables below are configured (without placeholder values):
  - **Required:**
    - `IMPRINT_COMPANY_NAME`
    - `IMPRINT_ADDRESS_LINES` (`Line 1|Line 2|City Postal Country`)
    - `IMPRINT_REPRESENTATIVE`
    - `IMPRINT_EMAIL`
  - **Optional (populate when applicable under `§ 5 DDG` / `§ 18 Abs. 2 MStV`):**
    - `IMPRINT_LEGAL_FORM`
    - `IMPRINT_REGISTER`
    - `IMPRINT_PHONE_OR_CONTACT`
    - `IMPRINT_VAT_ID`
    - `IMPRINT_MSTV_RESPONSIBLE`
- **Replay protection (`src/lib/cache/redis.ts`):** Confirm `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are populated in Coolify so `claimPostbackSignature()` and rate limiting enforce strict Redis state rather than failing open.
- **Purge Cloudflare Edge Cache** once after deploying so cached deal pages drop legacy `Link: hreflang` headers immediately.

---

## 6. Backlog Hygiene & Post-Deploy Verification (P1/P2)

1. **Triage open `awin-join-queue` issues:** Bulk-close the 87 historical `awin-join-queue` issues after verifying the updated `scripts/awin-programmes-sync.cjs` maintains one rolling open issue.
2. **Triage open PRs on `oleg1981-sudo/DealRadar`:** Review `PR #32` (URL-level canonicalisation for duplicate AWIN feeds, e.g. Lyra Pet) and `PR #26` (multi-market spec; update `spec.md` `v1.2` for shipped PRs `#30`/`#31`/`baf8c50`).
3. **Verify affiliate attribution end-to-end:**

```bash
gh workflow run thin-loop-drill.yml -R oleg1981-sudo/DealRadar
```

4. **Verify live endpoints & Search Console:**
   - Confirm `curl -sI https://www.dealradar.me/` returns `301 Location: https://dealradar.me/`
   - Confirm `curl -sI https://dealradar.me/de/deal/<slug>` returns no `Set-Cookie` and no `Link: ... hreflang` header
   - Monitor Google Search Console indexation of the 2,000 canonical `/de/deal/` URLs before raising `SITEMAP_MAX_DEAL_URLS` in `src/lib/geo/countries.ts`.
