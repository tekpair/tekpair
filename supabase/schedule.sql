-- Run once after setting the two Vault secrets described in README.md.
-- Re-running replaces the named schedule.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if (select count(*) from vault.decrypted_secrets
        where name in ('residential_project_url', 'residential_cron_secret')) <> 2 then
    raise exception 'Configure the residential Vault secrets first';
  end if;
end $$;

select cron.schedule('residential-reconcile', '* * * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name='residential_project_url')
           || '/functions/v1/residential?mode=tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-booking-secret', (select decrypted_secret from vault.decrypted_secrets where name='residential_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 100000
  );
$job$);
