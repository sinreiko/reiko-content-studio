-- Content Studio: full setup for the shared Supabase project (sbfpqkilhfmsqsbxsjeo), which also
-- runs the HypebaySG website. Replaces schema.sql + 002..005 there. It only creates studio things and
-- touches none of the website's tables (shop_products, blog_posts, blog_categories, site_settings).

-- Who may use the studio --------------------------------------------------
-- Logins are shared with the whole project, so signing in is not enough: the account's email must
-- have a studio role here, and must be confirmed. No policies or grants: only the SQL editor can edit it.
create table public.studio_roles (
  email      text primary key check (email = lower(email)),
  role       text not null default 'editor' check (role in ('editor')),
  created_at timestamptz not null default now()
);
alter table public.studio_roles enable row level security;
revoke all on public.studio_roles from public, anon, authenticated;
insert into public.studio_roles (email) values ('hypebaysg@gmail.com');

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- Reads auth.users (not the token), so removing a role locks the account out at once.
create function private.is_allowed() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from auth.users u join public.studio_roles r on r.email = lower(u.email)
    where u.id = (select auth.uid()) and u.email_confirmed_at is not null)
$$;
revoke all on function private.is_allowed() from public, anon;
grant execute on function private.is_allowed() to authenticated;

-- The page calls this right after sign-in, to turn away accounts without the role.
create function public.studio_has_access() returns boolean
language sql stable security invoker set search_path = '' as $$ select private.is_allowed() $$;
revoke all on function public.studio_has_access() from public, anon;
grant execute on function public.studio_has_access() to authenticated;

-- Tables --------------------------------------------------------------------
create table public.brands (
  id              text primary key,
  name            text not null,
  standard_prompt text not null default '',
  voice           text not null default '',
  hashtags        text not null default '',
  ig_handle       text not null default '',
  tiktok_handle   text not null default '',
  mode            text not null default 'post' check (mode in ('post','manual')),
  updated_at      timestamptz,
  tiktok_mode     text not null default 'inbox' check (tiktok_mode in ('inbox','direct')),
  prompt_reel     text not null default '',
  prompt_carousel text not null default '',
  prompt_single   text not null default '',
  prompt_story    text not null default ''
);
create table public.uploads (
  id         uuid primary key default gen_random_uuid(),
  brand      text not null references public.brands(id),
  prompt     text not null default '',
  format     text not null default 'auto' check (format in ('auto','carousel','reel','single','story')),
  assets     jsonb not null default '[]',
  status     text not null default 'queued' check (status in ('queued','generating','drafted')),
  draft_id   uuid,
  created_by text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  last_error text,
  priority   text not null default 'queue' check (priority in ('now','queue'))
);
create table public.drafts (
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
  status         text not null default 'review' check (status in ('review','changes','rewriting','approved','posting','posted','rejected')),
  comments       jsonb not null default '[]',
  revision       int  not null default 1,
  post_result    text,
  approved_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  claimed_at     timestamptz,
  last_error     text,
  priority       text not null default 'queue' check (priority in ('now','queue')),
  post_state     jsonb not null default '{}',
  posted_at      timestamptz
);
create table public.adtests (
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
  variants       jsonb not null default '[]',
  status         text not null default 'requested' check (status in ('requested','review','changes','approved','launched')),
  comments       jsonb not null default '[]',
  result         text,
  approved_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create table public.worker_status (
  id          text primary key,
  host        text not null default '',
  last_seen   timestamptz not null default now(),
  detail      text not null default '',
  connections jsonb not null default '{}'
);

-- An approved draft that is edited goes back to review.
create function private.drafts_reapprove_on_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.status = 'approved' and new.status = 'approved' and (
       new.ig_caption is distinct from old.ig_caption
    or new.tiktok_caption is distinct from old.tiktok_caption
    or new.assets is distinct from old.assets
    or new.format is distinct from old.format
    or new.platforms is distinct from old.platforms
    or new.scheduled_for is distinct from old.scheduled_for
  ) then
    new.status := 'review';
    new.approved_at := null;
  end if;
  return new;
end $$;
create trigger drafts_reapprove_on_change before update on public.drafts
  for each row execute function private.drafts_reapprove_on_change();

-- Access: only accounts with a studio role -----------------------------------
do $$
declare t text;
begin
  foreach t in array array['brands','uploads','drafts','adtests','worker_status'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('create policy studio_access on public.%I for all to authenticated using ((select private.is_allowed())) with check ((select private.is_allowed()))', t);
    execute format('alter publication supabase_realtime add table public.%I', t);
  end loop;
end $$;

-- Media storage: public, because Instagram downloads media by URL ------------
insert into storage.buckets (id, name, public) values ('media', 'media', true);
create policy studio_media_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and private.is_allowed());
create policy studio_media_delete on storage.objects for delete to authenticated
  using (bucket_id = 'media' and private.is_allowed());
