// Posting to Instagram and TikTok, run by the worker on your Mac or Windows PC.
//
// Access tokens live only on the computer that posts, in ~/.content-studio/secrets.json (mode 600).
// The database only ever sees account names (to show "connected" on the site), never tokens.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawn } from "node:child_process";
import sharp from "sharp";

const GRAPH = process.env.STUDIO_GRAPH_URL || "https://graph.facebook.com/v23.0";
const TIKTOK = process.env.STUDIO_TIKTOK_URL || "https://open.tiktokapis.com";
const TIKTOK_AUTH = process.env.STUDIO_TIKTOK_AUTH_URL || "https://www.tiktok.com/v2/auth/authorize/";
const TIKTOK_REDIRECT = process.env.STUDIO_TIKTOK_REDIRECT || "https://sinreiko.github.io/reiko-content-studio/tiktok-callback.html";
const TIKTOK_SCOPES = process.env.STUDIO_TIKTOK_SCOPES || "user.info.basic,video.upload,video.publish";

const HOME_DIR = path.join(os.homedir(), ".content-studio");
const SECRETS_FILE = path.join(HOME_DIR, "secrets.json");
const POLL_MS = Number(process.env.STUDIO_POST_POLL_MS || 5000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- secrets on this computer ----------
export function loadSecrets() {
  try { return JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8")); } catch { return {}; }
}
function saveSecrets(s) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.chmodSync(SECRETS_FILE, 0o600);
}
// What the site may see: account names only.
export function connectionsSummary(s = loadSecrets()) {
  const out = { instagram: {}, tiktok: {} };
  for (const [b, a] of Object.entries(s.instagram || {})) out.instagram[b] = "@" + a.username;
  for (const [b, a] of Object.entries(s.tiktok?.accounts || {})) out.tiktok[b] = a.display_name || "connected";
  return out;
}

// ---------- terminal prompts ----------
function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(question); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(a.trim()); });
  });
}
const handleOf = (h) => String(h || "").trim().replace(/^@/, "").toLowerCase();

// ---------- Instagram (Graph API) ----------
async function graph(p, params, token, method = "GET") {
  const url = new URL(`${GRAPH}/${p}`);
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...params, access_token: token })) {
    if (v === undefined) continue;
    (method === "GET" ? url.searchParams : form).set(k, String(v));
  }
  const res = await fetch(url, method === "GET" ? {} : { method, body: form });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    const e = j.error || {};
    throw new Error(`Instagram: ${e.error_user_msg || e.message || `HTTP ${res.status}`}${e.code === 190 ? " (the access token expired or was revoked: connect Instagram again)" : ""}`);
  }
  return j;
}

export async function connectInstagram(sb) {
  console.log("Connect Instagram\n\nPaste the access token from Meta (Business settings → System users → Generate token).");
  console.log("It's saved only on this computer. Nothing is shown while you paste.\n");
  const token = await ask("Access token: ", true);
  if (!token) throw new Error("No token entered.");
  const pages = await graph("me/accounts", { fields: "name,instagram_business_account{id,username}", limit: 100 }, token);
  const found = (pages.data || []).filter((p) => p.instagram_business_account).map((p) => ({ id: p.instagram_business_account.id, username: p.instagram_business_account.username, page: p.name }));
  if (!found.length) throw new Error("That token can't see any Instagram business accounts. Check the system user has the Facebook Page and Instagram account assigned, with Full control.");
  console.log("\nInstagram accounts this token can post to:");
  found.forEach((f, i) => console.log(`  ${i + 1}. @${f.username}  (Page: ${f.page})`));

  const { data: brands, error } = await sb.from("brands").select("id,name,ig_handle").order("id");
  if (error) throw error;
  const s = loadSecrets();
  s.instagram ||= {};
  for (const b of brands) {
    let pick = found.find((f) => f.username.toLowerCase() === handleOf(b.ig_handle));
    if (!pick) {
      const n = await ask(`Which number is ${b.name}'s Instagram? (Enter to skip) `);
      pick = found[Number(n) - 1];
    }
    if (!pick) { console.log(`  ${b.name}: skipped`); continue; }
    s.instagram[b.id] = { ig_user_id: pick.id, username: pick.username, token };
    console.log(`  ${b.name} → @${pick.username}`);
  }
  saveSecrets(s);
}

