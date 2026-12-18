-- Content Studio, step 6: post to Instagram from Supabase, so the Mac can be off at posting time.
-- Drafting and photo edits stay on the Mac. Run once in SQL Editor (safe to run again).
--
-- Nothing changes until you flip the switch at the bottom: while studio_settings.poster is 'mac',
-- the cloud function only says it's off, and the Mac keeps posting exactly as before.

-- The switch: who posts approved drafts, 'mac' or 'cloud'. Both workers read it, so only one ever posts.
create table if not exists public.studio_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.studio_settings enable row level security;
drop policy if exists studio_access on public.studio_settings;
create policy studio_access on public.studio_settings for all to authenticated
  using (private.is_allowed()) with check (private.is_allowed());
grant select, insert, update on public.studio_settings to authenticated;
revoke all on public.studio_settings from anon;
insert into public.studio_settings (key, value) values ('poster', '"mac"') on conflict (key) do nothing;
do $$ begin
  alter publication supabase_realtime add table public.studio_settings;
exception when duplicate_object then null; end $$;

-- Instagram tokens, readable only by the cloud function (service role). The site and the Mac can
-- save a token but never read one back.
create table if not exists private.ig_accounts (
  brand        text primary key references public.brands(id) on delete cascade,
  account_id   text not null,
  token        text not null,
  refreshed_at timestamptz,
  expires_at   timestamptz,
  updated_at   timestamptz not null default now()
);
alter table private.ig_accounts enable row level security;   -- no policies: only security-definer functions below
revoke all on private.ig_accounts from public, anon, authenticated;

-- Mac: `node studio-worker.mjs ig-to-cloud` copies ~/.content-studio/instagram.json here.
create or replace function public.save_instagram_account(p_brand text, p_account_id text, p_token text, p_refreshed_at timestamptz default null, p_expires_at timestamptz default null)
returns void language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_allowed() then raise exception 'not allowed'; end if;
  if coalesce(p_account_id, '') = '' or coalesce(p_token, '') = '' then raise exception 'account_id and token are both needed'; end if;
  insert into private.ig_accounts (brand, account_id, token, refreshed_at, expires_at, updated_at)
  values (p_brand, p_account_id, p_token, p_refreshed_at, p_expires_at, now())
  on conflict (brand) do update set account_id = excluded.account_id, token = excluded.token,
    refreshed_at = excluded.refreshed_at, expires_at = excluded.expires_at, updated_at = now();
end $$;
revoke all on function public.save_instagram_account(text, text, text, timestamptz, timestamptz) from public, anon;
grant execute on function public.save_instagram_account(text, text, text, timestamptz, timestamptz) to authenticated;

-- Which brands have a cloud token, and until when (no tokens), for the site and the Mac.
create or replace function public.instagram_cloud_status()
returns table (brand text, account_id text, refreshed_at timestamptz, expires_at timestamptz, updated_at timestamptz)
language sql stable security definer set search_path = public, private as $$
  select brand, account_id, refreshed_at, expires_at, updated_at from private.ig_accounts where private.is_allowed()
$$;
revoke all on function public.instagram_cloud_status() from public, anon;
grant execute on function public.instagram_cloud_status() to authenticated;

-- Used only by the cloud function (service role).
create or replace function public.cloud_instagram_accounts()
returns table (brand text, account_id text, token text, refreshed_at timestamptz, expires_at timestamptz)
language sql stable security definer set search_path = public, private as $$
  select brand, account_id, token, refreshed_at, expires_at from private.ig_accounts
$$;
create or replace function public.cloud_save_instagram_token(p_brand text, p_token text, p_expires_at timestamptz)
returns void language sql security definer set search_path = public, private as $$
  update private.ig_accounts set token = p_token, refreshed_at = now(), expires_at = p_expires_at, updated_at = now() where brand = p_brand
$$;
-- The every-minute timer sends this secret, so nobody else can make the function run.
create or replace function public.cloud_poster_secret_ok(p_secret text)
returns boolean language sql stable security definer set search_path = public, vault as $$
  select exists (select 1 from vault.decrypted_secrets where name = 'cloud_poster_secret' and decrypted_secret = p_secret and p_secret <> '')
$$;
do $$
declare f text;
begin
  foreach f in array array['public.cloud_instagram_accounts()', 'public.cloud_save_instagram_token(text, text, timestamptz)', 'public.cloud_poster_secret_ok(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- The timer: every minute, pg_cron asks the post-due function to post anything that's due.
-- Deploy supabase/functions/post-due first (verify JWT off: it checks the secret itself).
do $$ begin
  if not exists (select 1 from vault.secrets where name = 'cloud_poster_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'cloud_poster_secret', 'Sent by pg_cron to the post-due function');
  end if;
end $$;
select cron.unschedule('studio-post') where exists (select 1 from cron.job where jobname = 'studio-post');
select cron.schedule('studio-post', '* * * * *', $cron$
  select net.http_post(
    url := 'https://msivnrvyowuewmcihvkr.supabase.co/functions/v1/post-due',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cloud_poster_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000)
$cron$);

-- Hand posting to the cloud (after `ig-to-cloud` on the Mac), and back again:
--   update public.studio_settings set value = '"cloud"', updated_at = now() where key = 'poster';
--   update public.studio_settings set value = '"mac"',   updated_at = now() where key = 'poster';
