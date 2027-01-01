# Content Studio

Upload photos and videos for **HypebaySG** and **Dopamuse**, add a brief, and approve the Instagram and TikTok posts Claude drafts. You can comment on a draft to get a rewrite, and approve Instagram A/B ad tests before they spend money.

- **Front end:** a static site (`index.html`, `app.js`, `config.js`) served by GitHub Pages.
- **Back end:** [Supabase](https://supabase.com) for the database, email sign-in and media storage.
- **Drafting:** Claude Code on your Mac (see step 4), using your Claude plan. Posting to Instagram and TikTok also runs on your Mac (step 5).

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

Every draft follows a **standard prompt for its format** (reel, carousel, single post or story), edited per brand under **Brand setup** (a blank box uses the built-in prompt in `worker/formats.mjs`): hook, caption length, slide or frame order, hashtags and what to flag about shapes. Your brand's standard prompt and your brief win where they differ.

It runs `claude -p` with only the file-reading tool turned on, in a temporary folder that holds just that batch's pictures.

| To… | Do this |
| --- | --- |
| See the log | `open -a Console ~/Library/Logs/content-studio-worker.log` |
| Sign in again | `curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh \| RELOGIN=1 bash` |
| Remove it | `curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh \| bash -s uninstall` |

### 5. Posting to Instagram and TikTok (from your Mac)
After you approve a draft, your Mac posts it at the **Post at** time, or straight away if that's blank. This only happens for brands set to **Post automatically** under Brand setup.

- **Where keys are kept:** Instagram and TikTok keys stay on your Mac in `~/.content-studio/secrets.json`, readable by you only. The database only gets the account names, so Brand setup can show what's connected.
- **If something fails:** the draft stays in **Approved** with the reason. Fix it, then press **Try posting again**.
  - A platform that already worked isn't posted twice.
  - Failed posts are never retried on their own, so nothing double-posts.

#### Instagram (once per Meta business)
1. Each brand's Instagram must be a **professional** account (Business or Creator) linked to that brand's **Facebook Page**.
2. At developers.facebook.com, **Create app**:
   - choose type **Business**;
   - connect it to the business portfolio that owns the Pages.
3. At business.facebook.com, go to **Settings → Users → System users** and **Add** an admin system user. Then **Assign assets**, with full control, for:
   - the Facebook Page(s);
   - the Instagram account(s);
   - the app.
4. Click **Generate token**:
   - pick the app;
   - set expiry to **Never**;
   - tick `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement` and `business_management`.
5. On your Mac, run the command below and paste the token. It's hidden as you paste. It finds each brand's account by the Instagram handle saved in Brand setup.
   ```bash
   cd ~/content-studio-worker && node studio-worker.mjs connect-instagram
   ```
   If the two brands are in different business portfolios, do steps 2 to 5 once for each.

Posting to your own accounts doesn't normally need Meta's App Review.

The Mac turns photos into JPEGs, which is all Instagram accepts. Photos outside Instagram's allowed shapes (4:5 tall to 1.91:1 wide) get white borders added, so nothing is ever cropped. Videos are posted as Reels.

#### TikTok (one app, then once per brand)
1. At developers.tiktok.com, go to **Manage apps** and **Connect an app**, then add two products:
   - **Login Kit**;
   - **Content Posting API**. Turn on **Direct Post** too if you want it later.
2. Under Login Kit, set the **Redirect URI** to `https://sinreiko.github.io/reiko-content-studio/tiktok-callback.html`.
3. Scopes: `user.info.basic`, `video.upload`, `video.publish`.
4. Until TikTok reviews the app, use **Sandbox**: add both brands' TikTok accounts as **target users**.
5. On your Mac, connect each brand. It asks for the app's client key and secret the first time.
   ```bash
   cd ~/content-studio-worker && node studio-worker.mjs connect-tiktok hypebaysg
   ```
   - A browser opens. Log in to that brand's TikTok account and allow access.
   - Copy the address shown on the page you land on, and paste it into Terminal.
   - Repeat with `dopamuse`, logged in to Dopamuse's TikTok. Log out of the first account before you start.

**TikTok posting** (in Brand setup) has two options:
- **Send to my TikTok inbox** (default): works right away. You get a notification in TikTok, add the caption (it's on the draft card, ready to copy) and post.
- **Post directly:** publishes with the caption. Until TikTok audits the app, those posts are private (Only me).

**Photo posts on TikTok** are fetched by TikTok from the media bucket, so TikTok needs proof you own that address:
1. In the TikTok app settings, go to **URL properties** and verify `https://msivnrvyowuewmcihvkr.supabase.co/storage/v1/object/public/media/`.
2. Upload the file TikTok gives you to the root of the `media` bucket (Supabase → Storage).

Videos don't need this.

### 6. Posting from Supabase instead (Mac can be off)
Instagram posting can run in Supabase on the free plan, so an 8pm post goes out even when the Mac is off or asleep. Drafting and photo edits stay on the Mac (they use Claude Code, your Claude plan, and photo tools Supabase can't run).

- **How it works:** a timer (`pg_cron`) calls the `post-due` function every minute. It follows the same rules as the Mac: 8pm slots, brands set to **Post automatically**, 3 tries 10 minutes apart, and the no-double-post check (if Instagram's answer to "publish" is lost, the retry asks Instagram whether it went up before posting again). Long video processing is spread over several minutes instead of one long wait.
- **Where tokens are kept:** in a private table only the function can read. The site and the Mac can save a token but never read one back. Instagram-login tokens are refreshed there weekly.
- **Only one poster:** `studio_settings.poster` says who posts, `mac` or `cloud`. The Mac stops posting the moment it says `cloud`, and the function does nothing while it says `mac`.
- **What still needs the Mac:** a draft's photos have to be edited for their format (the Mac does this when it drafts, and again as soon as you approve if something changed), and videos over 50 MB live only on the Mac. Until then the draft shows "Waiting for the Mac…" and posts within a minute of the Mac finishing. More than 3 hours late, it moves to the next free 8pm.

Setting it up:
1. Deploy `supabase/functions/post-due` with **Verify JWT** off (it checks its own secret): `supabase functions deploy post-due --no-verify-jwt`.
2. Run `supabase/006_cloud_posting.sql` in the SQL Editor.
3. On the Mac: `node ~/content-studio-worker/studio-worker.mjs ig-to-cloud` copies the Instagram tokens across (it prints no tokens).
4. Switch over, at a time when nothing is mid-post: `update studio_settings set value = '"cloud"' where key = 'poster';`. To go back: the same with `'"mac"'`.

## How it flows
`uploads` (queued) → your Mac (Claude Code) writes `drafts` (review) → you approve, or comment to get `changes` → your Mac posts it (`posting`) and marks it `posted`.
`adtests`: you request one → Claude writes versions A and B (review) → you approve → Claude creates the campaign paused, checks it, then launches it.

## Privacy note
Media files are in a **public** bucket, because Instagram can only publish from a public URL. File names are random, so they can't be guessed, but anyone who has a file's link can open it. Don't upload anything you wouldn't post.
