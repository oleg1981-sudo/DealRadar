-- DealRadar — Supabase schema
-- Run in the Supabase SQL editor (or `supabase db push`).

create extension if not exists pg_trgm;

-- service_role is server-only (pipeline scripts' bulk upserts/PATCHes) — a
-- generous statement timeout so a 33k-row catalog write can't hit 57014
-- (statement timeout). Client-facing roles stay protective: anon 3s,
-- authenticated 8s. [FR-3.4 follow-up: scheduled ingest #33 failed mid-upsert.]
alter role service_role set statement_timeout = '60s';

create table if not exists public.deals (
  product_id        text primary key,          -- provider-prefixed: "kelkoo:12345"
  product_name      text not null,
  shop_name         text not null,
  shop_url          text not null,
  shop_logo_url     text,
  original_price    numeric(12,2) not null check (original_price >= 0),
  sale_price        numeric(12,2) not null check (sale_price >= 0),
  discount_percent  smallint      not null check (discount_percent between 0 and 100),
  currency          char(3)       not null,
  category          text          not null,
  brand             text,
  image_url         text,
  gallery           text[],                     -- extra real product images (detail modal)
  description       text,                       -- real product description (detail modal)
  merchant_url      text,                       -- direct shop URL (live price/stock verifier)
  hidden            boolean       not null default false,  -- verifier hides sold-out / undiscounted (not deleted, so re-ingest can't resurrect)
  homepage_hidden   boolean       not null default false,  -- excluded from the homepage only (e.g. merchant's page shows a different price after JS runs); still visible via category/search
  country           char(2)       not null,
  city              text,                       -- nullable: country-wide deals
  is_sponsored      boolean       not null default true,
  source            text          not null,     -- provider id
  last_updated      timestamptz   not null default now()
);

-- Migration for existing databases (safe to re-run): add the detail columns.
alter table public.deals add column if not exists gallery       text[];
alter table public.deals add column if not exists description    text;
alter table public.deals add column if not exists merchant_url   text;
alter table public.deals add column if not exists hidden         boolean not null default false;
alter table public.deals add column if not exists homepage_hidden boolean not null default false;

-- Hot path: country (+ city) scoped, sorted by discount.
create index if not exists deals_country_discount_idx
  on public.deals (country, discount_percent desc);
create index if not exists deals_country_category_discount_idx
  on public.deals (country, category, discount_percent desc);
create index if not exists deals_country_brand_idx
  on public.deals (country, brand) where brand is not null;
-- distinct_brands(country, category): without category in the key, a huge
-- category (e.g. ~22k pharmacy rows) makes the DISTINCT scan exceed the
-- statement timeout. This composite serves it directly.
create index if not exists deals_country_category_brand_idx
  on public.deals (country, category, brand) where brand is not null;
create index if not exists deals_last_updated_idx
  on public.deals (last_updated desc);

-- Fuzzy search on names and brands: REMOVED 2026-08-19. Search does
-- `product_name ilike '%tok%' OR brand ilike '%tok%'`, which pg_trgm exists to
-- accelerate — but the planner never chose these. Zero scans since the project
-- was created on 2026-06-15 (pg_stat_user_indexes, stats never reset), because
-- the country/hidden filters narrow first and a filter beats a BitmapOr across
-- two GIN indexes at this row count.
--
-- They were not free: 36 MB of GIN maintained on all ~45k daily `deals`
-- updates. GIN is the most write-expensive index type, and this ran during the
-- exact window the Micro instance exhausted its CPU credits and stalled the
-- site (2026-08-18).
--
-- Re-add if search ever slows: the catalog is ~43k rows, where a scan is
-- cheap; at several hundred thousand this calculus flips.
--   create index deals_name_trgm_idx on public.deals using gin (product_name gin_trgm_ops);
--   create index deals_brand_trgm_idx on public.deals using gin (brand gin_trgm_ops) where brand is not null;
drop index if exists deals_name_trgm_idx;
drop index if exists deals_brand_trgm_idx;

-- Distinct brands per country/category (burger-menu filters).
-- Distinct shops per country/category, for the store filter. Mirrors
-- distinct_brands, but is far cheaper: a market has ~15 shops against thousands
-- of brands, which is why this one does not need the 3s bail-out the brand
-- filter carries.
create or replace function public.distinct_shops(p_country char(2), p_category text default null)
returns table (shop_name text)
language sql stable
set search_path = public
as $$
  select distinct d.shop_name
  from public.deals d
  where d.country = p_country
    and d.shop_name is not null
    and d.hidden = false
    and (p_category is null or d.category = p_category)
  order by d.shop_name;
$$;

-- Serves both the DISTINCT above and `?shop=` filtering. Partial on
-- hidden = false because every read path excludes hidden rows.
create index if not exists deals_country_shop_idx
  on public.deals (country, shop_name)
  where hidden = false;

create or replace function public.distinct_brands(p_country char(2), p_category text default null)
returns table (brand text)
language sql stable
set search_path = public
as $$
  select distinct d.brand
  from public.deals d
  where d.country = p_country
    and d.brand is not null
    and d.hidden = false
    and (p_category is null or d.category = p_category)
  order by d.brand;
$$;

-- Freshness guarantee support: purge anything older than 24h (cron, optional).
-- The 30-minute freshness bound is enforced by the refresh job + Redis TTL;
-- this is a safety net against orphaned rows from removed providers.
-- select cron.schedule('purge-stale-deals', '0 * * * *',
--   $$delete from public.deals where last_updated < now() - interval '24 hours'$$);

-- RLS: the app uses the service-role key server-side only. Lock the table down
-- for anon/authenticated so a leaked anon key exposes nothing.
alter table public.deals enable row level security;

-- Price-drop alert subscriptions (one row per email × product). The refresh job
-- emails the subscriber once the product's sale_price first drops below
-- target_price, then flips `notified` (see notifyPriceDrops() in alerts.repo.ts).
create table if not exists public.price_alerts (
  id                  uuid          primary key default gen_random_uuid(),
  email               text          not null,
  product_id          text          not null,
  product_name        text          not null,
  target_price        numeric(12,2) not null check (target_price >= 0),
  currency            char(3)       not null,
  locale              text,
  confirmed           boolean       not null default false,
  confirmed_at        timestamptz,
  delivery_claimed_at timestamptz,
  notified            boolean       not null default false,
  notified_at         timestamptz,
  created_at          timestamptz   not null default now(),
  unique (email, product_id)
);

-- Hot path for the notify pass: pending alerts looked up by product.
create index if not exists price_alerts_pending_idx
  on public.price_alerts (product_id) where notified = false;

alter table public.price_alerts enable row level security;

-- TravelDeal launch notifications. Distinct from price_alerts: that subscribes
-- to ONE product's price drop, this is a one-shot "tell me when the cruise &
-- package section exists". Sharing the table would mean inventing fake
-- product_id/target_price values for every row.
--
-- `source_slug` records which category the person signed up from, which is the
-- only demand signal available before any inventory exists — it says which
-- integration to build first.
--
-- PRIVACY: email is personal data under the same NFR-PRIV-1 obligation as
-- price_alerts, and is swept on the same schedule — purge-alerts.yml calls
-- purge_stale_travel_signups() alongside purge_stale_price_alerts(). The
-- privacy policy names this collection in section 2 (all 13 locales).
create table if not exists public.travel_signups (
  id          uuid        primary key default gen_random_uuid(),
  email       text        not null,
  locale      text,
  source_slug text,
  notified    boolean     not null default false,
  -- Mirrors price_alerts: without it "notified more than N days ago" is not
  -- expressible and a served row would sit until the full 365-day cap.
  notified_at timestamptz,
  delivery_claimed_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (email)
);

alter table public.travel_signups enable row level security;
alter table public.travel_signups add column if not exists delivery_claimed_at timestamptz;

-- Migration Additions: Product Metadata & History Extensions
alter table public.deals
  add column if not exists slug text,
  add column if not exists ean_code text,
  add column if not exists upc_code text,
  add column if not exists mpn text,
  add column if not exists model_number text,
  add column if not exists historical_low_price numeric(12,2),
  add column if not exists merchant_id text,
  add column if not exists affiliate_subid text;

-- Merchant-page description capture (2026-07-14): the daily live-shop verifier
-- (scripts/verify-awin.cjs) stores the merchant's reduced product-description
-- HTML here — the rich content the plain feed `description` flattens. Owned by
-- the verifier ONLY: the feed ingest never writes this column (its upsert
-- payload omits the key, so merge-duplicates leaves it untouched), and the app
-- sanitizes it again at render time before it reaches the DOM.
alter table public.deals
  add column if not exists description_html text;

-- Merchant's own product identifier (AWIN `merchant_product_id`, 2026-07-15):
-- surfaces as Product.sku in the PDP JSON-LD (Google: merchant-specific ID,
-- no whitespace). Populated only once the Create-a-Feed URL includes the
-- column — additive and inert until then.
alter table public.deals
  add column if not exists merchant_sku text;

create unique index if not exists deals_slug_idx on public.deals (slug) where slug is not null;
create index if not exists deals_ean_idx on public.deals (ean_code) where ean_code is not null;

-- Real recorded price history — one snapshot per product per day, written by
-- scripts/snapshot-prices.cjs after the daily ingest (03 UTC, feed prices) and
-- again after the daily verify (05 UTC, live-shop prices; same-day upsert means
-- the verified price wins). Feeds the per-deal price cardiogram, which shows a
-- genuine recorded curve once enough days accumulate.
create table if not exists public.price_history (
  product_id      text          not null,   -- matches deals.product_id (no FK: deals rows may be purged while history stays)
  day             date          not null,
  sale_price      numeric(12,2) not null check (sale_price >= 0),
  original_price  numeric(12,2) not null check (original_price >= 0),
  currency        char(3)       not null,
  recorded_at     timestamptz   not null default now(),
  primary key (product_id, day)
);
-- The PK (product_id, day) serves per-product latest N days.
-- Do NOT build price_history(day) via blocking CREATE INDEX in automated runs;
-- create it manually via CREATE INDEX CONCURRENTLY (see docs/ops/recovery-runbook.md).

alter table public.price_history enable row level security;

-- Affiliate transaction & commission tracking from network postbacks
create table if not exists public.transactions (
  id                uuid          primary key default gen_random_uuid(),
  transaction_id    text          not null unique,
  product_id        text,
  network           text          not null,
  commission_earned numeric(12,2) not null default 0.00,
  status            text          not null default 'pending',
  created_at        timestamptz   not null default now()
);

create index if not exists transactions_product_id_idx on public.transactions (product_id) where product_id is not null;
alter table public.transactions enable row level security;

-- Trigger to automatically capture price snapshot on price change.
-- THE ONLY definition of record_price_history in this file (T-DB-0 / RSK-14):
-- a second create-or-replace would silently win under last-definition-wins and
-- previously broke every price-changing upsert by omitting day/currency (23502).
-- NULL-safe (IS DISTINCT FROM); trigger narrowed to `of sale_price` so verifier
-- hidden-patches/heartbeats don't fire it. Daily fill (one row per visible deal
-- per UTC day even when the price is unchanged) is deliberately NOT this
-- trigger's job — scripts/snapshot-prices.cjs owns it (see v3.1 FR-ING-7).
create or replace function public.record_price_history()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if (TG_OP = 'INSERT')
     or (OLD.sale_price is distinct from NEW.sale_price)
     or (OLD.original_price is distinct from NEW.original_price)
     or (OLD.currency is distinct from NEW.currency)
  then
    insert into public.price_history (product_id, day, sale_price, original_price, currency, recorded_at)
    values (NEW.product_id, (now() at time zone 'UTC')::date, NEW.sale_price, NEW.original_price, NEW.currency, now())
    on conflict (product_id, day) do update set
      sale_price = EXCLUDED.sale_price,
      original_price = EXCLUDED.original_price,
      currency = EXCLUDED.currency,
      recorded_at = EXCLUDED.recorded_at;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trigger_record_price_history on public.deals;
create trigger trigger_record_price_history
  after insert or update of sale_price, original_price, currency on public.deals
  for each row execute function public.record_price_history();

-- RPC function to batch calculate and update 90-day historical low prices,
-- clearing stale (>90d) lows back to NULL so pages never advertise outdated lows.
create or replace function public.update_historical_lows_batch()
returns void language sql
set search_path = public
as $$
  with lows as (
    select product_id, currency, min(sale_price) as min_price
    from public.price_history
    where day >= ((now() at time zone 'UTC')::date - interval '89 days')::date
    group by product_id, currency
  )
  update public.deals d
  set historical_low_price = l.min_price
  from (
    select d0.product_id, lows.min_price
    from public.deals d0
    left join lows
      on lows.product_id = d0.product_id
     and lows.currency = d0.currency
    where d0.historical_low_price is distinct from lows.min_price
  ) l
  where d.product_id = l.product_id
    and d.historical_low_price is distinct from l.min_price;
$$;

revoke all on function public.update_historical_lows_batch() from public, anon, authenticated;
grant execute on function public.update_historical_lows_batch() to service_role;

-- ═══════════════════════════════════════════════════════════════════════════
-- Remediation migration (2026-06-28) — idempotent; safe to re-run.
-- Closes audit P0/P1/P2: slug integrity, transactions integrity, daily price
-- snapshot, and automated price_alerts retention. See docs/remediation_plan/.
-- ═══════════════════════════════════════════════════════════════════════════

-- [R-RTE-2 / GAP-1] Guarantee every deal has a routable slug.
-- 1) Backstop slug generator mirroring src/lib/utils/slug.ts + deals.repo toRow()
--    (slug = slugify(product_name) || '-' || sanitized(product_id)). Writers
--    (app toRow, ingest-awin.cjs) set slug explicitly; this only catches rows
--    that arrive without one, so a NULL slug (→ 404 deal page) can never persist.
create or replace function public.deal_slug(p_name text, p_product_id text)
returns text language sql immutable
set search_path = public
as $$
  with parts as (
    select
      trim(both '-' from
        regexp_replace(
          regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', '-', 'g'),
          '-+', '-', 'g')) as name_part,
      trim(both '-' from
        regexp_replace(lower(coalesce(p_product_id, '')), '[^a-z0-9]+', '-', 'g')) as pid_part,
      coalesce(p_product_id, '') as raw_pid,
      substr(encode(sha256(convert_to(coalesce(p_product_id, ''), 'UTF8')), 'hex'), 1, 8) as hash8
  )
  select
    (case when name_part <> '' then name_part || '-' || pid_part else pid_part end)
    ||
    (case
      when raw_pid ~ '^(awin:[A-Z]{2}:adv[0-9]+|[a-z0-9]+):[a-z0-9]+(-[a-z0-9]+)*$'
       and raw_pid !~ '[:-]h[0-9a-f]{8}$'
      then ''
      else '-h' || hash8
    end)
  from parts;
$$;

create or replace function public.deals_set_slug()
returns trigger language plpgsql
set search_path = public
as $$
declare
  v_hash8 text;
begin
  if TG_OP = 'UPDATE' and (NEW.slug is null or NEW.slug = '') and OLD.slug is not null and OLD.slug <> '' then
    NEW.slug := OLD.slug;
  end if;
  if NEW.slug is null or NEW.slug = '' then
    NEW.slug := public.deal_slug(NEW.product_name, NEW.product_id);
  end if;
  if exists (
    select 1 from public.deals d
    where d.slug = NEW.slug
      and d.product_id is distinct from NEW.product_id
  ) then
    v_hash8 := substr(encode(sha256(convert_to(coalesce(NEW.product_id, ''), 'UTF8')), 'hex'), 1, 8);
    if right(NEW.slug, 9) <> ('-h' || v_hash8) then
      NEW.slug := NEW.slug || '-h' || v_hash8;
    else
      NEW.slug := NEW.slug || '-' || substr(encode(sha256(convert_to(coalesce(NEW.product_id, ''), 'UTF8')), 'hex'), 9, 8);
    end if;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trigger_deals_set_slug on public.deals;
create trigger trigger_deals_set_slug
  before insert or update on public.deals
  for each row execute function public.deals_set_slug();

-- 2) Backfill any pre-existing NULL/empty slugs, then enforce NOT NULL.
update public.deals
   set slug = public.deal_slug(product_name, product_id)
 where slug is null or slug = '';
alter table public.deals alter column slug set not null;

-- [R-MAIL-4 / R-LOC-3] Subscriber locale, Double-Opt-In confirmation, and
-- delivery-claim lease columns declared BEFORE retention RPCs and triggers so
-- both fresh empty installs and upgrades from pre-DOI schemas succeed in one pass.
alter table public.price_alerts
  add column if not exists locale text,
  add column if not exists confirmed boolean not null default false,
  add column if not exists confirmed_at timestamptz,
  add column if not exists delivery_claimed_at timestamptz;

create index if not exists price_alerts_confirmed_pending_idx
  on public.price_alerts (product_id) where notified = false and confirmed = true;

-- [R-MON-4 / S1-transactions-table] Bring transactions to integrity spec.
alter table public.transactions add column if not exists subid3      text;
alter table public.transactions add column if not exists raw_payload jsonb;
alter table public.transactions add column if not exists received_at  timestamptz not null default now();

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'transactions_product_id_fkey') then
    alter table public.transactions
      add constraint transactions_product_id_fkey
      foreign key (product_id) references public.deals(product_id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'transactions_commission_chk') then
    alter table public.transactions
      add constraint transactions_commission_chk check (commission_earned >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'transactions_status_chk') then
    alter table public.transactions
      add constraint transactions_status_chk
      check (status in ('pending','approved','declined','paid'));
  end if;
