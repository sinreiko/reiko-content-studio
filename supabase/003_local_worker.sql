-- Content Studio, step 3: drafting runs on your Mac (Claude Code), not in Supabase.
-- Already applied to the live project. Kept here so the setup can be rebuilt.

-- "Generate now" / "Rewrite now" mark a row priority 'now'; the Mac picks those up within ~10 s.
-- Everything else ('queue') is drafted on the Mac's 30-minute run.
alter table public.uploads add column if not exists priority text not null default 'queue' check (priority in ('now','queue'));
alter table public.drafts  add column if not exists priority text not null default 'queue' check (priority in ('now','queue'));

-- The Mac checks in here about once a minute, so the site can show "Mac online / offline".
create table if not exists public.worker_status (
  id        text primary key,
  host      text,
  last_seen timestamptz,
  detail    text
);
alter table public.worker_status enable row level security;
drop policy if exists studio_access on public.worker_status;
create policy studio_access on public.worker_status for all to authenticated
  using (private.is_allowed()) with check (private.is_allowed());
grant select, insert, update, delete on public.worker_status to authenticated;
revoke all on public.worker_status from anon;
do $$ begin
  alter publication supabase_realtime add table public.worker_status;
exception when duplicate_object then null; end $$;

-- The old Supabase timer (pg_cron) that called the Claude API is no longer used.
select cron.unschedule('studio-queue') where exists (select 1 from cron.job where jobname = 'studio-queue');
