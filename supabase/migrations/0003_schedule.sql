-- Lets the database start the server's jobs on a schedule without any stored password. Each call carries a random ticket
-- that works once and for two minutes; the server hands it back to the database, which decides whether it was genuine.
create table classicpad.tickets (ticket text primary key, job text not null, expires_at timestamptz not null);
alter table classicpad.tickets enable row level security; revoke all on classicpad.tickets from public;
create or replace function public.cp_ticket_use(p_secret text, p_ticket text, p_job text) returns boolean language plpgsql security definer set search_path = '' as $$
declare n int; begin perform classicpad.auth(p_secret); delete from classicpad.tickets where expires_at < now(); delete from classicpad.tickets where ticket = p_ticket and job = p_job; get diagnostics n = row_count; return n = 1; end $$;
-- Called by pg_cron only. Not reachable from the API.
create or replace function classicpad.start_job(p_job text) returns void language plpgsql security definer set search_path = '' as $$
declare t text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''); base text := (select value #>> '{}' from classicpad.kv where key = 'server_url');
begin
  if p_job not in ('burn', 'run') or base is null then return; end if;
  insert into classicpad.tickets values (t, p_job, now() + interval '2 minutes');
  perform net.http_get(url := base || '/api/cron/' || p_job, headers := jsonb_build_object('x-cron-ticket', t), timeout_milliseconds := 60000);
end $$;
revoke all on function public.cp_ticket_use(text, text, text), classicpad.start_job(text) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then grant execute on function public.cp_ticket_use(text, text, text) to anon; revoke all on function classicpad.start_job(text) from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on function public.cp_ticket_use(text, text, text), classicpad.start_job(text) from authenticated; end if;
end $$;
