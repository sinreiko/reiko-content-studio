// Content Studio: posts approved drafts to Instagram from Supabase, so the Mac can be off at 8pm.
//
// pg_cron calls this every minute (see supabase/006_cloud_posting.sql). Each call:
//   1. does nothing unless studio_settings.poster is "cloud" (the switch that hands posting over from the Mac);
//   2. carries on with posts it started earlier, then claims approved drafts whose time has come;
//   3. moves each post forward as far as it can in about 100 seconds, then stops and picks up again
//      on the next call (Instagram can take minutes to process a video, and a call may only run 150 s);
//   4. refreshes Instagram-login tokens once a week.
//
// The same rules as the Mac worker, including the no-double-post check: once media_publish has been
// asked for, a retry first asks Instagram whether the earlier attempt went up, and never posts blind.
//
// What stays on the Mac: drafting (Claude Code), photo edits (sharp, Adobe) and videos over 50 MB.
// A draft whose photos aren't edited yet, or whose video is still only on the Mac, waits for the Mac.

import { createClient } from "npm:@supabase/supabase-js@2";

const IG_VERSION = "v22.0";
const WORKER_ID = "cloud";
const RUN_BUDGET_MS = 100_000;            // stop starting new work after this; the platform cuts off at 150 s
const MAX_LATE_MS = 3 * 3600_000;         // a post more than 3 hours late moves to the next free 8pm
const MAX_POST_TRIES = 3;
const RETRY_AFTER_MS = 10 * 60_000;
const GIVE_UP_PROCESSING_MS = 30 * 60_000; // Instagram still "processing" after this: count it as a failed try
const IG_REFRESH_EVERY_MS = 7 * 86400_000;
const POST_HOUR = 20, TZ_OFFSET_H = 8, MIN_LEAD_MS = 60 * 60_000;   // 8pm Singapore

const secretKeys = (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); } catch { return {}; } })();
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || secretKeys.default, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const errText = (e: unknown) => String((e as Error)?.message || e).slice(0, 500);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const iso = (t = now()) => new Date(t).toISOString();

type Acct = { brand: string; account_id: string; token: string; refreshed_at?: string | null; expires_at?: string | null };
type Asset = Record<string, any>;
type Draft = Record<string, any>;

// ---------- Instagram ----------
const igHost = (token: string) => (token.startsWith("IG") ? "https://graph.instagram.com" : "https://graph.facebook.com");
async function ig(acct: Acct, method: "GET" | "POST", endpoint: string, params: Record<string, string | number> = {}) {
  const url = new URL(`${igHost(acct.token)}/${IG_VERSION}/${endpoint}`);
  const body = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), access_token: acct.token });
  let res: Response;
  if (method === "GET") { body.forEach((v, k) => url.searchParams.set(k, v)); res = await fetch(url); }
  else res = await fetch(url, { method, body });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error || {};
    throw new Error(`Instagram said: ${e.error_user_msg || e.message || `HTTP ${res.status}`}${e.code ? ` (code ${e.code})` : ""}`);
  }
  return json;
}
const statusOf = async (acct: Acct, id: string) => (await ig(acct, "GET", id, { fields: "status_code" })).status_code as string;

// ---------- what goes up (same choices as igPlan on the Mac, minus the photo editing) ----------
const isVideo = (a: Asset) => (a.contentType || "").startsWith("video/");
const isImage = (a: Asset) => (a.contentType || "").startsWith("image/");
const isHttps = (a: Asset) => /^https:\/\//.test(a.url || "");
const srcOf = (a: Asset) => a.original || a;
const adjKey = (a: Asset) => JSON.stringify(a?.adjust || null);

// Returns the plan, or { wait: reason } when the Mac still has to do something first.
export function plan(d: Draft): { type: string; items: { kind: string; url: string }[]; dropped: number; left_out: number } | { wait: string } {
  const all = (d.assets || []).filter((a: Asset) => !a.skipped && (isVideo(a) || isImage(a)));
  if (all.some((a: Asset) => !isHttps(a) && (a.local || a.localPath))) return { wait: "Waiting for the Mac to upload the video (it's over 50 MB, so only the Mac has it). Turn the Mac on before the posting time." };
  let media = all.filter(isHttps);
  if (!media.length) throw new Error("this draft has no photos or videos Instagram can use");
  const dropped = Math.max(0, media.length - 10);
  media = media.slice(0, 10);

  // photos must already be edited for this format (the Mac does that when drafting, or when you approve)
  const one = ["story", "single", "reel"].includes(d.format);
  const photoIdx = media.map((a: Asset, i: number) => (isImage(a) ? i : -1)).filter((i: number) => i >= 0);
  if (photoIdx.length && !(one && !isImage(media[0]))) {
    const shape = d.format === "story" ? "story" : !one && photoIdx.length > 1 ? "carousel" : "feed";
    const use = one ? [0] : photoIdx;
    const lead = srcOf(media[use[0]]).url;
    const ready = (a: Asset) => a.edited === shape && a.original && a.adj === adjKey(srcOf(a)) && (shape !== "carousel" || a.lead === lead);
    if (!use.every((i: number) => ready(media[i]))) return { wait: "Waiting for the Mac to edit the photos for this format. Turn the Mac on before the posting time." };
  }

  const items = media.map((a: Asset) => ({ kind: isVideo(a) ? "video" : "image", url: a.url }));
  const left = one ? items.length - 1 + dropped : 0;
  if (one) items.splice(1);
  const type = d.format === "story" ? "story" : items.length > 1 ? "carousel" : items[0].kind === "video" ? "reel" : "single";
  return { type, items, dropped: one ? 0 : dropped, left_out: left };
}