end $$;

-- [R-ING-5 / S1-trigger-fn] RESOLVED INTO THE SINGLE DEFINITION ABOVE (T-DB-0,
-- 2026-07-09): the remediation-era duplicate of record_price_history() that
-- lived here inserted WITHOUT the NOT-NULL day/currency columns of the
-- redesigned day-keyed price_history table and, winning via create-or-replace,
-- aborted every price-changing upsert. Its NULL-safe IS DISTINCT FROM guard and
-- `of sale_price` trigger narrowing are folded into the definition at the top of
-- this section; its once-per-day fill branch is deliberately superseded by
-- scripts/snapshot-prices.cjs (see v3.1 FR-ING-7 + CHANGELOG).

-- [R-MAIL-5 / NFR-PRIV-1] Automated GDPR retention for price_alerts.
-- Deletes subscriptions past the retention window, and notified rows past a
-- shorter window. Called by the scheduled retention workflow (or pg_cron).
create or replace function public.purge_stale_price_alerts(
  retention_days int default 365,
  notified_days  int default 30)
returns integer language plpgsql
set search_path = public
as $$
declare deleted integer;
begin
  delete from public.price_alerts
   where created_at < now() - make_interval(days => retention_days)
      or (confirmed = false and created_at < now() - interval '14 days')
      or (notified = true and notified_at < now() - make_interval(days => notified_days));
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

