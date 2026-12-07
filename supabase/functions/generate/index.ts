// Content Studio: writes Instagram + TikTok drafts with Claude.
//
// Called three ways:
//   { mode: "draft",  upload_id }  - "Generate now" on the site (signed-in user's token)
//   { mode: "revise", draft_id }   - "Rewrite now" on the site (signed-in user's token)
//   { mode: "queue" }              - the pg_cron timer, with header x-studio-cron: <vault secret>
//
// User calls run as that user, so the database's allow-list rules apply. Only the timer
// uses the service role, and only after the secret checks out.
//
// Secrets: ANTHROPIC_API_KEY (set in the Supabase dashboard). SUPABASE_URL,
// SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const MODEL = "claude-opus-5-5";
const MAX_IMAGES = 12;
const QUEUE_BATCH = 3;            // per timer run, per kind (uploads, rewrites)
const STALE_CLAIM_MIN = 10;       // a claim older than this is assumed crashed and retried
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

let anthropicClient: Anthropic | null = null;
function claude() {
  if (!Deno.env.get("ANTHROPIC_API_KEY")) throw new Error("The Claude API key isn't set yet. Add ANTHROPIC_API_KEY in Supabase → Edge Functions → Secrets.");
  return (anthropicClient ??= new Anthropic()); // reads ANTHROPIC_API_KEY
}

type Asset = { url: string; contentType: string; name?: string; poster?: string };
type Brand = { id: string; name: string; standard_prompt: string; voice: string; hashtags: string; ig_handle: string; tiktok_handle: string };
type Comment = { by: string; text: string; at: string };

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "format", "ig_caption", "tiktok_caption", "asset_order", "note"],
  properties: {
    title: { type: "string", description: "Short internal title for the post, max 8 words." },
    format: { type: "string", enum: ["carousel", "reel", "single", "story"] },
    ig_caption: { type: "string", description: "Full Instagram caption including hashtags at the end." },
    tiktok_caption: { type: "string", description: "TikTok caption including hashtags at the end." },
    asset_order: { type: "array", items: { type: "integer" }, description: "Asset numbers in the order to post them. Include every asset exactly once." },
    note: { type: "string", description: "One sentence for the owner: the angle you took, or what you changed in a rewrite." },
  },
};

const SYSTEM = `You write organic social posts for small Singapore businesses. The owner uploads photos/videos with a brief; you write the Instagram caption and the TikTok caption, choose the post format, and order the media.

Follow the brand's standard prompt first, then the owner's brief for this batch. When they conflict, the brief wins for this post only.

Instagram caption: a hook in the first line (it shows before "more"), then a short body, then a clear call to action, then hashtags on their own line at the end, starting with the brand's always-use hashtags. Stay well under 2,200 characters. Use line breaks for readability.
TikTok caption: punchier, under 150 characters before the hashtags, then 3 to 6 hashtags.

Only state facts that the brief, the brand prompt or the media actually show: never invent prices, stock levels, sizes, dates, discounts, or claims about authenticity. If a detail the post needs is missing, write around it rather than guessing.
Format: videos mean "reel" unless the brief says otherwise; several images mean "carousel"; one image means "single" unless the brief asks for a story. If the owner chose a format, use it.
Order: put the most eye-catching asset first.`;

function brandBlock(b: Brand) {
  return [
    `Brand: ${b.name}`,
    `Instagram: ${b.ig_handle || "(not set)"}   TikTok: ${b.tiktok_handle || "(not set)"}`,
    `Voice: ${b.voice || "(not set)"}`,
    `Always-use hashtags: ${b.hashtags || "(none)"}`,
    `Standard prompt:\n${b.standard_prompt || "(none yet - write in a friendly, confident, local voice)"}`,
  ].join("\n");
}

// Images go to Claude by URL (the media bucket is public). Videos go as their poster frame, if the site made one.
function mediaBlocks(assets: Asset[]) {
  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
  const lines: string[] = [];
  let images = 0;
  assets.forEach((a, i) => {
    const isVideo = a.contentType?.startsWith("video/");
    const src = isVideo ? a.poster : a.url;
    const canSend = !!src && /^https:\/\//.test(src) && images < MAX_IMAGES && (isVideo || IMAGE_TYPES.has(a.contentType));
    lines.push(`Asset ${i}: ${isVideo ? "video" : "image"}${a.name ? ` "${a.name}"` : ""}${canSend ? (isVideo ? " (a frame from it is attached)" : " (attached)") : " (not attached)"}`);
    if (canSend) {
      blocks.push({ type: "text", text: `Asset ${i}${isVideo ? " (frame from video)" : ""}:` });
      blocks.push({ type: "image", source: { type: "url", url: src! } });
      images++;
    }
  });
  return { blocks, list: lines.join("\n") };
}