// Instagram only takes JPEG images, 4:5 (tall) to 1.91:1 (wide) in the feed. Re-encode, and pad
// (never crop) anything outside that range, then put the copy in the public media bucket.
async function igImageUrl(sb, asset, brand, { feed }) {
  const res = await fetch(asset.url);
  if (!res.ok) throw new Error(`Couldn't download ${asset.name || "an image"} (HTTP ${res.status}).`);
  let img = sharp(Buffer.from(await res.arrayBuffer())).rotate(); // apply camera rotation
  const meta = await img.metadata();
  let w = meta.autoOrient?.width || meta.width, h = meta.autoOrient?.height || meta.height;
  if (meta.orientation >= 5 && !meta.autoOrient) [w, h] = [h, w];
  if (feed && w && h) {
    const r = w / h;
    let pw = w, ph = h;
    if (r < 0.8) pw = Math.ceil(h * 0.8);
    else if (r > 1.91) ph = Math.ceil(w / 1.91);
    if (pw !== w || ph !== h) {
      const left = Math.floor((pw - w) / 2), top = Math.floor((ph - h) / 2);
      img = sharp(await img.toBuffer()).extend({ left, right: pw - w - left, top, bottom: ph - h - top, background: "#ffffff" });
    }
  }
  const jpg = await sharp(await img.toBuffer()).resize({ width: 1440, withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 90 }).toBuffer();
  const p = `${brand}/post/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.jpg`;
  const { error } = await sb.storage.from("media").upload(p, jpg, { contentType: "image/jpeg" });
  if (error) throw new Error(`Couldn't store the prepared image: ${error.message}`);
  return sb.storage.from("media").getPublicUrl(p).data.publicUrl;
}

async function igWait(id, token) {
  for (let i = 0; i < 120; i++) { // up to ~10 minutes for long videos
    const j = await graph(id, { fields: "status_code,status" }, token);
    if (j.status_code === "FINISHED" || j.status_code === "PUBLISHED") return;
    if (j.status_code === "ERROR" || j.status_code === "EXPIRED") throw new Error(`Instagram couldn't process the media: ${j.status || j.status_code}`);
    await sleep(POLL_MS);
  }
  throw new Error("Instagram took too long to process the video.");
}

const isVideo = (a) => (a.contentType || "").startsWith("video/");

// beforePublish(containerId) is awaited before each media_publish call, so that if the answer is
// lost (dropped connection) a later try can ask Instagram whether it went out, instead of posting twice.
async function postInstagram(sb, d, acct, beforePublish = async () => {}) {
  const { ig_user_id: ig, token } = acct;
  const assets = d.assets || [];
  if (!assets.length) throw new Error("There's no photo or video to post.");
  const container = async (params) => { const { id } = await graph(`${ig}/media`, params, token, "POST"); await igWait(id, token); return id; };
  const publish = async (id) => {
    await beforePublish(id);
    const { id: mediaId } = await graph(`${ig}/media_publish`, { creation_id: id }, token, "POST");
    const { permalink } = await graph(mediaId, { fields: "permalink" }, token).catch(() => ({}));
    return { id: mediaId, url: permalink || null };
  };
  const note = [];

  if (d.format === "story") {
    const out = [];
    for (const a of assets.slice(0, 10)) {
      const id = await container(isVideo(a) ? { media_type: "STORIES", video_url: a.url } : { media_type: "STORIES", image_url: await igImageUrl(sb, a, d.brand, { feed: false }) });
      out.push(await publish(id));
    }
    return { ...out[0], count: out.length, note: "Stories don't show captions." };
  }
  const firstVideo = assets.find(isVideo);
  if (d.format === "reel" && firstVideo || (assets.length === 1 && firstVideo)) {
    if (assets.length > 1) note.push("A reel holds one video, so only the first video was posted.");
    const id = await container({ media_type: "REELS", video_url: firstVideo.url, caption: d.ig_caption, share_to_feed: "true" });
    return { ...(await publish(id)), note: note.join(" ") };
  }
  if (assets.length >= 2 && d.format !== "single") {
    const items = assets.slice(0, 10);
    if (assets.length > 10) note.push("Instagram carousels hold 10 items, so only the first 10 were posted.");
    const children = [];
    for (const a of items) {
      children.push(await container(isVideo(a)
        ? { media_type: "VIDEO", video_url: a.url, is_carousel_item: "true" }
        : { image_url: await igImageUrl(sb, a, d.brand, { feed: true }), is_carousel_item: "true" }));
    }
    const id = await container({ media_type: "CAROUSEL", children: children.join(","), caption: d.ig_caption });
    return { ...(await publish(id)), note: note.join(" ") };
  }
  const first = assets.find((a) => !isVideo(a)) || assets[0];
  if (assets.length > 1) note.push("Posted as a single photo (the first one), as the format was set to single.");
  const id = await container(isVideo(first)
    ? { media_type: "REELS", video_url: first.url, caption: d.ig_caption, share_to_feed: "true" }
    : { image_url: await igImageUrl(sb, first, d.brand, { feed: true }), caption: d.ig_caption });
  return { ...(await publish(id)), note: note.join(" ") };
}

