-- Content Studio, step 4: posting to Instagram and TikTok from your Mac.
-- Already applied to the live project. Kept here so the setup can be rebuilt.
-- Access tokens are NOT stored here: they stay on your Mac in ~/.content-studio/secrets.json.

-- 'posting' while the Mac is publishing; per-platform results so a retry never posts twice.
alter table public.drafts drop constraint if exists drafts_status_check;
alter table public.drafts add constraint drafts_status_check
  check (status in ('review','changes','rewriting','approved','posting','posted','rejected'));
alter table public.drafts add column if not exists post_state jsonb not null default '{}'; -- {instagram:{id,url,at}, tiktok:{publish_id,status,at}}
alter table public.drafts add column if not exists posted_at timestamptz;

-- TikTok: 'inbox' sends the video to your TikTok inbox to finish in the app (works before TikTok's app audit);
-- 'direct' publishes straight away (public only once TikTok has audited your app).
alter table public.brands add column if not exists tiktok_mode text not null default 'inbox' check (tiktok_mode in ('inbox','direct'));

-- Which accounts the Mac has connected (names only, never tokens), so the site can show it.
alter table public.worker_status add column if not exists connections jsonb not null default '{}';
