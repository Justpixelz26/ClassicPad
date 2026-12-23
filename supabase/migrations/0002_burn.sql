-- SOLC burns: which coins take part, every creator fee the burn wallet received, and every transaction it sent.
--
-- Accounting rule: a receipt is burned whole and once. "burn_id" ties each receipt (or each swap of SOL receipts) to the
-- one burn that destroyed it, so nothing can be counted twice and money that is not a creator fee can never be burned.

create table classicpad.burn_wallet (
  one boolean primary key default true check (one), address text not null, sealed text not null, -- AES-256-GCM; the key exists only in the server's settings
  launch_table text, created_at timestamptz not null default now());
create or replace function classicpad.guard_burn_wallet() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'the burn wallet cannot be removed'; end if;
  if (new.address, new.sealed, new.created_at) is distinct from (old.address, old.sealed, old.created_at) or (old.launch_table is not null and new.launch_table is distinct from old.launch_table) then raise exception 'the burn wallet is immutable'; end if;
  return new;
end $$;
create trigger guard_burn_wallet before update or delete on classicpad.burn_wallet for each row execute function classicpad.guard_burn_wallet();

create table classicpad.participants (
  mint text primary key, name text not null, ticker text not null, source text not null check (source in ('classicpad', 'registered')),
  currency text not null check (currency in ('SOLC', 'SOL')), burn_bps int not null check (burn_bps between 1 and 10000), verified_at timestamptz not null default now(),
  pending numeric(20, 0) not null default 0 check (pending >= 0), checked_at timestamptz); -- pending: this coin's burn share still waiting at Pump

create table classicpad.engine_txs (
  id uuid primary key default gen_random_uuid(), kind text not null check (kind in ('collect', 'swap', 'burn')), state text not null default 'sent' check (state in ('sent', 'confirmed', 'failed')),
  signature text not null unique, signed_tx text, last_valid_block_height bigint not null, mint text, amount_in numeric(20, 0) not null default 0, amount_out numeric(20, 0) not null default 0,
  burn_id uuid references classicpad.engine_txs (id), fail_reason text, created_at timestamptz not null default now(), at timestamptz,
  check (state <> 'confirmed' or at is not null));
create unique index engine_one_at_a_time on classicpad.engine_txs ((true)) where state = 'sent'; -- the engine never has two transactions in the air
create index engine_history on classicpad.engine_txs (at desc) where state = 'confirmed';

create table classicpad.fee_receipts (
  id bigint generated always as identity primary key, signature text not null, mint text not null references classicpad.participants (mint), currency text not null check (currency in ('SOLC', 'SOL')),
  amount numeric(20, 0) not null check (amount > 0), slot bigint not null, at timestamptz not null,
  swap_id uuid references classicpad.engine_txs (id), burn_id uuid references classicpad.engine_txs (id),
  unique (signature, mint, currency), check (currency = 'SOL' or swap_id is null), check (currency = 'SOLC' or burn_id is null));
create index receipts_open on classicpad.fee_receipts (currency) where swap_id is null and burn_id is null;
create index receipts_mint on classicpad.fee_receipts (mint);

create or replace function classicpad.guard_receipt() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'fee receipts cannot be deleted'; end if;
  if (new.signature, new.mint, new.currency, new.amount, new.slot, new.at) is distinct from (old.signature, old.mint, old.currency, old.amount, old.slot, old.at) then raise exception 'fee receipts are immutable'; end if;
  if exists (select 1 from classicpad.engine_txs t where t.id in (old.burn_id, old.swap_id) and t.state = 'confirmed') and (new.burn_id, new.swap_id) is distinct from (old.burn_id, old.swap_id) then raise exception 'this receipt is already settled'; end if;
  return new;
end $$;
create trigger guard_receipt before update or delete on classicpad.fee_receipts for each row execute function classicpad.guard_receipt();

alter table classicpad.burn_wallet enable row level security; alter table classicpad.participants enable row level security; alter table classicpad.engine_txs enable row level security; alter table classicpad.fee_receipts enable row level security;
revoke all on classicpad.burn_wallet, classicpad.participants, classicpad.engine_txs, classicpad.fee_receipts from public;

-- ------------------------------------------------------------------------------------------------ functions
create or replace function public.cp_burn_wallet(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); return (select to_jsonb(w) - 'one' from classicpad.burn_wallet w); end $$;
-- Creates the wallet once. A second call returns the first wallet unchanged.
create or replace function public.cp_burn_wallet_init(p_secret text, p_address text, p_sealed text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  insert into classicpad.burn_wallet (address, sealed) values (p_address, p_sealed) on conflict do nothing;
  return (select to_jsonb(w) - 'one' from classicpad.burn_wallet w); end $$;
create or replace function public.cp_burn_table(p_secret text, p_table text) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); update classicpad.burn_wallet set launch_table = p_table where launch_table is null; end $$;

