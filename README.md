# Content Studio

Upload photos and videos for **HypebaySG** and **Dopamuse**, add a brief, and approve the Instagram and TikTok posts Claude drafts. You can comment on a draft to get a rewrite, and approve Instagram A/B ad tests before they spend money.

- **Front end:** a static site (`index.html`, `app.js`, `config.js`) served by GitHub Pages.
- **Back end:** [Supabase](https://supabase.com) for the database, email sign-in and media storage.
- **Drafting and posting:** a scheduled Claude task reads and writes the same Supabase tables.

## Setup (about 15 minutes)

### 1. Supabase
1. Create a free project at supabase.com. Singapore is the closest region.
2. Open **SQL Editor → New query** and paste in `supabase/schema.sql`. Change `you@example.com` on the last line to your own email, then click **Run**.
3. Under **Authentication → Users → Add user**, create a login with an email and password, and tick **Auto Confirm User**. Then add the same email to `allowed_users` (see below). Under **Authentication → Sign In / Providers**, turn off **Allow new users to sign up**, so only users you create can log in.
4. Under **Project Settings → API**, copy the **Project URL** and the **publishable (anon) key** into `config.js`, then commit.
   Never put the **secret / service_role** key in this repo. Only the scheduled task gets that key, through its secure credential store.

To let someone else in, run `insert into allowed_users (email) values ('them@example.com');` in the SQL editor.

### 2. GitHub Pages
1. In the repo, open **Settings → Pages** and set **Source** to **GitHub Actions**.
2. Push to `main`. The workflow in `.github/workflows/pages.yml` deploys the site, and the address appears under **Actions** and **Settings → Pages**.
   Pages on a private repo needs a paid GitHub plan. On the free plan, make the repo public. The code holds no secrets, and the data stays behind sign-in.

### 3. Scheduled task (Claude)
The task needs:
- network access to `<project-ref>.supabase.co`, plus `graph.facebook.com` and `open.tiktokapis.com` for posting;
- the Supabase **secret key**, saved as a credential for the Supabase host, sent in the `apikey` header;
- non-secret settings: `SUPABASE_URL`, and the Instagram account IDs per brand (`IG_USER_ID_HYPEBAYSG`, `IG_USER_ID_DOPAMUSE`).

Instagram downloads media straight from the public `media` bucket, so you don't need a separate media host.

### 4. Claude drafting (Generate now + the queue)
- The `generate` Edge Function (`supabase/functions/generate`) calls the Claude API. Set its secret in Supabase: **Edge Functions → Secrets → `ANTHROPIC_API_KEY`**. You get the key from console.anthropic.com. This is billed per use, separately from a Claude.ai subscription; expect roughly US$0.05–0.15 per draft.
- **Generate now** drafts straight away. **Send to the queue** is picked up by a timer inside Supabase every 30 minutes (`supabase/002_generate.sql`).
- **Rewrite now** on a draft rewrites it from your comment straight away. **Request changes** waits for the timer.
- Claude reads images directly. For videos the site saves a still frame and Claude reads that.

## How it flows
`uploads` (queued) → Claude writes `drafts` (review) → you approve, or comment to get `changes` → Claude posts and marks it `posted`.
`adtests`: you request one → Claude writes versions A and B (review) → you approve → Claude creates the campaign paused, checks it, then launches it.

## Privacy note
Media files are in a **public** bucket, because Instagram can only publish from a public URL. File names are random, so they can't be guessed, but anyone who has a file's link can open it. Don't upload anything you wouldn't post.