async function askClaude(content: Anthropic.Beta.BetaContentBlockParam[]) {
  const res = await claude().beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: OUTPUT_SCHEMA } },
    system: SYSTEM,
    messages: [{ role: "user", content }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming);
  if (res.stop_reason === "refusal") throw new Error("Claude declined to write this post. Try rewording the brief.");
  if (res.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off. Try again.");
  const text = res.content.find((b) => b.type === "text");
  if (!text || text.type !== "text") throw new Error("Claude returned no caption.");
  return JSON.parse(text.text) as {
    title: string; format: string; ig_caption: string; tiktok_caption: string; asset_order: number[]; note: string;
  };
}

function reorder(assets: Asset[], order: number[]) {
  const seen = new Set<number>();
  const out: Asset[] = [];
  for (const i of order) if (Number.isInteger(i) && i >= 0 && i < assets.length && !seen.has(i)) { seen.add(i); out.push(assets[i]); }
  assets.forEach((a, i) => { if (!seen.has(i)) out.push(a); }); // never drop media
  return out;
}

const staleBefore = () => new Date(Date.now() - STALE_CLAIM_MIN * 60_000).toISOString();

// ---------- write a first draft from an upload ----------
async function draftUpload(db: SupabaseClient, uploadId: string) {
  const now = new Date().toISOString();
  // Claim it: only one caller (button or timer) gets to draft a given upload.
  const { data: claimed, error: claimErr } = await db.from("uploads")
    .update({ status: "generating", claimed_at: now, last_error: null })
    .eq("id", uploadId)
    .or(`status.eq.queued,and(status.eq.generating,claimed_at.lt.${staleBefore()})`)
    .select("*").maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed) {
    const { data: cur } = await db.from("uploads").select("status,draft_id").eq("id", uploadId).maybeSingle();
    if (!cur) throw new Error("Upload not found.");
    if (cur.status === "drafted") return { draft_id: cur.draft_id, already: true };
    throw new Error("This batch is already being drafted. It will appear in Review shortly.");
  }
  try {
    const { data: brand, error: bErr } = await db.from("brands").select("*").eq("id", claimed.brand).single();
    if (bErr) throw bErr;
    const assets = (claimed.assets || []) as Asset[];
    const { blocks, list } = mediaBlocks(assets);
    const out = await askClaude([
      { type: "text", text: `${brandBlock(brand as Brand)}\n\nOwner's brief for this batch:\n${claimed.prompt || "(no brief - work from the media)"}\n\nFormat chosen by the owner: ${claimed.format === "auto" ? "let Claude choose" : claimed.format}\n\nMedia:\n${list}` },
      ...blocks,
    ]);
    const ts = new Date().toISOString();
    const { data: draft, error: dErr } = await db.from("drafts").insert({
      brand: claimed.brand, upload_id: claimed.id, title: out.title, format: out.format,
      ig_caption: out.ig_caption, tiktok_caption: out.tiktok_caption, assets: reorder(assets, out.asset_order),
      status: "review", revision: 1, comments: [{ by: "Claude", text: out.note, at: ts }], created_at: ts, updated_at: ts,
    }).select("id").single();
    if (dErr) throw dErr;
    await db.from("uploads").update({ status: "drafted", draft_id: draft.id, claimed_at: null }).eq("id", claimed.id);
    return { draft_id: draft.id };
  } catch (e) {
    await db.from("uploads").update({ status: "queued", claimed_at: null, last_error: String((e as Error).message || e).slice(0, 500) }).eq("id", uploadId);
    throw e;
  }
}

