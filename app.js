import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm";
import * as tus from "https://cdn.jsdelivr.net/npm/tus-js-client@4.3.1/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

const BRANDS = [{ id: "hypebaysg", name: "HypebaySG", c: "var(--hb)" }, { id: "dopamuse", name: "Dopamuse", c: "var(--dm)" }];
const $ = s => document.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const bname = id => BRANDS.find(b => b.id === id)?.name || id;
const when = t => t ? new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
const uid = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
const safeUrl = u => /^https:\/\//.test(u || "") ? u : "";
const isVid = a => /^video\//.test(a?.contentType || "");
const media = a => isVid(a)
  ? `<video src="${esc(safeUrl(a.url))}" controls muted playsinline preload="metadata"></video>`
  : `<img src="${esc(safeUrl(a.url))}" alt="${esc(a.name || "")}" loading="lazy">`;
const toLocalInput = iso => { if (!iso) return ""; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const fromLocalInput = v => v ? new Date(v).toISOString() : null;
let toastT; const toast = m => { const t = $("#toast"); t.textContent = m; t.classList.add("on"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), 2800); };
const lget = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lset = (k, v) => { try { localStorage.setItem(k, v); } catch { } };
const banner = m => { $("#offline").textContent = m || ""; $("#offline").hidden = !m; };

let brand = lget("cs-brand") || "all", revStatus = "review", adStatus = "review", me = "You", pending = [];
const S = { brands: {}, uploads: [], drafts: [], ads: [], worker: null };
// The Mac worker checks in every minute; treat it as offline after 3 minutes of silence.
const macOnline = () => !!S.worker?.last_seen && Date.now() - new Date(S.worker.last_seen).getTime() < 180_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!/^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL) || !SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.startsWith("PASTE")) {
  banner("Setup needed: put your Supabase project URL and publishable (anon) key in config.js.");
  throw new Error("config.js not filled in");
}
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });

/* ---------- views ---------- */
const views = ["upload", "review", "ads", "setup"];
let signedIn = false;
function route() {
  $("#v-login").hidden = signedIn;
  $("#tabs").hidden = !signedIn; $("#signOut").hidden = !signedIn; $("#brandChips").hidden = !signedIn; $("#macStatus").hidden = !signedIn;
  const v = views.includes(location.hash.slice(1)) ? location.hash.slice(1) : "upload";
  views.forEach(n => { $("#v-" + n).hidden = !signedIn || n !== v; });
  document.querySelectorAll("#tabs a").forEach(a => a.getAttribute("href") === "#" + v ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
}
addEventListener("hashchange", route);

/* ---------- auth ---------- */
const savedEmail = lget("cs-email");
if (savedEmail) $("#loginEmail").value = savedEmail;
$("#loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  const email = $("#loginEmail").value.trim(), pass = $("#loginPass"), st = $("#loginStatus"), btn = $("#loginBtn");
  btn.disabled = true; st.textContent = "Signing in…";
  const { data, error } = await sb.auth.signInWithPassword({ email, password: pass.value });
  btn.disabled = false; pass.value = "";
  if (error) { st.textContent = /invalid/i.test(error.message) ? "Wrong email or password." : "Couldn't sign in: " + error.message; return; }
  lset("cs-email", email); st.textContent = "";
  if (!signedIn && data.session) { signedIn = true; route(); start(data.session); }
});
$("#signOut").addEventListener("click", async () => { await sb.auth.signOut(); location.reload(); });

/* ---------- brand chips ---------- */
const inBrand = x => brand === "all" || x.brand === brand;
function renderChips() {
  $("#brandChips").innerHTML = [{ id: "all", name: "Both brands", c: "#888" }, ...BRANDS].map(b => `<button class="chip" data-b="${b.id}" aria-pressed="${brand === b.id}"><i style="background:${b.c}"></i>${esc(b.name)}</button>`).join("");
  const cur = $("#upBrand").value || (brand !== "all" ? brand : BRANDS[0].id);
  $("#upBrand").innerHTML = BRANDS.map(b => `<option value="${b.id}" ${cur === b.id ? "selected" : ""}>${esc(b.name)}</option>`).join("");
}
$("#brandChips").addEventListener("click", e => { const b = e.target.closest("[data-b]"); if (!b) return; brand = b.dataset.b; lset("cs-brand", brand); if (brand !== "all") $("#upBrand").value = brand; renderAll(); });