revoke all on function public.purge_stale_price_alerts(int, int) from public, anon, authenticated;
grant execute on function public.purge_stale_price_alerts(int, int) to service_role;
-- Optional in-DB schedule (requires pg_cron):
-- select cron.schedule('purge-stale-alerts', '0 5 * * *',
--   $$select public.purge_stale_price_alerts(365, 30)$$);

-- [NFR-PRIV-1] The same retention policy for TravelDeal launch notifications.
-- A signup is a one-shot "tell me when this exists", so once the launch mail
-- has gone out the row has served its purpose: notified rows go after the
-- shorter window, and any row still waiting is capped at the retention window
-- so an abandoned launch cannot retain an address indefinitely.
create or replace function public.purge_stale_travel_signups(
  retention_days int default 365,
  notified_days  int default 30)
returns integer language plpgsql
set search_path = public
as $$
declare deleted integer;
begin
  delete from public.travel_signups
   where created_at < now() - make_interval(days => retention_days)
      or (notified = true and notified_at < now() - make_interval(days => notified_days));
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

revoke all on function public.purge_stale_travel_signups(int, int) from public, anon, authenticated;
grant execute on function public.purge_stale_travel_signups(int, int) to service_role;

-- ── Affiliate programme state machine (AWIN advertiser discovery) ───────────
-- Written daily by .github/workflows/awin-programmes-sync.yml via
-- scripts/awin-programmes-sync.cjs: mirrors every AWIN programme across all
-- relationship states, scores not-joined programmes against the deterministic
-- join policy, and records relationship transitions (the "events" that drive
-- the join-queue digest). The JOIN itself is human (no publisher API for it).
create table if not exists public.affiliate_programmes (
  programme_id             integer primary key,
  network                  text not null default 'awin',
  name                     text not null,
  description              text,
  display_url              text,
  logo_url                 text,
  country_code             text,
  currency_code            text,
  relationship             text not null,   -- joined | pending | suspended | rejected | notjoined
  policy_score             integer not null default 0,
  policy_verdict           text not null default 'skip',  -- apply | consider | skip
  first_seen               timestamptz not null default now(),
  last_seen                timestamptz not null default now(),
  relationship_changed_at  timestamptz,
  raw                      jsonb
);
create index if not exists affiliate_programmes_relationship_idx
  on public.affiliate_programmes (relationship);
create index if not exists affiliate_programmes_verdict_idx
  on public.affiliate_programmes (policy_verdict, policy_score desc);
alter table public.affiliate_programmes enable row level security;

-- ── Ops metrics (lightweight KV time series for cost-guardrail checks) ──────
-- Minimal, single-purpose store — currently just one metric: the AWIN feed's
-- per-run compressed (on-the-wire) byte size, written by
-- scripts/ingest-awin.cjs and read by scripts/check-budgets.mjs (NFR-COST-2,
-- T-INF-9). Upsert-by-key: each run overwrites its metric's row rather than
-- appending, so this stays O(number of distinct metrics), not O(runs).
create table if not exists public.ops_metrics (
  key           text primary key,     -- e.g. 'awin_feed_bytes'
  value         numeric not null,
  recorded_at   timestamptz not null default now(),
  meta          jsonb
);
alter table public.ops_metrics enable row level security;

