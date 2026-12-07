-- Content Studio, step 2: drafting states, so two runs never draft the same thing.
-- Already applied to the live project. Kept here so the setup can be rebuilt.

alter table public.uploads drop constraint if exists uploads_status_check;
alter table public.uploads add constraint uploads_status_check check (status in ('queued','generating','drafted'));
alter table public.uploads add column if not exists claimed_at timestamptz;
alter table public.uploads add column if not exists last_error text;

alter table public.drafts drop constraint if exists drafts_status_check;
alter table public.drafts add constraint drafts_status_check check (status in ('review','changes','rewriting','approved','posted','rejected'));
alter table public.drafts add column if not exists claimed_at timestamptz;
alter table public.drafts add column if not exists last_error text;
