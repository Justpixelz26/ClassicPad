-- Turns the schedule on. Run once, at go-live. The burn job runs every 2 minutes; the engine itself waits
-- BURN_INTERVAL_MINUTES between rounds, and uses the runs in between only to finish what is already in the air.
insert into classicpad.kv (key, value) values ('server_url', '"https://classicpad.io"') on conflict (key) do update set value = excluded.value, updated_at = now();
select cron.schedule('classicpad-burn', '*/2 * * * *', $$select classicpad.start_job('burn')$$);
select cron.schedule('classicpad-launches', '*/5 * * * *', $$select classicpad.start_job('run')$$);
-- To stop:  select cron.unschedule('classicpad-burn'); select cron.unschedule('classicpad-launches');