-- [R-MAIL-5 / T-CMP-7] Active alerts limit trigger.
-- Enforces a strict cap of 50 active alerts per email address, eliminating the
-- check-then-insert race condition in concurrent API requests.
create or replace function public.check_active_alerts_limit()
returns trigger language plpgsql
set search_path = public
as $$
declare
  confirmed_count int;
  pending_count int;
begin
  perform pg_advisory_xact_lock(hashtext(lower(trim(coalesce(NEW.email, '')))));

  -- On UPDATE that neither activates nor leaves an unnotified row (e.g. marking notified = true), allow unconditionally.
  if NEW.notified = true then
    return NEW;
  end if;

  select count(*) filter (where confirmed = true),
         count(*) filter (where confirmed = false and created_at >= now() - interval '14 days')
    into confirmed_count, pending_count
  from public.price_alerts
  where email = NEW.email
    and notified = false
    and (TG_OP = 'INSERT' or id is distinct from NEW.id);

  if NEW.confirmed = true and confirmed_count >= 50 then
    raise exception 'Limit of 50 active alerts exceeded' using errcode = 'P0001';
  end if;

  if NEW.confirmed = false and (confirmed_count >= 50 or pending_count >= 10) then
    raise exception 'Limit of 50 active alerts exceeded' using errcode = 'P0001';
  end if;

  return NEW;
end;
$$;

drop trigger if exists trigger_check_active_alerts_limit on public.price_alerts;
create trigger trigger_check_active_alerts_limit
  before insert or update of confirmed, notified on public.price_alerts
  for each row execute function public.check_active_alerts_limit();

select 1;


-- ── PDP full-content pipeline (docs/specs/pdp-full-content/2026-07-16_v1) ────
-- Stage 1 migration (T1.1): additive columns + fetch-outcome persistence.
-- All nullable/additive — safe to re-run.
alter table public.deals add column if not exists feed_attrs         jsonb;        -- non-empty extra feed columns (FR-2.1)
alter table public.deals add column if not exists last_verified      timestamptz;  -- stalest-first sweep watermark (FR-3.2); content-class write per the M2 amendment
alter table public.deals add column if not exists first_published_at timestamptz;  -- never-published vs delisted discriminator (FR-3.6)
alter table public.deals add column if not exists rating_value       numeric(3,2) check (rating_value is null or (rating_value >= 0 and rating_value <= 5));
alter table public.deals add column if not exists rating_count       integer check (rating_count is null or rating_count >= 0);
alter table public.deals add column if not exists rating_source      text;         -- provenance (Q-5): e.g. 'merchant-jsonld'; markup emitted ONLY when set
alter table public.deals add column if not exists capture_run_id     text;         -- verify run that last wrote content (EC-1 provenance)
alter table public.deals add column if not exists last_verify_outcome text;      -- per-row fetch outcome ('no-discount','out-of-stock','gone',…) — promotion eligibility (Q-2) + EC-21 cohorts

-- Stalest-first ordering support (FR-3.2).
create index if not exists deals_last_verified_idx
  on public.deals (last_verified asc nulls first, product_id asc);

-- Partial index shaped exactly like the verifier's sweep read [FR-3.2]: the
-- 33k-row seq-scan+sort exceeded the statement timeout (run 29686705995);
-- with the predicate matching fetchDeals' filter this is a 23ms range scan.
create index if not exists deals_sweep_order_idx
  on public.deals (last_verified asc nulls first, product_id asc)
  where source = 'awin' and merchant_url like '%/products/%';

-- first_published_at: set once, on the first insert/update that makes the row
-- visible. Never cleared, never re-set (freeze-after-first-publish).
create or replace function public.deals_set_first_published()
returns trigger language plpgsql as $$
begin
  if new.hidden = false and new.first_published_at is null then
    new.first_published_at := now();
  end if;
  return new;
end $$;
drop trigger if exists trigger_deals_first_published on public.deals;
create trigger trigger_deals_first_published
  before insert or update on public.deals
  for each row execute function public.deals_set_first_published();

-- One-time idempotent backfill: rows visible today were published at some
-- point — approximate with last_updated. Hidden rows stay NULL (treated as
-- never-published until their first promotion).
update public.deals set first_published_at = last_updated
  where hidden = false and first_published_at is null;

-- Per-host fetch outcomes (FR-1.3/EC-1): the persisted block-list evidence the
-- harness reads. Written by verify-awin.cjs each sweep; upsert-by-host.
create table if not exists public.fetch_outcomes (
  host        text primary key,
  status      text not null,        -- 'ok' | 'blocked-403' | 'blocked-429' | 'unreachable' | 'gone'
  http_status integer,
  ok_count    integer not null default 0,
  err_count   integer not null default 0,
  last_seen   timestamptz not null default now()
);
alter table public.fetch_outcomes enable row level security;

-- Read-only acceptance harness [FR-0]: anon SELECT on catalog data the public
-- site already renders. Write paths remain service-role only.
drop policy if exists deals_public_read on public.deals;
create policy deals_public_read on public.deals for select to anon using (true);
drop policy if exists price_history_public_read on public.price_history;
create policy price_history_public_read on public.price_history for select to anon using (true);
drop policy if exists ops_metrics_public_read on public.ops_metrics;
create policy ops_metrics_public_read on public.ops_metrics for select to anon using (key <> 'published_alert_ids');
drop policy if exists fetch_outcomes_public_read on public.fetch_outcomes;
create policy fetch_outcomes_public_read on public.fetch_outcomes for select to anon using (true);

-- ── content_changed_at: an honest sitemap <lastmod> (2026-10-08) ─────────────
-- `last_updated` is a liveness heartbeat: verify-awin touches it on every row it
-- checks, changed or not, so it reads "today" for nearly every deal, every day.
-- Feeding it to the sitemap made 1,993 of 2,000 entries claim a change daily —
-- the always-"now" lastmod that Google learns to ignore sitewide.
--
-- This column moves only when something a visitor would SEE changes. The
-- deliberate omissions are last_updated / last_verified (the heartbeat; the page
-- renders a "verified at" time from it, which Google's guidance says is not a
-- significant change), shop_url / merchant_url (link targets, not content),
-- homepage_hidden (homepage only), and provenance columns.
--
-- Initialised with a constant default: on Postgres 11+ that is a metadata-only
-- change, so the ~45k existing rows are not rewritten (the database sits close to
-- its shared_buffers size). Their value is the migration time — honest about not
-- knowing when they last changed — and from then on it moves only on real edits.
-- ── Commercial ledger, voucher engine, click tracking & DOI alerts ──────────
-- Declared BEFORE triggers and RPCs (sitemap_deals) so clean installs succeed
-- in one pass under psql ON_ERROR_STOP=1.
alter table public.deals
  add column if not exists reference_price_basis text,
  add column if not exists gallery_checked_at timestamptz;

alter table public.affiliate_programmes
  add column if not exists commission_min_pct numeric(6,2),
  add column if not exists commission_max_pct numeric(6,2),
  add column if not exists validation_days integer,
  add column if not exists approval_rate numeric(5,2),
  add column if not exists epc_eur numeric(8,4);

alter table public.transactions
  add column if not exists advertiser_id text,
  add column if not exists sale_amount numeric(10,2),
  add column if not exists currency text,
  add column if not exists clickref text,
  add column if not exists clickref2 text,
  add column if not exists clickref4 text,
  add column if not exists transaction_date timestamptz,
  add column if not exists validation_date timestamptz,
  add column if not exists sync_source text not null default 'postback';