create or replace function public.cp_participant_add(p_secret text, p_row jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  insert into classicpad.participants (mint, name, ticker, source, currency, burn_bps) values (p_row->>'mint', p_row->>'name', p_row->>'ticker', p_row->>'source', p_row->>'currency', (p_row->>'burn_bps')::int) on conflict (mint) do nothing; end $$;
-- Coins with known pending fees first, then the ones checked longest ago.
create or replace function public.cp_participants(p_secret text, p_limit int, p_mints text[] default null) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return coalesce((select jsonb_agg(to_jsonb(p) || jsonb_build_object('pending', p.pending::text)) from (select * from classicpad.participants where p_mints is null or mint = any (p_mints) order by checked_at nulls first limit p_limit) p), '[]'); end $$;
create or replace function public.cp_participants_pending(p_secret text, p_rows jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  update classicpad.participants p set pending = (r->>'pending')::numeric, checked_at = now() from jsonb_array_elements(p_rows) r where p.mint = r->>'mint'; end $$;

create or replace function public.cp_receipts_add(p_secret text, p_rows jsonb) returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin perform classicpad.auth(p_secret);
  insert into classicpad.fee_receipts (signature, mint, currency, amount, slot, at)
  select r->>'signature', r->>'mint', r->>'currency', (r->>'amount')::numeric, (r->>'slot')::bigint, (r->>'at')::timestamptz from jsonb_array_elements(p_rows) r
  on conflict (signature, mint, currency) do nothing;
  get diagnostics n = row_count; return n; end $$;

create or replace function public.cp_engine_open(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret); return (select to_jsonb(t) || jsonb_build_object('amount_in', t.amount_in::text, 'amount_out', t.amount_out::text) from classicpad.engine_txs t where state = 'sent'); end $$;

-- What is ready to be swapped or burned: ids and their exact total.
create or replace function public.cp_engine_ready(p_secret text, p_kind text, p_limit int default 500) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  if p_kind = 'swap' then
    return (select jsonb_build_object('receipts', coalesce(jsonb_agg(id order by id), '[]'), 'swaps', '[]'::jsonb, 'amount', coalesce(sum(amount), 0)::text) from (select id, amount from classicpad.fee_receipts where currency = 'SOL' and swap_id is null order by id limit p_limit) x);
  end if;
  return (with r as (select id, amount from classicpad.fee_receipts where currency = 'SOLC' and burn_id is null order by id limit p_limit), s as (select id, amount_out from classicpad.engine_txs where kind = 'swap' and state = 'confirmed' and burn_id is null)
    select jsonb_build_object('receipts', (select coalesce(jsonb_agg(id order by id), '[]') from r), 'swaps', (select coalesce(jsonb_agg(id), '[]') from s), 'amount', ((select coalesce(sum(amount), 0) from r) + (select coalesce(sum(amount_out), 0) from s))::text)); end $$;

-- Records a signed transaction BEFORE it is sent and reserves exactly what it covers. Refuses if anything was already taken or the total differs.
create or replace function public.cp_engine_begin(p_secret text, p_row jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare t classicpad.engine_txs; ids bigint[]; sids uuid[]; total numeric := 0; want numeric := (p_row->>'amount_in')::numeric; n int; k text := p_row->>'kind';
begin perform classicpad.auth(p_secret);
  insert into classicpad.engine_txs (kind, signature, signed_tx, last_valid_block_height, mint, amount_in) values (k, p_row->>'signature', p_row->>'signed_tx', (p_row->>'last_valid_block_height')::bigint, p_row->>'mint', coalesce(want, 0)) returning * into t;
  if k in ('swap', 'burn') then
    select array_agg(x::bigint) into ids from jsonb_array_elements_text(p_row->'receipts') x; select array_agg(x::uuid) into sids from jsonb_array_elements_text(p_row->'swaps') x;
    if k = 'swap' then
      with u as (update classicpad.fee_receipts set swap_id = t.id where id = any (ids) and currency = 'SOL' and swap_id is null returning amount) select count(*), coalesce(sum(amount), 0) into n, total from u;
    else
      with u as (update classicpad.fee_receipts set burn_id = t.id where id = any (ids) and currency = 'SOLC' and burn_id is null returning amount) select count(*), coalesce(sum(amount), 0) into n, total from u;
      with u as (update classicpad.engine_txs set burn_id = t.id where id = any (sids) and kind = 'swap' and state = 'confirmed' and burn_id is null returning amount_out) select n + count(*), total + coalesce(sum(amount_out), 0) into n, total from u;
    end if;
    if n is distinct from coalesce(array_length(ids, 1), 0) + coalesce(array_length(sids, 1), 0) or total is distinct from want or want <= 0 then raise exception 'the amount does not match the fees it covers'; end if;
  end if;
  return to_jsonb(t); end $$;

create or replace function public.cp_engine_finish(p_secret text, p_id uuid, p_ok boolean, p_amount_out text, p_at timestamptz, p_reason text) returns boolean language plpgsql security definer set search_path = '' as $$
declare t classicpad.engine_txs;
begin perform classicpad.auth(p_secret);
  update classicpad.engine_txs set state = case when p_ok then 'confirmed' else 'failed' end, amount_out = coalesce(p_amount_out, '0')::numeric, at = p_at, fail_reason = p_reason, signed_tx = null where id = p_id and state = 'sent' returning * into t;
  if not found then return false; end if;
  if not p_ok then -- nothing happened on-chain: release what it had reserved
    update classicpad.fee_receipts set burn_id = null where burn_id = t.id; update classicpad.fee_receipts set swap_id = null where swap_id = t.id; update classicpad.engine_txs set burn_id = null where burn_id = t.id;
  end if;
  insert into classicpad.audit (actor, action, detail) values ('engine', t.kind || ':' || t.state, jsonb_build_object('id', t.id, 'signature', t.signature, 'in', t.amount_in::text, 'out', t.amount_out::text, 'reason', p_reason));
  return true; end $$;

-- Public totals. Every "burned" figure counts only burns that are finalized on Solana.
create or replace function public.cp_burn_stats(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return (select jsonb_build_object(
    'feesSolc', (select coalesce(sum(amount), 0)::text from classicpad.fee_receipts where currency = 'SOLC'), 'feesSol', (select coalesce(sum(amount), 0)::text from classicpad.fee_receipts where currency = 'SOL'),
    'bought', (select coalesce(sum(amount_out), 0)::text from classicpad.engine_txs where kind = 'swap' and state = 'confirmed'),
    'burned', (select coalesce(sum(amount_in), 0)::text from classicpad.engine_txs where kind = 'burn' and state = 'confirmed'),
    'burnedDirect', (select coalesce(sum(r.amount), 0)::text from classicpad.fee_receipts r join classicpad.engine_txs t on t.id = r.burn_id where t.state = 'confirmed'),
    'burnCount', (select count(*) from classicpad.engine_txs where kind = 'burn' and state = 'confirmed'), 'participants', (select count(*) from classicpad.participants),
    'waitingSolc', ((select coalesce(sum(r.amount), 0) from classicpad.fee_receipts r left join classicpad.engine_txs t on t.id = r.burn_id where r.currency = 'SOLC' and t.state is distinct from 'confirmed')
      + (select coalesce(sum(s.amount_out), 0) from classicpad.engine_txs s left join classicpad.engine_txs t on t.id = s.burn_id where s.kind = 'swap' and s.state = 'confirmed' and t.state is distinct from 'confirmed'))::text,
    'waitingSol', (select coalesce(sum(r.amount), 0)::text from classicpad.fee_receipts r left join classicpad.engine_txs t on t.id = r.swap_id where r.currency = 'SOL' and t.state is distinct from 'confirmed'),
    'atPumpSolc', (select coalesce(sum(pending), 0)::text from classicpad.participants where currency = 'SOLC'), 'atPumpSol', (select coalesce(sum(pending), 0)::text from classicpad.participants where currency = 'SOL'),
    'volume24hUsd', (select sum((market->>'volume24hUsd')::double precision) from classicpad.launches where state = 'verified'),
    'lastBurnAt', (select max(at) from classicpad.engine_txs where kind = 'burn' and state = 'confirmed'))); end $$;

create or replace function public.cp_burn_history(p_secret text, p_limit int, p_offset int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return (with h as (
      select 'fee' as kind, 'confirmed' as state, r.signature, r.amount::text as amount, r.currency, null::text as bought, r.mint, p.ticker, r.at from classicpad.fee_receipts r join classicpad.participants p on p.mint = r.mint
      union all select t.kind, t.state, t.signature, t.amount_in::text, case when t.kind = 'swap' then 'SOL' else 'SOLC' end, case when t.kind = 'swap' and t.state = 'confirmed' then t.amount_out::text end, null, null, coalesce(t.at, t.created_at) from classicpad.engine_txs t where t.kind in ('swap', 'burn') and t.state in ('sent', 'confirmed'))
    select jsonb_build_object('total', (select count(*) from h), 'items', coalesce((select jsonb_agg(to_jsonb(x) order by x.at desc, x.kind) from (select * from h order by at desc, kind limit least(p_limit, 100) offset p_offset) x), '[]'))); end $$;

-- One coin's part in it. SOL fees count at the SOLC their own swap bought.
create or replace function public.cp_burn_coins(p_secret text, p_mints text[]) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform classicpad.auth(p_secret);
  return coalesce((select jsonb_object_agg(p.mint, jsonb_build_object('burnBps', p.burn_bps, 'verifiedAt', p.verified_at, 'burned', coalesce((
      select floor(sum(case when r.currency = 'SOLC' then r.amount else r.amount * s.amount_out / nullif(s.amount_in, 0) end)) from classicpad.fee_receipts r
      left join classicpad.engine_txs s on s.id = r.swap_id join classicpad.engine_txs b on b.id = coalesce(r.burn_id, s.burn_id) and b.state = 'confirmed' where r.mint = p.mint), 0)::text))
    from classicpad.participants p where p.mint = any (p_mints)), '{}'); end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'classicpad' or (n.nspname = 'public' and p.proname like 'cp\_%') loop
    execute format('revoke all on function %s from public', f.sig);
    if f.nspname = 'public' and exists (select 1 from pg_roles where rolname = 'anon') then execute format('grant execute on function %s to anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f.sig); end if;
  end loop;
end $$;
