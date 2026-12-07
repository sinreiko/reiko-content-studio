# Content Studio

Upload photos and videos for **HypebaySG** and **Dopamuse**, add a brief, and approve the Instagram and TikTok posts Claude drafts. You can comment on a draft to get a rewrite, and approve Instagram A/B ad tests before they spend money.

- **Front end:** a static site (`index.html`, `app.js`, `config.js`) served by GitHub Pages.
- **Back end:** [Supabase](https://supabase.com) for the database, email sign-in and media storage.
- **Drafting:** Claude Code on your Mac (see step 4), using your Claude plan. Posting to Instagram/TikTok is the next step.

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

### 4. Drafting on your Mac (Claude Code)
Drafts are written by **Claude Code on your Mac**, so they use your Claude plan. There's no API key and no separate bill.

You need:
- **Claude Code**, installed and signed in. Run `claude` once in Terminal and log in with your Claude account.
- **Node.js 18 or newer** (the LTS version from nodejs.org).

Then paste this into Terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh | bash
```

The installer:
- asks once for your studio email and password. The password isn't stored; only the sign-in session is kept, in `~/.content-studio/session.json`, readable by you only;
- sets the worker up as a background service (a LaunchAgent). It starts when you log in and restarts if it stops.

The header of the site shows **Mac online** or **Mac offline**.

- **Generate now** and **Rewrite now** are picked up within about 10 seconds. A draft usually takes about a minute.
- While the Mac is online, **everything** is drafted straight away: uploads (**Generate now** or **Upload, don't wait**) and comments (**Rewrite now** or **Request changes**). "Now" items go first.
- If a draft fails, the error shows on the site and the Mac tries that item again after 30 minutes. Rewrite now retries straight away.
- While the Mac is off or asleep, nothing is lost: items wait and are drafted when it's back.
- Claude Code looks at the photos. For videos, the site saves a still frame and Claude looks at that.

It runs `claude -p` with only the file-reading tool turned on, in a temporary folder that holds just that batch's pictures.

| To… | Do this |
| --- | --- |
| See the log | `open -a Console ~/Library/Logs/content-studio-worker.log` |
| Sign in again | `curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh \| RELOGIN=1 bash` |
| Remove it | `curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh \| bash -s uninstall` |

## How it flows
`uploads` (queued) → your Mac (Claude Code) writes `drafts` (review) → you approve, or comment to get `changes` → Claude posts and marks it `posted`.
`adtests`: you request one → Claude writes versions A and B (review) → you approve → Claude creates the campaign paused, checks it, then launches it.

## Privacy note
Media files are in a **public** bucket, because Instagram can only publish from a public URL. File names are random, so they can't be guessed, but anyone who has a file's link can open it. Don't upload anything you wouldn't post.