// ---------- TikTok (Content Posting API) ----------
async function tiktokForm(p, params) {
  const res = await fetch(`${TIKTOK}${p}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`TikTok sign-in: ${j.error_description || j.error || `HTTP ${res.status}`}`);
  return j;
}
async function tiktokApi(p, body, acct, method = "POST") {
  const res = await fetch(`${TIKTOK}${p}`, {
    method, headers: { Authorization: `Bearer ${acct.access_token}`, ...(method === "POST" ? { "Content-Type": "application/json; charset=UTF-8" } : {}) },
    body: method === "POST" ? JSON.stringify(body || {}) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || (j.error?.code && j.error.code !== "ok")) throw new Error(`TikTok: ${j.error?.message || j.error?.code || `HTTP ${res.status}`}`);
  return j.data || {};
}
const saveTokens = (a, t) => Object.assign(a, {
  access_token: t.access_token, refresh_token: t.refresh_token, open_id: t.open_id, scope: t.scope,
  expires_at: Date.now() + (t.expires_in || 0) * 1000, refresh_expires_at: Date.now() + (t.refresh_expires_in || 0) * 1000,
});

async function tiktokAccount(brand) {
  const s = loadSecrets();
  const a = s.tiktok?.accounts?.[brand];
  if (!a) return null;
  if (Date.now() < a.expires_at - 5 * 60_000) return a;
  if (Date.now() > a.refresh_expires_at) throw new Error("TikTok sign-in has expired. Connect TikTok again on the computer that posts.");
  const t = await tiktokForm("/v2/oauth/token/", { client_key: s.tiktok.client_key, client_secret: s.tiktok.client_secret, grant_type: "refresh_token", refresh_token: a.refresh_token });
  saveTokens(a, t);
  saveSecrets(s);
  return a;
}

export async function connectTiktok(sb, brandArg) {
  const s = loadSecrets();
  s.tiktok ||= { accounts: {} };
  s.tiktok.accounts ||= {};
  if (!s.tiktok.client_key || !s.tiktok.client_secret) {
    console.log("Connect TikTok\n\nFrom developers.tiktok.com → your app → Credentials. Saved only on this computer.\n");
    s.tiktok.client_key = await ask("Client key: ");
    s.tiktok.client_secret = await ask("Client secret (hidden): ", true);
    if (!s.tiktok.client_key || !s.tiktok.client_secret) throw new Error("Both the client key and secret are needed.");
    saveSecrets(s);
  }
  const { data: brands, error } = await sb.from("brands").select("id,name").order("id");
  if (error) throw error;
  let brand = brands.find((b) => b.id === brandArg);
  if (!brand) {
    brands.forEach((b, i) => console.log(`  ${i + 1}. ${b.name}`));
    brand = brands[Number(await ask("Which brand are you connecting? ")) - 1];
    if (!brand) throw new Error("No brand picked.");
  }
  const state = crypto.randomBytes(16).toString("hex");
  const url = new URL(TIKTOK_AUTH);
  url.search = new URLSearchParams({ client_key: s.tiktok.client_key, scope: TIKTOK_SCOPES, response_type: "code", redirect_uri: TIKTOK_REDIRECT, state }).toString();
  console.log(`\n1. A browser window opens. Log in to ${brand.name}'s TikTok account (log out of any other first) and allow access.`);
  console.log("2. You land on a Content Studio page. Copy the address it shows and paste it here.\n");
  console.log(url.toString() + "\n");
  try {
    const [cmd, args] = process.platform === "win32" ? ["explorer.exe", [url.toString()]] : process.platform === "darwin" ? ["open", [url.toString()]] : ["xdg-open", [url.toString()]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch { }
  const back = new URL(await ask("Paste the address here: "));
  if (back.searchParams.get("error")) throw new Error(`TikTok said: ${back.searchParams.get("error_description") || back.searchParams.get("error")}`);
  if (back.searchParams.get("state") !== state) throw new Error("That address is from a different sign-in attempt. Run this again.");
  const t = await tiktokForm("/v2/oauth/token/", {
    client_key: s.tiktok.client_key, client_secret: s.tiktok.client_secret,
    code: decodeURIComponent(back.searchParams.get("code") || ""), grant_type: "authorization_code", redirect_uri: TIKTOK_REDIRECT,
  });
  const acct = saveTokens({}, t);
  const info = await tiktokApi("/v2/user/info/?fields=open_id,display_name", null, acct, "GET").catch(() => ({}));
  acct.display_name = info.user?.display_name || "";
  s.tiktok.accounts[brand.id] = acct;
  saveSecrets(s);
  console.log(`\n${brand.name} → TikTok${acct.display_name ? ` "${acct.display_name}"` : ""} connected.`);
  if (!String(acct.scope || "").includes("video.publish")) console.log("Note: this app can only send posts to your TikTok inbox (no Direct Post permission).");
}

async function tiktokWait(publishId, acct) {
  for (let i = 0; i < 60; i++) {
    const r = await tiktokApi("/v2/post/publish/status/fetch/", { publish_id: publishId }, acct);
    if (r.status === "SEND_TO_USER_INBOX" || r.status === "PUBLISH_COMPLETE") return r.status;
    if (r.status === "FAILED") throw new Error(`TikTok couldn't post it: ${r.fail_reason || "unknown reason"}`);
    await sleep(POLL_MS);
  }
  return "PROCESSING"; // still going on TikTok's side; don't post it twice
}

async function postTiktok(sb, d, mode, acct) {
  const assets = d.assets || [];
  if (!assets.length) throw new Error("There's no photo or video to post.");
  const video = assets.find(isVideo);
  const direct = mode === "direct";
  let privacy;
  if (direct) {
    const c = await tiktokApi("/v2/post/publish/creator_info/query/", {}, acct);
    const opts = c.privacy_level_options || [];
    privacy = opts.includes("PUBLIC_TO_EVERYONE") ? "PUBLIC_TO_EVERYONE" : opts[0] || "SELF_ONLY";
  }
  let init;
  if (video) {
    const res = await fetch(video.url);
    if (!res.ok) throw new Error(`Couldn't download the video (HTTP ${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    const source_info = { source: "FILE_UPLOAD", video_size: buf.length, chunk_size: buf.length, total_chunk_count: 1 };
    init = direct
      ? await tiktokApi("/v2/post/publish/video/init/", { post_info: { title: d.tiktok_caption.slice(0, 2200), privacy_level: privacy, disable_comment: false, disable_duet: false, disable_stitch: false }, source_info }, acct)
      : await tiktokApi("/v2/post/publish/inbox/video/init/", { source_info }, acct);
    const up = await fetch(init.upload_url, { method: "PUT", headers: { "Content-Type": video.contentType || "video/mp4", "Content-Range": `bytes 0-${buf.length - 1}/${buf.length}` }, body: buf });
    if (!up.ok) throw new Error(`TikTok upload failed (HTTP ${up.status}).`);
  } else {
    const urls = [];
    for (const a of assets.slice(0, 35)) urls.push(await igImageUrl(sb, a, d.brand, { feed: false })); // JPEG copies
    init = await tiktokApi("/v2/post/publish/content/init/", {
      post_info: { title: (d.title || "").slice(0, 90), description: d.tiktok_caption.slice(0, 4000), ...(direct ? { privacy_level: privacy, disable_comment: false, auto_add_music: true } : {}) },
      source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: urls },
      post_mode: direct ? "DIRECT_POST" : "MEDIA_UPLOAD", media_type: "PHOTO",
    }, acct);
  }
  const status = await tiktokWait(init.publish_id, acct);
  const note = !direct ? (video ? "Sent to your TikTok inbox: open TikTok, paste the caption and post." : "Sent to your TikTok inbox: open TikTok to finish posting.")
    : privacy !== "PUBLIC_TO_EVERYONE" ? "Posted as private (Only me) until TikTok approves your app for public posts." : "";
  return { publish_id: init.publish_id, status, mode, note };
}

// Containers we asked Instagram to publish without getting an answer. If any shows PUBLISHED,
// the post went out: don't post it again. If Instagram can't say, stop and ask the owner to check.
async function igEarlierAttempt(ids, token) {
  if (!ids?.length) return null;
  let published = 0;
  for (const id of ids) {
    let j;
    try { j = await graph(id, { fields: "status_code" }, token); }
    catch (e) {
      if (String(e.message).startsWith("Instagram:")) continue; // Instagram answered: that container doesn't exist any more
      throw new Error(`An earlier try may already have posted this to Instagram, and Instagram couldn't confirm it (${e.message}). Check Instagram, then press Try posting again or mark it as posted.`);
    }
    if (j.status_code === "PUBLISHED") published++;
  }
  return published ? { url: null, note: "Posted on an earlier try; the confirmation was lost, so it wasn't posted again." } : null;
}

// ---------- post one approved draft ----------
// Returns { post_state, errors[] }. post_state is saved after each platform so a retry never repeats one.
export async function postDraft(sb, d, brand, saveState) {
  const state = { ...(d.post_state || {}) };
  const errors = [];
  const want = { instagram: d.platforms?.instagram !== false, tiktok: d.platforms?.tiktok !== false };
  const secrets = loadSecrets();
  if (want.instagram && !state.instagram?.done) {
    try {
      const acct = secrets.instagram?.[d.brand];
      if (!acct) throw new Error(`Instagram isn't connected for ${brand.name} on this computer yet.`);
      // An earlier try sent a publish request but never heard back: ask Instagram before posting again.
      const sent = await igEarlierAttempt(state.ig_publishing, acct.token);
      if (sent) state.instagram = { ...sent, done: true, at: new Date().toISOString() };
      else state.instagram = { ...(await postInstagram(sb, d, acct, async (id) => {
        state.ig_publishing = [...(state.ig_publishing || []), id];
        await saveState(state);
      })), done: true, at: new Date().toISOString() };
      delete state.ig_publishing;
      await saveState(state);
    } catch (e) { errors.push(String(e.message || e)); }
  }
  if (want.tiktok && !state.tiktok?.done) {
    try {
      const acct = await tiktokAccount(d.brand);
      if (!acct) throw new Error(`TikTok isn't connected for ${brand.name} on this computer yet.`);
      state.tiktok = { ...(await postTiktok(sb, d, brand.tiktok_mode || "inbox", acct)), done: true, at: new Date().toISOString() };
      await saveState(state);
    } catch (e) { errors.push(String(e.message || e)); }
  }
  return { post_state: state, errors };
}

export function summarize(state) {
  const parts = [];
  if (state.instagram?.done) parts.push(`Instagram: ${state.instagram.url || "posted"}${state.instagram.note ? ` (${state.instagram.note})` : ""}`);
  if (state.tiktok?.done) parts.push(`TikTok: ${state.tiktok.note || (state.tiktok.status === "PROCESSING" ? "still processing on TikTok" : "posted")}`);
  return parts.join("\n");
}
