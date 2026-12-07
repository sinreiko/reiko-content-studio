-- Content Studio, step 2: "Generate now", "Rewrite now" and the queue timer.
-- Already applied to the live project. Kept here so the setup can be rebuilt.
-- Also deploy supabase/functions/generate and set the ANTHROPIC_API_KEY secret.

alter table public.uploads drop constraint if exists uploads_status_check;
alter table public.uploads add constraint uploads_status_check check (status in ('queued','generating','drafted'));
alter table public.uploads add column if not exists claimed_at timestamptz;
alter table public.uploads add column if not exists last_error text;

alter table public.drafts drop constraint if exists drafts_status_check;
alter table public.drafts add constraint drafts_status_check check (status in ('review','changes','rewriting','approved','posted','rejected'));
alter table public.drafts add column if not exists claimed_at timestamptz;
alter table public.drafts add column if not exists last_error text;

-- Secret that lets the timer call the function (stored in Vault, checkable only by the service role)
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'studio_cron_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'studio_cron_secret', 'Lets pg_cron trigger queue processing in the generate edge function');
  end if;
end $$;
create or replace function public.studio_check_cron_secret(candidate text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from vault.decrypted_secrets where name = 'studio_cron_secret' and decrypted_secret = candidate)
$$;
revoke all on function public.studio_check_cron_secret(text) from public, anon, authenticated;
grant execute on function public.studio_check_cron_secret(text) to service_role;

-- Every 30 minutes, work through the queue. Replace <PROJECT_REF> and <ANON_JWT> (the legacy
-- anon key: public, it only gets past the functions gateway; the secret header is the real check).
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.unschedule('studio-queue') where exists (select 1 from cron.job where jobname = 'studio-queue');
select cron.schedule('studio-queue', '*/30 * * * *', $$
  select net.http_post(
    url := 'https://<PROJECT_REF>.supabase.co/functions/v1/generate',
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer <ANON_JWT>',
      'x-studio-cron', (select decrypted_secret from vault.decrypted_secrets where name = 'studio_cron_secret')),
    body := '{"mode":"queue"}'::jsonb, timeout_milliseconds := 150000);
$$);
