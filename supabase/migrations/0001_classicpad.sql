-- ClassicPad database. Adds only the private schema "classicpad" and public functions named cp_*, so it can share a
-- Supabase project with another app without touching that app's tables.
--
-- Security model
--   * Tables live in the private schema "classicpad", which the Supabase API does not expose.
--   * Row-level security is enabled on every table, with no policies: API roles can read nothing.
--   * The server reaches the data only through the cp_* functions below. Each one checks a 256-bit secret
--     whose SHA-256 hash is stored in classicpad.secrets, so no service-role key is needed anywhere.
--   * A verified launch and stored coin images and metadata cannot be edited. Triggers enforce both.

create schema if not exists classicpad;
revoke all on schema classicpad from public;

create table classicpad.secrets (name text primary key, sha256_hex text not null check (sha256_hex ~ '^[0-9a-f]{64}$'));
create table classicpad.kv (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
create table classicpad.rate_buckets (key text primary key, tokens double precision not null, at timestamptz not null);
create table classicpad.assets (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,40}\.(png|json)$'), content_type text not null check (content_type in ('image/png', 'application/json')),
  body bytea not null check (octet_length(body) <= 1100000), created_at timestamptz not null default now());

create type classicpad.launch_state as enum ('prepared', 'built', 'submitted', 'confirmed', 'verified', 'expired', 'failed');
create table classicpad.launches (
  id uuid primary key default gen_random_uuid(),
  launch_hash text not null unique check (launch_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('community', 'official')),
  network text not null,
  creator_wallet text not null, name text not null, ticker text not null check (ticker ~ '^[A-Z0-9]{2,10}$'), description text not null,
  website text, x text, telegram text, image_url text not null, metadata_uri text not null unique,
  pair_mint text not null default '9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC' check (pair_mint = '9Dhqtqn6CbMobNBcEZVDD6MUNJjsxdx4RNrtKWAUSoLC'), -- SOLC
  state classicpad.launch_state not null default 'prepared',
  mint text unique, message_hash text, last_valid_block_height bigint, signature text unique, signed_tx text,
  fail_reason text, expires_at timestamptz not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  first_submitted_at timestamptz, verified_at timestamptz, launched_at timestamptz,
  market jsonb, market_at timestamptz,
  check (state not in ('submitted', 'confirmed', 'verified') or (signature is not null and mint is not null)),
  check (state <> 'verified' or verified_at is not null)
);
create index launches_state_idx on classicpad.launches (state, updated_at);
create index launches_public_idx on classicpad.launches (launched_at desc) where state = 'verified';
create unique index launches_one_official on classicpad.launches (network) where kind = 'official' and state = 'verified';

create or replace function classicpad.guard_launch() returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.id, new.launch_hash, new.kind, new.network, new.creator_wallet, new.name, new.ticker, new.description, new.website, new.x, new.telegram, new.image_url, new.metadata_uri, new.pair_mint)
     is distinct from (old.id, old.launch_hash, old.kind, old.network, old.creator_wallet, old.name, old.ticker, old.description, old.website, old.x, old.telegram, old.image_url, old.metadata_uri, old.pair_mint) then
    raise exception 'launch details are immutable';
  end if;
  if old.state = 'verified' and (new.state, new.mint, new.signature, new.verified_at, new.launched_at) is distinct from (old.state, old.mint, old.signature, old.verified_at, old.launched_at) then
    raise exception 'a verified launch is immutable';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_launch before update on classicpad.launches for each row execute function classicpad.guard_launch();

create table classicpad.audit (id bigint generated always as identity primary key, at timestamptz not null default now(), actor text not null, action text not null, detail jsonb not null default '{}');

create or replace function classicpad.append_only() returns trigger language plpgsql set search_path = '' as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger append_only before update or delete on classicpad.audit for each row execute function classicpad.append_only();
create trigger append_only before update or delete on classicpad.assets for each row execute function classicpad.append_only();

do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = 'classicpad' loop
    execute format('alter table classicpad.%I enable row level security', t);
    execute format('revoke all on classicpad.%I from public', t);
  end loop;
end $$;