-- Operational anonymous click ledger (zero PII, IPs, or cookies).
create table if not exists public.outbound_clicks (
  id             bigint generated always as identity primary key,
  click_id       text not null unique,
  product_id     text,
  slug           text not null,
  advertiser_id  text,
  channel        text not null default 'web',
  created_at     timestamptz not null default now()
);
create index if not exists outbound_clicks_created_idx
  on public.outbound_clicks (created_at desc);
create index if not exists outbound_clicks_advertiser_idx
  on public.outbound_clicks (advertiser_id, created_at desc);
alter table public.outbound_clicks enable row level security;

-- Authorized vouchers & explicit cancellation tombstones.
create table if not exists public.merchant_promotions (
  promotion_id     text primary key,
  advertiser_id    text not null,
  advertiser_name  text,
  code             text,
  title            text not null,
  description      text,
  discount_type    text,
  discount_value   numeric(10,2),
  min_spend        numeric(10,2),
  currency         text default 'EUR',
  attributable     boolean not null default false,
  deeplink         text,
  terms            text,
  starts_at        timestamptz,
  ends_at          timestamptz,
  status           text not null default 'active',
  source           text not null default 'awin_api',
  updated_at       timestamptz not null default now()
);
create index if not exists merchant_promotions_adv_idx
  on public.merchant_promotions (advertiser_id, status, ends_at);
alter table public.merchant_promotions enable row level security;

alter table public.deals
  add column if not exists content_changed_at timestamptz not null default now();

create or replace function public.deals_touch_content_changed()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if (new.product_name, new.brand, new.shop_name, new.category, new.currency,
      new.original_price, new.sale_price, new.discount_percent, new.reference_price_basis,
      new.image_url, new.gallery, new.description, new.description_html,
      new.feed_attrs, new.historical_low_price, new.rating_value, new.rating_count,
      new.hidden, new.ean_code, new.mpn, new.model_number, new.merchant_sku)
     is distinct from
     (old.product_name, old.brand, old.shop_name, old.category, old.currency,
      old.original_price, old.sale_price, old.discount_percent, old.reference_price_basis,
      old.image_url, old.gallery, old.description, old.description_html,
      old.feed_attrs, old.historical_low_price, old.rating_value, old.rating_count,
      old.hidden, old.ean_code, old.mpn, old.model_number, old.merchant_sku)
  then
    new.content_changed_at := now();
  end if;
  return new;
end $$;

-- BEFORE UPDATE only: an INSERT takes the column default. The ingest's upsert
-- rewrites every column with the feed's values; identical values compare equal
-- here, so an unchanged re-ingest leaves the timestamp alone.
drop trigger if exists trigger_deals_content_changed on public.deals;
create trigger trigger_deals_content_changed
  before update on public.deals
  for each row execute function public.deals_touch_content_changed();

-- ── Variant families and image health (2026-12-18) ──────────────────────────
-- Fashion and sports feeds list every size as its own row, usually under an
-- identical name ("Thermoman 100 Herrenleggings | Farbe: Black" six times).
-- Browse grids rendered each size as a separate card: 89 of 736 cards on the
-- first two pages of every category were repeats. variant_family_key groups
-- those rows (name without a trailing size designation); variant_primary marks
-- the one visible row per (market, shop, family) that listings show.
-- sitemap_deals() reads the same key, so both surfaces agree on a family.
--
-- Image health: some merchants keep shipping image URLs that no longer exist
-- (Sportspar's old /media/image paths redirect to its homepage after a shop
-- migration). The AWIN image proxy then serves a grey "No image available"
-- bitmap that looks broken on a card. scripts/check-deal-images.cjs probes the
-- source and records the verdict against the exact URL it checked, so a feed
-- that ships a new URL clears a stale "dead" verdict without any extra step.
--
-- One ALTER so the generated columns cost a single table rewrite. Changing a
-- generated expression later needs an explicit drop and re-add of that column.
alter table public.deals
  add column if not exists image_checked_url text,
  add column if not exists image_ok boolean,
  add column if not exists image_checked_at timestamptz,
  add column if not exists variant_primary boolean not null default true,
  add column if not exists variant_family_key text generated always as (
    coalesce(
      nullif(
        regexp_replace(
          lower(product_name),
          '[[:space:],;/|(-]*(gr(ö|oe|o)(ß|ss|s)e|size|gr[.])[[:space:]]*:?[[:space:]]*[a-z0-9/.,+ -]{1,16}[)]?[[:space:]]*$',
          ''
        ),
        ''
      ),
      product_id
    )
  ) stored,
  add column if not exists has_usable_image boolean generated always as (
    nullif(btrim(image_url), '') is not null
    and not coalesce(image_ok = false and image_checked_url = image_url, false)
  ) stored,
  add column if not exists image_check_due boolean generated always as (
    nullif(btrim(image_url), '') is not null
    and image_checked_url is distinct from image_url
  ) stored;

create index if not exists deals_variant_family_idx
  on public.deals (variant_family_key);
create index if not exists deals_image_check_queue_idx
  on public.deals (image_checked_at asc nulls first)
  where hidden = false and image_url is not null;

-- Recompute variant_primary for the given families (all families when NULL).
-- Visible rows compete; the winner has a usable image first, then the deepest
-- discount, then the lowest price, then a stable product_id tie-break. Hidden
-- rows are never primary. Only rows whose flag actually changes are written.
create or replace function public.refresh_deal_variant_primary(p_keys text[] default null)
returns integer
language sql
set search_path = public
as $$
  with ranked as (
    select d.product_id,
           (d.hidden = false and row_number() over (
              partition by d.country, d.shop_name, d.variant_family_key, d.hidden
              order by d.has_usable_image desc,
                       d.discount_percent desc nulls last,
                       d.sale_price asc nulls last,
                       d.product_id asc
            ) = 1) as primary_now
    from public.deals d
    where p_keys is null or d.variant_family_key = any (p_keys)
  ),
  changed as (
    update public.deals d
    set variant_primary = r.primary_now
    from ranked r
    where d.product_id = r.product_id
      and d.variant_primary is distinct from r.primary_now
    returning 1
  )
  select count(*)::int from changed;
$$;
revoke all on function public.refresh_deal_variant_primary(text[]) from public, anon, authenticated;
grant execute on function public.refresh_deal_variant_primary(text[]) to service_role;

-- Statement-level maintenance: every write path (ingest upserts, verifier
-- patches, promo unlocks, prunes) keeps families correct without having to
-- remember a refresh call. Only rows whose ranking inputs changed are passed
-- on, so the refresh's own variant_primary update finds nothing to do and the
-- recursion ends after one empty pass.
create or replace function public.deals_refresh_variant_families()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_keys text[];
begin
  if TG_OP = 'INSERT' then
    select array_agg(distinct n.variant_family_key) into v_keys from new_rows n;
  elsif TG_OP = 'DELETE' then
    select array_agg(distinct o.variant_family_key) into v_keys from old_rows o;
  else
    with moved as (
      select o.variant_family_key as old_key, n.variant_family_key as new_key
      from old_rows o
      join new_rows n using (product_id)
      where (o.variant_family_key, o.hidden, o.discount_percent, o.sale_price,
             o.has_usable_image, o.shop_name, o.country)
            is distinct from
            (n.variant_family_key, n.hidden, n.discount_percent, n.sale_price,
             n.has_usable_image, n.shop_name, n.country)
    )
    select array_agg(distinct k) into v_keys
    from (select old_key as k from moved union select new_key from moved) s;
  end if;
  if v_keys is not null then
    perform public.refresh_deal_variant_primary(v_keys);
  end if;
  return null;