/* ---------- upload ---------- */
const sheet = $("#sheet"), file = $("#file");
sheet.addEventListener("click", e => { const rm = e.target.closest("[data-rm]"); if (rm) { const [p] = pending.splice(+rm.dataset.rm, 1); URL.revokeObjectURL(p.url); renderSheet(); return; } file.click(); });
sheet.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); file.click(); } });
file.addEventListener("change", () => { addFiles(file.files); file.value = ""; });
["dragenter", "dragover"].forEach(t => sheet.addEventListener(t, e => { e.preventDefault(); sheet.classList.add("drag"); }));
["dragleave", "drop"].forEach(t => sheet.addEventListener(t, e => { e.preventDefault(); sheet.classList.remove("drag"); }));
sheet.addEventListener("drop", e => addFiles(e.dataTransfer.files));
function addFiles(list) {
  for (const f of list) {
    if (!/^(image|video)\//.test(f.type)) continue;
    pending.push({ f, url: URL.createObjectURL(f) });
  }
  renderSheet();
}
function renderSheet() {
  sheet.querySelectorAll(".frame").forEach(n => n.remove());
  $("#sheetEmpty").hidden = pending.length > 0;
  sheet.insertAdjacentHTML("beforeend", pending.map((p, i) => `<div class="frame">${/^video/.test(p.f.type) ? `<video src="${p.url}" muted playsinline></video><span>${p.f.size > ONLINE_MAX ? "From Mac" : "Video"}</span>` : `<img src="${p.url}" alt="">`}<button type="button" data-rm="${i}" aria-label="Remove">×</button></div>`).join(""));
}
$("#upBrand").addEventListener("change", renderStd);
$("#upGoal").addEventListener("change", renderStd);
function renderStd() {
  const c = S.brands[$("#upBrand").value] || {}, f = $("#upGoal").value;
  $("#stdPreview").textContent = c.standard_prompt || "No standard prompt yet. Set one under Brand setup.";
  $("#fmtPreview").textContent = f === "auto" ? "Claude picks the format, then follows that format's prompt from Brand setup." : (c[`prompt_${f}`] || "").trim() || "No prompt saved for this format yet, so the built-in one is used. See Brand setup.";
}

// Upload one file to the media bucket. Small files go in one request; bigger ones (videos) use
// Supabase's resumable upload in 6 MB pieces, which survives a flaky connection and shows progress.
// There's no size limit here: the only cap is the one the Supabase project itself allows.
const MB = 1024 * 1024;
// The Supabase Free plan refuses files over 50 MB. Bigger files stay on the Mac: the site sends only
// their name, size and a still frame, and the Mac worker takes the file from its Content Studio folder.
const ONLINE_MAX = 50 * MB;
const waitingFile = u => /^Waiting for /.test(u.last_error || "");
const MAC_FOLDER = "Content Studio folder in your Mac's home folder";
function uploadMedia(path, f, onPct) {
  const tooBig = e => /maximum allowed size|too large|413/i.test(String(e?.message || e) + " " + (e?.originalResponse?.getStatus?.() || e?.statusCode || ""))
    ? new Error(`${f.name} (${(f.size / MB).toFixed(1)} MB) is bigger than your Supabase project accepts. The Free plan caps each file at 50 MB; on Pro, raise the global file size limit under Storage → Settings.`)
    : e;
  if (f.size <= 6 * MB) return sb.storage.from("media").upload(path, f, { contentType: f.type, upsert: false }).then(({ error }) => { if (error) throw tooBig(error); });
  return sb.auth.getSession().then(({ data: { session } }) => new Promise((resolve, reject) => {
    const up = new tus.Upload(f, {
      endpoint: SUPABASE_URL.replace(/\.supabase\.co\/?$/, ".storage.supabase.co") + "/storage/v1/upload/resumable",
      retryDelays: [0, 3000, 5000, 10000, 20000],
      headers: { authorization: `Bearer ${session?.access_token}`, apikey: SUPABASE_ANON_KEY, "x-upsert": "false" },
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      metadata: { bucketName: "media", objectName: path, contentType: f.type, cacheControl: "3600" },
      chunkSize: 6 * MB, // Supabase requires exactly 6 MB
      onProgress: (sent, total) => onPct?.(Math.floor(sent / total * 100)),
      onError: e => reject(tooBig(e)),
      onSuccess: () => resolve(),
    });
    up.start();
  }));
}

// Grab a still frame from a video so Claude can see what's in it (Claude reads images, not video).
function posterFrame(file) {
  return new Promise(resolve => {
    const v = document.createElement("video"), url = URL.createObjectURL(file);
    const done = b => { clearTimeout(t); URL.revokeObjectURL(url); resolve(b); };
    const t = setTimeout(() => done(null), 8000);
    v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
    v.onloadedmetadata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 2); };
    v.onseeked = () => {
      try {
        const w = Math.min(1080, v.videoWidth || 1080), h = Math.round(w * (v.videoHeight || 1920) / (v.videoWidth || 1080));
        const c = document.createElement("canvas"); c.width = w; c.height = h;
        c.getContext("2d").drawImage(v, 0, 0, w, h);
        c.toBlob(b => done(b), "image/jpeg", 0.85);
      } catch { done(null); }
    };
    v.onerror = () => done(null);
  });
}
// Poll one row until done(row) is true, or give up after ~7 minutes.
async function waitFor(table, id, done) {
  for (let t = 0; t < 140; t++) {
    await sleep(3000);
    const { data } = await sb.from(table).select("*").eq("id", id).maybeSingle();
    if (data && done(data)) return data;
  }
  return null;
}
$("#upForm").addEventListener("submit", async e => {
  e.preventDefault();
  if (!pending.length) return toast("Add at least one photo or video");
  const now = e.submitter?.value === "now";
  const btns = [$("#upBtn"), $("#genBtn")], st = $("#upStatus"); btns.forEach(b => b.disabled = true);
  const b = $("#upBrand").value, out = [];
  try {
    for (let i = 0; i < pending.length; i++) {
      const f = pending[i].f; st.textContent = `Uploading ${i + 1} of ${pending.length}…`;
      const ext = (f.name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "bin";
      const path = `${b}/${new Date().toISOString().slice(0, 10)}/${uid()}.${ext}`;
      const onMac = f.size > ONLINE_MAX;
      if (!onMac) await uploadMedia(path, f, pct => { st.textContent = `Uploading ${i + 1} of ${pending.length}… ${pct}%`; });
      // a file kept on the Mac has no url until the Mac worker finds it and puts a smaller copy online
      const asset = onMac ? { path, url: "", local: true, contentType: f.type, name: f.name, size: f.size }
        : { path, url: sb.storage.from("media").getPublicUrl(path).data.publicUrl, contentType: f.type, name: f.name, size: f.size };
      if (f.type.startsWith("video/")) {
        const frame = await posterFrame(f);
        if (frame) {
          const pPath = path.replace(/\.[^.]+$/, "") + "-poster.jpg";
          const { error: pe } = await sb.storage.from("media").upload(pPath, frame, { contentType: "image/jpeg" });
          if (!pe) { asset.posterPath = pPath; asset.poster = sb.storage.from("media").getPublicUrl(pPath).data.publicUrl; }
        }
      }
      out.push(asset);
    }
    const { data: row, error } = await sb.from("uploads").insert({ brand: b, prompt: $("#upPrompt").value.trim(), format: $("#upGoal").value, assets: out, created_by: me, priority: now ? "now" : "queue" }).select("id").single();
    if (error) throw error;
    pending.forEach(p => URL.revokeObjectURL(p.url)); pending = []; renderSheet(); $("#upPrompt").value = "";
    await loadTable("uploads"); renderUploads();
    const onMac = out.filter(a => a.local).map(a => `"${a.name}"`);
    if (onMac.length) st.textContent = `Saved. ${onMac.join(", ")} ${onMac.length > 1 ? "are" : "is"} over 50 MB, so ${onMac.length > 1 ? "they stay" : "it stays"} on your Mac: put ${onMac.length > 1 ? "them" : "it"} in the ${MAC_FOLDER}. Your Mac drafts the post once ${onMac.length > 1 ? "they're" : "it's"} there.`;
    else if (!now) { st.textContent = ""; toast(macOnline() ? "Uploaded. Your Mac is drafting it now; it'll appear under Review." : "Uploaded. It's drafted as soon as your Mac is on."); }
    else if (!macOnline()) st.textContent = "Saved. Your Mac is offline, so it'll be drafted as soon as your Mac is on and awake.";
    else {
      st.textContent = "Your Mac is writing the draft with Claude Code… usually about a minute.";
      const u = await waitFor("uploads", row.id, r => r.status === "drafted" || (r.status === "queued" && r.last_error));
      if (u?.status === "drafted") { st.textContent = ""; revStatus = "review"; await loadTable("drafts"); renderAll(true); location.hash = "#review"; toast("Draft ready to review."); }
      else if (u?.last_error) st.textContent = "Couldn't draft it: " + u.last_error + " It's back in the queue and will be retried.";
      else st.textContent = "Still writing. It'll show up under Review when it's done.";
    }
  } catch (err) {
    st.textContent = "Upload failed: " + (err?.message || "try again");
    const paths = out.flatMap(a => [a.path, a.posterPath].filter(Boolean));
    if (paths.length) sb.storage.from("media").remove(paths); // don't leave orphans behind
  }
  btns.forEach(x => x.disabled = false);
});
function renderUploads() {
  const l = S.uploads.filter(inBrand).slice(0, 12);
  $("#upList").innerHTML = l.length ? l.map(u => {
    const a = (u.assets || [])[0], n = (u.assets || []).length;
    return `<div class="item">${a && !isVid(a) ? `<img class="thumb" src="${esc(safeUrl(a.url))}" alt="">` : `<div class="thumb"></div>`}<div><strong>${esc(bname(u.brand))}</strong> · ${n} file${n === 1 ? "" : "s"}<div class="note">${esc((u.prompt || "No brief").slice(0, 90))}</div></div>${u.last_error && u.status === "queued" ? (waitingFile(u) ? `<div class="note">${esc(u.last_error)}</div>` : `<div class="err">Last try failed: ${esc(u.last_error)}</div>`) : ""}</div><span class="tag ${esc(u.status)}">${{ queued: waitingFile(u) ? "Waiting for file" : u.last_error ? "Retrying soon" : macOnline() ? "Up next" : "Waiting for Mac", generating: "Writing…", drafted: "Drafted" }[u.status] || esc(u.status)}</span></div>`;
  }).join("") : `<p class="note">No batches yet.</p>`;
}

/* ---------- review ---------- */
const inTab = (d, k) => d.status === k || (k === "changes" && d.status === "rewriting") || (k === "approved" && d.status === "posting");
// Post results are plain text from the Mac; turn the links in them into clickable links.
const linkify = t => esc(t).replace(/https:\/\/[^\s<]+/g, u => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`).replace(/\n/g, "<br>");
const RS = [["review", "To review"], ["changes", "Changes requested"], ["approved", "Approved"], ["posted", "Posted"], ["rejected", "Rejected"]];
function renderDrafts() {
  const mine = S.drafts.filter(inBrand);
  $("#revFilters").innerHTML = RS.map(([k, n]) => `<button class="chip" data-rs="${k}" aria-pressed="${revStatus === k}">${n} (${mine.filter(d => inTab(d, k)).length})</button>`).join("");
  const l = mine.filter(d => inTab(d, revStatus));
  $("#drafts").innerHTML = l.length ? l.map(draftCard).join("") : `<p class="note">Nothing here. ${revStatus === "review" ? "New drafts appear after the scheduled run." : ""}</p>`;
  const n = S.drafts.filter(d => d.status === "review").length; $("#nReview").hidden = !n; $("#nReview").textContent = n;
}
const thread = cs => (cs || []).length ? `<div class="thread">${cs.map(c => `<div><div class="who">${esc(c.by)} · ${esc(when(c.at))}</div>${esc(c.text)}</div>`).join("")}</div>` : "";
function draftCard(d) {
  const p = d.platforms || {}, ro = ["posted", "rewriting", "posting"].includes(d.status);
  const manual = (S.brands[d.brand] || {}).mode === "manual";
  return `<article class="draft ${esc(d.status)}" data-id="${esc(d.id)}">
  <div><div class="strip">${(d.assets || []).map(media).join("") || "<div></div>"}</div>
    <div class="facts" style="margin-top:10px"><span>${esc(bname(d.brand))}</span><span>${esc(d.format || "post")}</span><span>Revision ${esc(d.revision || 1)}</span><span>${esc(when(d.updated_at))}</span></div>
    ${d.status === "rewriting" ? `<p><span class="tag rewriting">Claude is rewriting this…</span></p>` : ""}
    ${d.last_error && d.status === "changes" ? `<p class="err">Last rewrite failed: ${esc(d.last_error)}</p>` : ""}
    ${d.status === "posting" ? `<p><span class="tag rewriting">Your Mac is posting this…</span></p>` : ""}
    ${d.last_error && d.status === "approved" ? `<p class="err">Posting problem: ${esc(d.last_error)}</p>` : ""}
    ${d.status === "approved" && !d.last_error ? `<p class="note">${manual ? "This brand is set to hold approved posts: post it yourself, then press Mark as posted." : d.scheduled_for && new Date(d.scheduled_for) > new Date() ? "Your Mac posts it on " + esc(new Date(d.scheduled_for).toLocaleString()) + "." : macOnline() ? "Your Mac is about to post it." : "Posts as soon as your Mac is on."}</p>` : ""}
    ${d.post_result ? `<p class="note">${linkify(d.post_result)}</p>` : ""}</div>
  <div><h3>${esc(d.title || "Untitled draft")}</h3>
    <label>Instagram caption</label><textarea data-f="ig_caption" rows="6" ${ro ? "readonly" : ""}>${esc(d.ig_caption)}</textarea>
    <label>TikTok caption</label><textarea data-f="tiktok_caption" rows="4" ${ro ? "readonly" : ""}>${esc(d.tiktok_caption)}</textarea>
    <div class="row" style="margin-top:10px"><label class="row" style="margin:0"><input type="checkbox" data-p="instagram" ${p.instagram !== false ? "checked" : ""} ${ro ? "disabled" : ""} style="width:20px;min-height:20px"> Instagram</label><label class="row" style="margin:0"><input type="checkbox" data-p="tiktok" ${p.tiktok !== false ? "checked" : ""} ${ro ? "disabled" : ""} style="width:20px;min-height:20px"> TikTok</label></div>
    <label>Post at (blank = as soon as it's approved)</label><input type="datetime-local" data-f="scheduled_for" value="${esc(toLocalInput(d.scheduled_for))}" ${ro ? "readonly" : ""}>
    ${thread(d.comments)}
    ${ro ? "" : `<label>Comment for Claude</label><textarea data-c rows="2" placeholder="e.g. Shorter hook, mention the restock date, lose the third hashtag."></textarea>
    <div class="row" style="margin-top:10px">${d.status === "approved" ? `${d.last_error ? `<button class="btn ok" data-act="retrypost">Try posting again</button>` : ""}${manual || d.last_error ? `<button class="btn" data-act="posted">Mark as posted</button>` : ""}` : `<button class="btn ok" data-act="approved">Approve</button>`}<button class="btn" data-act="rewrite">Rewrite now</button><button class="btn" data-act="changes">Request changes</button><button class="btn" data-act="save">Save edits</button><button class="btn" data-act="rejected">Reject</button></div>`}
  </div></article>`;
}
$("#revFilters").addEventListener("click", e => { const b = e.target.closest("[data-rs]"); if (b) { revStatus = b.dataset.rs; renderDrafts(); } });
$("#drafts").addEventListener("click", async e => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const card = b.closest(".draft"), d = S.drafts.find(x => x.id === card.dataset.id); if (!d) return;
  const c = card.querySelector("[data-c]").value.trim(), act = b.dataset.act;
  if ((act === "changes" || act === "rewrite") && !c) return toast("Write what to change first");
  const now = new Date().toISOString();
  const upd = {
    ig_caption: card.querySelector("[data-f=ig_caption]").value,
    tiktok_caption: card.querySelector("[data-f=tiktok_caption]").value,
    scheduled_for: fromLocalInput(card.querySelector("[data-f=scheduled_for]").value),
    platforms: { instagram: card.querySelector("[data-p=instagram]").checked, tiktok: card.querySelector("[data-p=tiktok]").checked },
    updated_at: now
  };
  if (c) upd.comments = [...(d.comments || []), { by: me, text: c, at: now }];
  if (act !== "save") upd.status = act === "rewrite" ? "changes" : act === "retrypost" ? "approved" : act;
  if (act === "approved" || act === "retrypost") { upd.last_error = null; upd.claimed_at = null; }
  if (act === "posted") upd.posted_at = now;
  if (act === "changes" || act === "rewrite") { upd.priority = act === "rewrite" ? "now" : "queue"; upd.last_error = null; upd.claimed_at = null; }
  if (act === "approved") upd.approved_at = now;
  b.disabled = true;
  const { error } = await sb.from("drafts").update(upd).eq("id", d.id);
  if (error) { toast("Couldn't save: " + error.message); b.disabled = false; return; }
  if (act === "rewrite") toast(macOnline() ? "Your Mac is rewriting it… usually about a minute." : "Saved. Your Mac is offline, so it's rewritten once your Mac is on.");
  else if (act === "changes") toast(macOnline() ? "Sent back. Your Mac is rewriting it now." : "Sent back. It's rewritten once your Mac is on.");
  else if (act === "approved" || act === "retrypost") {
    const manual = (S.brands[d.brand] || {}).mode === "manual", later = upd.scheduled_for && new Date(upd.scheduled_for) > new Date();
    toast(manual ? "Approved. This brand holds posts for you to post by hand." : later ? "Approved. Your Mac posts it at the scheduled time." : macOnline() ? "Approved. Your Mac is posting it now." : "Approved. It posts as soon as your Mac is on.");
  }
  else toast({ posted: "Marked as posted.", rejected: "Rejected.", save: "Saved." }[act]);
  await loadTable("drafts"); renderDrafts(); renderAds();
});

/* ---------- ads ---------- */
const AS = [["requested", "Being drafted"], ["review", "To approve"], ["changes", "Changes requested"], ["approved", "Approved"], ["launched", "Live / done"]];
function renderAds() {
  const ok = S.drafts.filter(d => inBrand(d) && (d.status === "approved" || d.status === "posted"));
  $("#adFrom").innerHTML = ok.length ? ok.map(d => `<option value="${esc(d.id)}">${esc(bname(d.brand))}: ${esc(d.title || "Untitled")}</option>`).join("") : `<option value="">No approved posts yet</option>`;
  const mine = S.ads.filter(inBrand);
  $("#adFilters").innerHTML = AS.map(([k, n]) => `<button class="chip" data-as="${k}" aria-pressed="${adStatus === k}">${n} (${mine.filter(a => a.status === k).length})</button>`).join("");
  const l = mine.filter(a => a.status === adStatus);
  $("#adList").innerHTML = l.length ? l.map(adCard).join("") : `<p class="note">No tests in this state.</p>`;
  const n = S.ads.filter(a => a.status === "review").length; $("#nAds").hidden = !n; $("#nAds").textContent = n;
}
function adCard(a) {
  return `<article class="draft" style="grid-template-columns:minmax(0,1fr)" data-id="${esc(a.id)}">
  <div class="row" style="justify-content:space-between"><h3>${esc(a.title || a.variable || "A/B test")}</h3><span class="tag ${esc(a.status)}">${esc(a.status)}</span></div>
  <div class="facts"><span>${esc(bname(a.brand))}</span><span>Testing: ${esc(a.variable)}</span><span>SGD ${esc(a.budget_per_day)}/day</span><span>${esc(a.days)} days</span><span>Objective: ${esc(a.objective || "Claude to suggest")}</span><span>Audience: ${esc(a.audience || "Claude to suggest")}</span></div>
  ${(a.variants || []).length ? `<div class="variants">${a.variants.map(v => `<div class="var">${v.asset ? media(v.asset) : ""}<b>${esc(v.label)}</b><p class="cap">${esc(v.primaryText)}</p><div class="note"><strong>${esc(v.headline)}</strong> · CTA: ${esc(v.cta)}${v.audience ? " · " + esc(v.audience) : ""}</div></div>`).join("")}</div>` : `<p class="note">${a.status === "requested" ? "Claude drafts the variants on the next run." : ""} ${esc(a.note || "")}</p>`}
  ${a.result ? `<p><strong>Result:</strong> ${esc(a.result)}</p>` : ""}
  ${thread(a.comments)}
  ${a.status === "review" || a.status === "changes" ? `<label>Comment for Claude</label><textarea data-c rows="2"></textarea><div class="row" style="margin-top:10px"><button class="btn ok" data-ad="approved">Approve and launch</button><button class="btn" data-ad="changes">Request changes</button></div>` : ""}
  </article>`;
}
$("#adFilters").addEventListener("click", e => { const b = e.target.closest("[data-as]"); if (b) { adStatus = b.dataset.as; renderAds(); } });
$("#adReq").addEventListener("submit", async e => {
  e.preventDefault();
  const d = S.drafts.find(x => x.id === $("#adFrom").value); if (!d) return toast("Approve a post first, then test it as an ad");
  const { error } = await sb.from("adtests").insert({ brand: d.brand, draft_id: d.id, title: d.title || "", variable: $("#adVar").value, budget_per_day: +$("#adBudget").value, days: +$("#adDays").value, note: $("#adNote").value.trim() });
  if (error) return toast("Couldn't save: " + error.message);
  $("#adNote").value = ""; adStatus = "requested"; toast("Test requested"); await loadTable("adtests"); renderAds();
});
$("#adList").addEventListener("click", async e => {
  const b = e.target.closest("[data-ad]"); if (!b) return;
  const card = b.closest("[data-id]"), a = S.ads.find(x => x.id === card.dataset.id); if (!a) return;
  const c = card.querySelector("[data-c]").value.trim(); if (b.dataset.ad === "changes" && !c) return toast("Write what to change first");
  const now = new Date().toISOString(), upd = { status: b.dataset.ad, updated_at: now };
  if (c) upd.comments = [...(a.comments || []), { by: me, text: c, at: now }];
  if (b.dataset.ad === "approved") upd.approved_at = now;
  b.disabled = true;
  const { error } = await sb.from("adtests").update(upd).eq("id", a.id);
  if (error) { toast("Couldn't save: " + error.message); b.disabled = false; return; }
  toast(b.dataset.ad === "approved" ? "Approved. Claude launches it on the next run." : "Sent back to Claude.");
  await loadTable("adtests"); renderAds();
});

/* ---------- setup ---------- */
const FIELDS = [["standard_prompt", "Standard prompt", "textarea", 8, "Who we are, who we sell to, tone, what to always/never say, emoji use, CTA style, caption length…"], ...[["reel", "Reels"], ["carousel", "Carousel posts"], ["single", "Single posts"], ["story", "Stories"]].map(([f, n]) => [`prompt_${f}`, `Standard prompt for ${n.toLowerCase()}`, "textarea", 6, `Blank uses the built-in ${n.toLowerCase()} prompt.`]), ["voice", "Voice in three words", "input", 0, "e.g. hyped, trustworthy, local"], ["hashtags", "Always-use hashtags", "input", 0, "#hypebaysg #sneakerssg"], ["ig_handle", "Instagram account", "input", 0, "@handle"], ["tiktok_handle", "TikTok account", "input", 0, "@handle"], ["mode", "After approval", "select", 0, [["post", "Post automatically (from your Mac)"], ["manual", "Hold. I'll post by hand."]]], ["tiktok_mode", "TikTok posting", "select", 0, [["inbox", "Send to my TikTok inbox to finish in the app"], ["direct", "Post directly (after TikTok approves the app)"]]]];
function connLine(id) {
  const c = S.worker?.connections || {}, ig = c.instagram?.[id], tt = c.tiktok?.[id];
  const how = "On your Mac, in Terminal: <code>cd ~/content-studio-worker && node studio-worker.mjs connect-";
  return `<div class="note" style="margin-top:12px"><strong>Connected on your Mac</strong><br>
    Instagram: ${ig ? esc(ig) : `not connected. ${how}instagram</code>`}<br>
    TikTok: ${tt ? esc(tt) : `not connected. ${how}tiktok ${esc(id)}</code>`}</div>`;
}
function renderSetup() {
  $("#setupForms").innerHTML = BRANDS.map(b => {
    const c = S.brands[b.id] || {};
    return `<form class="panel" style="--c:${b.c}" data-brand="${b.id}"><h3>${esc(b.name)}</h3>${FIELDS.map(([k, n, t, r, ph]) => `<label for="${b.id}-${k}">${n}</label>` + (t === "textarea" ? `<textarea id="${b.id}-${k}" name="${k}" rows="${r}" placeholder="${esc(ph)}">${esc(c[k])}</textarea>` : t === "select" ? `<select id="${b.id}-${k}" name="${k}">${ph.map(([v, n], i) => `<option value="${v}" ${(c[k] || ph[0][0]) === v ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>` : `<input id="${b.id}-${k}" name="${k}" value="${esc(c[k])}" placeholder="${esc(ph)}">`)).join("")}
    ${connLine(b.id)}
    <div class="row" style="margin-top:14px"><button class="btn pri" type="submit">Save ${esc(b.name)}</button><span class="note">${c.updated_at ? "Saved " + esc(when(c.updated_at)) : "Not saved yet"}</span></div></form>`;
  }).join("");
}
$("#setupForms").addEventListener("submit", async e => {
  e.preventDefault();
  const f = e.target, data = { id: f.dataset.brand, name: bname(f.dataset.brand), updated_at: new Date().toISOString() };
  FIELDS.forEach(([k]) => data[k] = f.elements[k].value.trim());
  const { error } = await sb.from("brands").upsert(data);
  if (error) return toast("Couldn't save: " + error.message);
  toast("Saved"); await loadTable("brands"); renderAll(true);
});

/* ---------- data ---------- */
const typingIn = sel => document.activeElement?.closest?.(sel);
function renderMac() {
  const el = $("#macStatus"), on = macOnline(); el.hidden = !signedIn; el.classList.toggle("on", on);
  el.querySelector("span").textContent = on ? (S.worker.detail && S.worker.detail !== "Idle" ? "Mac: " + S.worker.detail.toLowerCase() : "Mac online") : "Mac offline";
  el.title = on ? "Claude Code on " + (S.worker.host || "your Mac") + " is drafting posts." : S.worker ? "Last seen " + new Date(S.worker.last_seen).toLocaleString() + ". Drafts wait in the queue until your Mac is on." : "The Mac worker isn't set up yet. See the README.";
}
setInterval(() => signedIn && renderMac(), 30_000);
function renderAll(force) { renderMac(); renderChips(); renderStd(); renderUploads(); if (force || !typingIn("#drafts")) renderDrafts(); if (force || !typingIn("#adList,#adReq")) renderAds(); if (force || !typingIn("#setupForms")) renderSetup(); }
const Q = {
  brands: () => sb.from("brands").select("*"),
  uploads: () => sb.from("uploads").select("*").order("created_at", { ascending: false }).limit(200),
  drafts: () => sb.from("drafts").select("*").order("updated_at", { ascending: false }).limit(300),
  adtests: () => sb.from("adtests").select("*").order("updated_at", { ascending: false }).limit(200),
  worker_status: () => sb.from("worker_status").select("*").eq("id", "mac").maybeSingle()
};
async function loadTable(t) {
  const { data, error } = await Q[t]();
  if (error) throw error;
  if (t === "brands") { S.brands = {}; data.forEach(r => S.brands[r.id] = r); }
  else if (t === "worker_status") S.worker = data;
  else S[t === "adtests" ? "ads" : t] = data;
}
let liveTimer;
async function start(session) {
  me = session.user.email || "You";
  try {
    await Promise.all(Object.keys(Q).map(loadTable));
    if (!Object.keys(S.brands).length) banner("Signed in as " + me + ", but this email isn't on the allow list yet. Add it to allowed_users in Supabase (see README).");
    else banner("");
  } catch (err) { banner("Couldn't load the studio: " + (err?.message || "network error")); }
  renderAll(true);
  // live updates: refresh a table whenever it changes (debounced)
  const dirty = new Set();
  sb.channel("studio").on("postgres_changes", { event: "*", schema: "public" }, p => {
    dirty.add(p.table); clearTimeout(liveTimer);
    liveTimer = setTimeout(async () => { const ts = [...dirty]; dirty.clear(); try { await Promise.all(ts.filter(t => Q[t]).map(loadTable)); renderAll(); } catch { } }, 400);
  }).subscribe();
}

renderChips(); route();
const { data: { session } } = await sb.auth.getSession();
signedIn = !!session; route();
if (session) start(session);
sb.auth.onAuthStateChange((ev, s) => {
  if (ev === "SIGNED_IN" && !signedIn && s) { signedIn = true; route(); start(s); }
  if (ev === "SIGNED_OUT") { signedIn = false; route(); }
});