-- ------------------------------------------------------------------------------------------------ functions
create or replace function classicpad.auth(p_secret text) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if p_secret is null or not exists (select 1 from classicpad.secrets s where s.name = 'server' and s.sha256_hex = encode(sha256(convert_to(p_secret, 'UTF8')), 'hex')) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
end $$;

create or replace function public.cp_rate(p_secret text, p_key text, p_capacity double precision, p_refill double precision) returns boolean language plpgsql security definer set search_path = '' as $$
declare v double precision;
begin
  perform classicpad.auth(p_secret);
  if random() < 0.01 then delete from classicpad.rate_buckets where at < now() - interval '1 day'; end if;
  insert into classicpad.rate_buckets as b (key, tokens, at) values (left(p_key, 160), p_capacity - 1, clock_timestamp())
  on conflict (key) do update set
    tokens = least(p_capacity, b.tokens + extract(epoch from clock_timestamp() - b.at) * p_refill) - 1, at = clock_timestamp()
    where least(p_capacity, b.tokens + extract(epoch from clock_timestamp() - b.at) * p_refill) >= 1
  returning tokens into v;
  return v is not null;
end $$;

create or replace function public.cp_kv_get(p_secret text, p_key text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); return (select value from classicpad.kv where key = p_key); end $$;
create or replace function public.cp_kv_set(p_secret text, p_key text, p_value jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  insert into classicpad.kv (key, value) values (p_key, p_value) on conflict (key) do update set value = excluded.value, updated_at = now(); end $$;
-- A lease so two overlapping cron runs cannot work at the same time.
create or replace function public.cp_lease(p_secret text, p_key text, p_seconds int) returns boolean language plpgsql security definer set search_path = '' as $$
declare ok text;
begin perform classicpad.auth(p_secret);
  insert into classicpad.kv as k (key, value) values ('lease:' || p_key, to_jsonb(extract(epoch from clock_timestamp()) + p_seconds))
  on conflict (key) do update set value = excluded.value, updated_at = now() where (k.value #>> '{}')::double precision < extract(epoch from clock_timestamp())
  returning key into ok;
  return ok is not null; end $$;

create or replace function public.cp_asset_put(p_secret text, p_id text, p_type text, p_b64 text) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); insert into classicpad.assets (id, content_type, body) values (p_id, p_type, decode(p_b64, 'base64')); end $$;
create or replace function public.cp_asset_get(p_secret text, p_id text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return (select jsonb_build_object('type', content_type, 'b64', replace(encode(body, 'base64'), E'\n', '')) from classicpad.assets where id = p_id); end $$;

create or replace function public.cp_launch_insert(p_secret text, p_row jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r classicpad.launches;
begin perform classicpad.auth(p_secret);
  insert into classicpad.launches (launch_hash, kind, network, creator_wallet, name, ticker, description, website, x, telegram, image_url, metadata_uri, expires_at)
  values (p_row->>'launch_hash', p_row->>'kind', p_row->>'network', p_row->>'creator_wallet', p_row->>'name', p_row->>'ticker', p_row->>'description', p_row->>'website', p_row->>'x', p_row->>'telegram',
          p_row->>'image_url', p_row->>'metadata_uri', (p_row->>'expires_at')::timestamptz) returning * into r;
  return to_jsonb(r); end $$;
create or replace function public.cp_launch_get(p_secret text, p_by text, p_val text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return (select to_jsonb(l) from classicpad.launches l where case p_by when 'hash' then l.launch_hash = p_val when 'mint' then l.mint = p_val when 'signature' then l.signature = p_val else false end); end $$;

-- Compare-and-set: applies the patch only if the launch is still in one of p_from (and, when given, still
-- bound to p_signature). Returns null when another request got there first.
create or replace function public.cp_launch_move(p_secret text, p_id uuid, p_from text[], p_patch jsonb, p_signature text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r classicpad.launches; p classicpad.launches;
begin perform classicpad.auth(p_secret);
  select * into r from classicpad.launches where id = p_id for update;
  if not found or not (r.state::text = any (p_from)) or (p_signature is not null and r.signature is distinct from p_signature) then return null; end if;
  p := jsonb_populate_record(r, p_patch);
  update classicpad.launches set state = p.state, mint = p.mint, message_hash = p.message_hash, last_valid_block_height = p.last_valid_block_height, signature = p.signature, signed_tx = p.signed_tx,
    fail_reason = p.fail_reason, first_submitted_at = coalesce(r.first_submitted_at, p.first_submitted_at), verified_at = p.verified_at, launched_at = p.launched_at
  where id = p_id returning * into r;
  insert into classicpad.audit (actor, action, detail) values ('server', 'launch:' || r.state, jsonb_build_object('id', r.id, 'mint', r.mint, 'signature', r.signature, 'reason', r.fail_reason));
  return to_jsonb(r); end $$;
create or replace function public.cp_launch_open(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return coalesce((select jsonb_agg(to_jsonb(l)) from (select * from classicpad.launches where state in ('submitted', 'confirmed') or (state in ('built', 'expired') and mint is not null and updated_at > now() - interval '2 days') order by updated_at limit p_limit) l), '[]'); end $$;
create or replace function classicpad.token_json(l classicpad.launches) returns jsonb language sql stable set search_path = '' as $$ select to_jsonb(l) - 'launch_hash' - 'signed_tx' - 'message_hash' $$;
-- The verified coins whose market data is oldest.
create or replace function public.cp_tokens_due(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return coalesce((select jsonb_agg(classicpad.token_json(l)) from (select * from classicpad.launches where state = 'verified' order by market_at nulls first limit p_limit) l), '[]'); end $$;
create or replace function public.cp_tokens_update(p_secret text, p_rows jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  update classicpad.launches l set market = r->'market', market_at = now() from jsonb_array_elements(p_rows) r where l.mint = r->>'mint' and l.state = 'verified'; end $$;

-- p_sort: newest | trending (last hour's volume, then the last day's) | market_cap | volume. p_filter: all | live (not yet on PumpSwap) | graduated.
create or replace function public.cp_tokens(p_secret text, p_mint text, p_search text, p_sort text, p_filter text, p_limit int, p_offset int) returns jsonb language plpgsql security definer set search_path = '' as $$
declare q text := nullif(replace(replace(replace(lower(coalesce(p_search, '')), '\', '\\'), '%', '\%'), '_', '\_'), ''); raw text := nullif(coalesce(p_search, ''), '');
begin perform classicpad.auth(p_secret);
  return (with hit as (
      select l.*, count(*) over () n, row_number() over (order by
        case when p_sort = 'trending' then coalesce((l.market->>'volume1hUsd')::double precision, 0) end desc nulls last,
        case when p_sort in ('trending', 'volume') then (l.market->>'volume24hUsd')::double precision end desc nulls last,
        case when p_sort = 'market_cap' then (l.market->>'marketCapSolc')::double precision end desc nulls last, l.launched_at desc, l.mint) rn
      from classicpad.launches l
      where l.state = 'verified' and (p_mint is null or l.mint = p_mint) and (q is null or lower(l.name) like '%' || q || '%' or lower(l.ticker) like q || '%' or l.mint = raw)
        and case p_filter when 'graduated' then l.market->>'status' = 'graduated' when 'live' then coalesce(l.market->>'status', 'live') <> 'graduated' else true end)
    select jsonb_build_object('total', coalesce((select max(n) from hit), 0),
      'tokens', coalesce((select jsonb_agg((to_jsonb(h) - 'launch_hash' - 'signed_tx' - 'message_hash' - 'n' - 'rn') order by h.rn) from hit h where h.rn > p_offset and h.rn <= p_offset + least(p_limit, 100)), '[]'))); end $$;

create or replace function public.cp_audit(p_secret text, p_actor text, p_action text, p_detail jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); insert into classicpad.audit (actor, action, detail) values (p_actor, p_action, p_detail); end $$;

-- Only the cp_* functions are callable from the API, and each checks the secret first.
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'classicpad' or (n.nspname = 'public' and p.proname like 'cp\_%') loop
    execute format('revoke all on function %s from public', f.sig);
    if f.nspname = 'public' and exists (select 1 from pg_roles where rolname = 'anon') then execute format('grant execute on function %s to anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f.sig); end if;
  end loop;
end $$;