end $$;

drop trigger if exists trigger_deals_variant_families_ins on public.deals;
create trigger trigger_deals_variant_families_ins
  after insert on public.deals
  referencing new table as new_rows
  for each statement execute function public.deals_refresh_variant_families();
drop trigger if exists trigger_deals_variant_families_upd on public.deals;
create trigger trigger_deals_variant_families_upd
  after update on public.deals
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.deals_refresh_variant_families();
drop trigger if exists trigger_deals_variant_families_del on public.deals;
create trigger trigger_deals_variant_families_del
  after delete on public.deals
  referencing old table as old_rows
  for each statement execute function public.deals_refresh_variant_families();

-- Probe results from scripts/check-deal-images.cjs. p_rows is a JSON array of
-- {product_id, image_url, ok}; ok = null records an inconclusive probe (only
-- the timestamp moves, so the row queues behind never-checked ones).
create or replace function public.record_deal_image_checks(p_rows jsonb)
returns integer
language sql
set search_path = public
as $$
  with input as (
    select x.product_id, x.image_url, x.ok
    from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb))
      as x(product_id text, image_url text, ok boolean)
    where x.product_id is not null and x.image_url is not null
  ),
  changed as (
    update public.deals d
    set image_checked_at = now(),
        image_checked_url = case when i.ok is null then d.image_checked_url else i.image_url end,
        image_ok = case when i.ok is null then d.image_ok else i.ok end
    from input i
    where d.product_id = i.product_id
      and d.image_url is not distinct from i.image_url
    returning 1
  )
  select count(*)::int from changed;
$$;
revoke all on function public.record_deal_image_checks(jsonb) from public, anon, authenticated;
grant execute on function public.record_deal_image_checks(jsonb) to service_role;

-- Idempotent backfill: a no-op once the flags are correct.
select public.refresh_deal_variant_primary(null);

-- ── Sitemap quality gate (2026-09-09) ────────────────────────────────────────
-- Search Console showed an indexation collapse: 28,055 URLs "Discovered -
-- currently not indexed" (found via the sitemap, never crawled), 5,772
-- "Crawled - currently not indexed", and indexed pages FALLING 5,443 -> 2,850
-- with ~0 impressions. Advertising ~32k URLs from a 3-month-old domain spends a
-- small crawl allowance on thin, duplicated pages, so nothing lands. This
-- publishes only the best n pages instead.
--
-- Ranked + capped, not threshold-gated: thresholds need re-guessing as the
-- catalogue changes, whereas rank + cap is ONE dial (p_limit). Raise it as
-- indexation recovers; pages rise in on their own as descriptions and price
-- history improve. No manual curation.
--
-- Score (0-100), all from data we already store:
--   30  content depth   length(description), saturating at 2000 chars
--   25  uniqueness      description not shared with another page (25.5% are)
--   20  discount depth  discount_percent, saturating at 60%
--   15  recorded low    historical_low_price present = real price history
--    5  gallery         >= 2 images
--    5  specs           feed_attrs present
--
-- DIVERSITY (the reason for the row_number round-robin): score alone returned
-- 1,987 of 2,000 pages from ONE merchant (Aliva/health), because two shops
-- (Aliva 14.3k, GSMnet 12.5k eligible) dwarf every other (tens to hundreds).
-- That would present the site to Google as a pharmacy and concentrate the whole
-- crawl budget on one query space. Ordering by rank-within-(shop,category)
-- takes each group's best first, so every merchant and category is represented:
-- 8 categories / 21 shops, health down from 99% to 19.5%, average description
-- still 1,885 chars.
--
-- PAGING (p_offset): PostgREST refuses to return more than `max-rows` (1,000 on
-- Supabase) from ANY request, silently truncating rather than erroring. The
-- first deploy of this function asked for 2,000 and the live sitemap quietly
-- carried 1,000. The caller therefore pages; the ordering below is a total
-- order (rn, score, slug are ranked over the whole set) so pages do not overlap
-- or skip. Do not raise `max-rows` project-wide to avoid this — that lifts the
-- cap on every other query too.
drop function if exists public.sitemap_deals(int, text[]);
-- 2026-10-08: the result gained `country` and `lastmod` (was slug, last_updated).
-- A return-type change cannot go through `create or replace`, and this file is
-- applied statement-by-statement with no transaction, so an unconditional drop
-- would remove the function for a moment on every run. Drop only the old shape.
do $$
begin
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'sitemap_deals'
      and pg_get_function_result(p.oid) not like '%lastmod%'
  ) then
    drop function public.sitemap_deals(int, text[], int);
  end if;
end $$;