// ---------- 8pm slots (same as the Mac) ----------
const slotAt = (g: { y: number; m: number; d: number }) => new Date(Date.UTC(g.y, g.m, g.d, POST_HOUR - TZ_OFFSET_H));
const sgDayOf = (date: Date) => { const t = new Date(date.getTime() + TZ_OFFSET_H * 3600_000); return { y: t.getUTCFullYear(), m: t.getUTCMonth(), d: t.getUTCDate() }; };
async function nextFreeSlot(brandId: string) {
  const t = now();
  const { data, error } = await sb.from("drafts").select("scheduled_for").eq("brand", brandId).neq("status", "rejected").gte("scheduled_for", iso(t));
  if (error) throw error;
  const taken = new Set((data || []).map((r) => new Date(r.scheduled_for).getTime()));
  const day = sgDayOf(new Date(t));
  for (let i = 0; i < 366; i++) {
    const slot = slotAt({ ...day, d: day.d + i });
    if (slot.getTime() - t >= MIN_LEAD_MS && !taken.has(slot.getTime())) return slot.toISOString();
  }
  throw new Error("no free 8pm slot in the next year");
}

async function note(d: Draft, msg: string) {
  if (d.last_error === msg) return;
  await sb.from("drafts").update({ last_error: msg }).eq("id", d.id);
  console.log(`draft ${d.id}: ${msg}`);
}

