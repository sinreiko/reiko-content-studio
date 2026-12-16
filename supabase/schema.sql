-- Content Studio: run this once in Supabase → SQL Editor → New query → Run.
-- Then add your own email to allowed_users (last line).

-- Who may use the studio -------------------------------------------------
create table if not exists public.allowed_users (email text primary key);
alter table public.allowed_users enable row level security; -- no policies: only editable from the SQL editor

-- The check lives in a private schema so it isn't callable through the public API.
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;
create or replace function private.is_allowed() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(auth.jwt() ->> 'email'))
$$;
revoke all on function private.is_allowed() from public, anon;
grant execute on function private.is_allowed() to authenticated;

-- Brands -----------------------------------------------------------------
create table if not exists public.brands (
  id              text primary key,
  name            text not null,
  standard_prompt text not null default '',
  voice           text not null default '',
  hashtags        text not null default '',
  ig_handle       text not null default '',
  tiktok_handle   text not null default '',
  mode            text not null default 'post' check (mode in ('post','manual')),
  updated_at      timestamptz
);
insert into public.brands (id, name) values ('hypebaysg','HypebaySG'), ('dopamuse','Dopamuse')
on conflict (id) do nothing;

-- Uploaded batches -------------------------------------------------------
create table if not exists public.uploads (
  id         uuid primary key default gen_random_uuid(),
  brand      text not null references public.brands(id),
  prompt     text not null default '',
  format     text not null default 'auto' check (format in ('auto','carousel','reel','single','story')),
  assets     jsonb not null default '[]',  -- [{path, url, contentType, name, size}]
  status     text not null default 'queued' check (status in ('queued','drafted')),
  draft_id   uuid,
  created_by text,
  created_at timestamptz not null default now()
);

-- Drafts Claude writes, you review ---------------------------------------
create table if not exists public.drafts (
  id             uuid primary key default gen_random_uuid(),
  brand          text not null references public.brands(id),
  upload_id      uuid references public.uploads(id) on delete set null,
  title          text not null default '',
  format         text not null default 'single',
  ig_caption     text not null default '',
  tiktok_caption text not null default '',
  assets         jsonb not null default '[]',
  platforms      jsonb not null default '{"instagram":true,"tiktok":true}',
  scheduled_for  timestamptz,
  status         text not null default 'review' check (status in ('review','changes','approved','posted','rejected')),
  comments       jsonb not null default '[]',  -- [{by, text, at}]
  revision       int  not null default 1,
  post_result    text,
  approved_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- Instagram A/B ad tests -------------------------------------------------
create table if not exists public.adtests (
  id             uuid primary key default gen_random_uuid(),
  brand          text not null references public.brands(id),
  draft_id       uuid references public.drafts(id) on delete set null,
  title          text not null default '',
  variable       text not null,
  budget_per_day numeric not null check (budget_per_day > 0),
  days           int  not null check (days between 1 and 60),
  note           text not null default '',
  objective      text,
  audience       text,
  variants       jsonb not null default '[]',  -- [{label, primaryText, headline, cta, audience, asset}]
  status         text not null default 'requested' check (status in ('requested','review','changes','approved','launched')),
  comments       jsonb not null default '[]',
  result         text,
  approved_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- Only allowed users can read or write anything ----------------------------
do $$
declare t text;
begin
  foreach t in array array['brands','uploads','drafts','adtests'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists studio_access on public.%I', t);
    execute format('create policy studio_access on public.%I for all to authenticated using (private.is_allowed()) with check (private.is_allowed())', t);
  end loop;
end $$;

-- Table privileges: signed-in users only (row rules above still apply)
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.brands, public.uploads, public.drafts, public.adtests to authenticated;
revoke all on public.brands, public.uploads, public.drafts, public.adtests, public.allowed_users from anon;
revoke all on public.allowed_users from authenticated;

-- Live updates in the browser ---------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['brands','uploads','drafts','adtests'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
    exception when duplicate_object then null;
    end;
  end loop;
end $$;

-- Media storage ------------------------------------------------------------
-- Public bucket: Instagram must be able to download media by URL to publish it.
-- File names are random, but anyone with a link can view that file.
insert into storage.buckets (id, name, public, file_size_limit)
values ('media', 'media', true, null)  -- no bucket cap: only the project's global limit applies
on conflict (id) do update set public = true, file_size_limit = null;

drop policy if exists studio_media_insert on storage.objects;
create policy studio_media_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and private.is_allowed());
drop policy if exists studio_media_delete on storage.objects;
create policy studio_media_delete on storage.objects for delete to authenticated
  using (bucket_id = 'media' and private.is_allowed());

-- ↓↓ Create the login under Authentication → Users → Add user (tick Auto Confirm),
--    then put the same email here and run this line ↓↓
-- insert into public.allowed_users (email) values (lower('you@example.com')) on conflict do nothing;