create or replace function public.sitemap_deals(
  p_limit int default 1000,
  p_countries text[] default array['DE'],
  p_offset int default 0
)
returns table (slug text, country text, lastmod timestamptz)
language sql stable
set search_path = public
as $$
  with active_promo_advs as (
    select distinct mp.advertiser_id
    from public.merchant_promotions mp
    where mp.status = 'active'
      and mp.code is not null
      and nullif(trim(mp.code), '') is not null
      and (mp.starts_at is null or mp.starts_at <= now())
      and (mp.ends_at is null or mp.ends_at > now())
  ),
  eligible as (
    select d.slug,
           d.country::text as country,
           d.content_changed_at as lastmod,
           -- Variant family (see deals.variant_family_key): sibling size variants
           -- ("... Größe: 48/50" vs "... Größe: 52/54") compete for ONE sitemap slot.
           d.variant_family_key as family_key,
           case
             when length(trim(regexp_replace(regexp_replace(coalesce(d.description_html, ''), '<[^>]+>', ' ', 'g'), '[[:space:]]+', ' ', 'g')))
                > length(trim(coalesce(d.description, '')))
             then trim(regexp_replace(regexp_replace(coalesce(d.description_html, ''), '<[^>]+>', ' ', 'g'), '[[:space:]]+', ' ', 'g'))
             else trim(coalesce(d.description, ''))
           end as content_copy,
           d.discount_percent,
           d.sale_price,
           d.shop_name,
           d.category,
           d.gallery,
           d.feed_attrs,
           d.historical_low_price,
           coalesce(
             nullif(trim(d.ean_code), ''),
             case when nullif(trim(d.merchant_sku), '') is not null then d.shop_name || ':' || trim(d.merchant_sku) end,
             regexp_replace(d.slug, '-awin-.*$', '')
           ) as sku_key,
           ap.commission_max_pct,
           ap.approval_rate,
           ap.epc_eur,
           (apa.advertiser_id is not null) as has_active_promo
    from public.deals d
    left join public.affiliate_programmes ap
      on ap.programme_id::text = coalesce(
           nullif(d.merchant_id, ''),
           (regexp_match(d.product_id, '^awin:[A-Z]{2}:adv([0-9]+):'))[1]
         )
    left join active_promo_advs apa
      on apa.advertiser_id = coalesce(
           nullif(d.merchant_id, ''),
           (regexp_match(d.product_id, '^awin:[A-Z]{2}:adv([0-9]+):'))[1]
         )
    left join lateral (
      select regexp_match(
        d.product_name || ' ' || coalesce(d.slug, ''),
        '\y(?:mhd|mindesthaltbarkeitsdatum)(?:[[:space:]:/-]+(?:bis|ende))?[[:space:]:/-]+(20[0-9]{2})-([0-9]{1,2})(?:-([0-9]{1,2}))?\y',
        'i'
      ) as mi
    ) mhd_iso on true
    left join lateral (
      select regexp_match(
        d.product_name || ' ' || coalesce(d.slug, ''),
        '\y(?:mhd|mindesthaltbarkeitsdatum)(?:[[:space:]:/-]+(?:bis|ende))?[[:space:]:/-]*([0-9]{1,2})[- /.[:space:]]+([0-9]{1,2})[- /.[:space:]]+((?:20)?[0-9]{2})\y',
        'i'
      ) as mf
    ) mhd_full on true
    left join lateral (
      select regexp_match(
        d.product_name || ' ' || coalesce(d.slug, ''),
        '\y(?:mhd|mindesthaltbarkeitsdatum)(?:[[:space:]:/-]+(?:bis|ende))?[[:space:]:/-]*([0-9]{1,2})[- /.[:space:]]+((?:20)?[0-9]{2})\y',
        'i'
      ) as m
    ) mhd on true
    where d.hidden = false
      and d.country = any (p_countries)
      and d.slug is not null
      and d.has_usable_image
      -- Exclude expired MHD (Mindesthaltbarkeitsdatum) listings safely (ISO, DD.MM.YY(YY) and MM/YY(YY)).
      and coalesce(
            case
              when mhd_iso.mi is not null and mhd_iso.mi[2]::int between 1 and 12
              then case
                     when mhd_iso.mi[3] is not null and mhd_iso.mi[3]::int between 1 and 31
                     then (
                       make_date(mhd_iso.mi[1]::int, mhd_iso.mi[2]::int, 1)
                       + (least(
                            mhd_iso.mi[3]::int,
                            extract(day from (make_date(mhd_iso.mi[1]::int, mhd_iso.mi[2]::int, 1) + interval '1 month - 1 day'))::int
                          ) - 1)
                     ) < current_date
                     else make_date(mhd_iso.mi[1]::int, mhd_iso.mi[2]::int, 1) < date_trunc('month', current_date)::date
                   end
              when mhd_full.mf is not null
               and mhd_full.mf[1]::int between 1 and 31
               and mhd_full.mf[2]::int between 1 and 12
              then (
                make_date(
                  case when length(mhd_full.mf[3]) = 2 then 2000 + mhd_full.mf[3]::int else mhd_full.mf[3]::int end,
                  mhd_full.mf[2]::int,
                  1
                )
                + (least(
                     mhd_full.mf[1]::int,
                     extract(day from (make_date(
                       case when length(mhd_full.mf[3]) = 2 then 2000 + mhd_full.mf[3]::int else mhd_full.mf[3]::int end,
                       mhd_full.mf[2]::int,
                       1
                     ) + interval '1 month - 1 day'))::int
                   ) - 1)
              ) < current_date
              when mhd.m is not null and mhd.m[1]::int between 1 and 12
              then make_date(
                     case when length(mhd.m[2]) = 2 then 2000 + mhd.m[2]::int else mhd.m[2]::int end,
                     mhd.m[1]::int,
                     1
                   ) < date_trunc('month', current_date)::date
            end,
            false
          ) = false
      -- A page with no real copy has nothing to index; compare plain text vs
      -- tag-stripped HTML so short feed blurbs don't hide rich HTML descriptions.
      and greatest(
            length(trim(coalesce(d.description, ''))),
            length(trim(regexp_replace(regexp_replace(coalesce(d.description_html, ''), '<[^>]+>', ' ', 'g'), '[[:space:]]+', ' ', 'g')))
          ) >= 300
  ),
  dup as (
    select e.content_copy from eligible e
    group by e.content_copy having count(*) > 1
  ),
  scored as (
    select e.slug, e.country, e.lastmod, e.shop_name, e.category, e.sku_key, e.family_key,
           e.epc_eur, e.has_active_promo,
           least(length(e.content_copy), 2000)::numeric / 2000 * 30
         + case when e.content_copy not in (select d2.content_copy from dup d2) then 25 else 0 end
         + least(coalesce(e.discount_percent, 0), 60)::numeric / 60 * 20
         + case when e.has_active_promo then 20 else 0 end
         + case when e.sale_price >= 80 then 10 when e.sale_price >= 35 then 5 else 0 end
         + case when e.historical_low_price is not null then 15 else 0 end
         + case when coalesce(array_length(e.gallery, 1), 0) >= 2 then 5 else 0 end
         + case when e.feed_attrs is not null and e.feed_attrs <> '{}'::jsonb then 5 else 0 end
         + least(greatest(coalesce(e.commission_max_pct, 5), 0), 15)::numeric / 15 * 10
         + least(greatest(coalesce(e.approval_rate, 75), 0), 100)::numeric / 100 * 5
         + least(greatest(coalesce(e.epc_eur, 0), 0), 1.5)::numeric / 1.5 * 10
           as score
    from eligible e
  ),
  deduped as (
    select s.slug, s.country, s.lastmod, s.shop_name, s.category, s.epc_eur, s.has_active_promo, s.score,
           row_number() over (
             partition by s.shop_name, s.sku_key
             order by s.score desc, length(s.slug) asc, s.slug asc
           ) as sku_rn,
           row_number() over (
             partition by s.shop_name, s.family_key
             order by s.score desc, length(s.slug) asc, s.slug asc
           ) as family_rn
    from scored s
  ),
  ranked as (
    select d2.slug, d2.country, d2.lastmod, d2.epc_eur, d2.has_active_promo, d2.score,
           row_number() over (
             partition by d2.shop_name, d2.category
             order by d2.score desc, d2.slug asc
           ) as rn,
           row_number() over (
             partition by d2.shop_name
             order by d2.score desc, d2.slug asc
           ) as merchant_rn
    from deduped d2
    where d2.sku_rn = 1
      and d2.family_rn = 1
  )
  select r.slug, r.country, r.lastmod
  from ranked r
  where r.merchant_rn <= 150
    and (coalesce(r.epc_eur, 0.25) >= 0.15 or r.merchant_rn <= 25)
  order by r.rn asc, r.score desc, r.slug asc
  limit greatest(p_limit, 0)
  offset greatest(p_offset, 0);
$$;