// ---------- rewrite a draft from its comments ----------
async function reviseDraft(db: SupabaseClient, draftId: string) {
  const now = new Date().toISOString();
  const { data: claimed, error: claimErr } = await db.from("drafts")
    .update({ status: "rewriting", claimed_at: now, last_error: null })
    .eq("id", draftId)
    .or(`status.eq.changes,and(status.eq.rewriting,claimed_at.lt.${staleBefore()})`)
    .select("*").maybeSingle();
  if (claimErr) throw claimErr;
  if (!claimed) throw new Error("This draft isn't waiting for changes (or is already being rewritten).");
  try {
    const { data: brand, error: bErr } = await db.from("brands").select("*").eq("id", claimed.brand).single();
    if (bErr) throw bErr;
    const assets = (claimed.assets || []) as Asset[];
    const { blocks, list } = mediaBlocks(assets);
    const comments = (claimed.comments || []) as Comment[];
    const thread = comments.map((c) => `- ${c.by}: ${c.text}`).join("\n") || "(none)";
    const latest = [...comments].reverse().find((c) => c.by !== "Claude");
    const out = await askClaude([
      { type: "text", text: `${brandBlock(brand as Brand)}\n\nRewrite this draft. Address the owner's latest comment fully, and keep anything earlier comments already settled.\n\nCurrent format: ${claimed.format}\nCurrent Instagram caption:\n${claimed.ig_caption}\n\nCurrent TikTok caption:\n${claimed.tiktok_caption}\n\nComment thread, oldest first:\n${thread}\n\nLatest comment from the owner: ${latest?.text || "(none)"}\n\nMedia, in the current order:\n${list}` },
      ...blocks,
    ]);
    const ts = new Date().toISOString();
    const { error: uErr } = await db.from("drafts").update({
      title: out.title, format: out.format, ig_caption: out.ig_caption, tiktok_caption: out.tiktok_caption,
      assets: reorder(assets, out.asset_order), revision: (claimed.revision || 1) + 1,
      comments: [...comments, { by: "Claude", text: out.note, at: ts }],
      status: "review", claimed_at: null, updated_at: ts,
    }).eq("id", claimed.id);
    if (uErr) throw uErr;
    return { draft_id: claimed.id };
  } catch (e) {
    await db.from("drafts").update({ status: "changes", claimed_at: null, last_error: String((e as Error).message || e).slice(0, 500) }).eq("id", draftId);
    throw e;
  }
}

// ---------- the timer: work through the queue ----------
async function runQueue(db: SupabaseClient) {
  const stale = staleBefore();
  const { data: ups } = await db.from("uploads").select("id")
    .or(`status.eq.queued,and(status.eq.generating,claimed_at.lt.${stale})`)
    .order("created_at", { ascending: true }).limit(QUEUE_BATCH);
  const { data: drs } = await db.from("drafts").select("id")
    .or(`status.eq.changes,and(status.eq.rewriting,claimed_at.lt.${stale})`)
    .order("updated_at", { ascending: true }).limit(QUEUE_BATCH);
  const results: Record<string, string> = {};
  for (const u of ups || []) {
    try { await draftUpload(db, u.id); results[`upload ${u.id}`] = "drafted"; }
    catch (e) { results[`upload ${u.id}`] = `error: ${(e as Error).message}`; }
  }
  for (const d of drs || []) {
    try { await reviseDraft(db, d.id); results[`draft ${d.id}`] = "rewritten"; }
    catch (e) { results[`draft ${d.id}`] = `error: ${(e as Error).message}`; }
  }
  return results;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: { mode?: string; upload_id?: string; draft_id?: string };
  try { body = await req.json(); } catch { return json({ error: "Send a JSON body." }, 400); }

  const url = Deno.env.get("SUPABASE_URL")!;
  try {
    if (body.mode === "queue") {
      const secret = req.headers.get("x-studio-cron") || "";
      const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
      const { data: ok } = await admin.rpc("studio_check_cron_secret", { candidate: secret });
      if (ok !== true) return json({ error: "Not allowed." }, 403);
      return json({ ok: true, results: await runQueue(admin) });
    }

    // Everything else runs as the signed-in user, so the allow-list rules apply.
    const auth = req.headers.get("Authorization") || "";
    const db = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } }, auth: { persistSession: false },
    });
    const { data: user } = await db.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
    if (!user?.user) return json({ error: "Please sign in again." }, 401);

    if (body.mode === "draft" && body.upload_id) return json({ ok: true, ...(await draftUpload(db, body.upload_id)) });
    if (body.mode === "revise" && body.draft_id) return json({ ok: true, ...(await reviseDraft(db, body.draft_id)) });
    return json({ error: "Unknown request." }, 400);
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: "The Claude API key is missing or wrong. Set ANTHROPIC_API_KEY in Supabase." }, 500);
    if (e instanceof Anthropic.RateLimitError) return json({ error: "Claude is busy right now. It stays in the queue and will be retried." }, 429);
    if (e instanceof Anthropic.APIError) return json({ error: `Claude API error (${e.status}). It stays in the queue and will be retried.` }, 502);
    return json({ error: (e as Error).message || "Something went wrong." }, 500);
  }
});