// ---------- one post, moved forward step by step; state lives in post_state.instagram ----------
// Returns "done" | "wait" (Instagram still processing: pick up next call).
export async function advance(d: Draft, acct: Acct, p: Exclude<ReturnType<typeof plan>, { wait: string }>, deadline: number) {
  const st: Record<string, any> = { ...(d.post_state?.instagram || {}) };
  const save = async (patch: Record<string, any>) => {
    Object.assign(st, patch);
    const { error } = await sb.from("drafts").update({ claimed_at: iso(), post_state: { ...(d.post_state || {}), instagram: st } }).eq("id", d.id);
    if (error) throw new Error(`couldn't save progress: ${error.message}`);
  };

  // media_publish was asked for before and its answer was lost: ask Instagram first, never post blind
  if (st.publishing_at && st.container && !st.media_id) {
    const s = await statusOf(acct, st.container);   // throws on network trouble: retried later, not re-posted
    if (s === "PUBLISHED") {
      const since = Date.parse(st.publishing_at) - 60_000;
      const { data = [] } = await ig(acct, "GET", `${acct.account_id}/media`, { fields: "id,permalink,timestamp", limit: 10 });
      const hit = data.filter((m: any) => Date.parse(m.timestamp) >= since).pop();
      console.log(`draft ${d.id}: the earlier attempt did post; not posting again`);
      return finish(d, st, p, { media_id: hit?.id || `published:${st.container}`, permalink: hit?.permalink || null });
    }
    if (s !== "FINISHED") await save({ container: null, children: [], publishing_at: null });   // never went up: make it again
    else await save({ publishing_at: null });                                                    // still publishable: reuse it
  }

  const one = (it: { kind: string; url: string }, extra: Record<string, string>) =>
    (it.kind === "video" ? { video_url: it.url, ...extra } : { image_url: it.url, ...extra });
  const waitAll = async (ids: string[]) => {
    while (true) {
      const codes = await Promise.all(ids.map((id) => statusOf(acct, id)));
      const bad = codes.find((c) => c === "ERROR" || c === "EXPIRED");
      if (bad) throw new Error(`Instagram couldn't process the media (${bad})`);
      if (codes.every((c) => c === "FINISHED")) return true;
      if (now() + 5000 > deadline) return false;
      await sleep(5000);
    }
  };

  if (!st.container) {
    if (!st.started_at) await save({ started_at: iso() });
    if (p.type === "carousel") {
      const children: string[] = [...(st.children || [])];
      for (let i = children.length; i < p.items.length; i++) {
        const it = p.items[i];
        const c = await ig(acct, "POST", `${acct.account_id}/media`, one(it, it.kind === "video" ? { media_type: "VIDEO", is_carousel_item: "true" } : { is_carousel_item: "true" }));
        children.push(c.id);
        await save({ children });
      }
      if (!(await waitAll(children))) return "wait";
      const c = await ig(acct, "POST", `${acct.account_id}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: d.ig_caption || "" });
      await save({ container: c.id });
    } else {
      const it = p.items[0];
      const extra: Record<string, string> = p.type === "story" ? { media_type: "STORIES" } : p.type === "reel" ? { media_type: "REELS", caption: d.ig_caption || "" } : { caption: d.ig_caption || "" };
      const c = await ig(acct, "POST", `${acct.account_id}/media`, one(it, extra));
      await save({ container: c.id });
    }
  }
  if (!(await waitAll([st.container]))) return "wait";

  await save({ publishing_at: iso() });   // from here a retry could double-post, so a retry checks first
  const pub = await ig(acct, "POST", `${acct.account_id}/media_publish`, { creation_id: st.container });
  let permalink = null;
  try { permalink = (await ig(acct, "GET", pub.id, { fields: "permalink" })).permalink; } catch { /* the post is up; the link is a nice-to-have */ }
  return finish(d, st, p, { media_id: pub.id, permalink });
}

async function finish(d: Draft, st: Record<string, any>, p: Exclude<ReturnType<typeof plan>, { wait: string }>, r: { media_id: string; permalink: string | null }) {
  const ts = iso();
  const tiktokToo = d.platforms?.tiktok !== false;
  const result = `Posted to Instagram${r.permalink ? `: ${r.permalink}` : ""}.`
    + (p.dropped ? " Only the first 10 of the media went up (Instagram's limit)." : "")
    + (p.left_out ? ` As a ${d.format} post, only the first ${p.items[0].kind === "video" ? "video" : "photo"} went up; the other ${p.left_out} weren't posted.` : "")
    + (tiktokToo ? " TikTok isn't automatic yet; post it there yourself." : "");
  const { error } = await sb.from("drafts").update({
    status: "posted", posted_at: ts, claimed_at: null, last_error: null, post_result: result, updated_at: ts,
    post_state: { ...(d.post_state || {}), instagram: { ...st, media_id: r.media_id, permalink: r.permalink, posted_at: ts } },
  }).eq("id", d.id);
  if (error) console.log(`draft ${d.id}: posted (${r.media_id}) but couldn't save that: ${error.message}`);   // the PUBLISHED check stops a repeat
  console.log(`posted draft ${d.id} to Instagram ${r.permalink || r.media_id}`);
  return "done";
}

async function failed(d: Draft, e: unknown) {
  const st = { ...(d.post_state?.instagram || {}) };
  const tries = (st.tries || 0) + 1;
  const giveUp = tries >= MAX_POST_TRIES;
  const msg = `Instagram post failed${giveUp ? `, tried ${tries} times` : ", will try again in 10 minutes"}: ${errText(e)}`;
  console.log(`draft ${d.id}: ${msg}`);
  // keeps publishing_at/container so the retry asks Instagram before posting again
  const fresh = (await sb.from("drafts").select("post_state").eq("id", d.id).single()).data?.post_state?.instagram || st;
  await sb.from("drafts").update({
    status: giveUp ? "review" : "approved", claimed_at: null, last_error: msg,
    post_state: { ...(d.post_state || {}), instagram: { ...fresh, tries, retry_at: iso(now() + RETRY_AFTER_MS), last_error: errText(e), started_at: null } },
  }).eq("id", d.id);
}

// ---------- tokens ----------
async function accounts(): Promise<Record<string, Acct>> {
  const { data, error } = await sb.rpc("cloud_instagram_accounts");
  if (error) throw new Error(`couldn't read the Instagram accounts: ${error.message}`);
  return Object.fromEntries((data || []).map((a: Acct) => [a.brand, a]));
}
async function tokenCare(accts: Record<string, Acct>) {
  for (const a of Object.values(accts)) {
    if (!a.token.startsWith("IG")) continue;   // Facebook-login tokens can't be refreshed without the app secret
    if (a.refreshed_at && now() - Date.parse(a.refreshed_at) < IG_REFRESH_EVERY_MS) continue;
    try {
      const u = new URL("https://graph.instagram.com/refresh_access_token");
      u.searchParams.set("grant_type", "ig_refresh_token"); u.searchParams.set("access_token", a.token);
      const res = await fetch(u); const j = await res.json();
      if (!res.ok || !j.access_token) throw new Error(j.error?.message || `HTTP ${res.status}`);
      const { error } = await sb.rpc("cloud_save_instagram_token", { p_brand: a.brand, p_token: j.access_token, p_expires_at: iso(now() + (j.expires_in || 5184000) * 1000) });
      if (error) throw error;
      console.log(`refreshed the ${a.brand} Instagram token`);
    } catch (e) { console.log(`couldn't refresh the ${a.brand} Instagram token: ${errText(e)}`); }
  }
}

const heartbeat = (detail: string) => sb.from("worker_status").upsert({ id: WORKER_ID, host: "Supabase", last_seen: iso(), detail });

// ---------- one run ----------
async function run() {
  const started = now(), deadline = started + RUN_BUDGET_MS;
  const { data: setting } = await sb.from("studio_settings").select("value").eq("key", "poster").maybeSingle();
  if (setting?.value !== "cloud") { await heartbeat("Off: the Mac posts"); return { skipped: "poster is not cloud" }; }

  const accts = await accounts();
  const brands = Object.fromEntries(((await sb.from("brands").select("id,mode")).data || []).map((b) => [b.id, b]));
  const done: string[] = [], waiting: string[] = [];

  // posts that stopped part-way. Ours carry on; a Mac one that was mid-publish needs a human look.
  const { data: inFlight } = await sb.from("drafts").select("*").eq("status", "posting").order("scheduled_for");
  const mine: Draft[] = [];
  for (const d of inFlight || []) {
    const st = d.post_state?.instagram || {};
    if (st.by === WORKER_ID) { mine.push(d); continue; }
    if (Date.parse(d.claimed_at || 0) > now() - 15 * 60_000) continue;   // the Mac may still be on it
    if (st.publishing_at) await note(d, "The Mac stopped while publishing this. Check Instagram: if it's there, mark this draft posted; if not, approve it again.");
    else await sb.from("drafts").update({ status: "approved", claimed_at: null }).eq("id", d.id).eq("status", "posting");
  }

  const { data: due, error } = await sb.from("drafts").select("*").eq("status", "approved")
    .not("scheduled_for", "is", null).lte("scheduled_for", iso()).order("scheduled_for");
  if (error) throw error;

  const queue: Draft[] = [...mine];
  for (const d of due || []) {
    if (d.platforms && d.platforms.instagram === false) continue;
    const st = d.post_state?.instagram || {};
    if (st.media_id) continue;
    if (st.retry_at && Date.parse(st.retry_at) > now()) continue;
    if (brands[d.brand]?.mode && brands[d.brand].mode !== "post") continue;
    if (!accts[d.brand]) { await note(d, "Instagram isn't connected for this brand in the cloud yet, so this wasn't posted."); continue; }

    if (now() - Date.parse(d.scheduled_for) > MAX_LATE_MS) {
      const slot = await nextFreeSlot(d.brand);
      await sb.from("drafts").update({ scheduled_for: slot, last_error: `Couldn't post at its time (it was waiting for the Mac), so it moved to ${slot}.` }).eq("id", d.id).eq("status", "approved");
      continue;
    }
    let p;
    try { p = plan(d); } catch (e) { await failed(d, e); continue; }
    if ("wait" in p) { await note(d, p.wait); waiting.push(d.id); continue; }

    const { data: claimed } = await sb.from("drafts").update({
      status: "posting", claimed_at: iso(), last_error: null,
      post_state: { ...(d.post_state || {}), instagram: { ...st, by: WORKER_ID, started_at: null } },
    }).eq("id", d.id).eq("status", "approved").select("*").maybeSingle();
    if (claimed) queue.push(claimed);
  }

  for (const d of queue) {
    if (now() > deadline) break;   // the rest carry on next minute
    await heartbeat(`Posting a ${d.brand} post to Instagram`);
    try {
      const p = plan(d);
      if ("wait" in p) throw new Error(p.wait);
      const st = d.post_state?.instagram || {};
      if (st.started_at && !st.publishing_at && now() - Date.parse(st.started_at) > GIVE_UP_PROCESSING_MS) throw new Error("Instagram took too long to process the media");
      const r = await advance(d, accts[d.brand], p, deadline);
      (r === "done" ? done : waiting).push(d.id);
    } catch (e) { await failed(d, e); }
  }

  if (now() < deadline) await tokenCare(accts);
  await heartbeat(waiting.length ? `Waiting on ${waiting.length} post(s)` : "Idle");
  return { posted: done, waiting };
}

Deno.serve(async (req) => {
  const { data: ok } = await sb.rpc("cloud_poster_secret_ok", { p_secret: req.headers.get("x-cron-secret") || "" });
  if (ok !== true) return new Response("forbidden", { status: 403 });
  try {
    return Response.json(await run());
  } catch (e) {
    console.log("run failed:", errText(e));
    try { await heartbeat(`Error: ${errText(e).slice(0, 120)}`); } catch { /* nothing more to do */ }
    return Response.json({ error: errText(e) }, { status: 500 });
  }
});