-- Lightweight IndexNow selector: filters on `content_changed_at` (not the
-- verifier's `last_updated` heartbeat) and computes indexability server-side
-- without transferring `description_html` over PostgREST.
create or replace function public.indexnow_changed_deals(
  p_since timestamptz default null,
  p_countries text[] default array['DE'],
  p_limit int default 1000,
  p_offset int default 0
)
returns table (
  slug text,
  country text,
  hidden boolean,
  first_published_at timestamptz,
  is_indexable boolean
)
language sql stable
set search_path = public
as $$
  select d.slug,
         d.country::text as country,
         d.hidden,
         d.first_published_at,
         (length(trim(coalesce(d.description_html, ''))) > 0
          or length(trim(coalesce(d.description, ''))) >= 50) as is_indexable
  from public.deals d
  where d.slug is not null
    and d.country = any (p_countries)
    and (p_since is null or d.content_changed_at >= p_since)
  order by d.slug asc
  limit greatest(p_limit, 0)
  offset greatest(p_offset, 0);
$$;

-- ── Bounded storage pruning RPCs (R3.5) ──────────────────────────────────────
-- Deletes stale hidden NEVER-PUBLISHED orphan deals in bounded batches while
-- preserving every previously published product URL (first_published_at IS NOT NULL)
-- and any deal referenced by an unnotified price alert.
create or replace function public.purge_stale_orphan_deals(
  p_stale_days int default 7,
  p_batch_limit int default 5000
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_stale_days int := greatest(coalesce(p_stale_days, 7), 1);
  v_limit int := least(greatest(coalesce(p_batch_limit, 5000), 1), 10000);
  v_deleted int;
begin
  with ranked_zero as (
    select d.product_id,
           d.last_updated,
           row_number() over (
             partition by coalesce(nullif(d.merchant_id, ''), d.shop_name)
             order by d.last_updated desc, (d.sale_price >= 25) desc, d.sale_price desc, d.product_id asc
           ) as merchant_zero_rn
    from public.deals d
    where d.hidden = true
      and d.first_published_at is null
      and coalesce(d.discount_percent, 0) <= 0
  ),
  doomed as (
    select d.product_id
    from public.deals d
    left join ranked_zero rz on rz.product_id = d.product_id
    where d.hidden = true
      and d.first_published_at is null
      and (
        d.last_updated < now() - make_interval(days => v_stale_days)
        or coalesce(rz.merchant_zero_rn, 0) > 1000
      )
      and not exists (
        select 1
        from public.price_alerts pa
        where pa.product_id = d.product_id
          and pa.notified = false
      )
    order by d.last_updated asc, d.product_id asc
    limit v_limit
    for update of d skip locked
  )
  delete from public.deals d
  using doomed
  where d.product_id = doomed.product_id
    and d.hidden = true
    and d.first_published_at is null
    and not exists (
      select 1
      from public.price_alerts pa
      where pa.product_id = d.product_id
        and pa.notified = false
    );

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_stale_orphan_deals(int, int) from public, anon, authenticated;
grant execute on function public.purge_stale_orphan_deals(int, int) to service_role;

-- Deletes old price_history rows for product_ids no longer present in deals.
-- No ORDER BY on unindexed day so Postgres stops after finding v_limit rows
-- without triggering a 7M+ row sort (stays safely under 60s statement_timeout).
create or replace function public.purge_orphan_price_history(
  p_retain_days int default 90,
  p_batch_limit int default 5000
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_retain_days int := greatest(coalesce(p_retain_days, 90), 1);
  v_limit int := least(greatest(coalesce(p_batch_limit, 5000), 1), 10000);
  v_deleted int;
begin
  with doomed as (
    select ph.product_id, ph.day
    from public.price_history ph
    where ph.day < ((now() at time zone 'UTC')::date - v_retain_days)
      and not exists (
        select 1
        from public.deals d
        where d.product_id = ph.product_id
      )
    limit v_limit
  )
  delete from public.price_history ph
  using doomed
  where ph.product_id = doomed.product_id
    and ph.day = doomed.day;

  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_orphan_price_history(int, int) from public, anon, authenticated;
grant execute on function public.purge_orphan_price_history(int, int) to service_role;

-- Atomic monotonic revision guard on public.ops_metrics checkpoints (`meta.revision`):
-- prevents a delayed out-of-order PostgREST upsert from ever overwriting a newer committed delivery snapshot.
create or replace function public.ops_metrics_guard_monotonic_revision()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  old_rev bigint;
  new_rev bigint;
begin
  if old.meta is not null
     and jsonb_typeof(old.meta) = 'object'
     and (old.meta->>'revision') ~ '^[0-9]+$' then
    old_rev := (old.meta->>'revision')::bigint;
  end if;

  if new.meta is not null
     and jsonb_typeof(new.meta) = 'object'
     and (new.meta->>'revision') ~ '^[0-9]+$' then
    new_rev := (new.meta->>'revision')::bigint;
  end if;

  if old_rev is not null and (new_rev is null or new_rev <= old_rev) then
    return old;
  end if;

  return new;
end;
$$;

drop trigger if exists trigger_ops_metrics_monotonic_revision on public.ops_metrics;
create trigger trigger_ops_metrics_monotonic_revision
  before update on public.ops_metrics
  for each row execute function public.ops_metrics_guard_monotonic_revision();

-- Atomic DB-level attribution preservation on public.transactions:
-- prevents any concurrent status-only or unresolved upsert from erasing an established `product_id`
-- while still permitting PostgreSQL's `ON DELETE SET NULL` foreign key when the referenced deal is deleted.
create or replace function public.transactions_preserve_product_id()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.product_id is not null
     and new.product_id is null
     and exists (select 1 from public.deals d where d.product_id = old.product_id) then
    new.product_id := old.product_id;
  end if;
  return new;
end;
$$;

drop trigger if exists trigger_transactions_preserve_product_id on public.transactions;
create trigger trigger_transactions_preserve_product_id
  before update on public.transactions
  for each row execute function public.transactions_preserve_product_id();


-- ── Product-level brand safety (restricted items from otherwise legitimate merchants) ──────────────
-- Programme-level blocking keeps restricted advertisers out; a joined merchant can still list
-- restricted items (CBD/cannabis, nicotine/vaping, tobacco, adult). This BEFORE trigger is the single
-- authority that keeps such rows hidden no matter which pipeline (ingest, verifier, promo unlock, manual
-- write) touches them. The pattern is identical to RESTRICTED_PRODUCT_PATTERN in
-- scripts/lib/brand-safety.cjs; src/lib/ingest/brand-safety.test.ts fails if they diverge.
-- Trigger names sort before trigger_deals_first_published, so a restricted row is hidden before it
-- could ever receive a first_published_at stamp.
create or replace function public.deals_enforce_brand_safety()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if NEW.product_name ~* '(^|[^a-z0-9äöüß])(cbd|cannabidiol|cannabis[a-zäöüß]*|thc|hhc|kratom|e-?zigarette[a-zäöüß]*|[a-zäöüß]*zigarette(?!n?anz)[a-zäöüß]*|[a-zäöüß]*zigarren?[a-zäöüß]*|e-?liquid[a-zäöüß]*|vape[a-zäöüß]*|vaper[a-zäöüß]*|nikotin[a-zäöüß]*|[a-zäöüß]*tabak[a-zäöüß]*|erotik[a-zäöüß]*|sextoy[a-zäöüß]*)($|[^a-z0-9äöüß])' then
    NEW.hidden := true;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trigger_deals_brand_safety on public.deals;
create trigger trigger_deals_brand_safety
  before insert or update on public.deals
  for each row execute function public.deals_enforce_brand_safety();

-- Idempotent backfill: hide restricted rows that were published before the trigger existed.
update public.deals
   set hidden = true
 where hidden = false
   and product_name ~* '(^|[^a-z0-9äöüß])(cbd|cannabidiol|cannabis[a-zäöüß]*|thc|hhc|kratom|e-?zigarette[a-zäöüß]*|[a-zäöüß]*zigarette(?!n?anz)[a-zäöüß]*|[a-zäöüß]*zigarren?[a-zäöüß]*|e-?liquid[a-zäöüß]*|vape[a-zäöüß]*|vaper[a-zäöüß]*|nikotin[a-zäöüß]*|[a-zäöüß]*tabak[a-zäöüß]*|erotik[a-zäöüß]*|sextoy[a-zäöüß]*)($|[^a-z0-9äöüß])';
