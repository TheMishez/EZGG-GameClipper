// EZGG Studio: the advanced editor tab. A multi-track timeline (video, titles, music)
// with per-clip zoom / colour / fades, a canvas you pick (16:9, 9:16, 1:1) and
// export presets for YouTube, Shorts, TikTok, Reels, X and Discord.
// Preview runs in the page; the export is rendered by the recorder on the GPU.
// Shares helpers with main.js ($, $$, h, rec, invoke, convertFileSrc, toast, fmtTime, clips, S, outDir, loadClips).

const ST_PRESETS = {
  yt1080: { group: "YouTube", label: "YouTube 1080p60", canvas: "16:9", short: 1080, fps: 60, kbps: 16000, note: "The standard upload: 1920×1080, up to 60 fps, 16 Mbps." },
  yt1440: { group: "YouTube", label: "YouTube 1440p60", canvas: "16:9", short: 1440, fps: 60, kbps: 30000, note: "Upscaled to 1440p. YouTube tends to keep 1440p+ uploads at higher quality, so they usually look cleaner, even from 1080p footage." },
  yt4k: { group: "YouTube", label: "YouTube 4K60", canvas: "16:9", short: 2160, fps: 60, kbps: 60000, note: "3840×2160. Biggest file, slowest export." },
  shorts: { group: "Vertical", label: "YouTube Shorts", canvas: "9:16", short: 1080, fps: 60, kbps: 16000, max: 180, note: "1080×1920 vertical. Shorts can be up to 3 minutes." },
  tiktok: { group: "Vertical", label: "TikTok", canvas: "9:16", short: 1080, fps: 60, kbps: 12000, note: "1080×1920 vertical, up to 60 fps." },
  reels: { group: "Vertical", label: "Instagram Reels", canvas: "9:16", short: 1080, fps: 30, kbps: 8000, note: "1080×1920 at up to 30 fps." },
  x: { group: "Other", label: "X / Twitter", canvas: "16:9", short: 1080, fps: 60, kbps: 12000, max: 140, note: "1080p at up to 60 fps. Free accounts can post up to 2:20." },
  discord10: { group: "Other", label: "Discord (under 10 MB)", short: 720, fps: 60, targetMB: 9.5, note: "720p, squeezed to fit the free upload limit." },
  discord50: { group: "Other", label: "Discord Nitro (under 50 MB)", short: 1080, fps: 60, targetMB: 48, note: "1080p, fits Nitro's limit." },
  custom: { group: "Other", label: "Custom", note: "Pick resolution, frame rate and bitrate yourself." },
};
const ST_CANVAS = { "16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1 };
const ST_TRACKED_CALLOUT = { text: "▼ Player", style: "box", pos: "custom", size: 4, color: "#fcc800" };
const ST_TITLES = [
  { label: "Title", text: "MY TITLE", pos: "center", size: 10, style: "outline", color: "#ffffff", animIn: "pop", animOut: "fade" },
  { label: "Caption", text: "Caption text", pos: "bottom", size: 6, style: "box", color: "#ffffff", animIn: "fade", animOut: "fade" },
  { label: "Top banner", text: "ACE ON MIRAGE", pos: "top", size: 7, style: "outline", color: "#fcc800", font: "Impact", bold: false, animIn: "slide_up", animOut: "fade" },
  { label: "Big hype", text: "NO WAY", pos: "center", size: 16, style: "outline", color: "#ff3b3b", font: "Impact", bold: false, animIn: "bounce", animOut: "pop" },
  { label: "Lower third", text: "Mishez · 3K on B site", pos: "custom", x: 0.27, y: 0.84, size: 5, style: "box", color: "#ffffff", boxColor: "#fcc800", boxAlpha: 0.85, animIn: "slide_left", animOut: "fade" },
  { label: "Typewriter", text: "when the AWP hits different…", pos: "bottom", size: 6, style: "shadow", color: "#ffffff", font: "Consolas", animIn: "typewriter", animOut: "fade" },
  { label: "Kill feed", text: "You  ▸  Enemy", pos: "top", size: 5, style: "killfeed", color: "#ffffff", animIn: "slide_left", animOut: "fade", dur: 4 },
  { label: "End card", text: "THANKS FOR WATCHING\nSubscribe for more clips", pos: "center", size: 8, style: "card", color: "#ffffff", boxAlpha: 0.75, animIn: "fade", animOut: "none", dur: 4, atEnd: true },
];
const ST_FONTS = ["Segoe UI", "Impact", "Arial Black", "Bahnschrift", "Trebuchet MS", "Verdana", "Georgia", "Consolas", "Comic Sans MS", "Segoe Script"];
const ST_ANIM_IN = [["none", "None"], ["fade", "Fade"], ["pop", "Pop"], ["slide_up", "Slide up"], ["slide_left", "Slide in"], ["bounce", "Bounce"], ["typewriter", "Typewriter"]];
const ST_ANIM_OUT = [["none", "None"], ["fade", "Fade"], ["slide_down", "Slide down"], ["pop", "Pop"]];

let st = null; // studio project
const stUi = { rate: 1, tool: "select", ovEls: new Map(), peaks: new Map(), duckG: 1, pps: 40, sel: null, playing: false, t: 0, t0: 0, clock0: 0, idx: 0, raf: 0, ovSlot: null, ovSrc: "", maps: new Map(), undo: [], redo: [], drag: null, audio: new Map(), thumbs: new Map(), saveT: 0, binTab: "clips", file: "", revision: 0, savedRevision: 0, saveChain: Promise.resolve(), multi: [] };
let edTab = "simple";

const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ST_TRANS = [
  ["dissolve", "Cross dissolve", "◐"], ["dip_black", "Dip to black", "●"], ["dip_white", "Flash white", "○"], ["dip_amber", "Amber light leak", "☀"], ["zoom", "Zoom punch", "⊕"],
  ["whip_left", "Whip pan left", "⇇"], ["whip_right", "Whip pan right", "⇉"],
  ["push_left", "Push left", "←"], ["push_right", "Push right", "→"], ["push_up", "Push up", "↑"], ["push_down", "Push down", "↓"],
  ["slide_left", "Slide in left", "⇠"], ["slide_right", "Slide in right", "⇢"],
  ["wipe_left", "Wipe left", "◧"], ["wipe_right", "Wipe right", "◨"], ["wipe_up", "Wipe up", "⬒"], ["wipe_down", "Wipe down", "⬓"],
];
const trName = (t) => (ST_TRANS.find((x) => x[0] === t) || [t, t])[1];
// how the sound goes across a transition: cross (smooth, equal power) | dip (out, then in) | cut (switches in the middle)
const stTrAudioMode = (tr) => tr?.audio || (tr?.type?.startsWith("dip") ? "dip" : "cross");
function stTrAudio(tr, p, incoming) {
  const m = stTrAudioMode(tr);
  if (m === "cut") return incoming ? (p >= 0.5 ? 1 : 0) : (p < 0.5 ? 1 : 0);
  if (m === "dip") return incoming ? Math.max(0, 2 * p - 1) : Math.max(0, 1 - 2 * p);
  return incoming ? Math.sin(p * Math.PI / 2) : Math.cos(p * Math.PI / 2);
}

// output time <-> source time for a clip (constant speed or speed-ramp keyframes), same math as the exporter
function cMap(c) {
  const key = `${c.in}|${c.out}|${c.speed}|${c.freeze || 0}|${JSON.stringify(c.ramp || [])}`;
  const hit = stUi.maps.get(c.id);
  if (hit && hit.key === key) return hit.m;
  const keys = (c.ramp || []).slice().sort((x, y) => x[0] - y[0]);
  let m;
  if (c.freeze > 0) {
    m = { dur: c.freeze, v: () => 0, src: () => c.in, out: () => 0 };
  } else if (!keys.length) {
    m = { dur: (c.out - c.in) / c.speed, v: () => c.speed, src: (o) => Math.min(c.out, c.in + o * c.speed), out: (sv) => (sv - c.in) / c.speed };
  } else {
    const V = (sv) => {
      if (sv <= keys[0][0]) return keys[0][1];
      if (sv >= keys.at(-1)[0]) return keys.at(-1)[1];
      let j = 1;
      while (keys[j][0] < sv) j++;
      const [a, b] = [keys[j - 1], keys[j]];
      return a[1] + (b[1] - a[1]) * (sv - a[0]) / Math.max(1e-9, b[0] - a[0]);
    };
    const hstep = 1 / 240, n = Math.ceil((c.out - c.in) / hstep) + 1;
    const outAt = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const s0 = c.in + i * hstep, s1 = Math.min(c.out, s0 + hstep);
      outAt[i + 1] = outAt[i] + Math.max(0, s1 - s0) / V((s0 + s1) / 2);
    }
    const dur = outAt[n];
    m = {
      dur, v: V,
      src: (o) => {
        if (o <= 0) return c.in;
        if (o >= dur) return c.out;
        let lo = 0, hi = n;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (outAt[mid] <= o) lo = mid; else hi = mid; }
        return Math.min(c.out, c.in + (lo + (o - outAt[lo]) / Math.max(1e-12, outAt[lo + 1] - outAt[lo])) * hstep);
      },
      out: (sv) => { const i = clamp((sv - c.in) / hstep, 0, n); const k = Math.floor(i); return outAt[k] + (outAt[Math.min(n, k + 1)] - outAt[k]) * (i - k); },
    };
  }
  stUi.maps.set(c.id, { key, m });
  return m;
}
const stClipFrameTime = (clip, sourceTime) => clip.reverse ? clip.in + clip.out - sourceTime : sourceTime;
const cOut = (c) => cMap(c).dur;
// where every clip sits on the timeline; transitions overlap the clip before with the clip after
function stTimes() {
  const n = st?.clips.length || 0, start = [], dur = [], tr = [];
  for (let i = 0; i < n; i++) dur.push(cOut(st.clips[i]));
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const c = st.clips[i];
    // Match the Windows exporter when loading projects with out-of-range transition lengths.
    const requested = c.tr?.type ? (c.tr.dur ?? 0.5) : 0;
    let d = i + 1 < n && requested >= 0.04
      ? Math.min(requested, 5, 0.45 * Math.min(dur[i], dur[i + 1])) : 0;
    if (d <= 0.02) d = 0;
    tr.push(d);
    start.push(acc);
    acc += dur[i] - d;
  }
  return { start, dur, tr, total: acc };
}
const stTotal = () => (st ? stTimes().total : 0);
const cStart = (i) => stTimes().start[i] || 0;
const fmtT = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`; };

function newStudio() {
  return { name: "My video", canvas: "16:9", fill: "crop", clips: [], titles: [], music: [], preset: "yt1080", custom: { short: 1080, fps: 60, mbps: 16 }, burnInputs: false,
    fadeStart: 0, fadeEnd: 0, fadeMusic: true, trackLocks: {} };
}
const stTrackDefaults = () => ({ game: { vol: 100, mute: false, solo: false }, mic: { vol: 100, mute: false, solo: false }, music: { vol: 100, mute: false, solo: false }, sfx: { vol: 100, mute: false, solo: false } });
// bring older projects up to date
function stMigrate(p) {
  p.overlays ??= []; p.markers ??= []; p.mix ??= stTrackDefaults(); p.trackLocks ??= {};
  p.fxr ??= [];
  for (const r of p.fxr) {
    for (const [key, value] of Object.entries(ST_FXR0)) r[key] ??= value;
  }
  p.cameraCuts?.sort((a, b) => a.t - b.t);
  p.subs ??= []; p.subWords ??= []; p.subStyle = { ...ST_SUBSTYLE0, ...(p.subStyle || {}) };
  p.duckSource ??= p.duck ? "mix" : "mic";
  p.duck ??= false; p.duckLevel ??= 30; p.cutFade ??= 0;
  p.duckThreshold ??= -30; p.duckAttack ??= 80; p.duckRelease ??= 450;
  for (const m of p.music) m.track ??= "music";
  for (const c of p.clips) { c.ramp ??= []; c.tr ??= null; c.slowAudio ??= "tape"; stClipDefaults(c); }
  for (const t of p.titles) { t.font ??= "Segoe UI"; t.bold ??= true; t.animIn ??= "none"; t.animOut ??= "none"; t.outline ??= "#000000"; t.outlineW ??= 1; t.boxColor ??= "#000000"; t.boxAlpha ??= 0.6; t.x ??= 0.5; t.y ??= 0.5; }
  return p;
}
// effective bus level 0..2 (solo / mute aware)
function stBus(name) {
  const mx = st.mix, anySolo = Object.values(mx).some((x) => x.solo);
  const b = mx[name];
  if (b.mute || (anySolo && !b.solo)) return 0;
  return b.vol / 100;
}
async function probeMedia(src, kind, signal) {
  if (kind === "image") return new Promise((res) => { const im = new Image(); im.onload = () => res({ dur: 0, w: im.naturalWidth, h: im.naturalHeight }); im.onerror = () => res(null); im.src = convertFileSrc(src); });
  return new Promise((res) => {
    const el = document.createElement("video");
    el.preload = "metadata";
    const finish = (result) => {
      signal?.removeEventListener("abort", abort);
      el.onloadedmetadata = el.onerror = null;
      stReleaseMedia(el);
      res(result);
    };
    const abort = () => finish(null);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    el.onloadedmetadata = () => finish({ dur: isFinite(el.duration) ? el.duration : 0, w: el.videoWidth || 16, h: el.videoHeight || 9 });
    el.onerror = abort;
    el.src = convertFileSrc(src);
  });
}
function probeDur(src, kind = "video") {
  return new Promise((res) => {
    const el = document.createElement(kind);
    el.preload = "metadata";
    el.onloadedmetadata = () => res(isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => res(0);
    el.src = convertFileSrc(src);
  });
}
function mkClip(src, name, dur, inT = 0, outT = null) {
  return { id: uid(), src, name, dur, in: inT, out: outT ?? dur, speed: 1, vol: 100, mute: false, zoom: 1, panX: 0.5, panY: 0.5, bright: 1, contrast: 1, sat: 1, fadeIn: 0, fadeOut: 0, fadeColor: "black", ramp: [], tr: null, slowAudio: "tape",
    color: { ...ST_GRADE0 }, fx: { ...ST_FX0 }, kills: (clips.find((x) => x.path === src)?.events || []).filter((e) => e.type === "kill").map((e) => e.t) };
}

// ---------------- tabs (Simple | Studio) ----------------
function editorTabs() {
  const tab = (id, label, sub) => h("button", { class: "edtab" + (edTab === id ? " on" : ""), onclick: () => { if (edTab === id) return; edTab = id; if (id === "studio") stImportFromSimple(); renderPage(); } }, h("b", {}, label), h("small", {}, sub));
  return h("div", { class: "edtabs" }, tab("simple", "Simple", "Quick trim & share"), tab("studio", "Studio", "Timeline, titles, music, YouTube / TikTok export"));
}
function stImportFromSimple() {
  if (!st) st = newStudio();
  if (st.clips.length || !ed?.segs?.length) return;
  st.clips = ed.segs.filter((g) => g.end).map((g) => ({ ...mkClip(g.src, g.name, g.end, g.start, g.end), speed: g.speed }));
  st.name = ed.name || st.name;
}

// ---------------- history + autosave ----------------
function stUpdateHistoryButtons() {
  const undo = $("#stUndo"), redo = $("#stRedo");
  if (undo) undo.disabled = !stUi.undo.length;
  if (redo) redo.disabled = !stUi.redo.length;
}
function stPush() {
  const snapshot = JSON.stringify(st);
  if (stUi.undo[stUi.undo.length - 1] === snapshot) return;
  stUi.undo.push(snapshot);
  if (stUi.undo.length > 100) stUi.undo.shift();
  stUi.redo.length = 0;
  stUpdateHistoryButtons();
}
function stUndo(redo = false) {
  const from = redo ? stUi.redo : stUi.undo, to = redo ? stUi.undo : stUi.redo;
  if (!from.length) return;
  to.push(JSON.stringify(st));
  if (to.length > 100) to.shift();
  st = JSON.parse(from.pop());
  stUi.sel = null;
  stUi.multi = [];
  stUi.drag = null;
  stUpdateHistoryButtons();
  stChanged(true);
  stSyncCanvasControls();
}
function stScheduleSave() {
  clearTimeout(stUi.saveT);
  stUi.saveT = setTimeout(() => { stSave().catch(() => {}); }, 800);
}
function stChanged(full = false) {
  stUi.revision++;
  st.cameraCuts?.sort((a, b) => a.t - b.t);
  stUpdateHistoryButtons();
  stStop();
  stSyncWebcams();
  stSyncInputs();
  stSetPreviewLimiter();
  stScheduleSave();
  if (full) { stRenderInspector(); stRenderBin(); }
  stDrawTimeline();
  stSeek(Math.min(stUi.t, stTotal()));
}
async function stSave() {
  const hasContent = st && ["clips", "titles", "music", "overlays", "subs", "subWords", "fxr", "markers", "cameraCuts"].some((key) => Array.isArray(st[key]) && st[key].length);
  // A settings-only project is still meaningful: save it after the user changes
  // its canvas, export settings, or other project options, even before adding media.
  if (!st || (!hasContent && stUi.revision <= stUi.savedRevision && !stUi.file)) return;
  // Capture an immutable snapshot now: edits made while a save is in flight must
  // be saved by the next queued write, not mutate the request already in progress.
  const name = st.name;
  const project = stWriteProject(st);
  const previousName = stUi.file;
  const revision = stUi.revision;
  const save = async () => {
    try {
      await invoke("studio_save", { name, project });
      if (previousName && previousName !== name) {
        await invoke("studio_delete", { name: previousName }).catch(() => {});
      }
      if (st?.name === name) stUi.file = name;
      if (st?.name === name && stUi.revision === revision) stUi.savedRevision = revision;
      const n = $("#stSaved");
      if (n && st?.name === name) {
        n.textContent = "✓ Saved";
        setTimeout(() => { if (n.textContent === "✓ Saved") n.textContent = ""; }, 1800);
      }
    } catch (e) {
      const n = $("#stSaved");
      if (n && st?.name === name) {
        n.textContent = "⚠ Save failed";
        n.title = String(e?.message || e);
      }
      toast("Couldn't save this Studio project. Your current edits are still open; try again.", 4500);
      console.error("Studio project save failed:", e);
      throw e;
    }
  };
  // Serialize writes so an older, slower save can never overwrite a newer one.
  stUi.saveChain = (stUi.saveChain || Promise.resolve()).catch(() => {}).then(save);
  return stUi.saveChain;
}

// ---------------- page ----------------
// A visible Studio mount owns its preview work. Project state and exports live separately.
let stSession = null;
let stAnalysisStopped = Promise.resolve();

function stReleaseMedia(media) {
  if (!media) return;
  const routes = stSession?.audioMonitor?.routes;
  const route = routes?.get(media);
  if (route) {
    route.source.disconnect();
    route.gain.disconnect();
    routes.delete(media);
  }
  media.pause();
  delete media.dataset.src;
  media.removeAttribute("src");
  media.load();
}

function stSuspend() {
  const session = stSession;
  if (!session) return false;
  if (stUi.drag) stDragCancel();
  stReleaseMicPreview(session);
  stSession = null;
  const monitor = session.audioMonitor;
  if (monitor) {
    monitor.context.close().catch(() => {});
    monitor.routes.clear();
  }
  session.bleep?.context.close().catch(() => {});
  session.controller.abort();
  stStop();
  cancelAnimationFrame(stUi.refreshFrame);
  cancelAnimationFrame(stDragFrame);
  clearTimeout(stUi.kfT);
  clearTimeout(stUi.waveT);
  stUi.refreshFrame = stDragFrame = 0;
  stUi.drag = stDragPending = null;
  $("#stVolTip")?.remove();
  stUi.tracking = null;
  for (const media of session.stage.querySelectorAll("video, audio")) stReleaseMedia(media);
  for (const canvas of session.stage.querySelectorAll("canvas")) canvas.width = canvas.height = 0;
  for (const media of stUi.audio.values()) stReleaseMedia(media);
  stUi.audio.clear();
  stUi.ovEls.clear();
  stUi.ov?.dispose();
  stUi.ov = stUi.ovSlot = null;
  stUi.ovSrc = "";
  stUi.glx?.gl.getExtension("WEBGL_lose_context")?.loseContext();
  stUi.glx = null;
  stUi.vizCache?.clear();
  stUi.spec?.clear();
  stUi.peaks.clear();
  stUi.micDuck = null;
  stUi.thumbs.clear();
  if (session.requestedAnalysis) {
    // New sessions wait until requests from the old session have drained and been cancelled.
    stAnalysisStopped = Promise.allSettled(session.analysisRequests)
      .then(() => invoke("recorder", { cmd: "cancel_analysis" })).catch(() => {});
  }
  return true;
}

function renderStudio(view) {
  if (!st) st = newStudio();
  stMigrate(st);
  stStop();
  stSyncWebcams();  // (learns how existing webcams line up before anything is edited)
  view.append(h("div", { class: "studio" },
    h("div", { class: "st-top" },
      h("input", { class: "title-input", id: "stName", "aria-label": "Project name", value: st.name, onchange: (e) => { st.name = e.target.value.trim() || "My video"; stChanged(); } }),
      h("button", { class: "btn ghost small", onclick: stProjectsMenu }, "📁 Projects"),
      h("button", { class: "btn ghost small", onclick: stLayoutsDialog }, "Layouts"),
      h("button", { class: "btn ghost small", title: "More: templates, keyboard shortcuts", onclick: (e) => stMoreMenu(e.currentTarget, [
        ["🧩", "Templates", "Reuse an intro, outro, text, logos or a look", stTemplatesDialog],
        ["⌨", "Keyboard shortcuts", "Press ? any time", stShortcuts],
      ]) }, "⋯"),
      h("span", { class: "muted small", id: "stSaved" }),
      h("span", { class: "spacer" }),
      h("div", { class: "seg", id: "stCanvas" }, Object.keys(ST_CANVAS).map((k) => h("button", { "data-v": k, class: st.canvas === k ? "on" : "", onclick: () => { stPush(); st.canvas = k; stMark(); stLayout(); stChanged(); } }, k))),
      h("select", { id: "stFill", title: "How clips fill the frame", onchange: (e) => { stPush(); st.fill = e.target.value; if (st.fill === "camtop") stCamTop(); stLayout(); stChanged(true); } },
        [["crop", "Fill (crop)"], ["blur", "Fit + blurred background"], ["fit", "Fit (black bars)"], ["split", "Full view + aim zoom (vertical)"], ["camtop", "Face cam on top (vertical)"]].map(([v, l]) => h("option", { value: v, selected: st.fill === v }, l))),
      h("button", { class: "btn", onclick: stExportDialog }, "⬆ Export")),
    h("div", { class: "st-mid" },
      h("div", { class: "st-bin", id: "stBin" }),
      h("div", { class: "st-viewer" },
        h("div", { class: "st-stagewrap", id: "stWrap" },
          h("div", { class: "st-stage", id: "stStage" },
            h("canvas", { id: "stBg", width: 48, height: 48 }),
            ...[0, 1].map((k) => h("div", { class: "st-clipbox hidden", id: "stBox" + k },
              h("video", { id: "stVid" + k, preload: "auto", playsinline: true }), h("canvas", { class: "st-fxc hidden", id: "stFxc" + k }), h("canvas", { class: "st-pix hidden", id: "stPix" + k }),
              h("div", { class: "st-grain", id: "stGrain" + k }), h("div", { class: "st-vig", id: "stVig" + k }),
              h("div", { class: "st-bar t", id: "stBarT" + k }), h("div", { class: "st-bar b", id: "stBarB" + k }), h("div", { class: "st-fade", id: "stFl" + k }), h("div", { class: "st-fade", id: "stCFade" + k }))),
            ...[0, 1].map((k) => h("canvas", { class: "st-splitz hidden", id: "stSplit" + k })),
            h("div", { class: "st-fade", id: "stDip" }),
            h("div", { class: "st-ovs", id: "stOvs" }),
            h("div", { class: "st-censors", id: "stCensors" }),
            h("div", { class: "st-fade", id: "stGFade" }),
            h("div", { class: "st-titles", id: "stTitles" }),
            h("div", { class: "st-safe-overlay", id: "stSafeOverlay", hidden: true, "aria-hidden": "true" },
              h("div", { class: "st-safe-frame" })),
            h("div", { class: "st-empty", id: "stEmpty" }, "Drag clips from the left onto the timeline, or press + on a clip."))),
        stCameraMonitors(),
        h("div", { class: "st-transport" },
          h("button", { class: "btn ghost small", title: "Start (Home)", onclick: () => stSeek(0) }, "⏮"),
          h("button", { class: "btn small", id: "stPlay", "aria-label": "Play or pause preview", onclick: stToggle }, "▶"),
          h("span", { class: "ed-time", id: "stTime" }, "0:00.0 / 0:00.0"),
          h("span", { class: "spacer" }),
          h("span", { id: "stInputsBtn" }),
          stSafeZoneMenu(),
          h("button", { class: "btn ghost small", id: "stMulticam", "aria-pressed": "false", onclick: (e) => {
            stUi.multicam = !stUi.multicam;
            e.currentTarget.classList.toggle("on", stUi.multicam);
            e.currentTarget.setAttribute("aria-pressed", String(stUi.multicam));
            $("#stCameraMonitors").classList.toggle("hidden", !stUi.multicam);
            stLayout();
          } }, "Multicam"),
          h("button", { class: "btn ghost small" + (stUi.fast ? " on" : ""), title: "Smooth preview pauses effects during playback. Exports still include effects.", onclick: (e) => { stUi.fast = !stUi.fast; e.currentTarget.classList.toggle("on", stUi.fast); toast(stUi.fast ? "Smooth preview on: effects show when paused" : "Full preview", 2000); stPlace(stUi.t); } }, "Smooth preview"))),
      h("div", { class: "st-insp", id: "stInsp" })),
    h("div", { class: "st-timeline" },
      h("div", { class: "st-timelinebar", role: "group", "aria-label": "Timeline controls" },
        h("div", { class: "st-timeline-left" },
          h("div", { class: "seg st-tools", id: "stTools" }, ST_TOOLS.map(([v, l, key, ic]) => h("button", { "data-v": v, class: stUi.tool === v ? "on" : "", title: `${l} (${key})`, onclick: () => stSetTool(v) }, ic))),
          h("div", { class: "st-tgroup", role: "group", "aria-label": "Edit" },
            h("button", { class: "btn ghost small", id: "stUndo", title: "Undo (Ctrl+Z)", disabled: !stUi.undo.length, onclick: () => stUndo(false) }, "↶"),
            h("button", { class: "btn ghost small", id: "stRedo", title: "Redo (Ctrl+Y)", disabled: !stUi.redo.length, onclick: () => stUndo(true) }, "↷"),
            h("button", { class: "btn ghost small", title: "Split at the playhead (S)", onclick: stSplit }, "✂ Split"),
            h("button", { class: "btn ghost small", title: "Duplicate (Ctrl+D)", onclick: stDuplicate }, "⧉"),
            h("button", { class: "btn ghost small", title: "Delete (Del)", onclick: () => stDelete() }, "🗑"),
            h("button", { class: "btn ghost small", title: "Add a marker (M)", onclick: stAddMarker }, "⚑"),
            h("button", { class: "btn ghost small", title: "Effect on a part of the video: set A (I) and B (O), then click", onclick: () => stAddFxRegion() }, "✦ FX"))),
        h("div", { class: "st-tgroup st-timeline-right", role: "group", "aria-label": "Timeline view" },
          h("button", { class: "btn ghost small", title: "Zoom out (-)", "aria-label": "Zoom out timeline", onclick: () => stZoomAt(1 / 1.25) }, "−"),
          h("input", { type: "range", id: "stZoom", title: "Timeline zoom (Ctrl + scroll)", "aria-label": "Timeline zoom", min: Math.min(4, stUi.pps), max: 300, step: "any", value: stUi.pps, style: "width:96px", oninput: (e) => { const next = Number(e.target.value); stZoomAt(next / stUi.pps); } }),
          h("button", { class: "btn ghost small", title: "Zoom in (+)", "aria-label": "Zoom in timeline", onclick: () => stZoomAt(1.25) }, "+"),
          h("button", { class: "btn ghost small", title: "Zoom to fit the whole video (Shift+Z)", "aria-label": "Fit timeline to project", onclick: stZoomFit }, "⤢"),
          h("button", { class: "btn ghost small", onclick: (e) => stMoreMenu(e.currentTarget, [
            ["♪", "Mute range", "Select an audio track in the inspector", () => stAddAudioCensor("mute")],
            ["♪", "Bleep range", "Select an audio track in the inspector", () => stAddAudioCensor("bleep")],
          ]) }, "Audio censor"),
          h("button", { class: "btn ghost small" + (stUi.showVolume ? " on" : ""), "aria-pressed": String(!!stUi.showVolume),
            title: "Show track volume curves", onclick: (e) => {
              stUi.showVolume = !stUi.showVolume;
              e.currentTarget.classList.toggle("on", stUi.showVolume);
              e.currentTarget.setAttribute("aria-pressed", String(stUi.showVolume));
              stDrawTimeline();
            } }, "Volume"),
          h("button", { class: "btn ghost small", title: "Set a preview or export range", onclick: (e) => stRangeMenu(e.currentTarget) }, "Range"),
          h("button", { class: "btn ghost small", title: "Zoom to selected timeline blocks", "aria-label": "Zoom to selection", onclick: stZoomSelection }, "⌕"),
          h("button", { class: "btn ghost small" + (stUi.snap !== false ? " on" : ""), id: "stSnapBtn", title: "Snapping: blocks stick to cuts, markers and the playhead", onclick: (e) => { stUi.snap = stUi.snap === false; e.currentTarget.classList.toggle("on", stUi.snap !== false); toast(stUi.snap !== false ? "Snapping on" : "Snapping off", 1200); } }, "🧲"))),
      h("div", { class: "st-tl", id: "stTl" }))));

  if (!$("#stSvgDefs")) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.id = "stSvgDefs";
    svg.setAttribute("width", "0"); svg.setAttribute("height", "0");
    svg.style.position = "absolute";
    svg.innerHTML = `<defs><filter id="stF0" color-interpolation-filters="sRGB" x="0" y="0" width="100%" height="100%"></filter><filter id="stF1" color-interpolation-filters="sRGB" x="0" y="0" width="100%" height="100%"></filter></defs>`;
    document.body.append(svg);
  }
  if (!stUi.noise) {  // film-grain texture for the preview
    const nc = document.createElement("canvas");
    nc.width = nc.height = 128;
    const ctx = nc.getContext("2d"), im = ctx.createImageData(128, 128);
    for (let i = 0; i < im.data.length; i += 4) { const v = (Math.random() * 255) | 0; im.data[i] = im.data[i + 1] = im.data[i + 2] = v; im.data[i + 3] = 255; }
    ctx.putImageData(im, 0, 0);
    stUi.noise = nc.toDataURL();
    document.documentElement.style.setProperty("--st-noise", `url(${stUi.noise})`);
  }
  const controller = new AbortController();
  const session = stSession = { controller, stage: $("#stStage"), analysisRequests: new Set(), requestedAnalysis: false, thumbQueue: Promise.resolve() };
  if (document.hidden) { stSuspend(); return; }
  stUi.multicam = false;
  stAttachWebcams();
  for (const k of [0, 1]) $("#stVid" + k).addEventListener("seeked", () => { if (!stUi.playing) stRefreshFrame(); }, { signal: controller.signal });
  stUi.ov = createInputOverlay($("#stStage"), () => stUi.ovSlot?.v.currentTime || 0, {
    read: () => st.inputsPos ?? iovPos(),
    begin: stPush,
    preview: (p) => { st.inputsPos = p; },
    save: (p) => {
      if (stSession !== session) return;
      st.inputsPos = p;
      stUi.revision++;
      stScheduleSave();
    },
  });
  $("#stInputsBtn").append(h("button", { class: "btn ghost small", title: "Show keys and mouse in preview and exports",
    onclick: () => {
      stSetInputs(!stInputsVisible());
      if (stInputsVisible() && !stUi.ov.hasData()) toast("This clip has no recorded input data.");
    } }, "⌨ Inputs"));
  stSyncInputs();
  stRenderBin();
  stRenderInspector();
  stDrawTimeline();
  stSetupTimelineInput();
  for (const c of st.clips) { c.ramp ??= []; c.tr ??= null; }
  stLayout();
  stSeek(Math.min(stUi.t, stTotal()));
  if (!clips.length) loadClips().then(() => {
    if (stSession === session) { stRenderBin(); stAttachWebcams(); }
  });
}
const stInputsVisible = () => st.showInputs ?? (S.ui?.showInputs !== false);
function stSyncInputs() {
  if (!stUi.ov) return;
  const on = stInputsVisible();
  stUi.ov.setVisible(on);
  const button = $("#stInputsBtn button");
  button?.classList.toggle("on", on);
  button?.setAttribute("aria-pressed", String(on));
  for (const check of $$(".st-inputs-check")) check.checked = on;
}
function stSetInputs(on) {
  stPush();
  st.showInputs = on;
  stChanged();
}
function stInputsCheck(label, note) {
  return h("label", { class: "ed-check" },
    h("input", { type: "checkbox", class: "st-inputs-check", checked: stInputsVisible(), onchange: (e) => stSetInputs(e.target.checked) }),
    h("span", {}, label, note ? h("small", {}, note) : null));
}
function stSyncCanvasControls() {
  const fill = $("#stFill");
  if (!fill) return;
  fill.value = st.fill;
  stMark();
  stLayout();
}
function stMark() { $$("#stCanvas button").forEach((b) => b.classList.toggle("on", b.dataset.v === st.canvas)); }
window.addEventListener("resize", () => { if (stSession) { stLayout(); stDrawTimeline(); } });

// ---------------- media bin ----------------
function stRenderBin() {
  const bin = $("#stBin");
  if (!bin) return;
  bin.innerHTML = "";
  const tab = (id, l) => h("button", { class: stUi.binTab === id ? "on" : "", "aria-pressed": String(stUi.binTab === id), onclick: () => { stUi.binTab = id; stRenderBin(); } }, l);
  bin.append(h("nav", { class: "st-bin-nav", "aria-label": "Studio media and effects" }, tab("clips", "Clips"), tab("fx", "Effects"), tab("trans", "Transitions"), tab("audio", "Audio"), tab("titles", "Text")));
  const list = h("div", { class: "st-binlist" });
  bin.append(list);
  if (stUi.binTab === "clips") {
    list.append(h("div", { class: "st-row" },
      h("button", { class: "btn ghost small", onclick: async () => { const p = await invoke("pick_media", { kind: "video" }); if (p) stAddClip(p, p.split(/[\\/]/).pop().replace(/\.[^.]+$/, "")); } }, "+ Video file…"),
      h("button", { class: "btn ghost small", onclick: async () => { const p = await invoke("pick_media", { kind: "image" }); if (p) stAddOverlay(p, p.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""), "image", 3, stUi.t); } }, "+ Image / logo…")),
      h("button", { class: "btn small", style: "width:100%", title: "Your kills cut to a song's beat, with beat effects", onclick: stMontageDialog }, "🎬 Make a montage…"),
      h("button", { class: "btn ghost small", style: "width:100%", onclick: stAutoEditDialog }, "⚡ Auto-edit highlights…"),
      h("p", { class: "muted small" }, "+ adds to the main video. ⧉ puts it on top as picture-in-picture (V2), e.g. a facecam or a replay. Drag onto any track."));
    if (!clips.length) list.append(h("p", { class: "muted small" }, "No clips yet."));
    for (const c of clips.slice(0, 80)) {
      const img = h("img", { class: "ph", draggable: false });
      if (c.thumb) { img.src = convertFileSrc(c.thumb); img.classList.remove("ph"); } else queueThumb(c, img);
      list.append(h("div", { class: "st-bitem", draggable: true, title: "Drag onto the timeline, or press +",
        ondragstart: (e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ src: c.path, name: c.name })); e.dataTransfer.effectAllowed = "copy"; } },
        img, h("span", { title: c.name }, stNiceName(c.name)),
        h("button", { class: "st-add ghost", title: "Picture-in-picture on V2 at the playhead", onclick: () => stAddOverlay(c.path, c.name, "video", 2, stUi.t) }, "⧉"),
        h("button", { class: "st-add", title: "Add to the end", onclick: () => stAddClip(c.path, c.name) }, "+")));
    }
  } else if (stUi.binTab === "fx") {
    list.append(h("p", { class: "muted small st-bin-guide" }, "Click to add at the playhead, or drag onto an FX track."));
    const search = h("input", { class: "st-fx-search", type: "search", placeholder: "Search effects…", "aria-label": "Search effects" });
    const categories = ["All", "Animated", "Motion", "Distortion", "Color & Light", "Utility", "My presets"];
    const category = h("select", { class: "st-fx-category", "aria-label": "Effect category" },
      categories.map((name) => h("option", { value: name }, name === "All" ? "All effects" : name)));
    const overlays = st.overlays.filter((o) => o.kind !== "image");
    if (!overlays.some((o) => o.id === stUi.fxTarget)) stUi.fxTarget = "";
    const target = overlays.length ? h("label", { class: "st-fx-target" }, "Apply to",
      h("select", { class: "st-fx-category", onchange: (e) => { stUi.fxTarget = e.target.value; } },
        h("option", { value: "", selected: !stUi.fxTarget }, "Gameplay"),
        ...overlays.map((o) => h("option", { value: o.id, selected: stUi.fxTarget === o.id }, o.name || "Video overlay")))) : null;
    const grid = h("div", { class: "st-fx-list" });
    const renderFxPresets = () => {
      const q = search.value.trim().toLowerCase();
      const matches = stFxPresets().filter(([name, , group]) =>
        name.toLowerCase().includes(q) && (category.value === "All" || group === category.value));
      grid.innerHTML = "";
      if (!matches.length) {
        grid.append(h("p", { class: "muted small" }, "No effects match these filters."));
        return;
      }
      for (const [l, , category] of matches)
        grid.append(h("button", { type: "button", class: "st-tritem st-fxitem", draggable: true, title: l,
          ondragstart: (e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ fxPreset: l, fxCategory: category, fxTarget: stUi.fxTarget })); e.dataTransfer.effectAllowed = "copy"; },
          onclick: () => stDropPreset(l, stUi.t, null, category, stUi.fxTarget) }, h("i", {}, "✦"), h("span", {}, l)));
    };
    search.addEventListener("input", renderFxPresets);
    category.addEventListener("change", renderFxPresets);
    renderFxPresets();
    list.append(search, category, ...(target ? [target] : []), grid, h("button", { class: "btn ghost small", onclick: () => stDropPreset(null, stUi.t, null, null, stUi.fxTarget) }, "+ Empty FX block at playhead"),
      h("h4", { class: "st-binh" }, "Sound visualizer"),
      h("p", { class: "muted small" }, "Bars that move with the music or the game sound. Outline, glow and drop shadow are in its settings."),
      h("div", { class: "st-trgrid" }, ST_VIZ_STYLES.map(([v, l]) => h("div", { class: "st-tritem st-fxitem", onclick: () => stAddViz(v) }, h("i", {}, "🎵"), h("span", {}, l)))),
      h("h4", { class: "st-binh" }, "Hide part of the video"),
      h("p", { class: "muted small" }, "A name, a chat, your crosshair code… Adds a box at the playhead that you drag over it on the video."),
      h("div", { class: "st-row" },
        h("button", { class: "btn small", onclick: () => stAddCensor("blur") }, "🔲 Blur area"),
        h("button", { class: "btn ghost small", onclick: () => stAddCensor("pixel") }, "▦ Pixelate area"),
        h("button", { class: "btn ghost small", onclick: () => stAddCensor("black") }, "■ Black box")));
  } else if (stUi.binTab === "trans") {
    list.append(h("p", { class: "muted small" }, "Drag one onto a cut between two clips, or click to add it to the cut nearest the playhead. You can also click the ◆ on any cut."));
    const grid = h("div", { class: "st-trgrid" });
    for (const [k, l, ic] of ST_TRANS)
      grid.append(h("div", { class: "st-tritem", draggable: true, title: l,
        ondragstart: (e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ trans: k })); e.dataTransfer.effectAllowed = "copy"; },
        onclick: () => stSetTransition(stNearestCut(stUi.t), k) }, h("i", {}, ic), h("span", {}, l)));
    list.append(grid,
      h("button", { class: "btn ghost small", onclick: () => {
        if (st.clips.length < 2) return toast("Add at least two clips first");
        stPush(); st.clips.slice(0, -1).forEach((c) => (c.tr = { type: "dissolve", dur: 0.5, ease: "inout" })); stChanged(true);
      } }, "Cross dissolve on every cut"),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); st.clips.forEach((c) => (c.tr = null)); if (stUi.sel?.kind === "trans") stUi.sel = null; stChanged(true); } }, "Remove all transitions"));
  } else if (stUi.binTab === "audio") {
    const pick = (track) => async () => {
      const p = await invoke("pick_media", { kind: "audio" });
      if (p) stAddMusic(p, p.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""), stUi.t, track);
    };
    const wide = { style: "width:100%" };
    list.append(
      h("h4", { class: "st-binh" }, "♪ Music"),
      h("button", { class: "btn small", ...wide, onclick: pick("music") }, "Add a song…"),
      h("p", { class: "muted small" }, "MP3, M4A, WAV or FLAC, placed at the playhead. Songs can drive beat cuts and beat effects. Only use music you have the rights to, or YouTube / TikTok may mute or block the video."),
      h("h4", { class: "st-binh" }, "🔊 Sound effects"),
      h("button", { class: "btn ghost small", ...wide, onclick: pick("sfx") }, "Add a sound effect…"),
      h("p", { class: "muted small" }, "Short sounds like hits, whooshes or air horns. They go on their own SFX track and play at full length."),
      h("h4", { class: "st-binh" }, "🎙 Voiceover"),
      h("button", { class: "btn ghost small", ...wide, onclick: () => stVoiceoverBar() }, "Record a voiceover…"),
      h("p", { class: "muted small" }, "Talk over the video while it plays. The game and music get quieter while you speak."),
      h("h4", { class: "st-binh" }, "📊 Sound visualizer"),
      h("button", { class: "btn ghost small", ...wide, onclick: () => stAddViz("mirror") }, "Add bars that move to the sound"),
      h("p", { class: "muted small" }, "More styles are in the Effects tab. Tip: drag a video clip onto the Music track to use just its sound."));
    const icon = { music: "♪", sfx: "🔊", voice: "🎙" };
    const used = [...new Map(st.music.map((m) => [m.src, m])).values()];
    if (used.length) list.append(h("h4", { class: "st-binh" }, "In this project"));
    for (const m of used) list.append(h("div", { class: "st-bitem audio" }, h("span", { title: m.name }, (icon[m.track] || "♪") + " " + m.name),
      h("button", { class: "st-add", title: "Add again at the playhead", onclick: () => stAddMusic(m.src, m.name, stUi.t, m.track || "music") }, "+")));
  } else {
    list.append(stSubPanel(),
      h("button", { class: "btn small", onclick: () => {
        if (!st.clips.length) return toast("Add a gameplay clip first.");
        stAddTitle(ST_TRACKED_CALLOUT, true);
      } }, "Tracked callout"));
    list.append(h("p", { class: "muted small" }, "Adds text at the playhead (the end card goes at the end). Edit it on the right, or drag it around in the preview."));
    for (const p of ST_TITLES) {
      const sty = p.style === "box" ? `background:${p.boxColor || "#000"}${p.boxColor ? "" : "99"};padding:2px 8px;color:${p.boxColor ? "#000" : p.color}` :
        p.style === "killfeed" ? "background:rgba(0,0,0,.6);border:1.5px solid #eb3232;padding:2px 8px;font-size:12px" :
        p.style === "card" ? "background:#000c;padding:6px 10px;font-size:11px" :
        p.style === "shadow" ? "text-shadow:2px 2px 0 #000" : "-webkit-text-stroke:1px #000;paint-order:stroke fill";
      list.append(h("div", { class: "st-tpl", onclick: () => stAddTitle(p) },
        h("span", { style: `color:${p.color};font-family:'${p.font || "Segoe UI"}';font-size:${Math.min(20, 8 + p.size)}px;white-space:pre-line;text-align:center;` + sty }, p.text.split("\n")[0]),
        h("small", {}, p.label)));
    }
    list.append(h("button", { class: "btn ghost small", onclick: stAutoKillfeed }, "⚡ Kill feed for every kill"),
      h("p", { class: "muted small" }, "Uses the kills CS2 auto-clipping recorded in your clips."));
  }
}
async function stAddClip(src, name, at = null) {
  if (st.trackLocks?.clip) return toast("The Video track is locked. Unlock it before adding clips.");
  const dur = await probeDur(src);
  if (!dur) return toast("Couldn't read that clip (HEVC clips need the free HEVC Video Extensions to preview)", 5000);
  stPush();
  const c = mkClip(src, name, dur);
  let i = st.clips.length;
  if (at !== null) { i = 0; while (i < st.clips.length && cStart(i) + cOut(st.clips[i]) / 2 < at) i++; }
  st.clips.splice(i, 0, c);
  stUi.sel = { kind: "clip", id: c.id };
  stChanged(true);
  stAttachWebcams();
}

// Clips recorded with the webcam on bring it along as a face cam overlay, lined up with the clip.
// Runs whenever clips come into the Studio (added, opened from the Simple editor, auto-edit).
// A clip's webcam overlay follows the clip: trim it, move it or split it and the face cam stays lined up.
// o.camOff = where the webcam starts in the clip's own footage time; o.camSig = the clip as last lined up.
const stWebcamLinked = (overlay) => !!overlay.webcamOf && !overlay.camUnlinked;
const stWebcamCanSync = (clip) => !!clip && (clip.speed || 1) === 1 && !clip.ramp?.length && !clip.freeze && !clip.reverse;
function stToggleWebcamLink(overlay) {
  const clip = st.clips.find((c) => c.id === overlay.webcamOf);
  if (!overlay.camUnlinked) {
    stPush();
    overlay.camUnlinked = true;
  } else {
    if (!stWebcamCanSync(clip)) return toast("Relinking needs the original clip at normal forward speed.");
    stPush();
    delete overlay.camUnlinked;
    delete overlay.camSig;
  }
  stChanged(true);
}
function stSyncWebcams() {
  if (!st?.overlays?.some(stWebcamLinked)) return;
  const L = stTimes();
  const gone = [];
  for (const o of st.overlays) {
    if (!stWebcamLinked(o) || stIsLocked("ov", o)) continue;
    const i = st.clips.findIndex((c) => c.id === o.webcamOf);
    if (i < 0) { if (!stUi.drag) gone.push(o); continue; }  // its clip was deleted
    const c = st.clips[i];
    if (!stWebcamCanSync(c)) continue;
    const sig = `${c.in}|${c.out}|${L.start[i]}`;
    if (o.camOff == null) o.camOff = c.in + (o.at - L.start[i]) - (o.from || 0);  // learn it from how it lines up now
    else if (o.camSig === sig) continue;  // clip unchanged: leave any move / trim you made to the webcam alone
    o.camSig = sig;
    const a = Math.max(c.in, o.camOff), b = Math.min(c.out, o.camOff + (o.srcDur || 1e9));
    const from = clamp(a - o.camOff, 0, o.srcDur || Infinity);
    const shift = (o.from || 0) - from;
    if (shift && o.kf) for (const keys of Object.values(o.kf)) {
      for (const key of keys) key[0] += shift;
    }
    o.at = L.start[i] + clamp(a - c.in, 0, L.dur[i]);
    o.from = from;
    o.dur = Math.max(0, b - a);
  }
  if (gone.length) st.overlays = st.overlays.filter((o) => !gone.includes(o));
}
async function stAttachWebcams(opt = {}) {  // opt.noUndo: part of a bigger step that already saved its undo point
  const session = stSession;
  if (!session || !st || st.layoutWebcam === false || typeof clips === "undefined") return;
  const project = st;
  let added = 0;
  for (const c of [...project.clips]) {
    if (project !== st || stSession !== session || project.layoutWebcam === false) return; // the user opened another project while media was being probed
    if (c.camDone || project.overlays.some((o) => o.webcamOf === c.id) || (c.speed || 1) !== 1 || c.freeze) continue;
    const cam = clips.find((x) => x.path === c.src)?.webcam;
    if (!cam?.path) continue;
    const info = await probeMedia(cam.path, "video", session.controller.signal).catch(() => null);
    if (project !== st || stSession !== session || project.layoutWebcam === false) return;
    const i = project.clips.indexOf(c);
    if (!info?.dur) {
      if (i >= 0) { c.camDone = true; stUi.revision++; stScheduleSave(); }
      continue;
    }
    if (i < 0 || project.overlays.some((o) => o.webcamOf === c.id)) continue;
    const off = Number(cam.offset) || 0;
    const a = Math.max(c.in, off), b = Math.min(c.out, off + info.dur);
    c.camDone = true; // remember even when the webcam does not overlap enough to attach
    if (b - a < 0.3) continue;
    const at = cStart(i) + (a - c.in);
    const freeLayers = [2, 3].filter((n) => !project.trackLocks?.["ov:" + n]);
    if (!freeLayers.length) { delete c.camDone; continue; }
    const layer = freeLayers.find((n) => !project.overlays.some((o) => o.layer === n && o.at < at + (b - a) && o.at + o.dur > at)) || freeLayers[0];
    if (!added && !opt.noUndo) stPush();
    const overlay = { id: uid(), src: cam.path, name: "Webcam", kind: "video", layer, at, from: a - off, srcDur: info.dur, dur: b - a,
      aspect: info.h / Math.max(1, info.w), x: 0.85, y: 0.78, w: 0.26, opacity: 1, radius: 0.06, borderW: 0, border: "#ffffff",
      vol: 100, mute: true, fadeIn: 0, fadeOut: 0, webcamOf: c.id, camOff: off };
    stApplyWebcamStyle(overlay, project.layoutWebcam);
    project.overlays.push(overlay);
    added++;
    stUi.revision++;
    stScheduleSave();
  }
  if (project !== st || stSession !== session) return;
  if (added && st.fill === "camtop") stPlaceCamTop();
  if (added) { stChanged(true); toast(added === 1 ? "Webcam added on the overlay track" : `${added} webcam overlays added`, 2500); }
}
async function stAddMusic(src, name, at, track = "music") {
  if (st.trackLocks?.["music:" + track]) return toast("This audio track is locked. Unlock it before adding audio.");
  const dur = await probeDur(src, "audio");
  if (!dur) return toast("Couldn't read that audio file", 4000);
  stPush();
  const sfx = track === "sfx";
  const m = { id: uid(), src, name, track, at: Math.max(0, at), from: 0, srcDur: dur, dur: sfx ? dur : Math.min(dur, Math.max(1, stTotal() - at) || dur), vol: sfx ? 100 : 60, fadeIn: 0, fadeOut: sfx ? 0 : 2 };
  st.music.push(m);
  stUi.sel = { kind: "music", id: m.id };
  stChanged(true);
}
async function stAddOverlay(src, name, kind, layer, at) {
  if (st.trackLocks?.["ov:" + layer]) return toast("This overlay track is locked. Unlock it before adding overlays.");
  const info = await probeMedia(src, kind);
  if (!info || (kind === "video" && !info.dur)) return toast("Couldn't read that file", 4000);
  stPush();
  const o = { id: uid(), src, name, kind, layer, at: Math.max(0, at), from: 0, srcDur: kind === "image" ? 0 : info.dur, dur: kind === "image" ? 5 : Math.min(info.dur, 10),
    aspect: info.h / Math.max(1, info.w), x: kind === "image" ? 0.88 : 0.8, y: kind === "image" ? 0.12 : 0.22, w: kind === "image" ? 0.14 : 0.32,
    opacity: 1, radius: kind === "image" ? 0 : 0.06, borderW: 0, border: "#ffffff", vol: 100, mute: kind === "video", fadeIn: 0, fadeOut: 0 };
  st.overlays.push(o);
  stUi.sel = { kind: "ov", id: o.id };
  stChanged(true);
}
// one kill-feed line per recorded kill on the timeline
function stAutoKillfeed() {
  if (st.trackLocks?.title) return toast("The Text track is locked. Unlock it before adding kill-feed titles.");
  const L = stTimes();
  let n = 0;
  stPush();
  st.clips.forEach((c, i) => {
    stClipDefaults(c);
    const m = cMap(c);
    for (const k of stKills(c)) {
      if (k < c.in || k > c.out) continue;
      const at = L.start[i] + m.out(k);
      if (st.titles.some((x) => x.style === "killfeed" && Math.abs(x.at - at) < 0.05)) continue;
      st.titles.push({ id: uid(), text: "You  ▸  Enemy", at, dur: 4, pos: "top", size: 5, color: "#ffffff", style: "killfeed", font: "Segoe UI", bold: true, x: 0.5, y: 0.5,
        outline: "#000000", outlineW: 1, boxColor: "#000000", boxAlpha: 0.6, animIn: "slide_left", animOut: "fade" });
      n++;
    }
  });
  if (!n) { stUi.undo.pop(); stUpdateHistoryButtons(); return toast("No kills found in these clips (they come from CS2 auto-clipping)", 4000); }
  stChanged(true);
  toast(`Added ${n} kill-feed line(s). Click one to change the names.`, 3000);
}
function stAddTitle(p, track = false) {
  if (st.trackLocks?.title) return toast("The Text track is locked. Unlock it before adding titles.");
  const dur = p.dur || 3, total = stTotal();
  const t = { id: uid(), text: p.text, at: p.atEnd && total > dur ? total - dur : stUi.t, dur, pos: p.pos, size: p.size, color: p.color, style: p.style,
    font: p.font || "Segoe UI", bold: p.bold ?? true, x: p.x ?? 0.5, y: p.y ?? 0.5, outline: "#000000", outlineW: 1, boxColor: p.boxColor || "#000000", boxAlpha: p.boxAlpha ?? 0.6,
    animIn: p.animIn || "none", animOut: p.animOut || "none" };
  if (track) return stPickTrackBox("title", t, 1, true);
  stPush();
  st.titles.push(t);
  stUi.sel = { kind: "title", id: t.id };
  stChanged(true);
}

// ---------------- inspector ----------------
function stSelItem() {
  const s = stUi.sel;
  if (!s) return null;
  const arr = s.kind === "clip" || s.kind === "trans" ? st.clips : s.kind === "title" ? st.titles : s.kind === "ov" ? st.overlays : s.kind === "sub" ? st.subs : s.kind === "fxr" ? st.fxr : st.music;
  return arr.find((x) => x.id === s.id) || null;
}
// redraw the preview after a setting changed: the whole frame (effects included) when paused, at most once per frame
function stRefreshFrame() {
  if (!stSession) return;
  if (stUi.playing) return stPaint();
  if (stUi.refreshFrame) return;
  stUi.refreshFrame = requestAnimationFrame(() => { stUi.refreshFrame = 0; stPlace(stUi.t); });
}
// a slider plus a value you can click and type into (e.g. "35", "-20", "1.5")
function stSlider(label, min, max, step, get, put, fmt = (v) => v) {
  const num = (t) => { const m = String(t).match(/-?\d+(\.\d+)?/); return m ? parseFloat(m[0]) : NaN; };
  // how the shown number relates to the stored value (percent shown as 0-100, seconds as-is, ...)
  const ref = Math.abs(max) >= Math.abs(min) ? max : min;
  const k = ref ? Math.abs(num(fmt(ref)) / ref) || 1 : 1;
  const neg = /^(cool|green|left|up)\b/i;
  const range = h("input", { type: "range", min, max, step, value: get(),
    onpointerdown: stPush, onkeydown: stPush,
    oninput: (e) => { put(Number(e.target.value)); out.value = fmt(Number(e.target.value)); stUi.revision++; stDrawTimeline(); stRefreshFrame(); stScheduleSave(); } });
  const commit = () => {
    let n = num(out.value);
    if (isNaN(n)) { out.value = fmt(get()); return; }
    if (neg.test(out.value.trim()) && n > 0 && min < 0) n = -n;
    const v = clamp(Math.round((n / k) * 10000) / 10000, min, max);  // typed values aren't snapped to the slider steps
    const fixed = +v.toFixed(6);
    if (fixed !== get()) { stPush(); put(fixed); stChanged(true); }
    range.value = fixed; out.value = fmt(fixed);
  };
  const out = h("input", { class: "val", type: "text", value: fmt(get()), title: "Click to type a value",
    onfocus: (e) => e.target.select(),
    onkeydown: (e) => { e.stopPropagation(); if (e.key === "Enter") { commit(); e.target.blur(); } if (e.key === "Escape") { out.value = fmt(get()); e.target.blur(); } },
    onchange: commit });
  return h("div", { class: "ed-slider" }, h("span", {}, label), range, out);
}
function stSegBtns(opts, cur, on) {
  return h("div", { class: "seg wide" }, opts.map(([v, l]) => h("button", { class: String(cur) === String(v) ? "on" : "", onclick: () => { stPush(); on(v); stChanged(true); } }, l)));
}
function stRenderInspector() {
  // a selection that no longer exists (e.g. a removed transition) falls back to the project view
  if (stUi.sel?.kind === "trans" && !stSelItem()?.tr) stUi.sel = null;
  if (stUi.sel && !stSelItem()) stUi.sel = null;
  try { stRenderInspectorInner(); }
  catch (e) { console.error(e); stUi.sel = null; try { stRenderInspectorInner(); } catch {} }
  stCollapsePanels();
}
// ---------------- collapsible inspector panels ----------------
// every section folds into a header; open ones are remembered (per kind of item), a dot marks changed settings
try { stUi.open = JSON.parse(localStorage.getItem("ezgg.studio.open") || "{}"); } catch { stUi.open = {}; }
function stPanelActive(title, it, kind) {
  if (!it) return false;
  const c = it, fx = c.fx || c, col = c.color || c;
  const anyFx = ST_FXKEYS.some((k) => fx[k] > 0);
  switch (title) {
    case "Speed": return c.speed !== 1 || c.ramp?.length > 0 || !!c.reverse || c.freeze > 0;
    case "Fades": return c.fadeIn > 0 || c.fadeOut > 0 || c.opacity < 1 || kfHas(c, "opacity");
    case "Audio": return c.vol !== 100 || c.mute;
    case "Zoom & position": return kind === "fxr" ? c.zoom > 1 || c.panX || c.panY : c.zoom > 1 || c.panX !== 0.5 || c.panY !== 0.5;
    case "Color": return kind === "fxr" ? !!(c.exposure || c.temp || c.tint || c.hi || c.sh || c.vib || c.splitAmt || c.contrast !== 1 || c.sat !== 1) : !stGradeIdentity(c);
    case "Effects": return anyFx || !!(fx.flash || fx.punch) || (!!fx.mirror && fx.mirror !== "none");
    case "Look": case "Motion": case "Stylize": case "Retro":
      return ST_FX_GROUPS[title].some(([, k]) => fx[k] > 0) || (title === "Motion" && !!fx.mirror && fx.mirror !== "none");
    case "Kill effects": return !!(fx.flash || fx.punch);
    case "Look": return c.opacity < 1 || c.radius > 0 || c.borderW > 0;
  }
  return false;
}
// Shorts layout: 9:16, face cam across the top band, gameplay below (cropped around the crosshair)
function stCamTop() {
  if (st.canvas !== "9:16") { st.canvas = "9:16"; stMark?.(); }
  const cams = st.overlays.filter((o) => o.webcamOf || /webcam/i.test(o.name || ""));
  if (cams.length && st.camBand == null) st.camBand = clamp((cams[0].aspect || 0.5625) * 9 / 16, 0.2, 0.5);  // the cam's own height at full width
  st.camBand ??= 0.32;
  stPlaceCamTop();
  if (!cams.length) toast("No webcam on these clips yet, so the top stays dark. Turn on Settings → Recording → Webcam, or drop any video or image up there.", 6000);
}
function stPlaceCamTop() {
  const band = st.camBand ?? 0.32;
  for (const o of st.overlays) {
    if (!(o.webcamOf || /webcam/i.test(o.name || ""))) continue;
    const natural = (o.aspect || 0.5625) * 9 / 16;   // height (share of the frame) at full width
    o.w = Math.max(1, band / natural);                  // fill the band (sides cropped if it's taller)
    o.x = 0.5; o.y = band / 2; o.radius = 0; o.borderW = 0; o.opacity = 1; delete o.kf;
  }
}
// "EZClip_2026-12-01_08-37-26_CS2_inferno_2K" -> "Inferno · 2K · 08:37" (the full name stays in the tooltip)
function stNiceName(name) {
  const m = String(name || "").replace(/\.mp4$/i, "").match(/^EZ(?:Clip|Rec)_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-\d\d(?:_([A-Za-z0-9]+)_(.+))?$/);
  if (!m) return name;
  const time = `${m[4]}:${m[5]}`;
  if (!m[7]) return `Clip · ${Number(m[2])}/${Number(m[3])} ${time}`;
  const parts = m[7].split("_");
  const tags = parts.filter((x) => /^(\d+K|mvp|ace|clutch|death|plant|defuse|win)$/i.test(x));
  const map = parts.filter((x) => !tags.includes(x)).join(" ").replace(/^(de|cs|ar|gd) /i, "");
  const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);
  return [cap(map || m[6]), ...tags.map((t) => (/^\d+k$/i.test(t) ? t.toUpperCase() : t === t.toLowerCase() ? t.toUpperCase() : t)), time].join(" · ");
}
// small drop-down for less-used commands: items = [icon, label, hint, fn]
function stMoreMenu(anchor, items) {
  document.querySelector(".st-more")?.remove();
  const r = anchor.getBoundingClientRect();
  const close = () => { menu.remove(); document.removeEventListener("pointerdown", away, true); };
  const away = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close(); };
  const menu = h("div", { class: "st-more", style: `left:${Math.min(r.left, innerWidth - 270)}px;top:${r.bottom + 6}px` },
    ...items.map(([ic, l, hint, fn]) => h("button", { onclick: () => { close(); fn(); } }, h("i", {}, ic), h("span", {}, h("b", {}, l), h("small", {}, hint)))));
  document.body.append(menu);
  setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
}
function stCollapsePanels() {
  const box = $("#stInsp");
  if (!box) return;
  const kind = stUi.sel?.kind || "project", it = stSelItem();
  const panels = [...box.querySelectorAll(":scope > .ed-panel")];
  panels.forEach((p, i) => {
    const h3 = p.querySelector(":scope > h3");
    if (!h3 || p.dataset.fold) return;
    p.dataset.fold = "1";
    const title = h3.textContent.split(" · ")[0].trim();
    const key = kind + ":" + title;
    const body = h("div", { class: "ed-pbody" });
    [...p.childNodes].filter((n) => n !== h3).forEach((n) => body.append(n));
    p.append(body);
    const active = stPanelActive(title, it, kind);
    const simpleFx = kind === "fxr" && !it?.viz && !it?.censor;
    const open = (!simpleFx && active) || (stUi.open[key] ?? i === 0);
    p.classList.toggle("closed", !open);
    h3.classList.add("fold");
    if (active) h3.append(h("i", { class: "st-dot", title: "Changed from default" }));
    h3.onclick = () => {
      const now = p.classList.toggle("closed");
      stUi.open[key] = !now;
      try { localStorage.setItem("ezgg.studio.open", JSON.stringify(stUi.open)); } catch {}
    };
  });
  stInspSearch(box, panels, kind);
}
// Find a setting: filters the panels to the ones that have it (and opens them). Fold all closes everything.
function stInspSearch(box, panels, kind) {
  if (panels.length < 3 || box.querySelector(".st-isearch")) return;
  const selKey = (stUi.sel?.kind || "") + ":" + (stUi.sel?.id || "");
  if (stUi.inspQKey !== selKey) { stUi.inspQ = ""; stUi.inspQKey = selKey; }
  const apply = (q) => {
    q = q.trim().toLowerCase();
    let shown = 0;
    for (const p of panels) {
      const hit = !q || p.textContent.toLowerCase().includes(q);
      p.style.display = hit ? "" : "none";
      if (q && hit) p.classList.remove("closed");
      shown += hit;
    }
    none.style.display = q && !shown ? "" : "none";
  };
  const inp = h("input", { type: "search", placeholder: "Find a setting…", value: stUi.inspQ || "",
    oninput: (e) => { stUi.inspQ = e.target.value; apply(e.target.value); }, onkeydown: (e) => e.stopPropagation() });
  const none = h("p", { class: "muted small st-isnone", style: "display:none" }, "No setting here matches that. Try another word, or select something else.");
  const bar = h("div", { class: "st-isearch" }, inp,
    h("button", { class: "btn ghost small", title: "Fold every panel", onclick: () => {
      for (const p of panels) {
        p.classList.add("closed");
        const t = p.querySelector(":scope > h3")?.textContent.split(" · ")[0].trim();
        if (t) stUi.open[kind + ":" + t] = false;
      }
      try { localStorage.setItem("ezgg.studio.open", JSON.stringify(stUi.open)); } catch {}
    } }, "▴ Fold all"));
  box.prepend(bar);
  box.append(none);
  if (stUi.inspQ) apply(stUi.inspQ);
}
// which audio track a timeline row is (A3 music, A4 SFX, A5 voice)
function stRowTrack(row) {
  return row.classList.contains("t-sfx") ? "sfx" : row.classList.contains("t-voice") ? "voice" : "music";
}
// voiceovers stay on the Voice track, and music / SFX can't be dragged onto it
const stTrackFits = (item, track) => (item.track === "voice") === (track === "voice");
function stTrackLockKey(kind, item) {
  if (!item) return null;
  if (kind === "trans" || kind === "clip" || kind === "clipA") return "clip";
  if (kind === "ov") return "ov:" + (item.layer || 2);
  if (kind === "fxr") return "fxr:" + (item.layer || 1);
  if (kind === "music") return "music:" + (item.track || "music");
  return kind;
}
function stIsLocked(kind, item) {
  const key = stTrackLockKey(kind, item);
  return !!(key && st.trackLocks?.[key]);
}
function stRenderInspectorInner() {
  const box = $("#stInsp");
  if (!box) return;
  box.innerHTML = "";
  const it = stSelItem();
  const kind = stUi.sel?.kind;
  if (it && stIsLocked(kind, it)) {
    const key = stTrackLockKey(kind, it);
    box.append(panel("Track locked",
      h("p", { class: "muted small" }, "This track is protected. Unlock it before changing, trimming, splitting or deleting its blocks."),
      h("button", { class: "btn small", onclick: () => { stPush(); st.trackLocks[key] = false; stChanged(true); } }, "🔓 Unlock this track")));
    return;
  }
  if (!it) {
    box.append(panel("Project",
      h("p", { class: "muted small" }, `${st.clips.length} clip(s) · ${fmtT(stTotal())} long`),
      st.fill === "camtop" ? stSlider("Face cam height", 0.2, 0.5, 0.01, () => st.camBand ?? 0.32, (v) => { st.camBand = v; stPlaceCamTop(); }, (v) => Math.round(v * 100) + "%") : null,
      h("p", { class: "muted small" }, "Click anything on the timeline to edit it. Space plays, S splits, T adds a transition at the nearest cut, Del deletes, Ctrl+Z undoes, ← → step a frame (Shift = 1 s), + − zoom.")),
    panel("Markers",
      h("p", { class: "muted small" }, "Jump to saved moments, rename them, or remove ones you no longer need. Changes can be undone."),
      st.markers.length
        ? h("div", { class: "st-marker-list" }, [...st.markers].sort((a, b) => a.t - b.t).map((m, i) =>
          h("div", { class: "st-row st-marker-item" },
            h("button", { class: "linkbtn small", title: "Jump to marker", onclick: () => { stStop(); stSeek(m.t); stFollow(); } }, fmtT(m.t)),
            h("span", { class: "st-marker-label" }, m.label || `Marker ${i + 1}`),
            h("button", { class: "btn ghost small", title: "Rename marker", "aria-label": "Rename marker", onclick: () => stMarkerDialog(m) }, "✎"),
            h("button", { class: "btn ghost small", title: "Delete marker", "aria-label": "Delete marker", onclick: () => {
              stPush(); st.markers = st.markers.filter((x) => x.id !== m.id); stChanged(true);
            } }, "×"))))
        : h("p", { class: "muted small" }, "No markers yet. Add one at the playhead to save an important moment."),
      h("button", { class: "btn ghost small", onclick: stAddMarker }, "+ Add marker at playhead")),
    stMixerPanel(),
    panel("Start & end",
      stSlider("Fade in", 0, 5, 0.1, () => st.fadeStart, (v) => (st.fadeStart = v), (v) => v ? v.toFixed(1) + "s" : "off"),
      stSlider("Fade out", 0, 5, 0.1, () => st.fadeEnd, (v) => (st.fadeEnd = v), (v) => v ? v.toFixed(1) + "s" : "off"),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.fadeMusic !== false, onchange: (e) => { stPush(); st.fadeMusic = e.target.checked; stChanged(); } }),
        h("span", {}, "Music fades with the video", h("small", {}, "Off = music keeps playing through the fade."))),
      h("p", { class: "muted small" }, "The whole video fades from and to black, sound included.")),
    panel("Options",
      stInputsCheck("Show my inputs in the export", "Keys, mouse and spray trail, same as the ⌨ Inputs button on the preview.")),
      panel("Export", h("p", { class: "muted small" }, (ST_PRESETS[st.preset] || ST_PRESETS.yt1080).label), h("button", { class: "btn", style: "width:100%", onclick: stExportDialog }, "⬆ Export video")));
    return;
  }
  if (kind === "fxr") { box.append(...stFxrPanel(it)); return; }
  if (kind === "sub") {
    const x = it;
    box.append(panel("Subtitle line",
      h("textarea", { rows: 2, onfocus: stPush, onchange: (e) => {
        if (x.plain) {
          x.words = [{ w: e.target.value.trim(), a: 0, b: 1 }];
          stChanged(true);
          return;
        }
        const ws = e.target.value.trim().split(/\s+/).filter(Boolean);
        const tot = ws.reduce((n, w) => n + w.length + 1, 0) || 1;
        let acc = 0;
        x.words = ws.map((w) => { const a = acc / tot; acc += w.length + 1; return { w, a, b: acc / tot }; });
        stChanged(true);
      } }, x.words.map((w) => w.w).join(" ")),
      h("p", { class: "muted small" }, "Fix a word and click outside the box. S splits the line at the playhead, Delete removes it."),
      h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(x.at)), h("span", {}, "Length"), h("b", {}, fmtT(x.dur)))),
      stSubStylePanel());
    return;
  }
  if (kind === "ov") {
    const o = it, vid = o.kind === "video";
    const pos = (x, y) => () => { stPush(); const hw = o.w / 2, hh = (o.w * o.aspect * stCanvasAr()) / 2; o.x = x < 0.5 ? 0.03 + hw : x > 0.5 ? 0.97 - hw : 0.5; o.y = y < 0.5 ? 0.04 + hh : y > 0.5 ? 0.96 - hh : 0.5; stChanged(true); };
    const gameplay = o.webcamOf && st.clips.find((c) => c.id === o.webcamOf);
    box.append(
      o.webcamOf ? panel("Gameplay link",
        h("p", { class: "muted small" }, gameplay
          ? o.camUnlinked ? "This webcam can be edited independently." : "The webcam follows moves, splits and trims on normal-speed gameplay."
          : "The original gameplay clip has been removed."),
        h("button", { class: "btn ghost small", disabled: !!o.camUnlinked && !stWebcamCanSync(gameplay),
          onclick: () => stToggleWebcamLink(o) }, o.camUnlinked ? "Relink and sync" : "Unlink webcam")) : null,
      panel((vid ? "Picture-in-picture · " : "Image · ") + o.name,
        h("div", { class: "st-kv" }, h("span", {}, "Track"), h("b", {}, "V" + o.layer), h("span", {}, "Starts"), h("b", {}, fmtT(o.at)), h("span", {}, "Length"), h("b", {}, fmtT(o.dur))),
        h("span", { class: "muted small" }, "Position"),
        h("div", { class: "st-posgrid" }, [[0, 0], [0.5, 0], [1, 0], [0, 0.5], [0.5, 0.5], [1, 0.5], [0, 1], [0.5, 1], [1, 1]].map(([x, y]) => h("button", { onclick: pos(x, y) }, ""))),
        stKfSlider("ov", o, "w", "Size", 0.05, 1, 0.01, (v) => Math.round(v * 100) + "%"),
        stKfSlider("ov", o, "x", "Left/right", 0, 1, 0.005, (v) => Math.round(v * 100) + "%"),
        stKfSlider("ov", o, "y", "Up/down", 0, 1, 0.005, (v) => Math.round(v * 100) + "%"),
        h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(o, { x: 0.5, y: 0.5, w: 1 }); stChanged(true); } }, "Full screen"),
          h("button", { class: "btn ghost small", onclick: () => { stPush(); o.layer = o.layer === 2 ? 3 : 2; stChanged(true); } }, o.layer === 2 ? "Move to V3 (on top)" : "Move to V2")),
        h("p", { class: "muted small" }, "Or drag it in the preview; drag the corner dot to resize.")),
      panel("Look",
        stKfSlider("ov", o, "opacity", "Opacity", 0, 1, 0.01, (v) => Math.round(v * 100) + "%"),
        stSlider("Corners", 0, 0.5, 0.01, () => o.radius, (v) => (o.radius = v), (v) => (v >= 0.5 ? "circle" : Math.round(v * 200) + "%")),
        stSlider("Border", 0, 0.08, 0.002, () => o.borderW, (v) => (o.borderW = v), (v) => (v ? (v * 100).toFixed(1) + "%" : "off")),
        h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Border color"),
          ...["#ffffff", "#fcc800", "#ff3b3b", "#000000", "#4cc3ff"].map((col) =>
            h("button", { class: "st-swatch" + (o.border === col ? " on" : ""), style: `background:${col}`, onclick: () => { stPush(); o.border = col; if (!o.borderW) o.borderW = 0.015; stChanged(true); } }))),
        stSlider("Fade in", 0, 3, 0.05, () => o.fadeIn, (v) => (o.fadeIn = v), (v) => v.toFixed(2) + "s"),
        stSlider("Fade out", 0, 3, 0.05, () => o.fadeOut, (v) => (o.fadeOut = v), (v) => v.toFixed(2) + "s")),
      stKfPanel("ov", o),
      ...stOvFxPanels(o),
      vid ? panel("Sound",
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: !o.mute, onchange: (e) => { stPush(); o.mute = !e.target.checked; stChanged(true); } }),
          h("span", {}, "Play this clip's sound", h("small", {}, "Mixed into the Game track."))),
        stSlider("Volume", 0, 200, 5, () => o.vol, (v) => (o.vol = v), (v) => v + "%")) : null);
    return;
  }
  if (kind === "trans") {
    const c = it, i = st.clips.indexOf(c), L = stTimes();
    box.append(panel("Transition",
      h("p", { class: "muted small" }, `Between “${stNiceName(c.name)}” and “${stNiceName(st.clips[i + 1]?.name || "")}”`),
      h("div", { class: "st-trgrid small" }, ST_TRANS.map(([k, l, ic]) => h("div", { class: "st-tritem" + (c.tr.type === k ? " on" : ""), title: l, onclick: () => { stPush(); c.tr.type = k; stChanged(true); } }, h("i", {}, ic), h("span", {}, l)))),
      stSlider("Length", 0.1, 5, 0.05, () => c.tr.dur, (v) => (c.tr.dur = v), (v) => v.toFixed(2) + "s"),
      L.tr[i] + 0.01 < c.tr.dur ? h("p", { class: "warnline" }, `Shortened to ${L.tr[i].toFixed(2)}s: a transition can use at most about half of each clip.`) : null,
      h("span", { class: "muted small" }, "Easing"),
      stSegBtns([["linear", "Linear"], ["in", "Ease in"], ["out", "Ease out"], ["inout", "Smooth"]], c.tr.ease, (v) => (c.tr.ease = v)),
      h("span", { class: "muted small" }, "Sound"),
      stSegBtns([["cross", "Crossfade"], ["dip", "Dip"], ["cut", "Switch in the middle"]], stTrAudioMode(c.tr), (v) => (c.tr.audio = v)),
      h("p", { class: "muted small" }, { cross: "Both sounds blend smoothly, no volume drop.", dip: "The first sound fades out, then the next fades in.", cut: "The sound switches at the halfway point while the picture blends." }[stTrAudioMode(c.tr)]),
      h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => { stPush(); st.clips.slice(0, -1).forEach((x) => (x.tr = { ...c.tr })); stChanged(true); } }, "Use on every cut"),
        h("button", { class: "btn ghost small", onclick: () => stSetTransition(i, null) }, "Remove")),
      h("p", { class: "muted small" }, "The clips overlap during a transition, so the video gets a little shorter. Tip: drag a clip onto its neighbour to set the overlap by hand.")));
    return;
  }
  if (kind === "clip") {
    const c = it;
    c.ramp ??= [];
    const ramped = c.ramp.length > 0;
    box.append(
      panel("Clip · " + stNiceName(c.name),
        h("div", { class: "st-kv" }, h("span", {}, "In"), h("b", {}, fmtT(c.in)), h("span", {}, "Out"), h("b", {}, fmtT(c.out)), h("span", {}, "Length"), h("b", {}, fmtT(cOut(c)))),
        h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", title: "Cut off everything before the playhead", onclick: () => stTrimToPlayhead(c, "start") }, "✂ Cut the start"),
          h("button", { class: "btn ghost small", title: "Cut off everything after the playhead", onclick: () => stTrimToPlayhead(c, "end") }, "Cut the end ✂")),
        h("p", { class: "muted small" }, "Or drag the yellow handle at either end of the clip.")),
      c.freeze > 0 ? panel("Speed",
        h("b", {}, "❄ Freeze frame"),
        stSlider("Hold for", 0.2, 10, 0.1, () => c.freeze, (v) => (c.freeze = v), (v) => v.toFixed(1) + "s"),
        h("p", { class: "muted small" }, "A still picture of one moment (silent). Add zoom, color pop or a title on it for a classic “that moment” freeze."),
        h("button", { class: "btn ghost small", onclick: () => { stPush(); c.freeze = 0; stChanged(true); } }, "Turn back into normal video")) :
      panel("Speed",
        h("div", { class: "st-row" },
          h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: !!c.reverse, onchange: (e) => { stPush(); c.reverse = e.target.checked; stChanged(true); } }), h("span", {}, "⏪ Play backwards (rewind)")),
          h("button", { class: "btn ghost small", onclick: () => stFreezeAt(c) }, "❄ Freeze frame at playhead")),
        stSegBtns([["const", "Constant"], ["ramp", "Speed ramp"]], ramped ? "ramp" : "const", (v) => {
          if (v === "ramp" && !c.ramp.length) stRampPreset(c, "slowmo", false);
          if (v === "const") c.ramp = [];
        }),
        ramped ? stRampEditor(c) : stSegBtns([[0.25, "0.25×"], [0.5, "0.5×"], [1, "1×"], [1.5, "1.5×"], [2, "2×"], [4, "4×"]], c.speed, (v) => { c.speed = v; }),
        ramped ? h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", onclick: () => { stPush(); stRampPreset(c, "slowmo", true); stChanged(true); } }, "Slow-mo at playhead"),
          h("button", { class: "btn ghost small", onclick: () => { stPush(); stRampPreset(c, "fast", true); stChanged(true); } }, "Speed up the middle")) : null,
        h("p", { class: "muted small" }, ramped ? "Drag the dots. Double-click to add or remove one. Up = faster, down = slower." : "Pick a speed for the whole clip, or switch to a speed ramp."),
        stSpedUp(c) ? h("button", { class: "btn ghost small", onclick: () => stRemoveSpeed(c) }, c.speedSec ? "⏱ Remove this speed section" : "⏱ Back to normal speed") : null,
        h("span", { class: "muted small" }, "Sound when slowed / sped up"),
        stSegBtns([["tape", "Slow-mo sound"], ["stretch", "Keep pitch"], ["mute", "Mute"]], c.slowAudio || "tape", (v) => (c.slowAudio = v)),
        h("p", { class: "muted small" }, (c.slowAudio || "tape") === "tape" ? "Slower and deeper, like movie slow-mo." : c.slowAudio === "stretch" ? "Same voices and pitch, just stretched." : "Silent while the speed is changed.")),
      c.freeze > 0 ? null : stSmoothPanel(c),
      ...(c.freeze > 0 ? [] : [stSectionPanel(c)]),
      panel("Fades",
        stKfSlider("clip", c, "opacity", "Opacity", 0, 1, 0.01, (v) => Math.round(v * 100) + "%"),
        stSlider("Fade in", 0, 3, 0.05, () => c.fadeIn, (v) => (c.fadeIn = v), (v) => v.toFixed(2) + "s"),
        stSlider("Fade out", 0, 3, 0.05, () => c.fadeOut, (v) => (c.fadeOut = v), (v) => v.toFixed(2) + "s"),
        stSegBtns([["black", "To black"], ["white", "To white"]], c.fadeColor, (v) => (c.fadeColor = v)),
        h("p", { class: "muted small" }, "Tip: drag the small handles on the top corners of the clip on the timeline.")),
      panel("Instant replay",
        (() => {
          stClipDefaults(c);
          const events = stReplayEvents(c);
          if (!events.length || c.freeze > 0) return h("p", { class: "muted small" }, "Use a timeline marker or right-click the clip to replay the playhead.");
          const choice = h("select", { "aria-label": "Replay moment" }, events.map((t) =>
            h("option", { value: t }, `${(c.kills || []).includes(t) ? "Kill" : "Mark"} · ${fmtT(t)}`)));
          return h("div", { class: "st-row" }, choice,
            h("button", { class: "btn small", onclick: () => stReplayDialog(c, Number(choice.value)) }, "Add replay"));
        })()),
      panel("Audio",
        stSlider("Volume", 0, 200, 5, () => c.vol, (v) => (c.vol = v), (v) => v + "%"),
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: c.mute, onchange: (e) => { stPush(); c.mute = e.target.checked; stChanged(); } }), h("span", {}, "Mute this clip"))),
      panel("Zoom & position",
        stKfSlider("clip", c, "zoom", "Zoom", 1, 3, 0.05, (v) => v.toFixed(2) + "×"),
        stKfSlider("clip", c, "panX", "Left/right", 0, 1, 0.01, (v) => Math.round(v * 100) + "%"),
        stKfSlider("clip", c, "panY", "Up/down", 0, 1, 0.01, (v) => Math.round(v * 100) + "%"),
        stKfPanel("clip", c),
        h("p", { class: "muted small" }, "Tip: you can also drag the picture in the preview to move it.")),
      panel("Vertical reframe",
        h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", onclick: () => stCenterReframe(c) }, "Center crosshair"),
          c.freeze > 0 ? null : h("button", { class: "btn ghost small", onclick: () => stFollowReframe(c) }, "Follow a subject"))),
      stColorPanel(c),
      ...stFxPanel(c));
    stClipTabs(box);
  } else if (kind === "title") {
    const t = it;
    const colorRow = (label, get, put) => h("div", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:52px" }, label),
      ...["#ffffff", "#fcc800", "#ff3b3b", "#3ddc84", "#4cc3ff", "#000000"].map((col) =>
        h("button", { class: "st-swatch" + (get() === col ? " on" : ""), style: `background:${col}`, onclick: () => { stPush(); put(col); stChanged(true); } })),
      h("input", { type: "color", value: get(), onchange: (e) => { stPush(); put(e.target.value); stChanged(true); } }));
    const sel = (opts, cur, on) => h("select", { onchange: (e) => { stPush(); on(e.target.value); stChanged(true); } }, opts.map(([v, l]) => h("option", { value: v, selected: v === cur }, l)));
    box.append(panel("Text",
      h("textarea", { rows: 3, onfocus: stPush, oninput: (e) => { t.text = e.target.value; stUi.revision++; stDrawTimeline(); stPaint(); stScheduleSave(); } }, t.text),
      t.style === "killfeed" ? h("p", { class: "muted small" }, "Tip: write it like  Mishez  ▸  AK-47  ▸  enemy. Several kill-feed lines on screen stack up like in game.") : null,
      h("span", { class: "muted small" }, "Style"),
      stSegBtns([["outline", "Outline"], ["shadow", "Shadow"], ["box", "Box"], ["plain", "Plain"]], t.style, (v) => (t.style = v)),
      stSegBtns([["killfeed", "Kill feed"], ["card", "End card"]], t.style, (v) => (t.style = v)),
      h("div", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:52px" }, "Font"),
        sel(ST_FONTS.map((f) => [f, f]), t.font, (v) => (t.font = v)),
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: t.bold, onchange: (e) => { stPush(); t.bold = e.target.checked; stChanged(true); } }), h("span", {}, "Bold"))),
      stKfSlider("title", t, "size", "Size", 2, 25, 0.5, (v) => v + "%"),
      colorRow("Text", () => t.color, (v) => (t.color = v)),
      t.style === "outline" || t.style === "card" ? colorRow("Outline", () => t.outline, (v) => (t.outline = v)) : null,
      t.style === "outline" || t.style === "card" ? stSlider("Thickness", 0, 4, 0.1, () => t.outlineW, (v) => (t.outlineW = v), (v) => v.toFixed(1) + "×") : null,
      t.style === "box" || t.style === "card" ? colorRow(t.style === "card" ? "Backdrop" : "Box", () => t.boxColor, (v) => (t.boxColor = v)) : null,
      t.style === "box" || t.style === "card" ? stSlider("Opacity", 0, 1, 0.01, () => t.boxAlpha, (v) => (t.boxAlpha = v), (v) => Math.round(v * 100) + "%") : null),
      panel("Position & motion",
        t.style === "killfeed" || t.style === "card" ? h("p", { class: "muted small" }, t.style === "card" ? "End cards are centred and darken the whole picture." : "Kill-feed lines sit top-right like in CS2.") :
          stSegBtns([["top", "Top"], ["center", "Middle"], ["bottom", "Bottom"], ["custom", "Free"]], t.pos, (v) => (t.pos = v)),
        t.pos === "custom" && t.style !== "killfeed" && t.style !== "card" ? h("p", { class: "muted small" }, "Drag the text in the preview to place it.") : null,
        t.pos === "custom" && t.style !== "killfeed" && t.style !== "card" ? stKfSlider("title", t, "x", "Left/right", 0, 1, 0.005, (v) => Math.round(v * 100) + "%") : null,
        t.pos === "custom" && t.style !== "killfeed" && t.style !== "card" ? stKfSlider("title", t, "y", "Up/down", 0, 1, 0.005, (v) => Math.round(v * 100) + "%") : null,
        h("div", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:52px" }, "In"), sel(ST_ANIM_IN, t.animIn, (v) => (t.animIn = v)),
          h("span", { class: "muted small" }, "Out"), sel(ST_ANIM_OUT, t.animOut, (v) => (t.animOut = v))),
        h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(t.at)), h("span", {}, "Length"), h("b", {}, fmtT(t.dur))),
        h("p", { class: "muted small" }, "Drag the text block on the timeline to move it; drag its edges to change how long it shows.")),
      t.style !== "killfeed" && t.style !== "card" ? panel("Motion tracking",
        h("p", { class: "muted small" }, "Draw a box around the subject. To correct the path, move to a later frame and track again."),
        h("button", { class: "btn small", onclick: () => stPickTrackBox("title", t) }, "Track object"),
        kfHas(t, "x") && kfHas(t, "y") ? h("button", { class: "btn ghost small", onclick: () => stPickTrackBox("title", t, -1) }, "Track backward") : null) : null,
      t.style !== "killfeed" && t.style !== "card" ? stKfPanel("title", t) : null);
  } else {
    const m = it;
    if (m.track === "voice") { box.append(stVoiceInspector(m)); return; }
    box.append(panel((m.track === "sfx" ? "Sound effect · " : "Music · ") + m.name,
      h("div", { class: "seg wide" }, [["music", "Music track"], ["sfx", "SFX track"]].map(([v, l]) => h("button", { class: m.track === v ? "on" : "", onclick: () => { stPush(); m.track = v; stChanged(true); } }, l))),
      stSlider("Volume", 0, 200, 5, () => m.vol, (v) => (m.vol = v), (v) => v + "%"),
      stSlider("Fade in", 0, 10, 0.5, () => m.fadeIn, (v) => (m.fadeIn = v), (v) => v + "s"),
      stSlider("Fade out", 0, 10, 0.5, () => m.fadeOut, (v) => (m.fadeOut = v), (v) => v + "s"),
      h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(m.at)), h("span", {}, "Song from"), h("b", {}, fmtT(m.from)), h("span", {}, "Length"), h("b", {}, fmtT(m.dur))),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); m.at = 0; m.dur = Math.min(m.srcDur - m.from, stTotal()); stChanged(true); } }, "Fit to the whole video"),
      h("p", { class: "muted small" }, "Drag the left edge to skip the song's intro. Game audio stays at its own volume; lower the music if it drowns it out.")),
      m.track === "sfx" ? null : stBeatPanel(m));
  }
}

// ---------------- preview ----------------
// Two players (A/B) so transitions can show both clips; one wall clock drives everything.
function stCanvasAr() { return ST_CANVAS[st.canvas] || 16 / 9; }
function stSlots() { return [0, 1].map((k) => ({ k, box: $("#stBox" + k), v: $("#stVid" + k), fade: $("#stCFade" + k) })); }
// Conservative 9:16 composition guides. App controls and caption heights vary
// with device, version, and the amount of text shown on the post.
const ST_SAFE_ZONES = [
  ["tiktok", "TikTok", { top: 10, right: 22, bottom: 25, left: 8 }],
  ["shorts", "YouTube Shorts", { top: 11, right: 21, bottom: 23, left: 7 }],
  ["reels", "Instagram Reels", { top: 13, right: 19, bottom: 30, left: 8 }],
];
function stSafeZoneMenu() {
  return h("label", { class: "st-safe-control", id: "stSafeControl" },
    h("span", {}, "Safe zones"),
    h("select", { id: "stSafeSelect", "aria-label": "Safe zones", onchange: (e) => {
      stUi.safeZone = e.target.value;
      stUpdateSafeZone();
    } }, [["", "Off"], ...ST_SAFE_ZONES].map(([key, label]) =>
      h("option", { value: key, selected: (stUi.safeZone || "") === key }, label))));
}
function stUpdateSafeZone() {
  const overlay = $("#stSafeOverlay"), menu = $("#stSafeControl"), select = $("#stSafeSelect");
  if (!overlay || !menu || !select) return;
  const vertical = st.canvas === "9:16";
  const preset = vertical ? ST_SAFE_ZONES.find(([key]) => key === stUi.safeZone) : null;
  select.disabled = !vertical;
  menu.title = vertical ? "Approximate platform overlays · preview only" : "Switch the canvas to 9:16 to show safe zones";
  overlay.hidden = !preset;
  if (!preset) return;
  const { top, right, bottom, left } = preset[2];
  overlay.firstChild.style.inset = `${top}% ${right}% ${bottom}% ${left}%`;
}
function stLayout() {
  const wrap = $("#stWrap"), stage = $("#stStage");
  if (!wrap || !stage) return;
  const ar = stCanvasAr();
  const w = Math.min(wrap.clientWidth, wrap.clientHeight * ar);
  stage.style.width = w + "px";
  stage.style.height = w / ar + "px";
  const bg = $("#stBg");
  bg.width = 48; bg.height = Math.max(8, Math.round(48 / ar));
  stUpdateSafeZone();
  stPlace(stUi.t);
}
// position a slot's <video> so the visible part matches what the export renders
function stFrame(slot, c, srcT, mo) {
  const stage = $("#stStage"), v = slot.v, box = slot.box;
  const W = v.videoWidth || 1920, H = v.videoHeight || 1080, ar = stCanvasAr();
  const fill = slot.overlay ? "fit" : st.fill;
  const element = (name) => slot.elements ? slot.elements[name] : $("#st" + name + slot.k);
  let cw = W, ch = H;
  const band = fill === "camtop" ? (st.camBand ?? 0.32) : 0;
  if (fill === "crop" || band) { const a2 = ar / (1 - band); if (W / H > a2) cw = H * a2; else ch = W / a2; }
  const zm = kfAt(c, "zoom", srcT);
  cw /= zm; ch /= zm;
  let cx = (W - cw) * kfAt(c, "panX", srcT), cy = (H - ch) * kfAt(c, "panY", srcT);
  if (mo.z > 1.0001 || mo.ox || mo.oy) {  // shake / punch-in / region zoom, like the export
    const nw = cw / mo.z, nh = ch / mo.z;
    cx = clamp(cx + ((cw - nw) / 2) * (1 + (mo.px || 0)) + mo.ox * cw, 0, W - nw); cy = clamp(cy + ((ch - nh) / 2) * (1 + (mo.py || 0)) + mo.oy * ch, 0, H - nh);
    cw = nw; ch = nh;
  }
  const SW = slot.overlay?.width ?? stage.clientWidth, SH = slot.overlay?.height ?? stage.clientHeight;
  let dx = 0, dy = 0, dw = SW, dh = SH;
  const zc = element("Split");
  if (fill === "split") {
    // whole picture on top, zoom on the crosshair underneath (same as the export)
    const topH = Math.min(SH / 2, (SW * ch) / cw);
    dw = SW; dh = topH;
    const bh = SH - topH, ba = SW / Math.max(1, bh);
    let zh = ch / 1.8, zw = zh * ba;
    if (zw > cw) { zw = cw; zh = zw / ba; }
    const zl = clamp(cx + (cw - zw) / 2, 0, W - zw), zt = clamp(cy + (ch - zh) / 2, 0, H - zh);
    if (zc.width !== Math.round(SW) || zc.height !== Math.round(bh)) { zc.width = Math.round(SW); zc.height = Math.round(bh); }
    Object.assign(zc.style, { left: "0px", top: topH + "px", width: SW + "px", height: bh + "px", filter: stFilterFor(slot.k, c) });
    zc.classList.toggle("hidden", box.classList.contains("hidden"));
    if (v.readyState >= 2) try { zc.getContext("2d").drawImage(v, zl, zt, zw, zh, 0, 0, zc.width, zc.height); } catch {}
  } else {
    zc?.classList.add("hidden");
    if (band) { dy = SH * band; dh = SH - dy; }  // game below the face cam
    else if (!slot.overlay && fill !== "crop") { const sa = cw / ch; if (sa > SW / SH) dh = SW / sa; else dw = SH * sa; dx = (SW - dw) / 2; dy = (SH - dh) / 2; }
  }
  Object.assign(box.style, { left: dx + "px", top: dy + "px", width: dw + "px", height: dh + "px" });
  const s = dw / cw;
  slot.map = v._map = { cx, cy, cw, ch, dx, dy, dw, dh };  // stage <-> video pixels (censor pixelate preview)
  Object.assign(v.style, { width: W * s + "px", height: H * s + "px", left: -cx * s + "px", top: -cy * s + "px", filter: stFilterFor(slot.k, c) });
  // film grain / cinema bars / pixelate (overlays inside the clip box)
  const fxo = c.fx || {};
  const gr = element("Grain");
  gr.style.opacity = (fxo.grain || 0) * 0.45;
  if (fxo.grain > 0) gr.style.backgroundPosition = `${(Math.random() * 128) | 0}px ${(Math.random() * 128) | 0}px`;
  const lb = (fxo.letterbox || 0) * 12.5;
  element("BarT").style.height = element("BarB").style.height = lb + "%";
  const px = element("Pix");
  if (!slot.overlay && fxo.pixelate > 0 && v.readyState >= 2) {
    const blk = Math.max(2, (fxo.pixelate * SH) / 30), bw = Math.max(1, Math.round(dw / blk)), bh = Math.max(1, Math.round(dh / blk));
    if (px.width !== bw || px.height !== bh) { px.width = bw; px.height = bh; }
    try { px.getContext("2d").drawImage(v, cx, cy, cw, ch, 0, 0, bw, bh); } catch {}
    px.style.filter = stFilterFor(slot.k, c);
    px.classList.remove("hidden");
  } else px.classList.add("hidden");
  stFxCanvas(slot, c, cx, cy, cw, ch, dw, dh);
  const vig = element("Vig"), va = c.fx?.vignette || 0;
  vig.style.background = va > 0 ? `radial-gradient(ellipse at center, transparent ${Math.round(45 - va * 10)}%, rgba(0,0,0,${(va * 0.9).toFixed(2)}) 105%)` : "none";
}
// ---- WebGL versions of colour pop / glitch / VHS for the preview (same maths as the export shaders) ----
const ST_GL_FS = {
  pop: `uniform float amt, hue;
    void main(){ vec3 v = texture2D(T, uv).rgb * 255.0; float mx = max(v.r, max(v.g, v.b)), mn = min(v.r, min(v.g, v.b)), c = mx - mn, keep = 0.0;
      if (c > 25.0) { float h; if (mx == v.r) h = 60.0 * mod((v.g - v.b) / c + 6.0, 6.0); else if (mx == v.g) h = 60.0 * ((v.b - v.r) / c + 2.0); else h = 60.0 * ((v.r - v.g) / c + 4.0);
        float d = abs(h - hue); d = min(d, 360.0 - d); keep = clamp((45.0 - d) / 20.0, 0.0, 1.0) * clamp((c - 25.0) / 40.0, 0.0, 1.0); }
      float k = amt * (1.0 - keep), y = dot(v, vec3(0.299, 0.587, 0.114)); gl_FragColor = vec4(mix(v, vec3(y), k) / 255.0, 1.0); }`,
  glitch: `uniform vec4 strips[16]; uniform int n; uniform float chroma;
    void main(){ vec2 p = uv * S; vec3 o = texture2D(T, uv).rgb;
      for (int i = 0; i < 16; i++) { if (i >= n) break; vec4 s = strips[i];
        if (p.y >= s.x && p.y < s.x + s.y) { float sx = mod(p.x - s.z, S.x);
          o = vec3(texture2D(T, vec2(mod(sx + s.w, S.x), p.y) / S).r, texture2D(T, vec2(sx, p.y) / S).g, texture2D(T, vec2(mod(sx - s.w, S.x), p.y) / S).b); } }
      if (chroma > 0.0) { float k = (p.x - S.x * 0.5) / (S.x * 0.5) * chroma * S.x * 0.008; o.r = texture2D(T, vec2(p.x - k, p.y) / S).r; o.b = texture2D(T, vec2(p.x + k, p.y) / S).b; }
      gl_FragColor = vec4(o, 1.0); }`,
  vhs: `uniform float amt, t, sc;
    float hash(vec2 q){ return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){ vec2 p = floor(uv * S); float band = floor(mod(t * 0.35, 1.2) * S.y) - floor(S.y / 10.0); bool inB = p.y >= band && p.y < band + S.y / 40.0;
      float wob = floor(sin(p.y / sc * 0.045 + t * 9.0) * amt * S.x * 0.0025 + (inB ? amt * S.x * 0.02 : 0.0)), bleed = 2.0 + floor(amt * S.x * 0.004);
      float scan = mod(floor(p.y / sc / 2.0), 2.0) > 0.5 ? 1.0 - 0.28 * amt : 1.0; float sx = clamp(p.x - wob, 0.0, S.x - 1.0);
      vec3 o = vec3(texture2D(T, (vec2(sx + bleed, p.y) + 0.5) / S).r, texture2D(T, (vec2(sx, p.y) + 0.5) / S).g, texture2D(T, (vec2(sx - bleed * 0.5, p.y) + 0.5) / S).b) * 255.0;
      if (inB) o += floor(hash(p + t) * 128.0) * amt - 48.0 * amt; gl_FragColor = vec4(clamp(o * scan / 255.0, 0.0, 1.0), 1.0); }`,
};
function stGlInit() {
  if (stUi.glx) return stUi.glx;
  try {
    const cvs = document.createElement("canvas");
    const gl = cvs.getContext("webgl", { premultipliedAlpha: false, preserveDrawingBuffer: true });
    if (!gl) throw 0;
    const vsrc = "attribute vec2 a; varying vec2 uv; void main(){ uv = a * 0.5 + 0.5; gl_Position = vec4(a, 0.0, 1.0); }";
    const mk = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw gl.getShaderInfoLog(sh); return sh; };
    const progs = {};
    for (const [k, body] of Object.entries(ST_GL_FS)) {
      const pr = gl.createProgram();
      gl.attachShader(pr, mk(gl.VERTEX_SHADER, vsrc));
      gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, "precision highp float; varying vec2 uv; uniform sampler2D T; uniform vec2 S;\n" + body));
      gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw gl.getProgramInfoLog(pr);
      progs[k] = pr;
    }
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const tex = () => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, p, v); return t; };
    const t = [tex(), tex()], fb = [gl.createFramebuffer(), gl.createFramebuffer()];
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    return (stUi.glx = { gl, cvs, progs, t, fb, w: 0, h: 0 });
  } catch (e) {
    console.warn("WebGL preview off:", e);
    stUi.gl = false;
    return null;
  }
}
function stGlFx(ctx, cv, W, H, f, time) {
  const g = stGlInit();
  if (!g) return false;
  const { gl } = g;
  try {
    if (g.w !== W || g.h !== H) {
      g.cvs.width = W; g.cvs.height = H; g.w = W; g.h = H;
      for (let i = 0; i < 2; i++) {
        gl.bindTexture(gl.TEXTURE_2D, g.t[i]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, g.fb[i]);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, g.t[i], 0);
      }
    }
    gl.viewport(0, 0, W, H);
    gl.bindTexture(gl.TEXTURE_2D, g.t[0]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);  // the frame so far
    const passes = [];
    if (f.colorPop > 0) passes.push(["pop", { amt: f.colorPop, hue: f.popHue || 0 }]);
    if (f.glitch > 0) passes.push(["glitch", stGlitchPlan(f.glitch, time, W, H)]);
    if (f.vhs > 0) passes.push(["vhs", { amt: f.vhs, t: time, sc: Math.max(0.25, W / Math.max(1, cv.clientWidth || W)) }]);
    let cur = 0;
    passes.forEach(([k, u], i) => {
      const pr = g.progs[k], last = i === passes.length - 1;
      gl.useProgram(pr);
      gl.bindFramebuffer(gl.FRAMEBUFFER, last ? null : g.fb[1 - cur]);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, g.t[cur]);
      gl.uniform1i(gl.getUniformLocation(pr, "T"), 0);
      gl.uniform2f(gl.getUniformLocation(pr, "S"), W, H);
      for (const [n, v] of Object.entries(u)) {
        const loc = gl.getUniformLocation(pr, n);
        if (n === "strips") gl.uniform4fv(loc, v); else if (n === "n") gl.uniform1i(loc, v); else gl.uniform1f(loc, v);
      }
      const al = gl.getAttribLocation(pr, "a");
      gl.enableVertexAttribArray(al);
      gl.vertexAttribPointer(al, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      cur = 1 - cur;
    });
    ctx.globalAlpha = 1;
    ctx.drawImage(g.cvs, 0, 0);
    return true;
  } catch (e) {
    console.warn("WebGL preview failed:", e);
    stUi.gl = false;
    return false;
  }
}
// same random tears as the export (strips in pixels: y0, height, offset, colour split; y measured from the top)
function stGlitchPlan(amt, t, W, H) {
  let r = ((Math.floor(t * 30) * 2654435761) >>> 0) + 12345;
  const rnd = () => { r ^= r << 13; r >>>= 0; r ^= r >>> 17; r ^= r << 5; r >>>= 0; return (r & 0xffff) / 65535; };
  const burst = rnd() < 0.3 + amt * 0.5 ? 1 : 0.25, k = amt * burst, n = Math.min(16, 2 + Math.floor(rnd() * (3 + amt * 6)));
  const strips = new Float32Array(64);
  for (let i = 0; i < n; i++) {
    const y0 = Math.floor(rnd() * H), hh = Math.max(2, Math.floor(H * (0.01 + rnd() * 0.07)));
    // WebGL's y runs bottom-up: flip the strip
    strips.set([H - (y0 + hh), hh, Math.round((rnd() - 0.5) * 2 * W * 0.08 * k), Math.round(W * 0.006 * k) + 1], i * 4);
  }
  return { strips, n, chroma: burst > 0.5 && rnd() < amt * 0.25 ? k * 0.8 : 0 };
}
// effects the browser can't do with CSS: drawn on a small canvas over the video (same looks as the export)
function stFxCanvas(slot, c, cx, cy, cw, ch, dw, dh) {
  const f = c.fx || {}, v = slot.v, cv = slot.elements?.Fxc ?? $("#stFxc" + slot.k);
  if (stUi.fast && stUi.playing) { cv.classList.add("hidden"); slot.trail = null; return; }
  const mir = f.mirror && f.mirror !== "none" ? f.mirror : "";
  const on = mir || f.motionBlur > 0 || f.zoomBlur > 0 || f.glitch > 0 || f.vhs > 0 || f.colorPop > 0 || (slot.overlay && f.pixelate > 0);
  if (!on || stUi.bypass) { cv.classList.add("hidden"); slot.trail = null; return; }
  if (v.readyState < 2 || v.seeking) {  // mid-seek: keep the last picture, redraw once the frame is there
    if (!slot.fxWait) { slot.fxWait = true; v.addEventListener("seeked", () => { slot.fxWait = false; if (!stUi.playing) stPlace(stUi.t); }, { once: true }); }
    return;
  }
  const sc = Math.min(1, 560 / Math.max(1, dw)), W = Math.max(2, Math.round(dw * sc)), H = Math.max(2, Math.round(dh * sc));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; slot.trail = null; }
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  // 1) the frame (mirrored) into the trail canvas; motion blur keeps a bit of the last frames
  if (!slot.trail || slot.trail.width !== W || slot.trail.height !== H) { slot.trail = document.createElement("canvas"); slot.trail.width = W; slot.trail.height = H; slot.trailNew = true; }
  const tc = slot.trail.getContext("2d");
  tc.save();
  tc.globalAlpha = f.motionBlur > 0 && !slot.trailNew ? 1 - f.motionBlur * 0.8 : 1;
  slot.trailNew = false;
  const draw = (g, sx, sy, sw, sh, x, y, w, hh) => { try { g.drawImage(v, sx, sy, sw, sh, x, y, w, hh); } catch {} };
  if (mir === "h") { tc.translate(W, 0); tc.scale(-1, 1); draw(tc, cx, cy, cw, ch, 0, 0, W, H); }
  else if (mir === "v") { tc.translate(0, H); tc.scale(1, -1); draw(tc, cx, cy, cw, ch, 0, 0, W, H); }
  else if (mir === "sym") { draw(tc, cx, cy, cw / 2, ch, 0, 0, W / 2, H); tc.translate(W, 0); tc.scale(-1, 1); draw(tc, cx, cy, cw / 2, ch, 0, 0, W / 2, H); }
  else draw(tc, cx, cy, cw, ch, 0, 0, W, H);
  tc.restore();
  ctx.globalAlpha = 1;
  ctx.drawImage(slot.trail, 0, 0);
  if (slot.overlay && f.pixelate > 0) {
    const pixel = slot.elements.Pix;
    const block = Math.max(2, f.pixelate * H / 30);
    pixel.width = Math.max(1, Math.round(W / block));
    pixel.height = Math.max(1, Math.round(H / block));
    pixel.getContext("2d").drawImage(cv, 0, 0, pixel.width, pixel.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(pixel, 0, 0, W, H);
    ctx.imageSmoothingEnabled = true;
  }
  // 2) zoom blur: the picture stacked on itself, a little bigger each time
  if (f.zoomBlur > 0) {
    const st2 = f.zoomBlur * 0.035;
    for (let k = 1; k < 6; k++) {
      const s2 = 1 / (1 - k * st2);
      ctx.globalAlpha = 1 / (k + 1);
      ctx.drawImage(slot.trail, (W - W * s2) / 2, (H - H * s2) / 2, W * s2, H * s2);
    }
    ctx.globalAlpha = 1;
  }
  // 3) per-pixel looks: on the graphics card (WebGL) when it can, otherwise on the CPU below
  if ((f.colorPop > 0 || f.glitch > 0 || f.vhs > 0) && stUi.gl !== false && stGlFx(ctx, cv, W, H, f, stUi.t)) {
    Object.assign(cv.style, { width: dw + "px", height: dh + "px", filter: stFilterFor(slot.k, c) });
    cv.classList.remove("hidden");
    return;
  }
  let img = null;
  if ((f.colorPop > 0 || f.glitch > 0 || f.vhs > 0) && !stUi.tainted) {
    try { img = ctx.getImageData(0, 0, W, H); }
    catch { stUi.tainted = true; toast("Glitch, VHS and colour pop can't be previewed on this PC, but they'll still be in the export.", 5000); }
  }
  if (img) {
    const d = img.data, t = stUi.t;
    if (f.colorPop > 0) {
      const hue = f.popHue || 0, amt = f.colorPop;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), cc = mx - mn;
        let keep = 0;
        if (cc > 25) {
          let hh = mx === r ? 60 * (((g - b) / cc + 6) % 6) : mx === g ? 60 * ((b - r) / cc + 2) : 60 * ((r - g) / cc + 4);
          let dd = Math.abs(hh - hue); dd = Math.min(dd, 360 - dd);
          keep = clamp((45 - dd) / 20, 0, 1) * clamp((cc - 25) / 40, 0, 1);
        }
        const k = amt * (1 - keep), y = r * 0.299 + g * 0.587 + b * 0.114;
        d[i] = r + (y - r) * k; d[i + 1] = g + (y - g) * k; d[i + 2] = b + (y - b) * k;
      }
    }
    const row = new Uint8ClampedArray(W * 4);
    if (f.glitch > 0) {
      let r = ((Math.floor(t * 30) * 2654435761) >>> 0) + 12345;
      const rnd = () => { r ^= r << 13; r >>>= 0; r ^= r >>> 17; r ^= r << 5; r >>>= 0; return (r & 0xffff) / 65535; };
      const burst = rnd() < 0.3 + f.glitch * 0.5 ? 1 : 0.25, k = f.glitch * burst, n = 2 + Math.floor(rnd() * (3 + f.glitch * 6));
      for (let s3 = 0; s3 < n; s3++) {
        const y0 = Math.floor(rnd() * H), hh = Math.max(2, Math.floor(H * (0.01 + rnd() * 0.07)));
        const off = Math.round((rnd() - 0.5) * 2 * W * 0.08 * k), cs = Math.round(W * 0.006 * k) + 1;
        for (let y = y0; y < Math.min(H, y0 + hh); y++) {
          const o = y * W * 4;
          row.set(d.subarray(o, o + W * 4));
          for (let x = 0; x < W; x++) {
            const sx = (((x - off) % W) + W) % W, rx = (sx + cs) % W, bx = (sx - cs + W) % W;
            d[o + x * 4] = row[rx * 4]; d[o + x * 4 + 1] = row[sx * 4 + 1]; d[o + x * 4 + 2] = row[bx * 4 + 2];
          }
        }
      }
    }
    if (f.vhs > 0) {
      const a = f.vhs, band = Math.floor(((t * 0.35) % 1.2) * H) - Math.floor(H / 10), bleed = 2 + Math.round(a * W * 0.004);
      for (let y = 0; y < H; y++) {
        const o = y * W * 4;
        row.set(d.subarray(o, o + W * 4));
        const inBand = y >= band && y < band + H / 40;
        const wob = Math.round(Math.sin(y * 0.045 * (1 / sc) + t * 9) * a * W * 0.0025 + (inBand ? a * W * 0.02 : 0));
        const scan = (Math.floor(y / sc) & 2) ? 1 - 0.28 * a : 1;
        for (let x = 0; x < W; x++) {
          const sx = clamp(x - wob, 0, W - 1), rx = clamp(sx + bleed, 0, W - 1), bx = clamp(sx - (bleed >> 1), 0, W - 1);
          const nz = inBand ? (Math.random() * 127 - 48) * a : 0;
          d[o + x * 4] = (row[rx * 4] + nz) * scan; d[o + x * 4 + 1] = (row[sx * 4 + 1] + nz) * scan; d[o + x * 4 + 2] = (row[bx * 4 + 2] + nz) * scan;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  Object.assign(cv.style, { width: dw + "px", height: dh + "px", filter: stFilterFor(slot.k, c) });
  cv.classList.remove("hidden");
}
function stClipFade(c, lt, d) {
  let fa = 0;
  if (c.fadeIn > 0 && lt < c.fadeIn) fa = Math.max(fa, 1 - lt / c.fadeIn);
  if (c.fadeOut > 0 && lt > d - c.fadeOut) fa = Math.max(fa, (lt - (d - c.fadeOut)) / c.fadeOut);
  return clamp(fa, 0, 1);
}
function stGlobalFade(t) {
  const total = stTotal();
  let fa = 0;
  if (st.fadeStart > 0 && t < st.fadeStart) fa = Math.max(fa, 1 - t / st.fadeStart);
  if (st.fadeEnd > 0 && t > total - st.fadeEnd) fa = Math.max(fa, (t - (total - st.fadeEnd)) / st.fadeEnd);
  return clamp(fa, 0, 1);
}
// same gain curve as the exporter
function stClipGain(L, i, lt) {
  const c = st.clips[i];
  let g = c.mute ? 0 : c.vol / 100;
  if (c.fadeIn > 0 && lt < c.fadeIn) g *= lt / c.fadeIn;
  if (c.fadeOut > 0 && L.dur[i] - lt < c.fadeOut) g *= Math.max(0, (L.dur[i] - lt) / c.fadeOut);
  if (i > 0 && L.tr[i - 1] > 0 && lt < L.tr[i - 1]) g *= stTrAudio(st.clips[i - 1].tr, lt / L.tr[i - 1], true);
  if (L.tr[i] > 0 && lt > L.dur[i] - L.tr[i]) g *= stTrAudio(c.tr, (lt - (L.dur[i] - L.tr[i])) / L.tr[i], false);
  return g;
}
function stLoadSlot(slot, c, srcTime, force) {
  const v = slot.v, { signal } = stSession.controller;
  if (v.dataset.src !== c.src) {
    v.dataset.src = c.src;
    // ask for CORS so the effects canvas may read the pixels (glitch, VHS, colour pop); fall back if the file won't load that way
    if (!stUi.noCors) {
      v.crossOrigin = "anonymous";
      v.addEventListener("error", () => {
        if (v.dataset.src === c.src && v.crossOrigin && !stUi.noCors) { stUi.noCors = true; v.removeAttribute("crossorigin"); v.src = convertFileSrc(c.src); }
      }, { once: true, signal });
    } else v.removeAttribute("crossorigin");
    v.src = convertFileSrc(c.src);
    v.addEventListener("loadedmetadata", () => { if (v.dataset.src === c.src) { v.currentTime = srcTime; stPlace(stUi.t); } }, { once: true, signal });
    return;
  }
  const live = stUi.playing && stUi.rate > 0;
  // Avoid restarting an in-flight seek; keep active preview video within roughly four frames at 30 fps.
  const tolerance = live ? 0.12 : stUi.playing ? 0.06 : 0.01;
  if (v.readyState >= 1 && (force || (!v.seeking && Math.abs(v.currentTime - srcTime) > tolerance))) v.currentTime = srcTime;
}
function stResetFx(slot) {
  Object.assign(slot.box.style, { transform: "", opacity: "", clipPath: "", filter: "", zIndex: "" });
}
// put the timeline at time t on screen (both players, effects, sound)
function stPlace(t) {
  if (!stSession || !st) return;
  const censor = stAudioCensorAt(t);
  stUi.audioCensorMask = censor.mask;
  stSyncBleep(censor.tone * (1 - stGlobalFade(t)));
  const L = stTimes();
  const slots = stSlots();
  let a = -1, b = -1;
  for (let i = 0; i < st.clips.length; i++)
    if (t >= L.start[i] && t < L.start[i] + L.dur[i]) { if (a < 0) a = i; else { b = i; break; } }
  if (a < 0 && st.clips.length) a = st.clips.length - 1;
  stUi.idx = Math.max(0, a);
  const active = new Set([a, b].filter((x) => x >= 0));
  const SW = $("#stStage").clientWidth, SH = $("#stStage").clientHeight;
  slots.forEach(stResetFx);
  let p = 0, type = "";
  if (b >= 0) { p = stEase((t - L.start[b]) / Math.max(0.001, L.tr[a]), st.clips[a].tr.ease); type = st.clips[a].tr.type; }
  const gf = stGlobalFade(t);
  for (const slot of slots) {
    const i = [...active].find((x) => x % 2 === slot.k);
    if (i === undefined) {
      stSession.micPlayers?.[slot.k]?.pause();
      // preload the next clip into the idle player
      const n = a + 1;
      if (n < st.clips.length && n % 2 === slot.k && L.start[n] - t < 2.5) {
        stLoadSlot(slot, st.clips[n], st.clips[n].in, false);
        stMicPreviewFile(st.clips[n].src);
      }
      slot.v.pause();
      slot.box.classList.add("hidden");
      $("#stSplit" + slot.k)?.classList.add("hidden");
      continue;
    }
    const c = st.clips[i], lt = clamp(t - L.start[i], 0, L.dur[i]);
    const m = cMap(c), src0 = m.src(lt), speed = m.v(src0);
    const still = c.freeze > 0 || !!c.reverse;  // the browser can't play backwards: step it by seeking
    const src = stClipFrameTime(c, src0);
    slot.box.classList.remove("hidden");
    stLoadSlot(slot, c, src, still && Math.abs(slot.v.currentTime - src) > 0.03 && !slot.v.seeking);
    const eff = stEffClip(stClipDefaults(c), t);
    const mo = stMotion(eff.c, t, src);
    mo.z *= eff.zoom;
    mo.px = eff.panX; mo.py = eff.panY;
    stFrame(slot, eff.c, src, mo);
    $("#stFl" + slot.k).style.cssText = `background:#fff;opacity:${mo.flash}`;
    const fade = stClipFade(c, lt, L.dur[i]);
    const opacity = clamp(kfAt(c, "opacity", src, c.opacity ?? 1), 0, 1);
    const cover = 1 - opacity * (1 - fade);
    const shade = c.fadeColor === "white" && cover > 0 ? 100 * fade / cover : 0;
    slot.fade.style.background = `rgb(${shade}% ${shade}% ${shade}%)`;
    slot.fade.style.opacity = cover;
    const fwd = stUi.playing && stUi.rate > 0;
    slot.v.playbackRate = clamp(speed * (fwd ? stUi.rate : 1), 0.0625, 16);
    const sa = c.slowAudio || "tape";
    slot.v.preservesPitch = sa === "stretch";
    slot.v.muted = (Math.abs(speed - 1) > 0.02 && sa === "mute") || stUi.rate !== 1 || still;
    const clipGain = stClipGain(L, i, lt) * (1 - gf) * stVoiceDuckGain(t);
    stPreviewVolume(slot.v, (stUi.audioCensorMask & 1) ? 0 : clipGain * stBusAt("game", t), 0);
    stSyncMicPreview(slot, c.src, src, (stUi.audioCensorMask & 2) ? 0 : clipGain * stBusAt("mic", t),
      fwd && !slot.v.muted && !slot.v.paused);
    if (fwd && !still && slot.v.paused && slot.v.readyState >= 2) slot.v.play().catch(() => {});
    if ((!fwd || still) && !slot.v.paused) slot.v.pause();
    slot.box.style.zIndex = i === b ? 2 : 1;
  }
  // transition look (approximates the export)
  const dip = $("#stDip");
  dip.style.opacity = 0;
  if (b >= 0) {
    const A = slots[a % 2].box, B = slots[b % 2].box, q = p;
    const dirX = type.endsWith("_left") ? -1 : type.endsWith("_right") ? 1 : 0, dirY = type.endsWith("_up") ? -1 : type.endsWith("_down") ? 1 : 0;
    if (type.startsWith("dip")) {
      dip.style.background = type === "dip_white" ? "#fff" : type === "dip_amber" ? "#ff9640" : "#000";
      dip.style.opacity = q < 0.5 ? q * 2 : 2 - q * 2;
      (q < 0.5 ? B : A).style.opacity = 0;
    } else if (type.startsWith("push") || type.startsWith("whip")) {
      A.style.transform = `translate(${dirX * q * SW}px,${dirY * q * SH}px)`;
      B.style.transform = `translate(${-dirX * (1 - q) * SW}px,${-dirY * (1 - q) * SH}px)`;
      if (type.startsWith("whip")) { const bl = Math.sin(q * Math.PI) * 14; A.style.filter = B.style.filter = `blur(${bl}px)`; }
    } else if (type.startsWith("slide")) {
      B.style.transform = `translate(${-dirX * (1 - q) * SW}px,${-dirY * (1 - q) * SH}px)`;
    } else if (type.startsWith("wipe")) {
      const r = (1 - q) * 100;
      B.style.clipPath = type === "wipe_left" ? `inset(0 0 0 ${r}%)` : type === "wipe_right" ? `inset(0 ${r}% 0 0)` : type === "wipe_up" ? `inset(${r}% 0 0 0)` : `inset(0 0 ${r}% 0)`;
    } else if (type === "zoom") {
      A.style.transform = `scale(${1 + 0.6 * q})`;
      B.style.transform = `scale(${1 + 0.6 * (1 - q)})`;
      B.style.opacity = q;
    } else B.style.opacity = q;
  }
  $("#stGFade").style.opacity = gf;
  const mode = stCameraModeAt(t), camera = stCameraAt(stVisibleOverlays(), t);
  stSyncOverlays(t, gf, mode, camera);
  $("#stStage").classList.toggle("st-facecam-angle", mode === 2 && !!camera);
  // input overlay follows the clip that's mostly on screen
  const dom = b >= 0 && p > 0.5 ? b : a;
  if (dom >= 0) {
    const c = st.clips[dom], slot = slots[dom % 2];
    stUi.ovSlot = slot;
    if (stUi.ov && stUi.ovSrc !== c.src) { const overlay = stUi.ov; stUi.ovSrc = c.src; overlay.setData(null); loadInputs(c.src).then((inp) => { if (stUi.ov === overlay && stUi.ovSrc === c.src) overlay.setData(inp); }); }
  }
  stPaintCameraMonitors(dom >= 0 ? slots[dom % 2].v : null, camera, mode);
  stPaint();
  stDrawCensors(t);
}

// ---------------- blur / censor an area ----------------
const ST_CENSOR_NAMES = { blur: "Blur area", pixel: "Pixelate area", black: "Black box" };
function stAddCensor(mode, at, overlay) {
  if (!st.clips.length) return toast("Add a clip first");
  const targetLayer = !st.trackLocks?.["fxr:1"] ? 1 : !st.trackLocks?.["fxr:2"] ? 2 : 0;
  if (!targetLayer) return toast("Both Effects tracks are locked. Unlock one before adding an effect.");
  const start = overlay?.at ?? 0;
  const end = Math.min(stTotal(), overlay ? overlay.at + overlay.dur : Infinity);
  if (end - start <= 0.02) return toast("This overlay has no visible time on the timeline.");
  const a = clamp(at ?? stUi.t, start, Math.max(start, end - 0.3));
  const b = Math.min(end, a + 3);
  const busy = (n) => st.fxr.some((x) => (x.layer || 1) === n && x.at < b && x.at + x.dur > a);
  stPush();
  const r = { id: uid(), at: a, dur: b - a, layer: !busy(targetLayer) ? targetLayer : targetLayer === 1 && !st.trackLocks?.["fxr:2"] ? 2 : targetLayer === 2 && !st.trackLocks?.["fxr:1"] ? 1 : targetLayer, ...ST_FXR0, rampIn: 0, rampOut: 0,
    censor: mode || "blur", ...(overlay ? { targetOverlay: overlay.id } : {}), box: { x: 0.4, y: 0.35, w: 0.2, h: 0.24 }, camt: 0.6, round: false };
  st.fxr.push(r);
  stUi.sel = { kind: "fxr", id: r.id };
  stChanged(true);
  if (stUi.t < a || stUi.t >= b) stSeek(a + 0.01);
  toast("Drag the box on the video over what you want hidden. Drag its corners or edges to resize. Drag the block's ends on the timeline to set how long.", 6000);
}
// preview: blur / black boxes as layers on the stage, pixelate drawn from the clip on screen
function stDrawCensors(t) {
  const layer = $("#stCensors");
  if (!layer || !st) return;
  const stage = $("#stStage");
  const live = st.fxr.filter((r) => (r.censor || r.viz) && t >= r.at && t < r.at + r.dur);
  stPaintCensorLayer(layer, live.filter((r) => !r.targetOverlay), t, stage.clientWidth, stage.clientHeight, stUi.ovSlot);
  for (const [id, overlay] of stUi.ovEls) {
    const masks = overlay.classList.contains("hidden") ? [] : live.filter((r) => r.censor && r.targetOverlay === id);
    let local = overlay.querySelector(".st-local-censors");
    if (!masks.length) { local?.remove(); continue; }
    if (!local) {
      local = h("div", { class: "st-censors st-local-censors" });
      overlay.append(local);
    }
    const v = overlay.querySelector("video");
    const slot = overlay.fxSlot || { v, map: { cx: 0, cy: 0, cw: v.videoWidth, ch: v.videoHeight,
      dx: 0, dy: 0, dw: overlay.clientWidth, dh: overlay.clientHeight } };
    stPaintCensorLayer(local, masks, t, overlay.clientWidth, overlay.clientHeight, slot);
  }
}

function stPaintCensorLayer(layer, live, t, SW, SH, slot) {
  const selId = stUi.sel?.kind === "fxr" ? stUi.sel.id : null;
  const keep = new Set(live.map((r) => r.id));
  for (const el of [...layer.children]) if (!keep.has(el.dataset.id)) el.remove();
  for (const r of live) {
    let el = layer.querySelector(`[data-id="${r.id}"]`);
    if (!el) {
      // grab handles on every corner and edge
      el = h("div", { class: "st-censor", "data-id": r.id }, h("canvas"),
        ...["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((d) => h("i", { class: "st-cgrip " + d, "data-d": d, title: "Drag to resize" })));
      el.onpointerdown = (e) => stCensorDrag(e, r.id, e.target.dataset?.d || "");
      layer.append(el);
    }
    const lt = t - r.at, x = kfAt(r, "x", lt) * SW, y = kfAt(r, "y", lt) * SH, w = kfAt(r, "w", lt) * SW, hh = kfAt(r, "h", lt) * SH;
    Object.assign(el.style, { left: x + "px", top: y + "px", width: w + "px", height: hh + "px", borderRadius: r.round ? "50%" : "2px" });
    el.classList.toggle("sel", r.id === selId);
    if (r.viz) { el.classList.add("viz"); el.style.backdropFilter = "none"; stVizPaint(el.firstChild, r, t, w, hh, SH); continue; }
    el.classList.toggle("black", r.censor === "black" || (r.targetOverlay && r.censor === "pixel"));
    const amt = r.camt ?? 0.6;
    el.style.backdropFilter = r.censor === "blur" ? `blur(${Math.max(2, amt * Math.min(SW, SH) * 0.03).toFixed(1)}px)` : "none";
    const cv = el.firstChild;
    cv.style.display = r.censor === "pixel" ? "block" : "none";
    if (r.censor === "pixel") {
      const m = slot?.map, v = slot?.v;
      const rendered = slot?.elements?.Fxc;
      const drawRendered = rendered && !rendered.classList.contains("hidden");
      const blk = Math.max(3, (0.2 + amt) * Math.min(SW, SH) * 0.045);
      const bw = Math.max(1, Math.round(w / blk)), bh = Math.max(1, Math.round(hh / blk));
      if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
      if (m && v?.readyState >= 2) {
        const sx = m.cx + ((x - m.dx) / m.dw) * m.cw, sy = m.cy + ((y - m.dy) / m.dh) * m.ch;
        try {
          const ctx = cv.getContext("2d");
          if (drawRendered) ctx.drawImage(rendered, x / SW * rendered.width, y / SH * rendered.height,
            w / SW * rendered.width, hh / SH * rendered.height, 0, 0, bw, bh);
          else ctx.drawImage(v, sx, sy, (w / m.dw) * m.cw, (hh / m.dh) * m.ch, 0, 0, bw, bh);
        } catch {}
      }
    }
  }
  layer.style.pointerEvents = "none";  // only the boxes themselves take the mouse
}
// move / resize the box with the mouse (in 0..1 of the frame, like the export)
function stCensorDrag(e, id, dir) {
  const r = st.fxr.find((x) => x.id === id);
  if (!r) return;
  e.preventDefault(); e.stopPropagation();
  if (stUi.sel?.id !== id) { stUi.sel = { kind: "fxr", id }; stRenderInspector(); stDrawTimeline(); }
  const lt0 = stUi.t - r.at;
  const stage = r.targetOverlay ? stUi.ovEls.get(r.targetOverlay) : $("#stStage");
  if (!stage || !stage.clientWidth || !stage.clientHeight) return;
  const SW = stage.clientWidth, SH = stage.clientHeight, x0 = e.clientX, y0 = e.clientY;
  const transform = r.targetOverlay && getComputedStyle(stage).transform;
  const inverse = transform && transform !== "none" ? new DOMMatrix(transform).inverse() : null;
  const b0 = { x: kfAt(r, "x", lt0), y: kfAt(r, "y", lt0), w: kfAt(r, "w", lt0), h: kfAt(r, "h", lt0) };
  stPush();
  const MIN = 0.02;
  const move = (ev) => {
    const sx = ev.clientX - x0, sy = ev.clientY - y0;
    const dx = (inverse ? inverse.a * sx + inverse.c * sy : sx) / SW;
    const dy = (inverse ? inverse.b * sx + inverse.d * sy : sy) / SH;
    if (!dir) { kfPut(r, "x", lt0, clamp(b0.x + dx, 0, 1 - b0.w)); kfPut(r, "y", lt0, clamp(b0.y + dy, 0, 1 - b0.h)); }
    else {
      let L = b0.x, T = b0.y, R = b0.x + b0.w, B = b0.y + b0.h;
      if (dir.includes("w")) L = clamp(L + dx, 0, R - MIN);
      if (dir.includes("e")) R = clamp(R + dx, L + MIN, 1);
      if (dir.includes("n")) T = clamp(T + dy, 0, B - MIN);
      if (dir.includes("s")) B = clamp(B + dy, T + MIN, 1);
      kfPut(r, "x", lt0, L); kfPut(r, "y", lt0, T); kfPut(r, "w", lt0, R - L); kfPut(r, "h", lt0, B - T);
    }
    stDrawCensors(stUi.t);
  };
  const finish = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    stChanged(false);
    stRenderInspector();
  };
  window.addEventListener("pointermove", move, { signal: stSession?.controller.signal });
  window.addEventListener("pointerup", finish, { signal: stSession?.controller.signal });
  window.addEventListener("pointercancel", finish, { signal: stSession?.controller.signal });
}

// ---------------- sound visualizer ----------------
const ST_VIZ0 = { style: "mirror", source: "all", bars: 48, thick: 0.55, round: true, sym: true, sens: 1, smooth: 0.6,
  color: "#e0234e", opacity: 1, outline: 0, outlineColor: "#ffffff", glow: 18, glowColor: "#e0234e",
  shadowX: 0, shadowY: 0, shadowBlur: 0, shadowColor: "#000000", shadowOpacity: 0 };
const ST_VIZ_STYLES = [["bars", "Bars"], ["mirror", "Mirror"], ["vertical", "Vertical"], ["circle", "Circle"], ["wave", "Wave"]];
const ST_VIZ_BOX = { bars: { x: 0.2, y: 0.72, w: 0.6, h: 0.2 }, mirror: { x: 0.2, y: 0.7, w: 0.6, h: 0.22 }, vertical: { x: 0.12, y: 0.15, w: 0.08, h: 0.7 },
  circle: { x: 0.36, y: 0.25, w: 0.28, h: 0.5 }, wave: { x: 0.15, y: 0.72, w: 0.7, h: 0.18 } };
function stAddViz(style = "mirror") {
  if (!st.clips.length) return toast("Add a clip first");
  const targetLayer = !st.trackLocks?.["fxr:1"] ? 1 : !st.trackLocks?.["fxr:2"] ? 2 : 0;
  if (!targetLayer) return toast("Both Effects tracks are locked. Unlock one before adding an effect.");
  const total = stTotal();
  const busy = (n) => st.fxr.some((x) => (x.layer || 1) === n && x.at < total && x.at + x.dur > 0);
  stPush();
  const r = { id: uid(), at: 0, dur: total, layer: !busy(targetLayer) ? targetLayer : targetLayer === 1 && !st.trackLocks?.["fxr:2"] ? 2 : targetLayer === 2 && !st.trackLocks?.["fxr:1"] ? 1 : targetLayer, ...ST_FXR0, rampIn: 0, rampOut: 0,
    viz: { ...ST_VIZ0, style }, box: { ...ST_VIZ_BOX[style] } };
  st.fxr.push(r);
  stUi.sel = { kind: "fxr", id: r.id };
  stChanged(true);
  toast("Sound visualizer added for the whole video. Drag it on the preview, resize from its corners, and style it on the right.", 6000);
}
// frequency bands of a file (64 bands, 30 a second), worked out by the recorder and cached
function stSpectrum(src) {
  stUi.spec ??= new Map();
  return stAudioAnalysis(stUi.spec, "spectrum", src, 120, 1000, (j) => ({
    fps: j.fps || 30, bands: j.bands || 64, d: Uint8Array.from(atob(j.data || ""), (ch) => ch.charCodeAt(0)),
  }), () => {
    stUi.vizCache?.clear();
    stPlace(stUi.t);
  });
}
// bar heights for the whole item, 30 frames a second (the export uses exactly the same numbers)
function stVizData(r) {
  const z = r.viz, FPS = 30;
  const L = stTimes();
  const key = JSON.stringify([r.at, r.dur, z.source, z.bars, z.sens, z.smooth, z.sym, st.music.map((m) => [m.src, m.at, m.from, m.dur, m.mute]),
    st.clips.map((c, i) => [c.src, L.start[i], L.dur[i], c.in, c.out, c.speed, c.mute, c.reverse, c.freeze])]);
  stUi.vizCache ??= new Map();
  const hit = stUi.vizCache.get(r.id);
  if (hit && hit.key === key) return hit;
  const frames = Math.max(1, Math.ceil(r.dur * FPS)), n = z.bars, out = new Uint8Array(frames * n);
  let ready = true;
  const lv = new Float32Array(64), prev = new Float32Array(n);
  const add = (src, srcT) => {
    const sp = stSpectrum(src);
    if (!sp) { ready = false; return; }
    const f = Math.floor(srcT * sp.fps);
    if (f < 0 || (f + 1) * sp.bands > sp.d.length) return;
    for (let b = 0; b < 64 && b < sp.bands; b++) lv[b] = Math.max(lv[b], sp.d[f * sp.bands + b] / 255);
  };
  // which band each bar shows (symmetric: lows in the middle, highs at both ends)
  const bandOf = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const k = z.sym ? Math.abs((j + 0.5) / n - 0.5) * 2 : (j + 0.5) / n;
    bandOf[j] = Math.min(63, k * 56);
  }
  for (let f = 0; f < frames; f++) {
    const t = r.at + f / FPS;
    lv.fill(0);
    if (z.source !== "video") for (const m of st.music) if (!m.mute && (m.track || "music") === "music" && t >= m.at && t < m.at + m.dur) add(m.src, (m.from || 0) + (t - m.at));
    if (z.source !== "music")
      st.clips.forEach((c, i) => { const lt = t - L.start[i]; if (!c.mute && !c.freeze && lt >= 0 && lt < L.dur[i]) add(c.src, cMap(c).src(lt)); });
    for (let j = 0; j < n; j++) {
      const p = bandOf[j], a = Math.floor(p), w = p - a;
      let v = lv[a] * (1 - w) + lv[Math.min(63, a + 1)] * w;
      v = Math.min(1, Math.pow(Math.max(0, (v - 0.3) / 0.7), 1.4) * z.sens);
      const k = v > prev[j] ? 0.75 : 1 - z.smooth;     // quick up, smooth down
      prev[j] += (v - prev[j]) * k;
      out[f * n + j] = Math.round(prev[j] * 255);
    }
  }
  const res = { key, data: out, frames, fps: FPS, ready };
  if (ready) stUi.vizCache.set(r.id, res);
  return res;
}
function stVizSegs(z, lv, X, Y, W, H, S) {
  const n = z.bars, segs = [], val = (i) => Math.max(0.02, lv[i] / 255), cx = X + W / 2, cy = Y + H / 2;
  if (z.style === "vertical") {
    const slot = H / n, r = Math.max(0.5, (slot * z.thick) / 2);
    for (let i = 0; i < n; i++) { const y = Y + (i + 0.5) * slot, hw = (val(i) * W) / 2; segs.push([cx - hw, y, cx + hw, y, r]); }
  } else if (z.style === "circle") {
    const base = Math.min(W, H) * 0.28, len = Math.min(W, H) * 0.22, r = Math.max(0.5, ((2 * Math.PI * base) / n) * z.thick / 2);
    for (let i = 0; i < n; i++) { const a = (2 * Math.PI * i) / n - Math.PI / 2, l = base + val(i) * len; segs.push([cx + Math.cos(a) * base, cy + Math.sin(a) * base, cx + Math.cos(a) * l, cy + Math.sin(a) * l, r]); }
  } else if (z.style === "wave") {
    const r = Math.max(0.75, z.thick * 6 * S);
    for (const sg of [-1, 1]) for (let i = 0; i + 1 < n; i++)
      segs.push([X + (W * i) / (n - 1), cy + (sg * val(i) * H) / 2, X + (W * (i + 1)) / (n - 1), cy + (sg * val(i + 1) * H) / 2, r]);
  } else {
    const slot = W / n, r = Math.max(0.5, (slot * z.thick) / 2);
    for (let i = 0; i < n; i++) { const x = X + (i + 0.5) * slot, hh = val(i) * H; segs.push(z.style === "bars" ? [x, Y + H, x, Y + H - hh, r] : [x, cy - hh / 2, x, cy + hh / 2, r]); }
  }
  return segs;
}
const stRgba = (hex, a) => { const v = parseInt((hex || "#000000").slice(1), 16); return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`; };
// draw on the preview: same shapes and passes as the export (shadow, glow, outline, bars)
function stVizPaint(cv, r, t, w, hh, SH) {
  const z = { ...ST_VIZ0, ...r.viz }, S = SH / 1080;
  const vd = stVizData(r), f = Math.max(0, Math.min(vd.frames - 1, Math.floor((t - r.at) * vd.fps)));
  const lv = vd.data.subarray(f * z.bars, (f + 1) * z.bars);
  const pad = Math.ceil(z.outline * S + 1.5 * Math.max(z.glow, z.shadowBlur) * S + Math.max(Math.abs(z.shadowX), Math.abs(z.shadowY)) * S + 30);
  const dpr = window.devicePixelRatio || 1, CW = Math.round((w + 2 * pad) * dpr), CH = Math.round((hh + 2 * pad) * dpr);
  if (cv.width !== CW || cv.height !== CH) { cv.width = CW; cv.height = CH; }
  Object.assign(cv.style, { display: "block", left: -pad + "px", top: -pad + "px", width: w + 2 * pad + "px", height: hh + 2 * pad + "px", imageRendering: "auto" });
  const ctx = cv.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, CW, CH);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const segs = stVizSegs(z, lv, pad, pad, w, hh, S), ol = z.outline * S;
  const stroke = (extra, color) => {
    ctx.strokeStyle = color;
    ctx.lineCap = z.round ? "round" : "butt";
    for (const [ax, ay, bx, by, rr] of segs) { ctx.lineWidth = 2 * (rr + extra); ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx + (ax === bx && ay === by ? 0.01 : 0), by); ctx.stroke(); }
  };
  // shadow-only passes: draw the shape far away and throw its shadow back into place
  const shadowPass = (color, blur, ox, oy, times = 1) => {
    ctx.save();
    ctx.translate(-100000, 0);
    ctx.shadowColor = color; ctx.shadowBlur = blur; ctx.shadowOffsetX = (100000 + ox) * dpr; ctx.shadowOffsetY = oy * dpr;
    for (let i = 0; i < times; i++) stroke(ol, "#000");
    ctx.restore();
  };
  ctx.globalAlpha = z.opacity;
  if (z.shadowOpacity > 0) shadowPass(stRgba(z.shadowColor, z.shadowOpacity), z.shadowBlur * S * dpr, z.shadowX * S, z.shadowY * S);
  if (z.glow > 0) shadowPass(stRgba(z.glowColor || z.color, 1), z.glow * S * dpr, 0, 0, 2);
  if (ol > 0) stroke(ol, z.outlineColor);
  stroke(0, z.color);
  ctx.globalAlpha = 1;
}
function stVizPanel(r) {
  const z = (r.viz = { ...ST_VIZ0, ...r.viz });
  const sl = (label, min, max, step, key, fmt) => stSlider(label, min, max, step, () => z[key], (v) => (z[key] = v), fmt || ((v) => Math.round(v)));
  const col = (label, key) => h("div", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:70px" }, label),
    ...["#e0234e", "#fcc800", "#ffffff", "#4cc3ff", "#3ddc84", "#b06cff", "#000000"].map((c) =>
      h("button", { class: "st-swatch" + (z[key] === c ? " on" : ""), style: `background:${c}`, onclick: () => { stPush(); z[key] = c; stChanged(true); } })),
    h("input", { type: "color", value: z[key], onchange: (e) => { stPush(); z[key] = e.target.value; stChanged(true); } }));
  const vd = stVizData(r);
  return [
    panel("🎵 Sound visualizer",
      h("div", { class: "st-kv" }, h("span", {}, "From"), h("b", {}, fmtT(r.at)), h("span", {}, "To"), h("b", {}, fmtT(r.at + r.dur))),
      vd.ready ? null : h("p", { class: "muted small" }, "Listening to the sound… it moves as soon as that's done."),
      h("p", { class: "muted small" }, "Drag it on the preview to move it, drag a corner or edge to resize. Drag the block's ends on the timeline to show it for only part of the video."),
      stSegBtns(ST_VIZ_STYLES, z.style, (v) => { z.style = v; r.box = { ...ST_VIZ_BOX[v] }; }),
      h("span", { class: "muted small" }, "Moves to"),
      stSegBtns([["all", "All sound"], ["music", "Music only"], ["video", "Game / video"]], z.source, (v) => (z.source = v)),
      sl("Bars", 8, 128, 1, "bars"),
      stSlider("Bar thickness", 0.1, 1, 0.01, () => z.thick, (v) => (z.thick = v), (v) => Math.round(v * 100) + "%"),
      stSlider("Sensitivity", 0.3, 3, 0.05, () => z.sens, (v) => (z.sens = v), (v) => v.toFixed(2) + "×"),
      stSlider("Smoothness", 0, 0.95, 0.01, () => z.smooth, (v) => (z.smooth = v), (v) => Math.round(v * 100)),
      h("div", { class: "st-row" },
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: z.round, onchange: (e) => { stPush(); z.round = e.target.checked; stChanged(true); } }), h("span", {}, "Round ends")),
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: z.sym, onchange: (e) => { stPush(); z.sym = e.target.checked; stChanged(true); } }), h("span", {}, "Bass in the middle")))),
    panel("Colour", col("Bars", "color"), stSlider("Opacity", 0.1, 1, 0.01, () => z.opacity, (v) => (z.opacity = v), (v) => Math.round(v * 100) + "%")),
    panel("Outline", sl("Thickness", 0, 20, 0.5, "outline", (v) => (v ? v + " px" : "off")), col("Colour", "outlineColor")),
    panel("Glow (blur)", sl("Size", 0, 80, 1, "glow", (v) => (v ? v + " px" : "off")), col("Colour", "glowColor")),
    panel("Drop shadow",
      stSlider("Strength", 0, 1, 0.01, () => z.shadowOpacity, (v) => (z.shadowOpacity = v), (v) => (v ? Math.round(v * 100) + "%" : "off")),
      sl("Blur", 0, 80, 1, "shadowBlur", (v) => v + " px"), sl("Left / right", -60, 60, 1, "shadowX", (v) => v + " px"), sl("Up / down", -60, 60, 1, "shadowY", (v) => v + " px"),
      col("Colour", "shadowColor")),
    panel("Position and size",
      ...["x", "y", "w", "h"].map((k) => stKfSlider("fxr", r, k, { x: "Left", y: "Top", w: "Width", h: "Height" }[k], 0, 1, 0.01, (v) => Math.round(v * 100) + "%")),
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Track"),
        ...[1, 2].map((n) => h("button", { class: "btn ghost small" + ((r.layer || 1) === n ? " on" : ""), disabled: !!st.trackLocks?.["fxr:" + n], onclick: () => { stPush(); r.layer = n; stChanged(true); } }, "FX " + n)))),
  ];
}

// "Hide part of the video" buttons inside the Look group (a clip's Effects tab or an FX block)
function stCensorBtns(clip, fxr) {
  let at = () => stUi.t;
  if (clip) at = () => { const L = stTimes(), i = st.clips.indexOf(clip), a = L.start[i] ?? 0; return stUi.t >= a && stUi.t < a + (L.dur[i] ?? 0) ? stUi.t : a; };
  if (fxr) at = () => (stUi.t >= fxr.at && stUi.t < fxr.at + fxr.dur ? stUi.t : fxr.at);
  return h("div", { class: "st-censorbtns" },
    h("span", { class: "muted small" }, "Hide part of the video (a name, a chat…): adds a box you drag over it on the preview"),
    h("div", { class: "st-row" },
      h("button", { class: "btn small", onclick: () => stAddCensor("blur", at()) }, "🔲 Blur area"),
      h("button", { class: "btn ghost small", onclick: () => stAddCensor("pixel", at()) }, "▦ Pixelate area"),
      h("button", { class: "btn ghost small", onclick: () => stAddCensor("black", at()) }, "■ Black box")));
}

// ---------------- follow a moving thing (motion tracking) ----------------
// Steps the preview frame by frame, finds where the patch under the box went (template match on a small
// grey copy of the frame) and writes x / y keyframes for the box.
const stWaitFrame = (v, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve(false);
  let frame = 0, timeout = 0;
  const finish = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timeout);
    signal.removeEventListener("abort", finish);
    v.removeEventListener("seeked", ready);
    resolve(!signal.aborted);
  };
  const ready = () => { frame = requestAnimationFrame(finish); };
  signal.addEventListener("abort", finish, { once: true });
  if (!v.seeking && v.readyState >= 2) ready();
  else {
    timeout = setTimeout(finish, 1500);
    v.addEventListener("seeked", ready, { once: true });
  }
});
function stGrab(cv, k, slot, SW, SH) {
  const W = Math.max(8, Math.round(SW * k)), H = Math.max(8, Math.round(SH * k));
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const g = cv.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
  const m = slot.v._map;
  g.drawImage(slot.v, m.cx, m.cy, m.cw, m.ch, m.dx * k, m.dy * k, m.dw * k, m.dh * k);
  return stLumaFrame(g, W, H);
}
function stLumaFrame(g, W, H) {
  const d = g.getImageData(0, 0, W, H).data, out = new Float32Array(W * H);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) out[j] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  return { W, H, px: out };
}
function stCutPatch(f, x0, y0, tw, th) {
  const p = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) p[y * tw + x] = f.px[clamp(y0 + y, 0, f.H - 1) * f.W + clamp(x0 + x, 0, f.W - 1)];
  return p;
}
// best spot for the patch near (px, py): sum of absolute differences with the brightness evened out
function stMatch(f, tpl, tw, th, px, py, rad, wt) {
  let tm = 0; for (const v of tpl) tm += v; tm /= tpl.length;
  const stride = Math.max(1, Math.floor(Math.sqrt((tw * th) / 400)));  // sample ~400 pixels of the patch
  let best = Infinity, bx = px, by = py;
  for (let oy = -rad; oy <= rad; oy++) {
    const y0 = py + oy; if (y0 < -th / 3 || y0 + th > f.H + th / 3) continue;
    for (let ox = -rad; ox <= rad; ox++) {
      const x0 = px + ox; if (x0 < -tw / 3 || x0 + tw > f.W + tw / 3) continue;
      let m = 0, n = 0;
      const P = (x, y) => f.px[clamp(y0 + y, 0, f.H - 1) * f.W + clamp(x0 + x, 0, f.W - 1)];
      for (let y = 0; y < th; y += stride) for (let x = 0; x < tw; x += stride) { m += P(x, y); n++; }
      m /= n;
      let sad = 0;
      for (let y = 0; y < th; y += stride) {
        for (let x = 0; x < tw; x += stride) sad += wt[y * tw + x] * Math.abs(P(x, y) - m - (tpl[y * tw + x] - tm));
        if (sad >= best * n) break;
      }
      sad /= n;
      if (sad < best) { best = sad; bx = x0; by = y0; }
    }
  }
  return { x: bx, y: by, err: best };
}
// drop keys that a straight line between their neighbours already gets right (keeps the timeline readable)
function kfThin(k, tol = 0.003) {
  if (k.length < 3) return k;
  const out = [k[0]];
  let a = 0;
  for (let i = 2; i < k.length; i++) {
    const [t0, v0] = k[a], [t1, v1] = k[i];
    let ok = true;
    for (let j = a + 1; j < i && ok; j++) ok = Math.abs(v0 + ((v1 - v0) * (k[j][0] - t0)) / Math.max(1e-6, t1 - t0) - k[j][1]) <= tol;
    if (!ok) { out.push(k[i - 1]); a = i - 1; }
  }
  out.push(k[k.length - 1]);
  return out;
}
// Convert a point in the source frame to the normalized crop offset used by the renderer.
function stReframePan(x, y, width, height, zoom) {
  const cropWidth = Math.min(width, height * 9 / 16) / zoom;
  const cropHeight = Math.min(height, width * 16 / 9) / zoom;
  const axis = (point, size, crop) => size > crop ? clamp((point * size - crop / 2) / (size - crop), 0, 1) : 0.5;
  return [axis(x, width, cropWidth), axis(y, height, cropHeight)];
}
function stApplyVerticalReframe() {
  st.canvas = "9:16";
  st.fill = "crop";
  $("#stFill").value = "crop";
  stMark();
  stLayout();
  stChanged(true);
}
function stCenterReframe(clip) {
  stPush();
  clip.panX = clip.panY = 0.5;
  if (clip.kf) { delete clip.kf.panX; delete clip.kf.panY; }
  stApplyVerticalReframe();
}
function stFollowReframe(clip) {
  const session = stSession;
  if (!session || stUi.tracking) return;
  stStop();
  const layout = stTimes(), index = st.clips.indexOf(clip);
  if (index < 0) return;
  const map = cMap(clip), end = Math.max(0, map.dur - 0.02);
  const begin = clamp(stUi.t - layout.start[index], 0, end);
  if (end - begin < 0.1) return toast("Move the playhead earlier in this clip to follow forward.");
  const sourceTime = (offset) => stClipFrameTime(clip, map.src(offset));
  const controller = new AbortController(), { signal } = controller;
  const source = h("video", { class: "st-reframe-source", muted: true, preload: "auto", playsinline: true });
  const status = h("p", { class: "muted small", "aria-live": "polite" }, "Loading clip…");
  const close = () => controller.abort();
  const center = h("button", { class: "btn ghost small", disabled: true, onclick: () => track(0.5, 0.5) }, "Track center");
  const dlg = h("div", { class: "st-modalbg" }, h("div", { class: "st-modal wide", role: "dialog", "aria-label": "Follow a subject" },
    h("h2", {}, "Follow a subject"), status, source,
    h("div", { class: "st-row end" }, center, h("button", { class: "btn ghost small", onclick: close }, "Cancel"))));
  let ready = false, tracking = false;
  stUi.tracking = { stop: false };
  session.controller.signal.addEventListener("abort", close, { once: true });
  signal.addEventListener("abort", () => {
    session.controller.signal.removeEventListener("abort", close);
    stReleaseMedia(source);
    dlg.remove();
    if (stSession === session) stUi.tracking = null;
  }, { once: true });
  window.addEventListener("keydown", (event) => { if (event.key === "Escape") close(); }, { signal });
  source.addEventListener("error", () => { close(); toast("Couldn't open the source for tracking."); }, { once: true, signal });
  source.addEventListener("loadedmetadata", async () => {
    source.currentTime = sourceTime(begin);
    if (!(await stWaitFrame(source, signal))) return;
    if (source.readyState < 2 || source.seeking) { close(); return toast("Couldn't load a video frame for tracking."); }
    ready = true;
    center.disabled = false;
    status.textContent = "Click a subject to follow from this frame.";
  }, { once: true, signal });
  source.addEventListener("click", (event) => {
    const bounds = source.getBoundingClientRect();
    if (bounds.width && bounds.height) track((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
  }, { signal });
  document.body.append(dlg);
  source.crossOrigin = "anonymous";
  source.src = convertFileSrc(clip.src);

  async function track(x, y) {
    if (!ready || tracking || signal.aborted) return;
    tracking = true;
    center.disabled = true;
    const cv = document.createElement("canvas");
    const scale = Math.min(1, 256 / Math.max(source.videoWidth, source.videoHeight));
    const W = cv.width = Math.max(8, Math.round(source.videoWidth * scale));
    const H = cv.height = Math.max(8, Math.round(source.videoHeight * scale));
    const g = cv.getContext("2d", { willReadFrequently: true });
    const grab = () => { g.drawImage(source, 0, 0, W, H); return stLumaFrame(g, W, H); };
    const size = Math.max(6, Math.min(24, Math.round(Math.min(W, H) * 0.15)));
    const weights = new Float32Array(size * size).fill(1);
    const frames = Math.min(450, Math.ceil((end - begin) * 10));
    const points = [];
    let px = clamp(Math.round(x * W - size / 2), 0, W - size);
    let py = clamp(Math.round(y * H - size / 2), 0, H - size);
    let avg = -1, lost = 0;
    try {
      const original = stCutPatch(grab(), px, py, size, size), template = original.slice();
      for (let i = 0; i <= frames; i++) {
        const t = sourceTime(begin + (end - begin) * i / frames);
        if (i) {
          source.currentTime = t;
          if (!(await stWaitFrame(source, signal))) return;
          if (source.seeking || source.readyState < 2) break;
          const frame = grab();
          const match = stMatch(frame, template, size, size, px, py, Math.max(6, Math.round(size * 0.65)), weights);
          if (match.err > Math.max(28, avg * 2.5 + 5)) {
            if (++lost >= 4) break;
            continue;
          }
          lost = 0;
          px = match.x; py = match.y;
          avg = avg < 0 ? match.err : avg * 0.85 + match.err * 0.15;
          const patch = stCutPatch(frame, px, py, size, size);
          for (let j = 0; j < template.length; j++) template[j] = template[j] * 0.8 + patch[j] * 0.1 + original[j] * 0.1;
        }
        const pan = stReframePan((px + size / 2) / W, (py + size / 2) / H, source.videoWidth, source.videoHeight, kfAt(clip, "zoom", t, 1));
        points.push([t, ...pan]);
        status.textContent = `Following… ${Math.round(i / frames * 100)}%`;
      }
      if (signal.aborted) return;
      if (points.length < 2) { close(); return toast("Couldn't follow that subject. Try a patch with clearer edges."); }
      stPush();
      points.sort((a, b) => a[0] - b[0]);
      clip.kf ??= {};
      for (const [key, column] of [["panX", 1], ["panY", 2]]) {
        const outside = (clip.kf[key] || []).filter(([t]) => t < points[0][0] || t > points.at(-1)[0]);
        const tracked = kfThin(points.map((point) => [point[0], point[column]]));
        clip.kf[key] = [...outside, ...tracked].sort((a, b) => a[0] - b[0]);
      }
      close();
      stApplyVerticalReframe();
      toast(lost >= 4 ? "Tracking stopped when the subject was lost. You can adjust the remaining crop by hand." : "Vertical framing added. Drag the crop to correct a position.");
    } catch {
      close();
      toast("Couldn't read the video frames for tracking.");
    } finally {
      cv.width = cv.height = 0;
    }
  }
}

// Work within the one gameplay shot visible at the playhead. A transition
// contains two different images, so the tracker ends at its boundary.
function stTrackingWindow(item, t, layout, dir) {
  const inside = layout.start.findIndex((start, i) =>
    t >= start + (layout.tr[i - 1] || 0) && t < start + layout.dur[i] - layout.tr[i]);
  if (inside < 0) return null;
  const start = Math.max(item.at, layout.start[inside] + (layout.tr[inside - 1] || 0));
  const end = Math.min(item.at + item.dur, layout.start[inside] + layout.dur[inside] - layout.tr[inside]) - 0.001;
  if (t < start || t > end || Math.abs((dir > 0 ? end : start) - t) < 0.1) return null;
  return { slotIndex: inside % 2, stopAt: dir > 0 ? end : start };
}
function stCanTrack(kind, item) {
  if (!stSession || stUi.tracking) return false;
  if (st.trackLocks?.[kind === "title" ? "title" : "fxr:" + (item.layer || 1)]) {
    toast("Unlock the track before changing its motion.");
    return false;
  }
  return true;
}
function stPickTrackBox(kind, item, dir = 1, addTitle = false) {
  if (!stCanTrack(kind, item)) return;
  const t = stUi.t;
  if (!stTrackingWindow(item, t, stTimes(), dir)) return toast("Place the playhead inside this item, away from cuts and transitions.");
  stStop();
  const session = stSession, stage = $("#stStage"), project = st, revision = stUi.revision;
  const controller = new AbortController(), { signal } = controller;
  const cancel = () => controller.abort();
  const box = h("div", { class: "st-track-selection" });
  const picker = h("div", { class: "st-track-picker", tabindex: 0, "aria-label": "Draw a box over the subject" }, box);
  const bar = h("div", { class: "st-trackbar" }, "Drag a box around the subject",
    h("button", { class: "btn ghost small", onclick: cancel }, "Cancel"));
  let anchor = null;
  const point = (e) => {
    const r = picker.getBoundingClientRect();
    return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1)];
  };
  const rect = (e) => {
    const [x, y] = point(e);
    return { x: Math.min(x, anchor.x), y: Math.min(y, anchor.y), w: Math.abs(x - anchor.x), h: Math.abs(y - anchor.y) };
  };
  picker.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || anchor) return;
    const [x, y] = point(e);
    anchor = { x, y, id: e.pointerId };
    picker.setPointerCapture(e.pointerId);
  }, { signal });
  picker.addEventListener("pointermove", (e) => {
    if (anchor?.id !== e.pointerId) return;
    const b = rect(e);
    Object.assign(box.style, { left: b.x * 100 + "%", top: b.y * 100 + "%", width: b.w * 100 + "%", height: b.h * 100 + "%" });
  }, { signal });
  picker.addEventListener("pointerup", (e) => {
    if (anchor?.id !== e.pointerId) return;
    const b = rect(e);
    anchor = null;
    box.style.cssText = "";
    if (b.w * picker.clientWidth < 8 || b.h * picker.clientHeight < 8) return;
    cancel();
    if (st === project && stUi.revision === revision && stUi.t === t) stTrack(item, dir, kind, b, addTitle);
  }, { signal });
  picker.addEventListener("lostpointercapture", () => { anchor = null; box.style.cssText = ""; }, { signal });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    cancel();
  }, { signal, capture: true });
  session.controller.signal.addEventListener("abort", cancel, { once: true });
  signal.addEventListener("abort", () => {
    session.controller.signal.removeEventListener("abort", cancel);
    picker.remove(); bar.remove();
    if (stSession === session) stUi.tracking = null;
  }, { once: true });
  stUi.tracking = { stop: false };
  stage.append(picker, bar);
  picker.focus();
}
function stWriteTrackedPath(item, kind, points, seed) {
  const ordered = [...points].sort((a, b) => a[0] - b[0]);
  const lo = ordered[0][0], hi = ordered.at(-1)[0];
  item.kf ??= {};
  for (const [prop, col] of [["x", 1], ["y", 2]]) {
    const before = (item.kf[prop] || []).filter(([t]) => t < lo);
    const after = (item.kf[prop] || []).filter(([t]) => t > hi);
    const path = kfThin(ordered.map((p) => [p[0], p[col]]), 0.002);
    item.kf[prop] = [...before, ...path, ...after];
  }
  if (kind === "title") item.pos = "custom";
  else if (seed) {
    kfPut(item, "w", points[0][0], seed.w);
    kfPut(item, "h", points[0][0], seed.h);
  }
  item.kfEase = "linear";
}
async function stTrack(item, dir = 1, kind = "fxr", seed = null, addTitle = false) {
  if (!stCanTrack(kind, item)) return;
  const session = stSession, { signal } = session.controller, project = st, revision = stUi.revision;
  const t0 = stUi.t, window = stTrackingWindow(item, t0, stTimes(), dir);
  if (!window) return toast("Place the playhead inside this item, away from cuts and transitions.");
  const { slotIndex, stopAt } = window;
  const stage = $("#stStage"), SW = stage.clientWidth, SH = stage.clientHeight;
  if (!SW || !SH) return;
  const lt0 = t0 - item.at;
  const { x, y, w, h: height } = seed || Object.fromEntries(["x", "y", "w", "h"].map((prop) => [prop, kfAt(item, prop, lt0)]));
  const k = Math.min(480 / Math.max(SW, SH), 36 / Math.max(8, Math.min(w * SW, height * SH)), 1);
  const cv = document.createElement("canvas"), slot = stSlots()[slotIndex];
  const step = 1 / 15, n = Math.min(900, Math.ceil(Math.abs(stopAt - t0) / step));
  const job = { stop: false };
  stUi.tracking = job;
  stStop();
  const bar = h("div", { class: "st-trackbar" }, h("span", { "aria-live": "polite" }, "Tracking…"),
    h("button", { class: "btn ghost small", onclick: () => { job.stop = true; } }, "Stop"));
  stage.append(bar);
  const sample = async (t) => {
    stSeek(t);
    if (!(await stWaitFrame(slot.v, signal)) || st !== project || stUi.revision !== revision ||
        stage.clientWidth !== SW || stage.clientHeight !== SH || stUi.t !== t) return null;
    if (slot.v.seeking || slot.v.readyState < 2 || !slot.v._map) return null;
    return stGrab(cv, k, slot, SW, SH);
  };
  try {
    const firstFrame = await sample(t0);
    if (!firstFrame || job.stop) return;
    const padX = Math.round(w * SW * k * 0.3) + 2, padY = Math.round(height * SH * k * 0.3) + 2;
    const tw = Math.max(6, Math.round(w * SW * k)) + padX * 2, th = Math.max(6, Math.round(height * SH * k)) + padY * 2;
    let px = Math.round(x * SW * k) - padX, py = Math.round(y * SH * k) - padY;
    const template = stCutPatch(firstFrame, px, py, tw, th), first = template.slice();
    let sum = 0, squares = 0;
    for (const value of template) { sum += value; squares += value * value; }
    if (squares / template.length - (sum / template.length) ** 2 < 16)
      return toast("Choose a subject with clearer edges or more contrast.");
    const weights = new Float32Array(tw * th);
    for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++)
      weights[j * tw + i] = i >= padX && i < tw - padX && j >= padY && j < th - padY ? 1 : 0.25;
    const record = (t, left, top) => kind === "title"
      ? [t - item.at, clamp(left + w / 2, 0, 1), clamp(top - 0.035, 0.025, 0.975)]
      : [t - item.at, clamp(left, 0, 1 - w), clamp(top, 0, 1 - height)];
    const pts = [record(t0, x, y)], rad = Math.min(28, Math.max(6, Math.round(Math.max(tw, th) * 0.5)));
    let vx = 0, vy = 0, errAvg = -1, missed = 0;
    for (let i = 1; i <= n && !job.stop; i++) {
      const t = dir > 0 ? Math.min(stopAt, t0 + i * step) : Math.max(stopAt, t0 - i * step);
      const f = await sample(t);
      if (!f || job.stop) break;
      const m = stMatch(f, template, tw, th, Math.round(px + vx), Math.round(py + vy), rad, weights);
      if (m.err > Math.max(20, errAvg * 2.5 + 4)) {
        if (++missed >= 2) break;
        continue;
      }
      missed = 0;
      vx = vx * 0.5 + (m.x - px) * 0.5; vy = vy * 0.5 + (m.y - py) * 0.5;
      px = m.x; py = m.y;
      errAvg = errAvg < 0 ? m.err : errAvg * 0.85 + m.err * 0.15;
      const patch = stCutPatch(f, px, py, tw, th);
      for (let j = 0; j < template.length; j++) template[j] = template[j] * 0.8 + patch[j] * 0.1 + first[j] * 0.1;
      pts.push(record(t, (px + padX) / k / SW, (py + padY) / k / SH));
      bar.firstChild.textContent = `Tracking… ${Math.round(i / n * 100)}%`;
    }
    if (signal.aborted || st !== project || stUi.revision !== revision) return;
    if (pts.length < 2) return toast("Couldn't follow the subject. Try a tighter box with clearer edges.");
    stPush();
    stWriteTrackedPath(item, kind, pts, seed);
    if (addTitle) {
      item.dur = Math.min(item.dur, pts.at(-1)[0] + step);
      st.titles.push(item);
      stUi.sel = { kind: "title", id: item.id };
    }
    stUi.t = t0;
    stChanged(true);
    if (Math.abs(item.at + pts.at(-1)[0] - stopAt) > 0.01) {
      toast("Saved a partial path. Check where tracking stopped and track again to continue.");
    } else toast("Tracking saved as position keyframes.");
  } catch {
    if (!signal.aborted) toast("Couldn't read the video frames for tracking.");
  } finally {
    cv.width = cv.height = 0;
    bar.remove();
    if (stSession === session && stUi.tracking === job) {
      stUi.tracking = null;
      if (st === project && stUi.revision === revision) stSeek(t0);
    }
  }
}
function stCensorPanel(r) {
  const S2 = (label, key, fmt) => stSlider(label, 0, 1, 0.01, () => r.box[key], (v) => { r.box[key] = v; if (key === "x") r.box.x = Math.min(v, 1 - r.box.w); if (key === "y") r.box.y = Math.min(v, 1 - r.box.h); }, fmt || ((v) => Math.round(v * 100) + "%"));
  return [
    panel("🔲 " + ST_CENSOR_NAMES[r.censor],
      h("div", { class: "st-kv" }, h("span", {}, "From"), h("b", {}, fmtT(r.at)), h("span", {}, "To"), h("b", {}, fmtT(r.at + r.dur)), h("span", {}, "Length"), h("b", {}, fmtT(r.dur))),
      h("p", { class: "muted small" }, "Drag the box on the video to move it. Drag any corner or edge to make it bigger or smaller. Drag the block's ends on the timeline to set how long it stays."),
      stSegBtns([["blur", "Blur"], ["pixel", "Pixelate"], ["black", "Black box"]], r.censor, (v) => (r.censor = v)),
      r.censor !== "black" ? stSlider("Strength", 0.1, 1, 0.01, () => r.camt ?? 0.6, (v) => (r.camt = v), (v) => Math.round(v * 100)) : null,
      stSegBtns([[false, "Box"], [true, "Oval"]], !!r.round, (v) => (r.round = v)),
      h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("A") }, "⚑ Start at playhead"),
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("B") }, "⚑ End at playhead")),
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Track"),
        ...[1, 2].map((n) => h("button", { class: "btn ghost small" + ((r.layer || 1) === n ? " on" : ""), disabled: !!st.trackLocks?.["fxr:" + n], onclick: () => { stPush(); r.layer = n; stChanged(true); } }, "FX " + n)))),
    r.targetOverlay ? null : panel("Motion tracking",
      h("p", { class: "muted small" }, "Draw a box or move the existing blur box over the subject. Track again from a later frame to correct the path."),
      h("button", { class: "btn small", onclick: () => stPickTrackBox("fxr", r) }, "Track object"),
      h("div", { class: "st-row" },
        h("button", { class: "btn small", onclick: () => stTrack(r, 1) }, "▶ Follow forward"),
        h("button", { class: "btn ghost small", onclick: () => stTrack(r, -1) }, "◀ Follow back"))),
    panel("Position and size", ...[["x", "Left"], ["y", "Top"], ["w", "Width"], ["h", "Height"]].map(([k, l]) => stKfSlider("fxr", r, k, l, 0, 1, 0.01, (v) => Math.round(v * 100) + "%"))),
    stKfPanel("fxr", r),
  ];
}
function stEase(p, e) {
  p = clamp(p, 0, 1);
  return e === "linear" ? p : e === "in" ? p * p : e === "out" ? 1 - (1 - p) * (1 - p) : p * p * (3 - 2 * p);
}
// overlays that only depend on time: titles, blur background, music, clock, playhead
function stPaint() {
  if (!$("#stStage")) return;
  const t = stUi.t;
  $("#stEmpty").classList.toggle("hidden", st.clips.length > 0);
  const tl = $("#stTitles"), SH = $("#stStage").clientHeight;
  tl.innerHTML = "";
  let kf = 0;
  const kfBox = h("div", { class: "st-kfeed" });
  for (const ti of st.titles) {
    if (t < ti.at || t >= ti.at + ti.dur || !ti.text.trim()) continue;
    const el = stTitleEl(ti, t, SH, $("#stStage").clientWidth);
    if (!el) continue;
    if (ti.style === "killfeed") { kfBox.append(el); kf++; } else tl.append(el);
  }
  if (kf) tl.append(kfBox);
  const subEl = st.subs.length ? stSubEl(t, SH) : null;
  if (subEl) tl.append(subEl);
  const stage = $("#stStage");
  stage.classList.toggle("blur", st.fill === "blur");
  const v = stUi.ovSlot?.v;
  if (st.fill === "blur" && v && v.readyState >= 2) {
    const bg = $("#stBg"), ctx = bg.getContext("2d");
    const W = v.videoWidth, H = v.videoHeight, ar = bg.width / bg.height;
    let sw = W, sh = H;
    if (W / H > ar) sw = H * ar; else sh = W / ar;
    try { ctx.drawImage(v, (W - sw) / 2, (H - sh) / 2, sw, sh, 0, 0, bg.width, bg.height); } catch {}
  }
  stSyncMusic();
  $("#stTime").textContent = `${fmtT(t)} / ${fmtT(stTotal())}`;
  const ph = $("#stHead");
  if (ph) ph.style.left = ST_HEAD + t * stUi.pps + "px";
  const rh = $("#stRampHead");
  if (rh) stDrawRampHead();
}
function stSyncMusic() {
  const t = stUi.t, gf = st.fadeMusic === false ? 0 : stGlobalFade(t), gfa = stGlobalFade(t);
  let duckGain = 1;
  if (st.duck && st.duckSource === "mic") {
    duckGain = stMicDuckGain(stMicDuckCurve(), t);
  } else if (st.duck) {
    const target = stGameLevel(t) > 0.02 ? st.duckLevel / 100 : 1;
    stUi.duckG += (target - stUi.duckG) * (target < stUi.duckG ? 0.35 : 0.06);
    duckGain = stUi.duckG;
  }
  const live = new Set();
  for (const m of st.music) {
    live.add(m.id);
    let el = stUi.audio.get(m.id);
    const inside = t >= m.at && t < m.at + m.dur && t < stTotal();
    if (stUi.playing && stUi.rate === 1 && inside) {
      if (!el || el.dataset.src !== m.src) {
        stReleaseMedia(el);
        el = new Audio();
        if (stSession?.audioMonitor?.node) {
          el.crossOrigin = "anonymous";
          stPreviewAudioFallback(el, m.src);
        }
        el.src = convertFileSrc(m.src);
        el.dataset.src = m.src;
        stUi.audio.set(m.id, el);
      }
      const want = m.from + (t - m.at), tl = t - m.at, sfx = m.track === "sfx", voice = m.track === "voice";
      // a voiceover follows the Mic bus and lowers the game and music under it (same as the export)
      let g = voice ? (m.vol / 100) * stBusAt("mic", t) * (1 - gfa)
        : (m.vol / 100) * stBusAt(sfx ? "sfx" : "music", t) * (sfx ? 1 - gfa : (1 - gf) * duckGain * stVoiceDuckGain(t));
      if (m.fadeIn > 0 && tl < m.fadeIn) g *= tl / m.fadeIn;
      if (m.fadeOut > 0 && m.dur - tl < m.fadeOut) g *= (m.dur - tl) / m.fadeOut;
      stPreviewVolume(el, stUi.audioCensorMask & (voice ? 2 : sfx ? 8 : 4) ? 0 : g, voice ? 3 : sfx ? 2 : 1);
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      // Music and SFX should not drift by a third of a second; don't interrupt an active seek.
      else if (!el.seeking && Math.abs(el.currentTime - want) > 0.12) el.currentTime = want;
    } else if (el && !el.paused) el.pause();
  }
  for (const [id, el] of stUi.audio) if (!live.has(id)) { stReleaseMedia(el); stUi.audio.delete(id); }
}

function stMicPreviewFile(src) {
  const session = stSession;
  if (!session) return null;
  session.micFiles ??= new Map();
  return stAudioAnalysis(session.micFiles, "mic_preview", src, 120, 500, (file) => file,
    () => stPlace(stUi.t), false, true);
}
function stReleaseMicPreview(session) {
  for (const player of session.micPlayers || []) stReleaseMedia(player);
  session.micPlayers = [];
}
function stSyncMicPreview(slot, src, time, gain, audible) {
  const session = stSession;
  const players = session.micPlayers ??= [];
  let player = players[slot.k];
  const file = stMicPreviewFile(src);
  if (player && player.dataset.src !== file) {
    stReleaseMedia(player);
    players[slot.k] = player = null;
  }
  if (!file) return;
  if (!player) {
    player = players[slot.k] = new Audio();
    if (session.audioMonitor?.node) {
      player.crossOrigin = "anonymous";
      stPreviewAudioFallback(player, file);
    }
    player.src = convertFileSrc(file);
    player.dataset.src = file;
  }
  player.playbackRate = slot.v.playbackRate;
  player.preservesPitch = slot.v.preservesPitch;
  stPreviewVolume(player, gain, 3);
  if (!audible || player.readyState < 1 || time >= player.duration) {
    player.pause();
    return;
  }
  if (!player.seeking && (player.paused || Math.abs(player.currentTime - time) > 0.1)) player.currentTime = time;
  if (player.paused) player.play().catch(() => {});
}

// ---------------- playback ----------------
function stSeek(t) {
  if (!st) return;
  stUi.t = clamp(t, 0, stTotal());
  if (stUi.playing) { stUi.clock0 = performance.now(); stUi.t0 = stUi.t; }
  stPlace(stUi.t);
  stKfRefresh();
}
function stScrubTo(time) {
  const at = clamp(time, 0, stTotal());
  if (!stUi.scrubAudioEnabled || at >= stTotal()) {
    if (stUi.audioScrub) stStop();
    stSeek(at);
    return;
  }
  const now = performance.now();
  const previous = stUi.audioScrub;
  if (previous && now - previous.started < 55) {
    previous.at = at;
    return;
  }
  if (!previous) {
    stUi.playing = true;
    stUi.rate = 1;
    stStartBleep();
    stSession?.audioMonitor?.context.resume().catch(() => {});
  }
  stUi.audioScrub = { at, started: now, until: now + 140 };
  stSeek(at);
  if (!previous) stTick();
}
// sliders of an animated item show the value at the playhead, so refresh them when it moves
function stKfRefresh() {
  const it = stSelItem();
  if (!stSession || stUi.playing || !kfAny(it)) return;
  clearTimeout(stUi.kfT);
  stUi.kfT = setTimeout(() => {
    if (document.activeElement?.closest?.(".st-insp")) return;  // don't yank a field being typed in
    const box = $(".st-insp"), y = box?.scrollTop;
    stRenderInspector();
    if (box && $(".st-insp")) $(".st-insp").scrollTop = y;
  }, 90);
}
function stSelectedRange(total = stTotal()) {
  if (!stUi.reviewRange || stUi.rangeProject !== st) return null;
  const { start, end } = stUi.reviewRange;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const a = clamp(Math.min(start, end), 0, total), b = clamp(Math.max(start, end), 0, total);
  return b - a >= 0.1 ? { start: a, end: b } : null;
}
function stSetRangePoint(edge) {
  if (!st.clips.length) return toast("Add a clip before setting a range.");
  stStop();
  if (stUi.rangeProject !== st) {
    stUi.rangeProject = st;
    stUi.reviewRange = {};
  }
  stUi.reviewRange[edge] = clamp(stUi.t, 0, stTotal());
  stDrawTimeline();
  toast(`Range ${edge} set at ${fmtT(stUi.t)}`);
}
function stRangeMenu(anchor) {
  const range = stSelectedRange();
  stMoreMenu(anchor, [
    ["[", "Set range start", "At the playhead", () => stSetRangePoint("start")],
    ["]", "Set range end", "At the playhead", () => stSetRangePoint("end")],
    ...(range ? [
      ["↻", "Loop preview", `${fmtT(range.start)} → ${fmtT(range.end)}`, () => {
        stStop();
        stSeek(range.start);
        stUi.loopRange = true;
        stToggle();
      }],
      ["⬆", "Export selected range", `Length ${fmtT(range.end - range.start)}`, () => stExportDialog(true)],
    ] : []),
    ...(stUi.rangeProject === st ? [["×", "Clear range", "", () => {
      stStop();
      stUi.rangeProject = null;
      stUi.reviewRange = null;
      stDrawTimeline();
    }]] : []),
  ]);
}
function stTick() {
  if (!stUi.playing) return;
  if (!stSession) return stStop();
  const now = performance.now();
  stUi.t = stUi.t0 + ((now - stUi.clock0) / 1000) * stUi.rate;
  const scrub = stUi.audioScrub;
  if (scrub && (now >= scrub.until || stUi.t >= stTotal())) {
    stStop();
    stSeek(scrub.at);
    return;
  }
  const range = stUi.loopRange ? stSelectedRange() : null;
  if (range && (stUi.t >= range.end || stUi.t < range.start)) {
    const length = range.end - range.start;
    const offset = Math.max(0, stUi.t - range.start) % length;
    stUi.t = stUi.t0 = range.start + offset;
    stUi.clock0 = now;
  }
  if (stUi.t >= stTotal()) { stStop(); stSeek(stUi.rate === 1 ? 0 : stTotal()); return; }
  if (stUi.t <= 0 && stUi.rate < 0) { stStop(); stSeek(0); return; }
  stPlace(stUi.t);
  if (!scrub) stFollow();
  stUi.raf = requestAnimationFrame(stTick);
}
function stToggle() {
  if (stUi.tracking) return;
  if (stUi.audioScrub) {
    const { at } = stUi.audioScrub;
    stStop();
    stSeek(at);
  } else if (stUi.playing) return stStop();
  if (!st.clips.length) return;
  if (!stUi.loopRange && stUi.t >= stTotal() - 0.05) stUi.t = 0;
  stUi.rate = 1;
  stUi.playing = true;
  stStartBleep();
  stUi.clock0 = performance.now();
  stUi.t0 = stUi.t;
  stSession?.audioMonitor?.context.resume().catch(() => {});
  $("#stPlay").textContent = "⏸";
  stTick();
}
// J / K / L shuttle: L = forward (press again for 2x, 4x), J = backward, K = stop
function stShuttle(dir) {
  if (stUi.tracking || !st.clips.length) return;
  stUi.loopRange = false;
  if (dir === 0) return stStop();
  const cur = stUi.playing ? stUi.rate : 0;
  const next = Math.sign(cur) === dir ? clamp(cur * 2, -8, 8) : dir;
  stUi.t0 = stUi.t; stUi.clock0 = performance.now();
  stUi.audioScrub = null;
  stUi.rate = next;
  if (!stUi.playing) { stUi.playing = true; stStartBleep(); stSession?.audioMonitor?.context.resume().catch(() => {}); $("#stPlay").textContent = "⏸"; stTick(); }
  toast(next === 1 ? "Play" : `${next > 0 ? "▶▶" : "◀◀"} ${Math.abs(next)}×`, 900);
}
function stStop() {
  stUi.audioScrub = null;
  for (const player of stSession?.micPlayers || []) player?.pause();
  const bleep = stSession?.bleep;
  if (bleep) {
    const now = bleep.context.currentTime;
    bleep.gain.gain.cancelScheduledValues(now);
    bleep.gain.gain.setValueAtTime(0, now);
    bleep.level = 0;
    bleep.context.suspend().catch(() => {});
  }
  stSession?.audioMonitor?.context.suspend().catch(() => {});
  if (stSession?.audioMonitor?.node) stPaintAudioMeters([0, 0, 0, 0, 0, 0]);
  stUi.loopRange = false;
  stUi.rate = 1;
  for (const el of stUi.ovEls.values()) el.querySelector("video")?.pause();
  stUi.playing = false;
  cancelAnimationFrame(stUi.raf);
  for (const s of $("#stStage") ? stSlots() : []) s.v.pause();
  for (const el of stUi.audio.values()) el.pause();
  if ($("#stPlay")) $("#stPlay").textContent = "▶";
  stKfRefresh();
}
// keep the playhead visible while playing
function stFollow() {
  const tl = $("#stTl");
  if (!tl) return;
  const x = ST_HEAD + stUi.t * stUi.pps;
  if (x > tl.scrollLeft + tl.clientWidth - 40 || x < tl.scrollLeft + ST_HEAD) tl.scrollLeft = x - 120;
}

// ---------------- timeline ----------------
const ST_HEAD = 120; // track header column (px)
const ST_TOOLS = [["select", "Select", "A", "↖"], ["blade", "Blade: click to cut", "B", "✂"], ["slip", "Slip: move the footage inside a clip", "Y", "⇔"], ["slide", "Slide: move a clip between its neighbours", "U", "⇹"]];
function stSetTool(t) {
  stUi.tool = t;
  $$("#stTools button").forEach((b) => b.classList.toggle("on", b.dataset.v === t));
  const tl = $("#stTl");
  if (tl) tl.dataset.tool = t;
}
const ST_VOLUME_BUSES = ["game", "mic", "music", "sfx"];
const stMasterGain = () => (st.masterVolume ?? 100) / 100;
function stAutomationAt(points, t) {
  if (!points?.length) return 1;
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= t) lo = mid + 1;
    else hi = mid;
  }
  const from = points[lo - 1] || [0, 1], to = points[lo];
  if (!to || to[0] <= from[0]) return from[1];
  return from[1] + (to[1] - from[1]) * clamp((t - from[0]) / (to[0] - from[0]), 0, 1);
}
const stBusAt = (bus, t) => stBus(bus) * stAutomationAt(st.mix[bus].points, t);
function stVolumeLane(bus, total, pps, lockKey) {
  const width = total * pps, W = Math.min(8192, Math.max(1, Math.ceil(width))), H = 36;
  const name = bus === "sfx" ? "SFX" : bus[0].toUpperCase() + bus.slice(1);
  const mix = st.mix[bus], locked = !!st.trackLocks?.[lockKey];
  const canvas = h("canvas", { width: W, height: H, class: "st-volume-lane", tabindex: locked ? -1 : 0,
    "aria-label": name + " volume automation", style: `left:${ST_HEAD}px;width:${width}px`,
    title: locked ? "Unlock the track to edit automation" : "Click to add, drag to adjust, right-click to remove. Keyboard: Enter adds at playhead, arrows adjust, Delete removes." });
  const points = () => mix.points || [];
  let active = null, drag = null;
  const y = (gain) => 3 + (1 - gain / 2) * (H - 6);
  const x = (time) => time / total * W;
  function paint() {
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "#10121bad";
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = "#ffffff35";
    ctx.beginPath(); ctx.moveTo(0, y(1)); ctx.lineTo(W, y(1)); ctx.stroke();
    ctx.strokeStyle = "#fcc800";
    ctx.beginPath();
    ctx.moveTo(0, y(stAutomationAt(points(), 0)));
    for (const [time, gain] of points()) {
      if (time >= total) break;
      ctx.lineTo(x(time), y(gain));
    }
    ctx.lineTo(W, y(stAutomationAt(points(), total)));
    ctx.stroke();
    for (const point of points()) {
      if (point[0] > total) break;
      ctx.fillStyle = point === active ? "#fff" : "#fcc800";
      ctx.beginPath(); ctx.arc(x(point[0]), y(point[1]), 3, 0, 2 * Math.PI); ctx.fill();
    }
  }
  const coords = (e) => {
    const r = canvas.getBoundingClientRect();
    return [clamp((e.clientX - r.left) / r.width * total, 0, total),
      clamp(2 * (1 - ((e.clientY - r.top) * H / r.height - 3) / (H - 6)), 0, 2)];
  };
  const nearest = (time, gain) => points().find(([t, v]) => Math.abs(t - time) * pps < 7 && Math.abs(y(v) - y(gain)) < 7);
  const storedAt = (time) => points().find(([t]) => Math.abs(t - time) < 0.001);
  const save = () => { stUi.revision++; stScheduleSave(); stRefreshFrame(); };
  function add(time, gain) {
    const fixed = Math.round(time * 1000) / 1000;
    active = storedAt(fixed);
    if (!active) {
      mix.points ??= [];
      active = [fixed, gain];
      mix.points.push(active);
      mix.points.sort((a, b) => a[0] - b[0]);
    }
  }
  function remove(point) {
    stPush();
    mix.points = points().filter((item) => item !== point);
    active = null;
    save(); paint();
  }
  canvas.addEventListener("pointerdown", (e) => {
    if (locked || e.button !== 0) return;
    e.stopPropagation();
    canvas.focus({ preventScroll: true });
    const [time, gain] = coords(e);
    stPush();
    active = nearest(time, gain);
    if (!active) add(time, gain);
    drag = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    save(); paint();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== drag || !active) return;
    const [time, gain] = coords(e), index = points().indexOf(active);
    active[0] = clamp(Math.round(time * 1000) / 1000, index ? points()[index - 1][0] + 0.001 : 0,
      Math.max(active[0], Math.min(total, (points()[index + 1]?.[0] ?? Infinity) - 0.001)));
    active[1] = gain;
    save(); paint();
  });
  canvas.addEventListener("lostpointercapture", () => { drag = null; });
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault(); e.stopPropagation();
    const point = nearest(...coords(e));
    if (!locked && point) remove(point);
  });
  canvas.addEventListener("keydown", (e) => {
    if (locked || !["Enter", "Delete", "Backspace", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === "Enter") {
      stPush(); add(stUi.t, stAutomationAt(points(), stUi.t)); save();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const i = points().indexOf(active);
      active = points()[clamp(i + (e.key === "ArrowLeft" ? -1 : 1), 0, points().length - 1)];
    } else if (active && (e.key === "Delete" || e.key === "Backspace")) remove(active);
    else if (active) {
      stPush(); active[1] = clamp(active[1] + (e.key === "ArrowUp" ? 0.05 : -0.05), 0, 2); save();
    }
    if (active) canvas.setAttribute("aria-label", `${name} volume at ${fmtT(active[0])}, ${Math.round(active[1] * 100)}%`);
    paint();
  });
  paint();
  return canvas;
}

function stDrawTimeline() {
  const tl = $("#stTl");
  if (!tl || !stSession || !st) return;
  const scroll = tl.scrollLeft, scrollY = tl.scrollTop;
  const pps = stUi.pps, L = stTimes(), total = L.total;
  const end = stTimelineEnd() + 10;
  tl.innerHTML = "";
  tl.dataset.tool = stUi.tool;
  const inner = h("div", { class: "st-inner", style: `width:${ST_HEAD + end * pps}px` });
  // ruler + markers
  const ruler = h("div", { class: "st-ruler", id: "stRuler" }, h("div", { class: "st-lbl" }, h("span", { class: "muted small" }, "M = marker")));
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((x) => x * pps >= 70) || 600 * Math.max(1, Math.ceil(70 / (600 * pps)));
  for (let x = 0; x <= end; x += step) ruler.append(h("span", { class: "st-tick", style: `left:${ST_HEAD + x * pps}px` }, fmtTime(x)));
  const review = stSelectedRange(total);
  if (review) ruler.append(h("div", { class: "st-review-range", title: `Selected range ${fmtT(review.start)} → ${fmtT(review.end)}`,
    style: `left:${ST_HEAD + review.start * pps}px;width:${(review.end - review.start) * pps}px` }));
  for (const w of ["A", "B"]) if (stUi["mark" + w] != null) ruler.append(h("div", { class: "st-flag", "data-flag": w, title: `Flag ${w}: drag it, or press ${w === "A" ? "I" : "O"} to put it at the playhead`, style: `left:${ST_HEAD + stUi["mark" + w] * pps}px` }, w));
  if (stUi.markA != null && stUi.markB != null) ruler.append(h("div", { class: "st-flagspan", style: `left:${ST_HEAD + stUi.markA * pps}px;width:${(stUi.markB - stUi.markA) * pps}px` }));
  for (const m of st.markers) ruler.append(h("div", {
    class: "st-marker", "data-marker": m.id, role: "button", tabindex: "0",
    "aria-label": `Jump to marker ${m.label || "unnamed"} at ${fmtT(m.t)}`,
    title: (m.label || "Marker") + " · Enter/Space to jump · double-click for replay or marker options",
    style: `left:${ST_HEAD + m.t * pps}px`,
    onkeydown: (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault(); e.stopPropagation();
      stStop(); stSeek(m.t); stFollow();
    }
  }, h("span", {}, m.label || "")));
  for (const cut of st.cameraCuts || []) if (cut.t < total) {
    ruler.append(h("button", { type: "button", class: "st-camera-cut", style: `left:${ST_HEAD + cut.t * pps}px`,
      title: `Edit camera cut at ${fmtT(cut.t)}`, "aria-label": `Edit ${ST_CAMERA_ANGLES[cut.mode - 1]?.[1]} cut at ${fmtT(cut.t)}`,
      onclick: () => { stSeek(cut.t); stCameraCutDialog(cut); } }, cut.mode));
  }
  inner.append(ruler);

  const header = (label, bus, lockKey) => h("div", { class: "st-lbl" }, (() => {
      const m = label.match(/^(FX\s?\d|CC|[A-Z]\d?)\s+(.+)$/);
      return m ? h("span", { class: "st-lname" }, h("i", {}, m[1].replace(/\s+/g, "")), m[2].trim()) : h("span", {}, label);
    })(),
    h("span", { class: "st-lblbtns" },
      h("button", { class: "st-lock" + (st.trackLocks?.[lockKey] ? " locked" : ""), title: st.trackLocks?.[lockKey] ? "Unlock track" : "Lock track", "data-lock": lockKey, "aria-label": st.trackLocks?.[lockKey] ? "Unlock track" : "Lock track" }, st.trackLocks?.[lockKey] ? "🔒" : "🔓"),
      bus ? h("button", { class: "st-ms" + (st.mix[bus].mute ? " m" : ""), title: "Mute", "data-bus": bus, "data-ms": "mute" }, "M") : null,
      bus ? h("button", { class: "st-ms" + (st.mix[bus].solo ? " s" : ""), title: "Solo", "data-bus": bus, "data-ms": "solo" }, "S") : null));
  // tracks with nothing on them are drawn slim, so the busy ones get the room
  const track = (kind, label, kids, bus, extra = "", lockKey = kind) => h("div", { class: `st-track k-${kind} ${extra}${st.trackLocks?.[lockKey] ? " st-track-locked" : ""}${kind !== "clip" && !bus && !kids.filter(Boolean).length ? " st-trk-empty" : ""}`, "data-kind": kind, "data-lock-key": lockKey }, header(label, bus, lockKey), ...kids,
    bus && total > 0 && stUi.showVolume ? stVolumeLane(bus, total, pps, lockKey) : null);
  const isSel = (kind, id) => (stUi.sel?.id === id && (stUi.sel?.kind === kind || (kind === "clip" && stUi.sel?.kind === "clipA"))) || stUi.multi.some((x) => x.id === id && x.kind === kind);
  const block = (kind, item, x, w, body, cls = "") =>
    h("div", { class: `st-block k-${kind}${isSel(kind, item.id) ? " sel" : ""} ${cls}`, "data-id": item.id, "data-kind": kind, style: `left:${ST_HEAD + x * pps}px;width:${Math.max(6, w * pps)}px` },
      h("div", { class: "st-h l", "data-edge": "l" }), body, h("div", { class: "st-h r", "data-edge": "r" }),
      ...kfTimes(kind, item).filter((t) => t >= 0 && t <= w + 0.01).map((t) => h("i", { class: "st-kfdot", style: `left:${t * pps}px` })));

  // T: text
  // overlapping texts get their own lane so every block stays clickable
  const lanesEnd = [], laneOf = new Map();
  for (const t of [...st.titles].sort((x, y) => x.at - y.at)) {
    let ln = lanesEnd.findIndex((e) => e <= t.at + 0.001);
    if (ln < 0) { ln = lanesEnd.length; lanesEnd.push(0); }
    lanesEnd[ln] = t.at + t.dur;
    laneOf.set(t.id, ln);
  }
  const tRow = track("title", "T  Text", st.titles.map((t) => {
    const b = block("title", t, t.at, t.dur, h("div", { class: "st-bbody" }, h("span", {}, (t.style === "killfeed" ? "☠ " : t.style === "card" ? "▣ " : "") + (t.text.split("\n")[0] || "(empty)"))));
    b.style.top = 3 + laneOf.get(t.id) * 26 + "px";
    b.style.bottom = "auto";
    b.style.height = "23px";
    return b;
  }));
  tRow.style.height = Math.max(36, 6 + Math.max(1, lanesEnd.length) * 26) + "px";
  inner.append(tRow);
  inner.append(track("sub", "CC  Subtitles", st.subs.map((x) => block("sub", x, x.at, x.dur, h("div", { class: "st-bbody" }, h("span", {}, x.words.map((w) => w.w).join(" ") || "…"))))));
  // V3 / V2: overlays
  for (const layer of [3, 2]) {
    const row = track("ov", `V${layer}  Overlay`, st.overlays.filter((o) => o.layer === layer && o.dur > 0).map((o) => {
      const b = block("ov", o, o.at, o.dur, h("div", { class: "st-bbody" }, h("span", {}, (o.kind === "image" ? "🖼 " : "⧉ ") + o.name), h("small", {}, `${stWebcamLinked(o) ? "Linked · " : ""}${Math.round(o.w * 100)}%${o.kind === "video" && !o.mute ? " · 🔊" : ""}`)));
      if (o.webcamOf && st.layoutWebcam === false) {
        b.classList.add("st-layout-hidden");
        b.title = "Webcam hidden by the current layout";
      }
      if (o.kind === "image") b.style.backgroundImage = `linear-gradient(rgba(20,20,24,.5),rgba(20,20,24,.5)),url("${convertFileSrc(o.src)}")`;
      else { const th = stUi.thumbs.get(o.src); if (th) b.style.backgroundImage = `linear-gradient(rgba(20,20,24,.55),rgba(20,20,24,.55)),url("${th}")`; else stThumb(o.src); }
      return b;
    }), null, "v" + layer, "ov:" + layer);
    row.dataset.layer = layer;
    inner.append(row);
  }

  // FX 2 / FX 1: effect regions (A -> B). Both layers add up; FX 2 sits on top of FX 1.
  for (const layer of [2, 1]) {
    const row = track("fxr", `FX ${layer}  Effects`, st.fxr.filter((r) => (r.layer || 1) === layer).map((r) => {
      const b = block("fxr", r, r.at, r.dur, h("div", { class: "st-bbody" }, h("span", {}, (r.bypassed ? "Off · " : "✦ ") + (r.targetOverlay ? (st.overlays.find((o) => o.id === r.targetOverlay)?.name || "Overlay") + " · " : "") + stFxrName(r))));
      b.append(h("i", { class: "st-fadein", style: `width:${r.rampIn * pps}px` }), h("i", { class: "st-fadeout", style: `width:${r.rampOut * pps}px` }));
      return b;
    }), null, "fx" + layer, "fxr:" + layer);
    row.dataset.layer = layer;
    inner.append(row);
  }
  // V1: main video
  const vKids = [];
  st.clips.forEach((c, i) => {
    const ramp = c.ramp?.length > 0;
    const info = [fmtT(L.dur[i]), ramp ? "ramp" : c.speed !== 1 ? `${c.speed}×` : "", c.mute ? "muted" : "", c.zoom > 1 ? `zoom ${c.zoom.toFixed(1)}×` : ""].filter(Boolean).join(" · ");
    const b = block("clip", c, L.start[i], L.dur[i], h("div", { class: "st-bbody", title: c.name }, h("span", {}, stNiceName(c.name)), h("small", {}, info)), ramp || c.speed !== 1 ? "speed" : "");
    const th = stUi.thumbs.get(c.src);
    if (th) b.style.backgroundImage = `linear-gradient(rgba(20,20,24,.55),rgba(20,20,24,.55)),url("${th}")`;
    else stThumb(c.src);
    b.append(h("i", { class: "st-fadein", style: `width:${c.fadeIn * pps}px` }), h("i", { class: "st-fadeout", style: `width:${c.fadeOut * pps}px` }),
      h("div", { class: "st-fh l", "data-edge": "fl", title: "Drag to fade in", style: `left:${c.fadeIn * pps}px` }),
      h("div", { class: "st-fh r", "data-edge": "fr", title: "Drag to fade out", style: `right:${c.fadeOut * pps}px` }));
    if (ramp) b.append(stRampSpark(c, L.dur[i] * pps));
    if (!(c.freeze > 0) && !st.trackLocks?.clip && !st.trackLocks?.title) {
      const map = cMap(c);
      for (const moment of stReplayEvents(c)) {
        const elapsed = map.out(stClipFrameTime(c, moment));
        const event = (c.kills || []).includes(moment) ? "kill" : "mark";
        b.append(h("button", { type: "button", class: "st-replay-marker",
          style: `left:${clamp(elapsed * pps, 5, Math.max(5, L.dur[i] * pps - 5))}px`,
          "aria-label": `Add replay for ${event} at ${fmtT(L.start[i] + elapsed)}`,
          title: `Add replay · ${event} at ${fmtT(L.start[i] + elapsed)}`,
          onclick: () => stReplayDialog(c, moment) }, event === "kill" ? "◆" : "•"));
      }
    }
    vKids.push(b);
  });
  st.clips.forEach((c, i) => {
    if (i + 1 >= st.clips.length) return;
    if (L.tr[i] > 0) {
      const sel = stUi.sel?.kind === "trans" && stUi.sel.id === c.id;
      vKids.push(h("div", { class: "st-trans" + (sel ? " sel" : ""), "data-trans": c.id, title: trName(c.tr.type) + " · click to edit, drag to roll the cut",
        style: `left:${ST_HEAD + L.start[i + 1] * pps}px;width:${Math.max(14, L.tr[i] * pps)}px` },
        h("span", {}, (ST_TRANS.find((x) => x[0] === c.tr.type)?.[2] || "◆") + (L.tr[i] * pps > 70 ? " " + trName(c.tr.type) : ""))));
    } else {
      vKids.push(h("button", { class: "st-cut", "data-cut": c.id, title: "Click: add a transition · Drag: roll the cut", style: `left:${ST_HEAD + (L.start[i] + L.dur[i]) * pps}px` }, "◆"));
    }
  });
  inner.append(track("clip", "V1  Video", vKids));

  // A1 game / A2 mic: the sound of the V1 clips, with waveforms
  for (const [stream, bus, label, color] of [[0, "game", "A1  Game", "#6fd39a"], [1, "mic", "A2  Mic", "#7fb6ff"]]) {
    const kids = st.clips.map((c, i) => {
      const m = cMap(c), w = L.dur[i] * pps, p = stPeaks(c.src);
      const has = !p || p.streams.length > stream;
      const b = h("div", { class: `st-block k-aud${isSel("clip", c.id) ? " sel" : ""}${c.mute ? " muted" : ""}`, "data-id": c.id, "data-kind": "clipA", style: `left:${ST_HEAD + L.start[i] * pps}px;width:${Math.max(6, w)}px` },
        has ? stWave(c.src, stream, w, 30, (x) => { const sv = m.src(x / pps); return Math.abs(m.v(sv) - 1) > 0.02 ? -1 : sv; }, c.mute ? "#555" : color) : h("small", { class: "st-noaud" }, stream ? "no separate mic track" : "no sound"));
      return b;
    });
    inner.append(track("aud", label, kids, bus, bus, "clip"));
  }
  // A3 music / A4 sfx
  for (const [tk, bus, label, color] of [["music", "music", "A3  Music", "#3ddc84"], ["sfx", "sfx", "A4  SFX", "#ffb547"], ...(st.music.some((m) => m.track === "voice") ? [["voice", "mic", "A5  Voice", "#c792ff"]] : [])])
    inner.append(track("music", label, st.music.filter((m) => (m.track || "music") === tk).map((m) => {
      const w = m.dur * pps;
      const b = block("music", m, m.at, m.dur, h("div", { class: "st-bbody" }, h("span", {}, (tk === "sfx" ? "🔊 " : tk === "voice" ? "🎙 " : "♪ ") + m.name), h("small", {}, m.vol + "%")));
      b.prepend(stWave(m.src, 0, w, 34, (x) => m.from + x / pps, color));
      if (tk === "music" && st.duck && st.duckSource === "mic") {
        const duck = stMicDuckCurve();
        if (duck?.gains) {
          const line = document.createElement("canvas");
          line.className = "st-duck-line";
          line.setAttribute("aria-hidden", "true");
          line.width = Math.max(1, Math.min(4096, Math.ceil(w)));
          line.height = 24;
          const ctx = line.getContext("2d");
          ctx.fillStyle = "#fcc800";
          for (let x = 0; x < line.width; x++) {
            const reduction = 1 - stMicDuckGain(duck, m.at + x * m.dur / line.width);
            if (reduction > 0.01) ctx.fillRect(x, 0, 1, Math.ceil(reduction * line.height));
          }
          b.append(line);
        }
      }
      if (tk === "music" && pps * 60 / 200 > 5) {  // beat ticks (bars brighter), when they're far enough apart to read
        const bt = stBeats(m);
        if (bt) b.append(h("div", { class: "st-beats" }, ...bt.beats.map((t, i) => t >= m.at && t <= m.at + m.dur
          ? h("i", { class: i % 4 ? "" : "bar", style: `left:${(t - m.at) * pps}px` }) : null)));
      }
      // volume line: drag it up / down (top = 200%, middle = 100%), double-click for 100%
      b.append(h("div", { class: "st-volline", "data-vol": m.id, title: `Volume ${m.vol}% · drag up or down, double-click for 100%`, style: `top:${(1 - m.vol / 200) * 100}%` }));
      return b;
    }), bus, "t-" + tk, "music:" + tk));

  inner.append(h("div", { class: "st-after", style: `left:${ST_HEAD + total * pps}px` }));
  if (st.fadeStart > 0) inner.append(h("div", { class: "st-gfade l", style: `left:${ST_HEAD}px;width:${st.fadeStart * pps}px`, title: "Video fades in" }));
  if (st.fadeEnd > 0) inner.append(h("div", { class: "st-gfade r", style: `left:${ST_HEAD + (total - st.fadeEnd) * pps}px;width:${st.fadeEnd * pps}px`, title: "Video fades out" }));
  inner.append(h("div", { class: "st-head", id: "stHead", style: `left:${ST_HEAD + stUi.t * pps}px` }));
  tl.append(inner);
  tl.scrollLeft = scroll;
  tl.scrollTop = scrollY;
}
// small speed curve drawn inside a ramped clip
function stRampSpark(c, w) {
  const m = cMap(c), H = 18, pts = [];
  for (let k = 0; k <= 40; k++) {
    const o = m.dur * k / 40, v = m.v(m.src(o));
    pts.push(`${(k / 40) * w},${H - (Math.log2(v) + 3.33) / 5.33 * H}`);
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "st-spark");
  svg.setAttribute("viewBox", `0 0 ${w} ${H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.innerHTML = `<polyline points="${pts.join(" ")}" fill="none" stroke="#fcc800" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
  return svg;
}
function stThumb(src) {
  const session = stSession;
  if (!session || stUi.thumbs.has(src)) return;
  stUi.thumbs.set(src, "");
  session.thumbQueue = session.thumbQueue.then(async () => {
    if (stSession !== session) return;
    const r = await requestClipThumbnail(src, () => stSession === session);
    if (stSession === session && r.ok) { stUi.thumbs.set(src, convertFileSrc(r.thumb)); stDrawTimeline(); }
  }).catch(() => {});
}

// every edit point (for snapping and ↑ ↓)
function stEditPoints(ignoreId) {
  const L = stTimes();
  const pts = [0, L.total];
  L.start.forEach((x, i) => { if (st.clips[i]?.id !== ignoreId) pts.push(x, x + L.dur[i]); });
  for (const x of [...st.titles, ...st.subs, ...st.music, ...st.overlays, ...st.fxr]) if (x.id !== ignoreId) pts.push(x.at, x.at + x.dur);
  for (const m of [...st.markers, ...(st.cameraCuts || [])]) if (m.id !== ignoreId) pts.push(m.t);
  return pts;
}
function stZoomAt(factor, clientX = null) {
  const tl = $("#stTl");
  if (!tl) return;
  const rect = tl.getBoundingClientRect(), oldPps = stUi.pps;
  const anchorX = clientX == null ? ST_HEAD + stUi.t * oldPps - tl.scrollLeft : clientX - rect.left;
  const anchorT = clientX == null ? stUi.t : stTimeAt(clientX);
  stUi.pps = clamp(oldPps * factor, Math.min(4, oldPps, stFitScale(tl)), 300);
  stSyncZoom(tl);
  stDrawTimeline();
  tl.scrollLeft = Math.max(0, ST_HEAD + anchorT * stUi.pps - anchorX);
}
function stTimelineEnd() {
  return Math.max(
    stTotal(),
    ...st.titles.map((x) => x.at + x.dur),
    ...st.subs.map((x) => x.at + x.dur),
    ...st.music.map((x) => x.at + x.dur),
    ...st.overlays.map((x) => x.at + x.dur),
    ...st.fxr.map((x) => x.at + x.dur),
    ...st.markers.map((x) => x.t),
    stUi.markA ?? 0,
    stUi.markB ?? 0,
    1
  );
}
function stFitScale(tl) {
  return Math.max(1, tl.clientWidth - ST_HEAD - 40) / stTimelineEnd();
}
function stSyncZoom(tl) {
  const slider = $("#stZoom");
  if (!slider) return;
  slider.min = Math.min(4, stUi.pps, stFitScale(tl));
  slider.value = stUi.pps;
}
function stZoomFit() {
  const tl = $("#stTl");
  if (!tl) return;
  stUi.pps = Math.min(stFitScale(tl), 300);
  stSyncZoom(tl);
  stDrawTimeline();
  tl.scrollLeft = 0;
}
function stZoomSelection() {
  const tl = $("#stTl");
  if (!tl) return;
  const selected = stUi.multi.length ? stUi.multi : stUi.sel ? [stUi.sel] : [];
  if (!selected.length) return toast("Select one or more timeline blocks first.");
  const L = stTimes();
  const ranges = selected.map(({ kind, id }) => {
    if (kind === "trans") return null;
    if (kind === "clip") {
      const i = st.clips.findIndex((x) => x.id === id);
      return i < 0 ? null : { start: L.start[i], end: L.start[i] + L.dur[i] };
    }
    const arr = kind === "title" ? st.titles : kind === "ov" ? st.overlays : kind === "sub" ? st.subs : kind === "fxr" ? st.fxr : kind === "music" ? st.music : [];
    const item = arr.find((x) => x.id === id);
    return item ? { start: item.at, end: item.at + item.dur } : null;
  }).filter((x) => x && Number.isFinite(x.start) && Number.isFinite(x.end));
  if (!ranges.length) return toast("Select a timeline block to zoom to.");
  const start = Math.max(0, Math.min(...ranges.map((x) => x.start)));
  const end = Math.max(start + 0.25, ...ranges.map((x) => x.end));
  const span = end - start;
  const available = Math.max(80, tl.clientWidth - ST_HEAD - 64);
  stUi.pps = Math.min(available / (span * 1.12), 300);
  stSyncZoom(tl);
  stDrawTimeline();
  // The track labels stay pinned while the timeline scrolls.
  tl.scrollLeft = Math.max(0, start * stUi.pps - 24);
}
function stSnap(t, ignoreId) {
  if (stUi.snap === false) return t;
  const pts = [...stEditPoints(ignoreId), stUi.t];
  const tol = 8 / stUi.pps;
  let best = t, bd = tol;
  for (const p of pts) if (Math.abs(p - t) < bd) { bd = Math.abs(p - t); best = p; }
  return best;
}
function stJump(dir) {
  const pts = [...new Set(stEditPoints().map((x) => Math.round(x * 1000) / 1000))].sort((a, b) => a - b);
  const t = stUi.t;
  const nxt = dir > 0 ? pts.find((p) => p > t + 0.01) : [...pts].reverse().find((p) => p < t - 0.01);
  if (nxt !== undefined) { stStop(); stSeek(nxt); stFollow(); }
}
function stJumpMarker(dir) {
  const markers = [...st.markers].sort((a, b) => a.t - b.t);
  const marker = dir > 0
    ? markers.find((m) => m.t > stUi.t + 0.01)
    : [...markers].reverse().find((m) => m.t < stUi.t - 0.01);
  if (marker) { stStop(); stSeek(marker.t); stFollow(); }
}
function stTimeAt(clientX) {
  const tl = $("#stTl");
  return Math.max(0, (clientX - tl.getBoundingClientRect().left + tl.scrollLeft - ST_HEAD) / stUi.pps);
}
// which track row is under the pointer
function stRowAt(clientY) {
  for (const el of $$("#stTl .st-track")) { const r = el.getBoundingClientRect(); if (clientY >= r.top && clientY < r.bottom) return el; }
  return null;
}
function stNearestCut(t) {
  const L = stTimes();
  let best = -1, bd = Infinity;
  for (let i = 0; i + 1 < st.clips.length; i++) {
    const x = L.start[i] + L.dur[i] - L.tr[i] / 2, d = Math.abs(x - t);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}
function stSetTransition(i, type) {
  if (i < 0 || i + 1 >= st.clips.length) return toast("Transitions go between two clips. Add another clip first.");
  if (st.trackLocks?.clip) return toast("The Video track is locked. Unlock it before changing transitions.");
  stPush();
  const c = st.clips[i];
  c.tr = type ? { type, dur: c.tr?.dur || 0.5, ease: c.tr?.ease || "inout", ...(c.tr?.audio ? { audio: c.tr.audio } : {}) } : null;
  stUi.sel = type ? { kind: "trans", id: c.id } : null;
  stChanged(true);
}
function stTransMenu(i, x, y) {
  document.querySelector(".st-menu")?.remove();
  const menu = h("div", { class: "st-menu", style: `left:${x}px;top:${y}px` },
    h("div", { class: "st-menu-h" }, "Add a transition"),
    ...ST_TRANS.map(([k, l, ic]) => h("button", { onclick: () => { menu.remove(); stSetTransition(i, k); } }, h("i", {}, ic), l)));
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  if (r.bottom > innerHeight) menu.style.top = Math.max(8, innerHeight - r.height - 8) + "px";
  setTimeout(() => document.addEventListener("pointerdown", (e) => { if (!menu.contains(e.target)) menu.remove(); }, { once: true }), 0);
}
function stAddMarker() {
  stPush();
  st.markers.push({ id: uid(), t: Math.round(stUi.t * 100) / 100, label: "" });
  stChanged();
  toast("Marker added (double-click it to name it)", 1500);
}

function stReplayEvents(clip) {
  return [...new Set([...(clip.kills || []), ...(clip.marks || [])])]
    .filter((t) => t >= clip.in && t <= clip.out).sort((a, b) => a - b);
}
function stReplayWindow(clip, moment, length, speed) {
  const duration = Math.min(length, clip.out - clip.in);
  const start = clip.reverse
    ? clamp(moment - duration * 0.4, clip.in, clip.out - duration)
    : clamp(moment - duration * 0.6, clip.in, clip.out - duration);
  const end = start + duration;
  const center = clip.reverse ? start + end - moment : moment;
  const rate = (t) => speed + (1 - speed) * clamp((Math.abs(t - center) - 0.18) / 0.22, 0, 1);
  const ramp = speed === 1 ? [] : [start, center - 0.4, center - 0.18, center + 0.18, center + 0.4, end]
    .filter((t, i, keys) => i === 0 || i === keys.length - 1 || (t > start && t < end))
    .map((t) => [t, rate(t)]);
  return { start, end, ramp };
}
function stReplaySource(t) {
  const layout = stTimes();
  const i = layout.start.findLastIndex((start, index) => t >= start && t < start + layout.dur[index]);
  const clip = st.clips[i];
  return clip ? { clip, source: stClipFrameTime(clip, cMap(clip).src(t - layout.start[i])) } : null;
}
function stInsertReplay(clip, source, length, speed) {
  const i = st.clips.indexOf(clip);
  if (i < 0 || clip.freeze > 0 || clip.out - clip.in < 0.2 || !Number.isFinite(source) || source < clip.in || source > clip.out) {
    toast("Choose a moment inside a video clip to replay.");
    return false;
  }
  if (st.trackLocks?.clip || st.trackLocks?.title) {
    toast("Unlock the Video and Text tracks to insert a replay.");
    return false;
  }
  const layout = stTimes();
  const at = layout.start[i] + layout.dur[i], boundary = at - layout.tr[i];
  const link = new Map(st.clips.map((c, index) => [c.id, index]));
  const affected = [];
  for (const [kind, items] of [["title", st.titles], ["sub", st.subs], ["ov", st.overlays], ["fxr", st.fxr], ["music", st.music]]) {
    for (const item of items) {
      const moves = stWebcamLinked(item) && link.has(item.webcamOf) ? link.get(item.webcamOf) > i : item.at >= boundary - 0.0001;
      if (!moves) continue;
      if (stIsLocked(kind, item)) {
        toast("Unlock the tracks with clips or effects after the replay insertion point.");
        return false;
      }
      affected.push(item);
    }
  }
  const { start, end, ramp } = stReplayWindow(clip, source, length, speed);
  const replay = { ...structuredClone(clip), id: uid(), name: "Replay · " + stNiceName(clip.name || "Clip"),
    in: start, out: end, speed: 1, ramp, freeze: 0, slowAudio: "stretch",
    fadeIn: 0, fadeOut: 0, camDone: true, tr: null };
  const duration = cMap(replay).dur;
  if (layout.tr[i] > 0) replay.tr = { ...clip.tr };
  const overlap = replay.tr ? Math.min(layout.tr[i], 0.45 * duration) : 0;
  const shift = duration + layout.tr[i] - (overlap <= 0.02 ? 0 : overlap);
  stPush();
  stSyncWebcams(); // learn the alignment of linked webcams before moving their clips
  clip.tr = null;
  st.clips.splice(i + 1, 0, replay);
  for (const item of affected) item.at += shift;
  for (const marker of [...st.markers, ...(st.cameraCuts || [])]) if (marker.t >= boundary - 0.0001) marker.t += shift;
  for (const word of st.subWords) {
    if (word.T0 >= boundary - 0.0001) { word.T0 += shift; word.T1 += shift; }
  }
  st.titles.push({ id: uid(), text: "REPLAY", at, dur: duration, pos: "custom", x: 0.15, y: 0.12,
    size: 4, style: "box", color: "#fcc800", font: "Segoe UI", bold: true, boxColor: "#000000", boxAlpha: 0.8,
    animIn: "none", animOut: "none" });
  stUi.sel = { kind: "clip", id: replay.id };
  stUi.multi = [];
  stUi.t = at;
  stChanged(true);
  stFollow();
  toast("Replay inserted after the clip.");
  return true;
}
function stReplayDialog(clip, source) {
  if (!clip || clip.freeze > 0 || !Number.isFinite(source)) return toast("Choose a moment inside a video clip to replay.");
  stStop();
  const project = st, previousFocus = document.activeElement;
  const dlg = h("dialog", { class: "st-modal st-replay-dialog", "aria-labelledby": "stReplayHeading" });
  const select = (label, options, selected) => h("select", { "aria-label": label },
    options.map(([v, text]) => h("option", { value: v, selected: v === selected }, text)));
  const length = select("Length", [[2, "2 seconds"], [3, "3 seconds"], [5, "5 seconds"]], 3);
  const speed = select("Speed", [[0.25, "25%"], [0.5, "50%"], [0.75, "75%"], [1, "Normal"]], 0.5);
  dlg.append(h("h2", { id: "stReplayHeading" }, "Instant replay"),
    h("p", { class: "muted small" }, "Insert a replay after this clip with a lead-in and a REPLAY label."),
    h("label", { class: "st-row" }, "Length (source footage)", length),
    h("label", { class: "st-row" }, "Speed at the highlight", speed),
    h("div", { class: "st-row end" },
      h("button", { class: "btn ghost small", onclick: () => dlg.close() }, "Cancel"),
      h("button", { class: "btn small", onclick: () => {
        if (project !== st) return dlg.close();
        if (stInsertReplay(clip, source, Number(length.value), Number(speed.value))) dlg.close();
      } }, "Add replay")));
  dlg.addEventListener("close", () => { dlg.remove(); if (previousFocus?.isConnected) previousFocus.focus(); }, { once: true });
  document.body.append(dlg);
  dlg.showModal();
}

function stMarkerDialog(marker) {
  const returnFocus = document.activeElement;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    dlg.remove();
    if (returnFocus?.isConnected) returnFocus.focus();
  };
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg) close(); } });
  const name = h("input", {
    type: "text", value: marker.label || "", maxlength: 80,
    placeholder: "e.g. First kill, clutch, best moment",
    "aria-label": "Marker name",
    onkeydown: (e) => {
      if (e.key === "Enter") { e.preventDefault(); save(); }
      e.stopPropagation();
    }
  });
  const save = () => {
    const label = name.value.trim();
    if (label !== (marker.label || "")) {
      stPush();
      marker.label = label;
      stChanged(true);
    }
    close();
  };
  const remove = () => {
    stPush();
    st.markers = st.markers.filter((x) => x.id !== marker.id);
    stChanged(true);
    close();
    toast("Marker deleted", 1400);
  };
  dlg.append(h("div", { class: "st-modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "stMarkerDialogTitle" },
    h("h2", { id: "stMarkerDialogTitle" }, "Edit marker"),
    h("p", { class: "muted small" }, `At ${fmtT(marker.t)} · Leave the name empty for an unnamed marker.`),
    name,
    h("div", { class: "st-row", style: "justify-content:flex-end;gap:8px" },
      h("button", { class: "btn ghost small", onclick: close }, "Cancel"),
      h("button", { class: "btn ghost small", onclick: () => {
        const moment = stReplaySource(marker.t);
        if (!moment) return toast("This marker is outside the video.");
        close();
        stReplayDialog(moment.clip, moment.source);
      } }, "Add replay"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn ghost small", style: "color:var(--danger)", onclick: remove }, "Delete"),
      h("button", { class: "btn small", onclick: save }, "Save"))));
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== "Tab") return;
    const items = [...dlg.querySelectorAll('input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.getClientRects().length);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !dlg.contains(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !dlg.contains(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  }, true);
  document.body.append(dlg);
  name.focus();
  name.select();
}
// split anything at a time (blade tool / S)
// speed for just part of a clip: the section becomes its own block (with its own speed), eased in and out
function stSectionPanel(c) {
  const o = (stUi.sec ??= { speed: 0.5, len: 2, smooth: true });
  const pick = (opts, key) => h("div", { class: "seg wide" }, opts.map(([v, l]) => h("button", { class: o[key] === v ? "on" : "",
    onclick: (e) => { o[key] = v; e.target.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.target)); } }, l)));
  return panel("Speed for a section",
    h("p", { class: "muted small" }, "Slow-mo or speed up just one moment. Put the playhead where it should start, pick a speed and how long, then apply."),
    h("span", { class: "muted small" }, "Speed"),
    pick([[0.25, "0.25×"], [0.5, "0.5×"], [0.75, "0.75×"], [1.5, "1.5×"], [2, "2×"], [4, "4×"]], "speed"),
    h("span", { class: "muted small" }, "Length (of the original footage)"),
    pick([[0.5, "0.5s"], [1, "1s"], [2, "2s"], [3, "3s"], [5, "5s"], [0, "To end"]], "len"),
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: o.smooth, onchange: (e) => (o.smooth = e.target.checked) }), h("span", {}, "Smooth (ease into and out of the new speed)")),
    h("button", { class: "btn small", onclick: () => stSpeedSection(c, o.speed, o.len, o.smooth) }, "⏱ Apply from the playhead"));
}
function stSpeedSection(c, speed, len, smooth) {
  // works on whichever clip is under the playhead (not only the selected one), so you can add as many as you like
  const L = stTimes();
  let i = st.clips.findIndex((_, k) => stUi.t >= L.start[k] - 0.001 && stUi.t < L.start[k] + L.dur[k] - 0.05);
  if (i < 0) i = st.clips.indexOf(c);
  if (i < 0) return toast("Put the playhead on the video where the section should start.");
  c = st.clips[i];
  if (c.freeze > 0) return toast("The playhead is on a freeze frame. Move it onto normal video.");
  if (c.reverse) return toast("That clip plays backwards. Turn off “Play backwards” first, or apply the speed to the whole clip.");
  let a = cMap(c).src(clamp(stUi.t - L.start[i], 0, L.dur[i]));
  if (c.out - a < 0.1) return toast("The playhead is at the very end of the clip. Move it back a bit.");
  if (a - c.in < 0.1) a = c.in;
  let b = len > 0 ? Math.min(c.out, a + len) : c.out;
  if (c.out - b < 0.1) b = c.out;
  stPush();
  const copy = (x) => ({ ...JSON.parse(JSON.stringify(x)), id: uid() });
  const pieces = [];
  if (a > c.in) { const p = copy(c); p.out = a; p.fadeOut = 0; p.tr = null; pieces.push(p); }
  const m = copy(c);
  m.in = a; m.out = b; m.speed = speed; m.speedSec = true;
  const e = Math.min(0.3, (b - a) * 0.25);
  m.ramp = smooth && b - a > 0.3 ? [[a, (c.speed || 1)], [a + e, speed], [b - e, speed], [b, (c.speed || 1)]] : [];
  if (a > c.in) m.fadeIn = 0;
  if (b < c.out) { m.fadeOut = 0; m.tr = null; }
  pieces.push(m);
  if (b < c.out) { const p = copy(c); p.in = b; p.fadeIn = 0; pieces.push(p); }
  st.clips.splice(i, 1, ...pieces);
  stUi.sel = { kind: "clip", id: m.id };
  stUi.clipTab = "speed";
  stChanged(true);
  toast(`${speed}× section added (${(b - a).toFixed(1)}s of footage). Click it on the timeline to change it, or press Del to remove the speed.`, 4500);
}
// Speed section (or a sped-up / slowed clip) back to normal speed, joined back up with the footage around it
const stSpedUp = (c) => !!c && !c.freeze && ((c.speed || 1) !== 1 || c.ramp?.length > 0);
// smooth slow-mo (made-up in-between frames) and real motion blur: both happen in the export
const ST_SHUTTERS = [[0, "Off"], [0.25, "Light"], [0.5, "Film"], [1, "Heavy"]];
function stSmoothPanel(c) {
  const all = (fn) => { stPush(); for (const x of st.clips) if (!x.freeze) fn(x); stChanged(true); toast("Done for every clip", 1800); };
  return panel("Smoothness",
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: c.smooth !== false, onchange: (e) => { stPush(); c.smooth = e.target.checked; stChanged(true); } }),
      h("span", {}, "Smooth slow-mo")),
    h("p", { class: "muted small" }, "Makes the in-between frames when the clip is slowed down, so slow-mo glides instead of stuttering. Shows in the export (the preview stays choppy)."),
    h("span", { class: "muted small" }, "Motion blur"),
    stSegBtns(ST_SHUTTERS, ST_SHUTTERS.reduce((b, [v]) => (Math.abs(v - (c.shutter || 0)) < Math.abs(b - (c.shutter || 0)) ? v : b), 0), (v) => (c.shutter = v)),
    h("p", { class: "muted small" }, "Smears fast flicks and sped-up parts along the movement, like a real camera. Film looks natural; Heavy for big speed-ups. Shows in the export."),
    h("button", { class: "btn ghost small", onclick: () => all((x) => { x.smooth = c.smooth !== false; x.shutter = c.shutter || 0; }) }, "Use these on every clip"));
}
function stRemoveSpeed(c) {
  let k = st.clips.indexOf(c);
  if (k < 0) return;
  stPush();
  c.speed = 1; c.ramp = []; delete c.speedSec;
  const plain = (x) => x && !x.freeze && !x.reverse && (x.speed || 1) === 1 && !(x.ramp?.length);
  const same = (p, q) => ["fx", "color", "zoom", "panX", "panY", "bright", "contrast", "sat", "vol", "mute", "slowAudio", "smooth", "shutter"].every((key) => JSON.stringify(p[key]) === JSON.stringify(q[key]));
  const joins = (p, q) => plain(p) && plain(q) && p.src === q.src && Math.abs(p.out - q.in) < 0.02 && !p.tr && same(p, q);
  const merge = (p, q) => { p.out = q.out; p.fadeOut = q.fadeOut; p.tr = q.tr; st.clips.splice(st.clips.indexOf(q), 1); };
  if (joins(st.clips[k - 1], c)) { merge(st.clips[k - 1], c); k--; }
  if (joins(st.clips[k], st.clips[k + 1])) merge(st.clips[k], st.clips[k + 1]);
  stUi.sel = { kind: "clip", id: st.clips[k].id };
  stChanged(true);
  toast("Speed removed: that part plays at normal speed again", 3000);
}
// ---- copy / paste effects between clips and FX blocks ----
const ST_COLORKEYS = ["exposure", "temp", "tint", "hi", "sh", "vib", "splitSh", "splitHi", "splitAmt"];
function stFxOf(it, kind) {  // a common shape: fx amounts + colour + contrast / saturation
  if (kind === "clip") { stClipDefaults(it); return { fx: { ...it.fx }, color: { ...it.color }, contrast: it.contrast, sat: it.sat, bright: it.bright }; }
  const fx = {}, color = {};
  for (const k of [...ST_FXKEYS, "popHue"]) fx[k] = it[k] || 0;
  for (const k of ST_COLORKEYS) color[k] = it[k];
  return { fx, color, contrast: it.contrast ?? 1, sat: it.sat ?? 1, zoom: it.zoom, panX: it.panX, panY: it.panY };
}
function stCopyFx(sel = stUi.sel) {
  const it = stSelItem(sel);
  if (!it || !["clip", "fxr"].includes(sel?.kind)) return toast("Select a clip or an FX block first");
  stUi.fxClip = stFxOf(it, sel.kind);
  toast("Effects copied. Select another clip or FX block and paste (Ctrl+Shift+V).", 2500);
}
function stPasteFx(sel = stUi.sel) {
  const it = stSelItem(sel), src = stUi.fxClip;
  if (!src) return toast("Copy some effects first (right-click → Copy effects)");
  if (!it || !["clip", "fxr"].includes(sel?.kind)) return toast("Select a clip or an FX block to paste onto");
  stPush();
  if (sel.kind === "clip") {
    stClipDefaults(it);
    for (const k of [...ST_FXKEYS, "popHue"]) it.fx[k] = src.fx[k] ?? 0;
    for (const k of ["mirror", "flash", "punch", "marksAsKills"]) if (src.fx[k] !== undefined) it.fx[k] = src.fx[k];
    for (const k of ST_COLORKEYS) if (src.color[k] !== undefined) it.color[k] = src.color[k];
    it.contrast = src.contrast ?? 1; it.sat = src.sat ?? 1; if (src.bright !== undefined) it.bright = src.bright;
  } else {
    for (const k of [...ST_FXKEYS, "popHue"]) it[k] = src.fx[k] ?? 0;
    for (const k of ST_COLORKEYS) if (src.color[k] !== undefined) it[k] = src.color[k];
    it.contrast = src.contrast ?? 1; it.sat = src.sat ?? 1;
    if (src.zoom) { it.zoom = src.zoom; it.panX = src.panX || 0; it.panY = src.panY || 0; }
  }
  stChanged(true);
  toast("Effects pasted");
}
function stBlockMenu(e, kind, id) {
  stUi.sel = { kind, id };
  stRenderInspector(); stDrawTimeline();
  const it = stSelItem(), t = stUi.t;
  const inside = it && (kind === "clip" ? (() => { const L = stTimes(), i = st.clips.indexOf(it); return t > L.start[i] && t < L.start[i] + L.dur[i]; })() : t > it.at && t < it.at + it.dur);
  const fxable = kind === "clip" || kind === "fxr";
  ctxMenu(e, [
    ["✂  Split at playhead", () => (kind === "clip" ? stSplit() : stSplitAt(kind, id, t)), { hint: "S", disabled: !inside }],
    ["⧉  Duplicate", stDuplicate, { hint: "Ctrl+D" }],
    kind === "ov" && it?.webcamOf ? [it.camUnlinked ? "Relink and sync webcam" : "Unlink webcam",
      () => stToggleWebcamLink(it)] : null,
    fxable ? "-" : null,
    fxable ? ["⎘  Copy effects", () => stCopyFx(), { hint: "Ctrl+Shift+C" }] : null,
    fxable ? ["📋  Paste effects", () => stPasteFx(), { hint: "Ctrl+Shift+V", disabled: !stUi.fxClip }] : null,
    kind === "clip" ? "-" : null,
    kind === "clip" ? ["Instant replay at playhead", () => {
      const i = st.clips.indexOf(it), local = t - stTimes().start[i];
      stReplayDialog(it, stClipFrameTime(it, cMap(it).src(local)));
    }, { disabled: !inside || it.freeze > 0 }] : null,
    kind === "clip" ? ["❄  Freeze frame at playhead", () => stFreezeAt(it), { disabled: !inside || it.freeze > 0 }] : null,
    kind === "clip" ? ["🔲  Blur an area here", () => stAddCensor("blur", t)] : null,
    kind === "clip" && stSpedUp(it) ? ["⏱  Remove speed (back to normal)", () => stRemoveSpeed(it)] : null,
    kind === "clip" ? [it.reverse ? "▶  Play forwards" : "⏪  Play backwards", () => { stPush(); it.reverse = !it.reverse; stChanged(true); }, { disabled: it.freeze > 0 }] : null,
    kind === "clip" ? ["✦  Effect on this clip only (FX block)", () => { stUi.markA = (() => { const L = stTimes(), i = st.clips.indexOf(it); return L.start[i]; })(); stUi.markB = stUi.markA + cOut(it); stAddFxRegion(); }] : null,
    kind === "fxr" ? [`↕  Move to FX ${(it.layer || 1) === 1 ? 2 : 1}`, () => { stPush(); it.layer = (it.layer || 1) === 1 ? 2 : 1; stChanged(true); }] : null,
    "-",
    ["🗑  Delete", stDelete, { hint: "Del", danger: true }],
  ]);
}
// freeze frame: cut the clip at the playhead and hold that moment (white flash + a slight zoom)
function stFreezeAt(c) {
  const L = stTimes(), i = st.clips.indexOf(c);
  if (i < 0) return;
  const t = clamp(stUi.t, L.start[i], L.start[i] + L.dur[i]);
  let src = cMap(c).src(t - L.start[i]);
  if (c.reverse) src = c.in + c.out - src;
  stPush();
  const f = { ...JSON.parse(JSON.stringify(c)), id: uid(), in: src, out: Math.min(c.dur, src + 0.1), freeze: 1.5, reverse: false, ramp: [], speed: 1, tr: null,
    fadeIn: 0.15, fadeOut: 0, fadeColor: "white", zoom: Math.min(3, (c.zoom || 1) * 1.12) };
  if (!c.reverse && src - c.in >= 0.1 && c.out - src >= 0.1) {
    const b = { ...JSON.parse(JSON.stringify(c)), id: uid(), in: src, fadeIn: 0 };
    c.out = src; c.fadeOut = 0; b.tr = c.tr; c.tr = null;
    st.clips.splice(i + 1, 0, f, b);
  } else st.clips.splice(src - c.in < 0.1 ? i : i + 1, 0, f);
  stUi.sel = { kind: "clip", id: f.id };
  stChanged(true);
  toast("Freeze frame added (1.5 s). Change how long it holds on the right.");
}
function stSplitAt(kind, id, t) {
  const lockArr = kind === "clip" ? st.clips : kind === "title" ? st.titles : kind === "ov" ? st.overlays : kind === "sub" ? st.subs : kind === "fxr" ? st.fxr : st.music;
  const lockItem = lockArr.find((x) => x.id === id);
  if (stIsLocked(kind, lockItem)) return toast("This track is locked. Unlock it to split blocks.");
  if (kind === "sub") {
    const x = st.subs.find((y) => y.id === id);
    if (!x || t <= x.at + 0.1 || t >= x.at + x.dur - 0.1) return false;
    stPush();
    const f = (t - x.at) / x.dur;
    const y = { id: uid(), at: t, dur: x.at + x.dur - t, words: [] };
    if (x.plain) {
      y.plain = true;
      y.words = structuredClone(x.words);
    } else {
      const A = x.words.filter((w) => (w.a + w.b) / 2 < f), B = x.words.filter((w) => (w.a + w.b) / 2 >= f);
      y.words = B.map((w) => ({ w: w.w, a: (w.a - f) / (1 - f), b: (w.b - f) / (1 - f) }));
      x.words = A.map((w) => ({ w: w.w, a: w.a / f, b: Math.min(1, w.b / f) }));
    }
    x.dur = t - x.at;
    st.subs.push(y);
    st.subs.sort((a, b) => a.at - b.at);
    stUi.sel = { kind, id: y.id };
    stChanged(true);
    return true;
  }
  if (kind === "title" || kind === "music" || kind === "ov" || kind === "fxr") {
    const arr = kind === "title" ? st.titles : kind === "ov" ? st.overlays : kind === "fxr" ? st.fxr : st.music;
    const x = arr.find((y) => y.id === id);
    if (!x || t <= x.at + 0.1 || t >= x.at + x.dur - 0.1) return false;
    stPush();
    const a = t - x.at;
    const y = { ...JSON.parse(JSON.stringify(x)), id: uid(), at: t, dur: x.dur - a };
    if (kind === "ov" && x.webcamOf) x.camUnlinked = y.camUnlinked = true;
    if (kind !== "title" && kind !== "fxr") y.from = (x.from || 0) + a;
    x.dur = a;
    arr.push(y);
    stUi.sel = { kind, id: y.id };
    stChanged(true);
    return true;
  }
  const L = stTimes(), i = st.clips.findIndex((c) => c.id === id), c = st.clips[i];
  if (!c) return false;
  const src = cMap(c).src(t - L.start[i]);
  if (src - c.in < 0.1 || c.out - src < 0.1) return false;
  const linked = st.overlays.filter((o) => stWebcamLinked(o) && o.webcamOf === c.id);
  if (linked.some((o) => stIsLocked("ov", o))) { toast("Unlock the webcam track before splitting its gameplay clip."); return false; }
  stPush();
  const b = { ...JSON.parse(JSON.stringify(c)), id: uid(), in: src, fadeIn: 0 };
  stSyncWebcams();
  if (stWebcamCanSync(c)) for (const o of linked) {
    st.overlays.push({ ...structuredClone(o), id: uid(), webcamOf: b.id, camSig: null });
  }
  c.out = src; c.fadeOut = 0; c.tr = null;
  st.clips.splice(i + 1, 0, b);
  stUi.sel = { kind: "clip", id: b.id };
  stChanged(true);
  return true;
}

function stSetupTimelineInput() {
  const tl = $("#stTl");
  tl.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    stZoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX);
  }, { passive: false });
  tl.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  tl.addEventListener("drop", (e) => {
    e.preventDefault();
    let d;
    try { d = JSON.parse(e.dataTransfer.getData("text/plain")); } catch { return; }
    const t = stTimeAt(e.clientX);
    const row = stRowAt(e.clientY);
    if (d.trans && st.trackLocks?.clip) return toast("The Video track is locked. Unlock it before adding transitions.");
    if (d.trans) return stSetTransition(stNearestCut(t), d.trans);
    if (d.fxPreset) return stDropPreset(d.fxPreset, stSnap(t), row?.dataset.kind === "fxr" ? Number(row.dataset.layer) || null : null, d.fxCategory, d.fxTarget);
    const kind = row?.dataset.kind;
    if (row?.dataset.lockKey && st.trackLocks?.[row.dataset.lockKey]) return toast("This track is locked. Unlock it before adding or changing blocks.");
    if (kind === "ov") stAddOverlay(d.src, d.name, "video", Number(row.dataset.layer) || 2, stSnap(t));
    else if (kind === "music") stAddMusic(d.src, d.name, stSnap(t), stRowTrack(row) === "voice" ? "music" : stRowTrack(row));
    else stAddClip(d.src, d.name, stSnap(t));
  });
  tl.addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".st-track");
    if (row?.dataset.lockKey && st.trackLocks?.[row.dataset.lockKey]) { e.preventDefault(); return toast("This track is locked. Unlock it to edit."); }
    const b = e.target.closest(".st-block");
    if (b) return stBlockMenu(e, b.dataset.kind, b.dataset.id);
    e.preventDefault();
  });
  tl.addEventListener("dblclick", (e) => {
    const mk = e.target.closest(".st-marker");
    if (!mk) return;
    const m = st.markers.find((x) => x.id === mk.dataset.marker);
    if (!m) return;
    stMarkerDialog(m);
  });
  tl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest(".st-replay-marker, .st-camera-cut, .st-volume-lane")) return;
    // Track locks are project-level and protect every edit gesture on that lane.
    const lock = e.target.closest(".st-lock");
    if (lock) {
      stPush();
      st.trackLocks ??= {};
      st.trackLocks[lock.dataset.lock] = !st.trackLocks[lock.dataset.lock];
      stChanged(true);
      return;
    }
    // mute / solo buttons remain available even when a track is locked
    const ms = e.target.closest(".st-ms");
    if (ms) { stPush(); const b = st.mix[ms.dataset.bus]; b[ms.dataset.ms] = !b[ms.dataset.ms]; stChanged(true); return; }
    const lockRow = e.target.closest(".st-track");
    const editTarget = e.target.closest(".st-block, .st-cut, .st-trans, .st-volline");
    if (editTarget && lockRow?.dataset.lockKey && st.trackLocks?.[lockRow.dataset.lockKey]) {
      e.preventDefault(); e.stopPropagation();
      return toast("This track is locked. Unlock it to edit.");
    }
    const vl = e.target.closest(".st-volline");
    if (vl) {
      e.preventDefault(); e.stopPropagation();
      const m = st.music.find((x) => x.id === vl.dataset.vol);
      if (!m) return;
      if (e.detail >= 2) { stPush(); m.vol = 100; stChanged(true); return; }
      stPush();
      const box = vl.parentElement.getBoundingClientRect(), y0 = e.clientY, v0 = m.vol;
      const mv = (ev) => {
        m.vol = clamp(Math.round((v0 - ((ev.clientY - y0) / Math.max(10, box.height)) * 200) / 5) * 5, 0, 200);
        stDrawTimeline(); stPaint();
        const tip = $("#stVolTip") || document.body.appendChild(h("div", { id: "stVolTip", class: "st-voltip" }));
        tip.textContent = m.vol + "%";
        Object.assign(tip.style, { left: ev.clientX + 12 + "px", top: ev.clientY - 28 + "px" });
      };
      window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
      window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); $("#stVolTip")?.remove(); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
      return;
    }
    const fl = e.target.closest(".st-flag");
    if (fl) {
      e.preventDefault();
      const w = fl.dataset.flag;
      const mv = (ev) => { stUi["mark" + w] = Math.round(stSnap(stTimeAt(ev.clientX)) * 100) / 100; stDrawTimeline(); };
      window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
      window.addEventListener("pointerup", () => {
        window.removeEventListener("pointermove", mv);
        if (stUi.markA != null && stUi.markB != null && stUi.markB < stUi.markA) [stUi.markA, stUi.markB] = [stUi.markB, stUi.markA];
        stDrawTimeline(); stRenderInspector();
      }, { once: true, signal: stSession?.controller.signal });
      return;
    }
    const mk = e.target.closest(".st-marker");
    if (mk) {
      const m = st.markers.find((x) => x.id === mk.dataset.marker);
      if (!m) return;
      e.preventDefault();
      stPush();
      stUi.drag = { type: "marker", id: m.id, x0: e.clientX, moved: false, origT: m.t };
      window.addEventListener("pointermove", stDragMoveFrame, { signal: stSession?.controller.signal });
      window.addEventListener("pointerup", stDragEnd, { once: true, signal: stSession?.controller.signal });
      window.addEventListener("pointercancel", stDragCancel, { once: true, signal: stSession?.controller.signal });
      return;
    }
    const cut = e.target.closest(".st-cut, .st-trans");
    if (cut) {
      e.preventDefault();
      const id = cut.dataset.cut || cut.dataset.trans, i = st.clips.findIndex((c) => c.id === id);
      stPush();
      stUi.drag = { type: "roll", i, x0: e.clientX, moved: false, isCut: !!cut.dataset.cut, cx: e.clientX, cy: e.clientY,
        a: JSON.parse(JSON.stringify(st.clips[i])), b: JSON.parse(JSON.stringify(st.clips[i + 1])) };
      window.addEventListener("pointermove", stDragMoveFrame, { signal: stSession?.controller.signal });
      window.addEventListener("pointerup", stDragEnd, { once: true, signal: stSession?.controller.signal });
      window.addEventListener("pointercancel", stDragCancel, { once: true, signal: stSession?.controller.signal });
      return;
    }
    const b = e.target.closest(".st-block");
    if (!b && e.target.closest(".st-lbl")) return;
    if (!b) {
      stUi.multi = [];
      stUi.sel = null;
      stRenderInspector();
      stDrawTimeline();
      stStop();
      stUi.drag = { type: "scrub" };
      stScrubTo(stTimeAt(e.clientX));
    } else {
      let kind = b.dataset.kind, id = b.dataset.id;
      if (stUi.tool === "blade") {
        const t = stSnap(stTimeAt(e.clientX));
        if (!stSplitAt(kind === "clipA" ? "clip" : kind, id, t)) toast("Too close to the edge to cut");
        return;
      }
      if (kind === "clipA") kind = "clip"; // the audio of a V1 clip selects that clip
      if (e.shiftKey) {
        const keyKind = kind === "clipA" ? "clip" : kind;
        const at = stUi.multi.findIndex((x) => x.kind === keyKind && x.id === id);
        if (at >= 0) stUi.multi.splice(at, 1); else stUi.multi.push({ kind: keyKind, id });
        stUi.sel = stUi.multi.length ? stUi.multi[stUi.multi.length - 1] : null;
        stDrawTimeline(); stRenderInspector(); e.preventDefault(); return;
      }
      const wasMulti = stUi.multi.some((x) => x.kind === kind && x.id === id);
      if (wasMulti && stUi.multi.length > 1) {
        const chosen = [...stUi.multi], sameKind = chosen.every((x) => x.kind === kind);
        const arr = kind === "clip" ? st.clips : kind === "title" ? st.titles : kind === "ov" ? st.overlays : kind === "sub" ? st.subs : kind === "fxr" ? st.fxr : st.music;
        const group = chosen.map((x) => arr.find((v) => v.id === x.id)).filter(Boolean);
        const sameLane = kind === "ov" ? group.every((x) => x.layer === group[0]?.layer) : kind === "fxr" ? group.every((x) => (x.layer || 1) === (group[0]?.layer || 1)) : kind === "music" ? group.every((x) => (x.track || "music") === (group[0]?.track || "music")) : true;
        if (!sameKind || group.length !== chosen.length || !sameLane) {
          toast("To move a group, select blocks from the same track.");
          e.preventDefault(); return;
        }
        if (kind === "clip") {
          const indices = group.map((x) => st.clips.indexOf(x)).sort((a, b) => a - b);
          if (indices.some((x, j) => j && x !== indices[j - 1] + 1)) {
            toast("Main video clips must be next to each other to move as a group.");
            e.preventDefault(); return;
          }
          const L = stTimes(), first = indices[0];
          stUi.sel = { kind, id };
          stPush();
          stUi.drag = { type: "multi", kind, ids: group.map((x) => x.id), originals: group.map((x) => JSON.parse(JSON.stringify(x))),
            order0: [...st.clips], groupStart: L.start[first], x0: e.clientX, moved: false };
        } else {
          const anchor = group.find((x) => x.id === id) || group[0];
          stUi.sel = { kind, id };
          stPush();
          stUi.drag = { type: "multi", kind, ids: group.map((x) => x.id), originals: group.map((x) => JSON.parse(JSON.stringify(x))),
            anchorAt: anchor.at, anchorId: anchor.id, x0: e.clientX, moved: false };
        }
        stRenderInspector(); stDrawTimeline();
      } else {
        stUi.multi = [];
        stUi.sel = { kind, id };
        const it = stSelItem();
        stPush();
        const L = stTimes(), i = kind === "clip" ? st.clips.indexOf(it) : -1;
        stUi.drag = { type: kind, id, edge: b.dataset.kind === "clipA" ? "" : e.target.dataset.edge || "", x0: e.clientX, orig: JSON.parse(JSON.stringify(it)), moved: false,
          tool: b.dataset.kind === "clipA" ? "select" : stUi.tool, i,
          prev: i > 0 ? JSON.parse(JSON.stringify(st.clips[i - 1])) : null, next: i >= 0 && i + 1 < st.clips.length ? JSON.parse(JSON.stringify(st.clips[i + 1])) : null,
          order0: [...st.clips], trPrev: i > 0 && st.clips[i - 1].tr ? { ...st.clips[i - 1].tr } : null, trSelf: it.tr ? { ...it.tr } : null };
        stRenderInspector();
        stDrawTimeline();
      }
    }
    e.preventDefault();
    window.addEventListener("pointermove", stDragMoveFrame, { signal: stSession?.controller.signal });
    window.addEventListener("pointerup", stDragEnd, { once: true, signal: stSession?.controller.signal });
      window.addEventListener("pointercancel", stDragCancel, { once: true, signal: stSession?.controller.signal });
  });
  // drag the picture to reframe the main clip
  $("#stStage").addEventListener("pointerdown", (e) => {
    const slot = stUi.ovSlot, c = st.clips[stUi.idx];
    if (!c || !slot || e.button !== 0 || e.target.closest(".st-ov")) return;
    stUi.sel = { kind: "clip", id: c.id };
    stPush();
    const p0 = { x: e.clientX, y: e.clientY, panX: kfAt(c, "panX", stItemLt("clip", c)), panY: kfAt(c, "panY", stItemLt("clip", c)) };
    const box = slot.box.getBoundingClientRect(), v = slot.v.getBoundingClientRect();
    const freeX = v.width - box.width, freeY = v.height - box.height;
    const mv = (ev) => {
      const lt = stItemLt("clip", c);
      if (freeX > 1) kfPut(c, "panX", lt, clamp(p0.panX - (ev.clientX - p0.x) / freeX, 0, 1));
      if (freeY > 1) kfPut(c, "panY", lt, clamp(p0.panY - (ev.clientY - p0.y) / freeY, 0, 1));
      stPlace(stUi.t);
    };
    window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
    window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
  });
}
// source seconds per timeline second for a clip (1 for ramps: close enough for trimming)
const srcPer = (c) => (c.ramp?.length ? 1 : c.speed);
let stDragFrame = 0, stDragPending = null;
function stDragMoveFrame(e) {
  stDragPending = e;
  if (stDragFrame) return;
  stDragFrame = requestAnimationFrame(() => {
    stDragFrame = 0;
    const latest = stDragPending;
    stDragPending = null;
    if (latest) stDragMove(latest);
  });
}
function stDragMove(e) {
  const d = stUi.drag;
  if (!d) return;
  if (d.type === "scrub") { stScrubTo(stTimeAt(e.clientX)); return; }
  const dt = (e.clientX - d.x0) / stUi.pps;
  if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
  if (!d.moved) return;
  if (d.type === "marker") {
    const marker = st.markers.find((x) => x.id === d.id);
    if (marker) {
      marker.t = Math.round(clamp(stSnap(stTimeAt(e.clientX), marker.id), 0, stTotal()) * 100) / 100;
      stDrawTimeline();
    }
    return;
  }
  if (d.type === "multi") {
    if (d.kind === "clip") {
      const selected = new Set(d.ids), group = d.originals.map((x) => ({ ...x }));
      const rest = d.order0.filter((x) => !selected.has(x.id));
      st.clips = rest;
      const target = Math.max(0, stSnap(d.groupStart + dt));
      const L = stTimes();
      let insertAt = 0, best = Infinity;
      for (let i = 0; i <= rest.length; i++) {
        const cut = i < rest.length ? L.start[i] : L.total;
        const dist = Math.abs(cut - target);
        if (dist < best) { best = dist; insertAt = i; }
      }
      st.clips = [...rest.slice(0, insertAt), ...group, ...rest.slice(insertAt)];
      stSyncWebcams();
    } else {
      const arr = d.kind === "title" ? st.titles : d.kind === "ov" ? st.overlays : d.kind === "sub" ? st.subs : d.kind === "fxr" ? st.fxr : st.music;
      const originals = new Map(d.originals.map((x) => [x.id, x]));
      const snapped = stSnap(d.anchorAt + dt, d.anchorId) - d.anchorAt;
      const minAt = Math.min(...d.originals.map((x) => x.at));
      const shift = Math.max(-minAt, snapped);
      for (const item of arr) if (originals.has(item.id)) {
        const original = originals.get(item.id);
        item.at = Math.max(0, original.at + shift);
        if (d.kind === "ov" && item.webcamOf) {
          item.camUnlinked = !!original.camUnlinked || Math.abs(item.at - original.at) > 0.0001;
        }
      }
      const row = stRowAt(e.clientY);
      if (d.kind === "ov" && row?.dataset.kind === "ov") {
        const layer = Number(row.dataset.layer) || 2;
        if (st.trackLocks?.["ov:" + layer]) { if (!d.lockWarned) toast("That overlay track is locked."); d.lockWarned = true; }
        else for (const item of arr) if (originals.has(item.id)) item.layer = layer;
      }
      if (d.kind === "fxr" && row?.dataset.kind === "fxr") {
        const layer = Number(row.dataset.layer) || 1;
        if (st.trackLocks?.["fxr:" + layer]) { if (!d.lockWarned) toast("That Effects track is locked."); d.lockWarned = true; }
        else for (const item of arr) if (originals.has(item.id)) item.layer = layer;
      }
      if (d.kind === "music" && row?.dataset.kind === "music") {
        const track = stRowTrack(row);
        if (st.trackLocks?.["music:" + track]) { if (!d.lockWarned) toast("That audio track is locked."); d.lockWarned = true; }
        else for (const item of arr) if (originals.has(item.id) && stTrackFits(item, track)) item.track = track;
      }
    }
    stDrawTimeline();
    return;
  }
  if (d.type === "roll") {
    // roll: move the cut, the clip before gets longer and the one after shorter (or the other way)
    const A = st.clips[d.i], B = st.clips[d.i + 1];
    const lo = Math.max(-(d.a.out - d.a.in - 0.2) / srcPer(A), -d.b.in / srcPer(B));
    const hi = Math.min((d.a.dur - d.a.out) / srcPer(A), (d.b.out - d.b.in - 0.2) / srcPer(B));
    const k = clamp(dt, lo, hi);
    A.out = d.a.out + k * srcPer(A);
    B.in = d.b.in + k * srcPer(B);
    stSyncWebcams();
    stDrawTimeline();
    stUi.t = clamp(stTimes().start[d.i + 1], 0, stTotal());
    stPlace(stUi.t);
    return;
  }
  const it = stSelItem(), o = d.orig;
  if (!it) return;
  if (d.type === "clip") {
    const len = cOut(it);
    if (d.edge === "fl") it.fadeIn = Math.round(clamp(o.fadeIn + dt, 0, len / 2) * 20) / 20;
    else if (d.edge === "fr") it.fadeOut = Math.round(clamp(o.fadeOut - dt, 0, len / 2) * 20) / 20;
    else if ((d.edge === "l" || d.edge === "r") && stSectionRoll(d, it, o, dt)) { /* moved the border of a speed section */ }
    else if (d.edge === "l" || d.edge === "r") {
      // Trim against timeline time, not raw source time: this keeps the edge aligned
      // with nearby cuts, markers and the playhead even when the clip is sped up.
      const L0 = stTimes(), ci = st.clips.indexOf(it), start0 = L0.start[ci] || 0;
      const edge0 = start0 + (d.edge === "l" ? 0 : cOut(o));
      const target = edge0 + dt;
      const snapped = stSnap(target, it.id);
      const fps = Math.max(1, Number(st.preset === "custom" ? (st.custom?.fps || 60) : (ST_PRESETS[st.preset]?.fps || 60)));
      const frameTarget = Math.round(snapped * fps) / fps;
      const trimDt = frameTarget - edge0;
      if (d.edge === "l") it.in = clamp(o.in + trimDt * srcPer(it), 0, o.out - 0.2);
      else it.out = clamp(o.out + trimDt * srcPer(it), o.in + 0.2, o.dur);
    }
    else if (d.tool === "slip") {
      // same length, different part of the footage
      const len2 = o.out - o.in, k = clamp(o.in - dt * srcPer(it), 0, o.dur - len2);
      it.in = k; it.out = k + len2;
      if (it.ramp?.length) it.ramp = o.ramp.map(([sv, v]) => [sv + (k - o.in), v]);
    } else if (d.tool === "slide") {
      // the clip keeps its footage; the neighbours give and take
      const P = d.i > 0 ? st.clips[d.i - 1] : null, N = d.i + 1 < st.clips.length ? st.clips[d.i + 1] : null;
      if (!P || !N) { toast("Slide needs a clip on both sides"); d.moved = false; return; }
      const lo = Math.max(-(d.prev.out - d.prev.in - 0.2) / srcPer(P), -d.next.in / srcPer(N));
      const hi = Math.min((d.prev.dur - d.prev.out) / srcPer(P), (d.next.out - d.next.in - 0.2) / srcPer(N));
      const k = clamp(dt, lo, hi);
      P.out = d.prev.out + k * srcPer(P);
      N.in = d.next.in + k * srcPer(N);
    } else if (d.type === "clip" && d.order0 && stSlideFade(d, it, dt)) {
      // (crossfade made / changed by sliding onto a neighbour)
    } else {
      if (d.fade) { stRestoreFades(d, it); d.fade = null; }
      const t = stSnap(stTimeAt(e.clientX), it.id);
      const rest = st.clips.filter((c) => c.id !== it.id);
      let i = 0, acc = 0;
      while (i < rest.length && acc + cOut(rest[i]) / 2 < t) { acc += cOut(rest[i]); i++; }
      st.clips = [...rest.slice(0, i), it, ...rest.slice(i)];
    }
  } else if (d.type === "title" || d.type === "ov" || d.type === "music" || d.type === "sub" || d.type === "fxr") {
    const media = d.type !== "title" && d.type !== "sub" && d.type !== "fxr" && !(d.type === "ov" && it.kind === "image");
    const srcDur = d.type === "music" ? o.srcDur : o.srcDur || 0;
    if (d.edge === "l") {
      const minAt = media ? Math.max(0, o.at - (o.from || 0)) : 0;
      const a = clamp(stSnap(o.at + dt, it.id), minAt, o.at + o.dur - 0.2);
      if (media) it.from = (o.from || 0) + (a - o.at);
      it.at = a; it.dur = o.dur - (a - o.at);
    } else if (d.edge === "r") {
      const maxDur = media && srcDur ? srcDur - (o.from || 0) : 3600;
      it.dur = clamp(stSnap(o.at + o.dur + dt, it.id) - o.at, 0.2, maxDur);
    } else if (d.tool === "slip" && media) {
      it.from = clamp((o.from || 0) - dt, 0, Math.max(0, srcDur - o.dur));
    } else {
      it.at = Math.max(0, stSnap(o.at + dt, it.id));
      // move between V2 / V3 or Music / SFX by dragging up or down
      const row = stRowAt(e.clientY);
      if (d.type === "ov" && row?.dataset.kind === "ov") {
        const layer = Number(row.dataset.layer) || 2;
        if (st.trackLocks?.["ov:" + layer]) { if (!d.lockWarned) toast("That overlay track is locked."); d.lockWarned = true; }
        else it.layer = layer;
      }
      if (d.type === "fxr" && row?.dataset.kind === "fxr") {
        const layer = Number(row.dataset.layer) || 1;
        if (st.trackLocks?.["fxr:" + layer]) { if (!d.lockWarned) toast("That Effects track is locked."); d.lockWarned = true; }
        else it.layer = layer;
      }
      if (d.type === "music" && row?.dataset.kind === "music") {
        const track = stRowTrack(row);
        if (st.trackLocks?.["music:" + track]) { if (!d.lockWarned) toast("That audio track is locked."); d.lockWarned = true; }
        else if (stTrackFits(it, track)) it.track = track;
      }
    }
  }
  if (d.type === "ov" && it.webcamOf) {
    it.camUnlinked = !!o.camUnlinked || Math.abs(it.at - o.at) > 0.0001 || Math.abs(it.dur - o.dur) > 0.0001 ||
      Math.abs((it.from || 0) - (o.from || 0)) > 0.0001;
  }
  if (d.type === "clip") stSyncWebcams();
  stDrawTimeline();
  if (d.type === "clip" && (d.edge === "l" || d.edge === "r") && !d.roll) stTrimGhost(it, o, d, e);
  if (d.roll) {
    document.querySelector(".st-trimtip")?.remove();
    const len = (it.out - it.in) / srcPer(it);
    document.body.append(h("div", { class: "st-trimtip", style: `left:${e.clientX + 14}px;top:${e.clientY - 34}px` },
      `${srcPer(it) < 1 ? "Slow-mo" : srcPer(it) > 1 ? "Speed-up" : "Section"} ${len.toFixed(1)} s · nothing is cut`));
  }
  document.querySelector(".st-fadetip")?.remove();
  if (d.type === "clip" && d.fade)
    document.body.append(h("div", { class: "st-trimtip st-fadetip", style: `left:${e.clientX + 14}px;top:${e.clientY - 34}px` },
      d.fade.dur >= 0.05 ? `◐ Crossfade ${d.fade.dur.toFixed(2)} s · let go to keep it` : "No crossfade"));
  if (d.type === "clip" && (d.edge === "l" || d.edge === "r")) {
    const i = st.clips.indexOf(it), L = stTimes();
    stUi.t = clamp(L.start[i] + (d.edge === "l" ? 0 : L.dur[i] - 0.03), 0, L.total);
  } else if (d.type === "clip" && d.tool === "slip") {
    const i = st.clips.indexOf(it), L = stTimes();
    stUi.t = clamp(L.start[i], 0, L.total);
  }
  stPlace(stUi.t);
}
// A speed section (slow-mo / speed-up made with "Speed for a section") sits between two pieces of the same
// footage. Dragging its edge moves the border between them: the section gets shorter or longer and the
// normal-speed footage next to it takes up the difference, so nothing is cut. Returns false for normal trims.
function stSectionRoll(d, it, o, dt) {
  const i = st.clips.indexOf(it);
  const left = d.edge === "l", nb = st.clips[i + (left ? -1 : 1)], nb0 = left ? d.prev : d.next;
  if (!nb || !nb0 || nb.src !== it.src || !(it.speedSec || nb.speedSec)) return false;
  if (left ? Math.abs(nb0.out - o.in) > 0.03 : Math.abs(o.out - nb0.in) > 0.03) return false;  // not touching footage
  const per = srcPer(it);
  if (left) {
    it.in = clamp(o.in + dt * per, nb0.in + 0.1, o.out - 0.1);
    nb.out = it.in;
  } else {
    it.out = clamp(o.out + dt * per, o.in + 0.1, nb0.out - 0.1);
    nb.in = it.out;
  }
  d.roll = true;
  return true;
}
// Sliding a clip a little onto its neighbour overlaps them: that overlap becomes a crossfade. Slide back to shrink
// it; slide well past it and the clip moves instead (like before).
function stRestoreFades(d, it) {
  st.clips = [...d.order0];
  const i = st.clips.indexOf(it), P = st.clips[i - 1];
  if (P) P.tr = d.trPrev ? { ...d.trPrev } : null;
  it.tr = d.trSelf ? { ...d.trSelf } : null;
}
function stSlideFade(d, it, dt) {
  stRestoreFades(d, it);
  const i = st.clips.indexOf(it), P = st.clips[i - 1], N = st.clips[i + 1];
  const room = (nb) => Math.min(5, 0.45 * Math.min(cOut(nb), cOut(it)));
  const baseP = d.trPrev?.dur || 0, baseN = d.trSelf?.dur || 0;
  let owner = null, dur = 0;
  if (P && (dt < 0 || baseP > 0)) {       // onto the clip before (or shrinking that overlap)
    dur = baseP - dt;
    if (dur > room(P) + 0.4) return (d.fade = null, false);
    owner = P;
  } else if (N && dt > 0) {               // onto the clip after
    dur = baseN + dt;
    if (dur > room(N) + 0.4) return (d.fade = null, false);
    owner = it;
  } else return false;
  if (Math.abs(dt) < 0.08 && !d.fade) return true;  // tiny wobble: nothing yet
  const nb = owner === P ? P : N;
  dur = Math.round(clamp(dur, 0, room(nb)) * 20) / 20;
  const old = owner === P ? d.trPrev : d.trSelf;
  owner.tr = dur < 0.05 ? null : { type: old?.type || "dissolve", dur, ease: old?.ease || "inout", ...(old?.audio ? { audio: old.audio } : {}) };
  d.fade = { owner: owner.id, dur };
  return true;
}
// while trimming: the part being cut stays visible (red, striped) with how much is cut, so it feels like a slider
function stTrimGhost(it, o, d, e) {
  const blk = document.querySelector(`.st-block.k-clip[data-id="${it.id}"]`);
  if (!blk) return;
  const per = srcPer(it), pps = stUi.pps;
  const cut = d.edge === "r" ? (o.out - it.out) / per : (it.in - o.in) / per;  // timeline seconds removed
  if (d.edge === "r" && cut > 0.01)
    blk.parentElement.append(h("div", { class: "st-trimghost", style: `left:${blk.offsetLeft + blk.offsetWidth}px;top:${blk.offsetTop}px;height:${blk.offsetHeight}px;width:${cut * pps}px` },
      h("span", {}, "✂")));
  if (d.edge === "l" && cut > 0.01) {
    // hold this clip (and everything after it on V1, its sound and webcam) where it was while you drag, so the
    // start visibly slides in over the red cut part; it all closes up when you let go
    const shift = cut * pps, i = st.clips.indexOf(it);
    const ids = new Set(st.clips.slice(i).map((c) => c.id));
    const sel = [...ids].map((id) => `.st-block[data-id="${id}"]`);
    for (const o of st.overlays) if (stWebcamLinked(o) && ids.has(o.webcamOf)) sel.push(`.st-block[data-id="${o.id}"]`);
    for (const c of st.clips.slice(Math.max(0, i - 1))) sel.push(`[data-cut="${c.id}"]`, `[data-trans="${c.id}"]`);
    document.querySelectorAll(sel.join(",")).forEach((x) => (x.style.transform = `translateX(${shift}px)`));
    blk.parentElement.append(h("div", { class: "st-trimghost l", style: `left:${blk.offsetLeft}px;top:${blk.offsetTop}px;height:${blk.offsetHeight}px;width:${shift}px` },
      h("span", {}, "✂")));
  }
  document.querySelector(".st-trimtip")?.remove();
  const tip = d.edge === "r"
    ? `Ends at ${fmtT(it.out)}` + (cut > 0.01 ? ` · cutting ${cut.toFixed(1)} s` : cut < -0.01 ? ` · adding ${(-cut).toFixed(1)} s` : "")
    : `Starts at ${fmtT(it.in)}` + (cut > 0.01 ? ` · cutting ${cut.toFixed(1)} s` : cut < -0.01 ? ` · adding ${(-cut).toFixed(1)} s` : "");
  document.body.append(h("div", { class: "st-trimtip", style: `left:${e.clientX + 14}px;top:${e.clientY - 34}px` }, tip));
}
function stDragCancel() {
  // A cancelled pointer has no pointer-up. Apply any already-received movement,
  // then release the drag cleanly and keep the last valid edit.
  if (stDragFrame) cancelAnimationFrame(stDragFrame);
  stDragFrame = 0;
  const pending = stDragPending;
  stDragPending = null;
  if (pending) stDragMove(pending);
  document.querySelectorAll(".st-trimtip").forEach((x) => x.remove());
  window.removeEventListener("pointermove", stDragMoveFrame);
  window.removeEventListener("pointerup", stDragEnd);
  const d = stUi.drag;
  stUi.drag = null;
  if (d?.type === "scrub") { stStop(); return; }
  if (!d) return;
  if (!d.moved) { stUi.undo.pop(); stUpdateHistoryButtons(); stRenderInspector(); return; }
  if (d.fade?.dur >= 0.05) stUi.sel = { kind: "trans", id: d.fade.owner };
  stChanged(true);
}
function stDragEnd(e) {
  // Apply the pointer-up position too, and cancel any queued frame before committing the edit.
  if (stDragFrame) cancelAnimationFrame(stDragFrame);
  stDragFrame = 0;
  stDragPending = null;
  if (e) stDragMove(e);
  document.querySelectorAll(".st-trimtip").forEach((x) => x.remove());
  if (stUi.drag?.fade?.dur >= 0.05) stUi.sel = { kind: "trans", id: stUi.drag.fade.owner };  // show its settings
  window.removeEventListener("pointermove", stDragMoveFrame);
  window.removeEventListener("pointercancel", stDragCancel);
  const d = stUi.drag;
  stUi.drag = null;
  if (!d || d.type === "scrub") return;
  if (!d.moved) {
    stUi.undo.pop(); stUpdateHistoryButtons();
    if (d.type === "marker") { stStop(); stSeek(d.origT); return; }
    if (d.type === "roll") {
      if (d.isCut) stTransMenu(d.i, d.cx - 20, d.cy + 12);
      else { stUi.sel = { kind: "trans", id: st.clips[d.i].id }; stRenderInspector(); stDrawTimeline(); }
    } else stRenderInspector();
    return;
  }
  stChanged(true);
}

// ---------------- edit commands ----------------
// cut off the start / end of a clip at the playhead
function stTrimToPlayhead(c, side) {
  const L = stTimes(), i = st.clips.indexOf(c);
  const lt = stUi.t - L.start[i];
  if (i < 0 || lt <= 0.05 || lt >= L.dur[i] - 0.05) return toast("Put the playhead inside this clip first, where you want the cut");
  const src = cMap(c).src(lt);
  stPush();
  if (side === "end") { c.out = src; c.fadeOut = Math.min(c.fadeOut, (c.out - c.in) / 2); }
  else { c.in = src; c.fadeIn = Math.min(c.fadeIn, (c.out - c.in) / 2); stUi.t = L.start[i]; }
  stChanged(true);
}
function stSplit() {
  const t = stUi.t, s = stUi.sel;
  if ((s?.kind === "title" || s?.kind === "music" || s?.kind === "ov" || s?.kind === "sub" || s?.kind === "fxr") && stSplitAt(s.kind, s.id, t)) return;
  const L = stTimes();
  let i = stUi.idx;
  if (s?.kind === "clip") { const k = st.clips.findIndex((c) => c.id === s.id); if (k >= 0 && t > L.start[k] && t < L.start[k] + L.dur[k]) i = k; }
  const c = st.clips[i];
  if (!c || !stSplitAt("clip", c.id, t)) toast("Move the playhead inside a clip to split it");
}
function stDelete(ripple = false) {
  if (stUi.multi.length) {
    const chosen = [...stUi.multi];
    const selectedItems = chosen.map((x) => {
      const arr = x.kind === "clip" ? st.clips : x.kind === "title" ? st.titles : x.kind === "ov" ? st.overlays : x.kind === "sub" ? st.subs : x.kind === "fxr" ? st.fxr : st.music;
      return [x.kind, arr.find((v) => v.id === x.id)];
    });
    if (selectedItems.some(([kind, item]) => stIsLocked(kind, item))) return toast("A selected track is locked. Unlock it before deleting.");

    if (ripple) {
      // A ripple operation needs one unambiguous track. Mixed-track selections
      // remain available through ordinary Delete rather than shifting unrelated lanes.
      const laneKey = (x) => {
        if (x.kind === "ov") return `ov:${st.overlays.find((v) => v.id === x.id)?.layer || 2}`;
        if (x.kind === "fxr") return `fxr:${st.fxr.find((v) => v.id === x.id)?.layer || 1}`;
        if (x.kind === "music") return `music:${st.music.find((v) => v.id === x.id)?.track || "music"}`;
        return x.kind;
      };
      const lanes = new Set(chosen.map(laneKey));
      if (lanes.size !== 1) return toast("Ripple-delete one track at a time. Use Delete for mixed-track selections.");
      const kind = chosen[0].kind;
      const arr = kind === "clip" ? st.clips : kind === "title" ? st.titles : kind === "ov" ? st.overlays : kind === "sub" ? st.subs : kind === "fxr" ? st.fxr : st.music;
      const L = kind === "clip" ? stTimes() : null;
      const intervals = chosen.map((x) => {
        const i = arr.findIndex((v) => v.id === x.id), item = arr[i];
        if (!item) return null;
        return kind === "clip" ? { id: x.id, start: L.start[i], end: L.start[i] + L.dur[i] - (L.tr[i] || 0) } : { id: x.id, start: item.at, end: item.at + item.dur };
      }).filter(Boolean).sort((a, b) => a.start - b.start);
      if (intervals.length !== chosen.length) return toast("One of the selected blocks is no longer on the timeline.");
      for (let i = 1; i < intervals.length; i++) if (intervals[i].start < intervals[i - 1].end - 0.001) return toast("Ripple-delete overlapping selections separately.");
      stPush();
      const removed = new Set(chosen.map((x) => x.id));
      if (kind === "clip") {
        st.clips = st.clips.filter((v) => !removed.has(v.id));
        const shiftAt = (at) => intervals.reduce((sum, q) => sum + (q.start <= at + 0.001 ? q.end - q.start : 0), 0);
        for (const item of st.titles) if (!st.trackLocks?.title) item.at = Math.max(0, item.at - shiftAt(item.at));
        for (const item of st.subs) if (!st.trackLocks?.sub) item.at = Math.max(0, item.at - shiftAt(item.at));
        for (const item of st.overlays) if (!stWebcamLinked(item) && !stIsLocked("ov", item)) item.at = Math.max(0, item.at - shiftAt(item.at));
        for (const item of st.music) if (!st.trackLocks?.[`music:${item.track || "music"}`]) item.at = Math.max(0, item.at - shiftAt(item.at));
        for (const item of st.fxr) if (!st.trackLocks?.[`fxr:${item.layer || 1}`]) item.at = Math.max(0, item.at - shiftAt(item.at));
        for (const m of [...st.markers, ...(st.cameraCuts || [])]) m.t = Math.max(0, m.t - shiftAt(m.t));
      } else {
        const shiftAt = (at) => intervals.reduce((sum, q) => sum + (q.start <= at + 0.001 ? q.end - q.start : 0), 0);
        const lane = laneKey(chosen[0]);
        for (const item of arr) if (!removed.has(item.id) && laneKey({ kind, id: item.id }) === lane && !stIsLocked(kind, item)) {
          item.at = Math.max(0, item.at - shiftAt(item.at));
        }
        const kept = arr.filter((v) => !removed.has(v.id));
        if (kind === "title") st.titles = kept;
        else if (kind === "ov") st.overlays = kept;
        else if (kind === "sub") st.subs = kept;
        else if (kind === "fxr") st.fxr = kept;
        else st.music = kept;
      }
    } else {
      stPush();
      for (const x of chosen) {
        if (x.kind === "clip") st.clips = st.clips.filter((v) => v.id !== x.id);
        else if (x.kind === "title") st.titles = st.titles.filter((v) => v.id !== x.id);
        else if (x.kind === "ov") st.overlays = st.overlays.filter((v) => v.id !== x.id);
        else if (x.kind === "sub") st.subs = st.subs.filter((v) => v.id !== x.id);
        else if (x.kind === "fxr") st.fxr = st.fxr.filter((v) => v.id !== x.id);
        else st.music = st.music.filter((v) => v.id !== x.id);
      }
    }
    stUi.multi = []; stUi.sel = null; stChanged(true); return;
  }
  const s = stUi.sel;
  if (!s) return toast("Click a clip, transition, text, overlay or audio block first");
  if (stIsLocked(s.kind, stSelItem())) return toast("This track is locked. Unlock it before deleting.");
  // a speed section: Del takes the speed off (keeps the footage); Del again deletes the footage
  if (s.kind === "clip") {
    const c = st.clips.find((x) => x.id === s.id);
    const k = st.clips.indexOf(c);
    const touches = (q) => q && c && q.src === c.src && (Math.abs(q.out - c.in) < 0.02 || Math.abs(c.out - q.in) < 0.02);
    if (stSpedUp(c) && (c.speedSec || touches(st.clips[k - 1]) || touches(st.clips[k + 1]))) return stRemoveSpeed(c);
  }
  const item = stSelItem();
  let rippleBy = 0, rippleAt = 0;
  if (ripple && item) {
    if (s.kind === "clip") { const L = stTimes(), i = st.clips.indexOf(item); rippleAt = L.start[i]; rippleBy = Math.max(0, L.dur[i] - (L.tr[i] || 0)); }
    else { rippleAt = item.at + item.dur; rippleBy = item.dur; }
  }
  stPush();
  if (s.kind === "trans") { const c = st.clips.find((x) => x.id === s.id); if (c) c.tr = null; }
  else if (s.kind === "clip") st.clips = st.clips.filter((x) => x.id !== s.id);
  else if (s.kind === "title") st.titles = st.titles.filter((x) => x.id !== s.id);
  else if (s.kind === "ov") st.overlays = st.overlays.filter((x) => x.id !== s.id);
  else if (s.kind === "sub") st.subs = st.subs.filter((x) => x.id !== s.id);
  else if (s.kind === "fxr") st.fxr = st.fxr.filter((x) => x.id !== s.id);
  else st.music = st.music.filter((x) => x.id !== s.id);
  if (rippleBy > 0) {
    const shiftLater = (arr, allowed = () => true) => { for (const x of arr) if (allowed(x) && x.at >= rippleAt - 0.001) x.at = Math.max(0, x.at - rippleBy); };
    if (s.kind === "clip") {
      shiftLater(st.titles, () => !st.trackLocks?.title);
      shiftLater(st.overlays, (x) => !stWebcamLinked(x) && !stIsLocked("ov", x));
      shiftLater(st.subs, () => !st.trackLocks?.sub);
      shiftLater(st.music, (x) => !st.trackLocks?.[`music:${x.track || "music"}`]);
      shiftLater(st.fxr, (x) => !st.trackLocks?.[`fxr:${x.layer || 1}`]);
      for (const m of [...st.markers, ...(st.cameraCuts || [])]) if (m.t >= rippleAt - 0.001) m.t = Math.max(0, m.t - rippleBy);
    } else if (s.kind === "title") shiftLater(st.titles);
    else if (s.kind === "ov") shiftLater(st.overlays, (x) => !stWebcamLinked(x) && (x.layer || 2) === (item.layer || 2));
    else if (s.kind === "sub") shiftLater(st.subs);
    else if (s.kind === "fxr") shiftLater(st.fxr, (x) => (x.layer || 1) === (item.layer || 1));
    else if (s.kind === "music") shiftLater(st.music, (x) => (x.track || "music") === (item.track || "music"));
  }
  stUi.multi = []; stUi.sel = null;
  stChanged(true);
}
function stDuplicate() {
  const it = stSelItem(), s = stUi.sel;
  if (!it || s.kind === "trans") return;
  if (stIsLocked(s.kind, it)) return toast("This track is locked. Unlock it before duplicating.");
  stPush();
  const y = { ...JSON.parse(JSON.stringify(it)), id: uid() };
  if (s.kind === "clip") { y.tr = null; st.clips.splice(st.clips.indexOf(it) + 1, 0, y); }
  else { y.at = it.at + it.dur; if (s.kind === "ov" && y.webcamOf) y.camUnlinked = true; (s.kind === "title" ? st.titles : s.kind === "ov" ? st.overlays : s.kind === "sub" ? st.subs : s.kind === "fxr" ? st.fxr : st.music).push(y); }
  stUi.sel = { kind: s.kind, id: y.id };
  stChanged(true);
}

// shortcuts only while you're working in the Studio: after clicking into it, not while typing or with a dialog open
stUi.active = false;
document.addEventListener("pointerdown", (e) => { stUi.active = !!e.target.closest?.(".studio"); }, true);
window.addEventListener("blur", () => { stUi.active = false; });
const ST_KEYS = [
  ["Playback", [["Space", "Play / pause"], ["J  K  L", "Rewind · stop · fast forward (press again for faster)"], ["← →", "One frame back / forward"], ["Shift + ← →", "One second back / forward"], ["↑ ↓", "Jump to the previous / next cut or marker"], ["Alt + ↑ ↓", "Jump to the previous / next marker only"], ["Home  End", "Go to the start / end"]]],
  ["Multicam", [["1  2  3", "Switch camera angles while Multicam is open"]]],
  ["Editing", [["S", "Split at the playhead"], ["Delete", "Delete selected item(s)"], ["Shift + Delete", "Ripple delete and close the gap"], ["Shift + click", "Select multiple timeline blocks"], ["Ctrl + D", "Duplicate the selected item"], ["T", "Add a transition at the nearest cut"], ["M", "Add a marker"], ["I  O", "Set the start (A) / end (B) of the selected FX region"], ["Ctrl + Z", "Undo"], ["Ctrl + Y", "Redo"], ["Ctrl + Shift + C", "Copy the selected item's effects"], ["Ctrl + Shift + V", "Paste effects onto the selected item"]]],
  ["Tools", [["A", "Select tool"], ["B", "Blade (click to cut)"], ["Y", "Slip (move what's inside a clip)"], ["U", "Slide (move a clip between its neighbours)"], ["Esc", "Deselect / back to the select tool"]]],
  ["Timeline", [["+  -", "Zoom around the playhead"], ["Ctrl + mouse wheel", "Zoom around the mouse"], ["Shift + Z", "Zoom to fit the whole video"], ["Zoom selection button", "Zoom in on the selected timeline block(s)"], ["Right-click", "Menu for any block on the timeline"], ["?", "Show / hide this list"]]],
];
function stShortcuts() {
  const old = $("#stKeys");
  if (old) return old.remove();
  const dlg = h("div", { class: "st-modalbg", id: "stKeys", onclick: (e) => { if (e.target === dlg) dlg.remove(); } },
    h("div", { class: "st-modal st-keys" },
      h("div", { class: "st-row" }, h("h2", {}, "Keyboard shortcuts"), h("span", { class: "spacer" }), h("button", { class: "btn ghost small", onclick: () => dlg.remove() }, "Close")),
      h("p", { class: "muted small" }, "These work while you're editing in the Studio (click the timeline or preview first). They're off while you type in a box."),
      h("div", { class: "st-keygrid" }, ST_KEYS.map(([g, rows]) => h("div", {}, h("h3", {}, g),
        rows.map(([k, d]) => h("div", { class: "st-keyrow" }, h("span", { class: "st-kbds" }, k.split(/\s{2}/).map((x) => h("kbd", {}, x))), h("span", {}, d))))))));
  document.body.append(dlg);
}
document.addEventListener("keydown", (e) => {
  if (page !== "editor" || edTab !== "studio" || !$("#stStage")) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" && document.activeElement.type !== "range" && document.activeElement.type !== "checkbox" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.key === "Escape" && $("#stKeys")) { $("#stKeys").remove(); return; }
  if (e.key === "?") { e.preventDefault(); stShortcuts(); return; }
  if (!stUi.active || document.querySelector(".st-modalbg, dialog[open]")) return;
  const k = e.key.toLowerCase();
  if (stUi.multicam && !e.ctrlKey && !e.altKey && !e.metaKey && (k === "1" || k === "2" || k === "3")) {
    e.preventDefault();
    if (!e.repeat) stSwitchCamera(Number(k));
    return;
  }
  if (e.ctrlKey && e.shiftKey && k === "c") { e.preventDefault(); stCopyFx(); return; }
  if (e.ctrlKey && e.shiftKey && k === "v") { e.preventDefault(); stPasteFx(); return; }
  if (e.shiftKey && k === "z" && !e.ctrlKey) { stZoomFit(); return; }
  if (e.ctrlKey && k === "z") { e.preventDefault(); stUndo(e.shiftKey); }
  else if (e.ctrlKey && k === "y") { e.preventDefault(); stUndo(true); }
  else if (e.ctrlKey && k === "d") { e.preventDefault(); stDuplicate(); }
  else if (e.ctrlKey) return;
  else if (k === " ") { e.preventDefault(); stToggle(); }
  else if (k === "s" || k === "c") stSplit();
  else if (k === "delete" || k === "backspace") stDelete(e.shiftKey);
  else if (k === "escape") { stUi.multi = []; stUi.sel = null; stUi.drag = null; stSetTool("select"); stRenderInspector(); stDrawTimeline(); }
  else if (e.altKey && (k === "arrowup" || k === "arrowdown")) { e.preventDefault(); stJumpMarker(k === "arrowdown" ? 1 : -1); }
  else if (k === "arrowleft" || k === "arrowright") { e.preventDefault(); stStop(); stSeek(stUi.t + (k === "arrowleft" ? -1 : 1) * (e.shiftKey ? 1 : 1 / 60)); }
  else if (k === "arrowup" || k === "arrowdown") { e.preventDefault(); stJump(k === "arrowdown" ? 1 : -1); }
  else if (k === "home") stSeek(0);
  else if (k === "end") stSeek(stTotal());
  else if (k === "=" || k === "+") stZoomAt(1.25);
  else if (k === "-") stZoomAt(1 / 1.25);
  else if (k === "t") { const i = stNearestCut(stUi.t); if (i >= 0) stSetTransition(i, st.clips[i].tr?.type || "dissolve"); }
  else if (k === "m") stAddMarker();
  else if (k === "i") stSetFlag("A");
  else if (k === "o") stSetFlag("B");
  else if (k === "j") stShuttle(-1);
  else if (k === "k") stShuttle(0);
  else if (k === "l") stShuttle(1);
  else if (k === "a") stSetTool("select");
  else if (k === "b") stSetTool("blade");
  else if (k === "y") stSetTool("slip");
  else if (k === "u") stSetTool("slide");
});

// ---------------- projects ----------------
// the Studio's "Projects" button just opens the Projects page
function stProjectsMenu() { go("projects"); }
// ---------------- templates ----------------
// A template keeps parts of a video to reuse: intro / outro clips, text, logos, effects, music, the subtitle look,
// the clips' colour and filters, the video shape. Things in the second half are pinned to the end (outros),
// the rest to the start, so they land in the right place on a video of any length.
const ST_TPL_PARTS = [
  ["intro", "First clip as an intro", "e.g. your logo sting"], ["outro", "Last clip as an outro", "e.g. a subscribe screen"],
  ["titles", "Text"], ["overlays", "Images & logos"], ["fx", "Effects & visualizers"], ["music", "Music & sounds"],
  ["subs", "Subtitle style"], ["look", "Clip look", "colour, filters, zoom (from the first clip)"], ["shape", "Video shape", "16:9, 9:16…"],
];
const ST_LOOK_KEYS = ["color", "fx", "bright", "contrast", "sat", "zoom", "panX", "panY"];
function stMakeTemplate(parts) {
  const L = stTimes(), n = st.clips.length;
  const introLen = parts.intro && n > 1 ? L.dur[0] : 0, outroLen = parts.outro && n > 1 ? L.dur[n - 1] : 0;
  const total = stTotal(), outroAt = total - outroLen;
  // times are kept from the start (after the intro) or from the end (before the outro)
  const pin = (it) => {
    const x = structuredClone(it);
    delete x.id; delete x.webcamOf;
    if (it.at >= outroAt - 0.01 && outroLen) { x.anchor = "outro"; x.at = it.at - outroAt; }
    else if (it.at < introLen) { x.anchor = "intro"; }
    else if (it.at > (introLen + outroAt) / 2) { x.anchor = "end"; x.at = outroAt - it.at; }
    else { x.anchor = "start"; x.at = it.at - introLen; }
    return x;
  };
  const t = { v: 1, parts: Object.keys(parts).filter((k) => parts[k]) };
  if (introLen) t.intro = structuredClone(st.clips[0]);
  if (outroLen) t.outro = structuredClone(st.clips[n - 1]);
  if (parts.titles) t.titles = st.titles.map(pin);
  if (parts.overlays) t.overlays = st.overlays.filter((o) => !o.webcamOf).map(pin);
  if (parts.fx) t.fxr = st.fxr.filter((r) => !r.censor && !r.targetOverlay).map(pin);  // clip-specific regions stay with the project
  if (parts.music) t.music = st.music.map(pin);
  if (parts.subs) t.subStyle = structuredClone(st.subStyle);
  if (parts.look) { const c = st.clips[introLen ? 1 : 0]; t.look = structuredClone(Object.fromEntries(ST_LOOK_KEYS.map((k) => [k, c[k]]))); }
  if (parts.shape) t.shape = structuredClone({ canvas: st.canvas, fill: st.fill, custom: st.custom });
  return t;
}
function stApplyTemplate(t) {
  stPush();
  if (t.shape) Object.assign(st, structuredClone(t.shape));
  const own = [...st.clips];
  if (t.look) for (const c of own) Object.assign(c, structuredClone(t.look));
  if (t.intro) st.clips.unshift({ ...structuredClone(t.intro), id: uid() });
  if (t.outro) st.clips.push({ ...structuredClone(t.outro), id: uid() });
  const L = stTimes(), n = st.clips.length, total = stTotal();
  const introLen = t.intro ? L.dur[0] : 0, outroAt = t.outro ? L.start[n - 1] : total;
  const place = (it) => {
    const x = structuredClone(it);
    x.id = uid();
    x.at = x.anchor === "outro" ? outroAt + x.at : x.anchor === "end" ? outroAt - x.at : x.anchor === "intro" ? x.at : introLen + x.at;
    delete x.anchor;
    if (x.at < 0) { x.dur += x.at; x.at = 0; }
    if (x.at >= total - 0.05 || x.dur <= 0.05) return null;
    x.dur = Math.min(x.dur, total - x.at);
    return x;
  };
  for (const k of ["titles", "overlays", "fxr", "music"]) if (t[k]) st[k].push(...t[k].map(place).filter(Boolean));
  if (t.subStyle) { st.subStyle = { ...ST_SUBSTYLE0, ...structuredClone(t.subStyle) }; if (st.subWords?.length) st.subs = stGroupSubs(st.subWords); }
  stUi.sel = null;
  stChanged(true);
  if (t.shape) stLayout();
}
const ST_WEBCAM_LAYOUT = { x: 0.83, y: 0.79, w: 0.26, opacity: 1, radius: 0.08, borderW: 0.012, border: "#ffffff" };
const ST_LAYOUT_PRESETS = [
  { name: "Gameplay + Facecam", hint: "16:9 · corner webcam · inputs", data: {
    canvas: "16:9", fill: "crop", preset: "yt1080", webcam: ST_WEBCAM_LAYOUT, showInputs: true,
    inputsPos: { x: 0.02, y: 0.035, s: 0.9 }, subStyle: { x: 0.5, y: 0.8, size: 6 } } },
  { name: "Vertical Shorts", hint: "9:16 · upper webcam · centered captions", data: {
    canvas: "9:16", fill: "crop", preset: "shorts", webcam: { ...ST_WEBCAM_LAYOUT, x: 0.75, y: 0.16, w: 0.42 }, showInputs: false,
    inputsPos: { x: 0.03, y: 0.05, s: 0.85 }, subStyle: { x: 0.5, y: 0.69, size: 6, bold: true } } },
  { name: "Clean Gameplay", hint: "16:9 · webcam and inputs hidden", data: {
    canvas: "16:9", fill: "crop", preset: "yt1080", webcam: false, showInputs: false,
    inputsPos: { x: 0.02, y: 0.035, s: 1 }, subStyle: { x: 0.5, y: 0.86, size: 5 } } },
];
const stVisibleOverlays = () => st.layoutWebcam === false ? st.overlays.filter((o) => !o.webcamOf) : st.overlays;
function stApplyWebcamStyle(overlay, style) {
  if (!style) return;
  for (const key of Object.keys(ST_WEBCAM_LAYOUT)) {
    if (!Object.hasOwn(style, key)) continue;
    overlay[key] = style[key];
    if (overlay.kf) delete overlay.kf[key];
  }
}
function stCaptureLayout() {
  const visible = st.overlays.filter((o) => o.webcamOf);
  const camera = visible.find((o) => stUi.t >= o.at && stUi.t < o.at + o.dur) || visible[0];
  const style = { ...ST_WEBCAM_LAYOUT, ...(st.layoutWebcam || {}) };
  if (camera) for (const key of Object.keys(style)) {
    if (camera[key] != null) style[key] = kfAt(camera, key, stUi.t - camera.at);
  }
  return {
    v: 1, kind: "layout", canvas: st.canvas, fill: st.fill, preset: st.preset,
    ...(st.fill === "camtop" ? { camBand: st.camBand ?? 0.32 } : {}),
    webcam: st.layoutWebcam === false ? false : style,
    showInputs: stInputsVisible(), inputsPos: { ...(st.inputsPos ?? iovPos()) },
    subStyle: structuredClone(st.subStyle),
  };
}
function stApplyLayout(data) {
  if (!Object.hasOwn(ST_CANVAS, data.canvas) || !["crop", "fit", "blur", "split", "camtop"].includes(data.fill)) {
    return toast("This layout uses an unsupported canvas or fill mode.");
  }
  stPush();
  st.canvas = data.canvas;
  st.fill = data.fill;
  if (data.fill === "camtop") st.camBand = data.camBand ?? 0.32;
  st.preset = Object.hasOwn(ST_PRESETS, data.preset) ? data.preset : "custom";
  st.layoutWebcam = data.webcam === false ? false : { ...ST_WEBCAM_LAYOUT, ...data.webcam };
  for (const camera of st.overlays) {
    if (camera.webcamOf && !stIsLocked("ov", camera)) stApplyWebcamStyle(camera, st.layoutWebcam);
  }
  st.showInputs = data.showInputs !== false;
  st.inputsPos = { ...data.inputsPos };
  st.subStyle = { ...ST_SUBSTYLE0, ...data.subStyle };
  stUi.sel = null;
  stUi.multi = [];
  stChanged(true);
  stSyncCanvasControls();
  if (st.layoutWebcam !== false) stAttachWebcams();
  return true;
}
async function stLayoutsDialog() {
  stStop();
  const project = st, previousFocus = document.activeElement;
  let records;
  try { records = (await invoke("template_list")) || []; }
  catch (error) { return toast("Couldn't load layouts: " + error); }
  if (st !== project || !stSession) return;
  const dlg = h("dialog", { class: "st-modal st-layout-dialog", "aria-labelledby": "stLayoutsHeading" });
  const saved = h("div", { class: "tpl-list" });
  const nameIn = h("input", { type: "text", class: "tpl-name", "aria-label": "Layout name", maxlength: 60, placeholder: "Layout name" });
  let saving = false;
  const saveButton = h("button", { class: "btn", onclick: async () => {
    if (saving || st !== project) return;
    const name = nameIn.value.replace(/[\\/:*?"<>|]/g, "_").trim();
    if (!name) { nameIn.focus(); return; }
    if (ST_LAYOUT_PRESETS.some((item) => item.name.toLowerCase() === name.toLowerCase()))
      return toast("Choose a name different from the built-in layouts.");
    const existing = records.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      if (existing.data?.kind !== "layout") return toast("A project template already uses that name.");
      if (!(await askConfirm(`Replace the layout "${existing.name}"?`, { host: dlg })) || st !== project || !dlg.open) return;
    }
    const fileName = existing?.name ?? name;
    const data = stCaptureLayout();
    saving = saveButton.disabled = true;
    try { await invoke("template_save", { name: fileName, template: data }); }
    catch (error) { return toast("Couldn't save layout: " + error); }
    finally { saving = saveButton.disabled = false; }
    records = [{ name: fileName, data }, ...records.filter((item) => item !== existing)];
    nameIn.value = "";
    render();
    toast(`Saved "${fileName}"`);
  } }, "Save current layout");
  const row = ({ name, data, hint }, removable = false) => h("div", { class: "tpl-row" },
    h("div", { class: "tpl-info" }, h("b", {}, name), h("span", { class: "muted small" }, hint || data.canvas)),
    h("button", { class: "btn small", "aria-label": `Apply ${name}`, onclick: () => {
      if (st !== project) return dlg.close();
      if (!stApplyLayout(data)) return;
      dlg.close();
      toast(`Applied "${name}"`);
    } }, "Apply"),
    removable ? h("button", { class: "btn ghost small", "aria-label": `Delete ${name}`, onclick: async () => {
      if (!(await askConfirm(`Delete the layout "${name}"?`, { host: dlg }))) return;
      try { await invoke("template_delete", { name }); }
      catch (error) { return toast("Couldn't delete layout: " + error); }
      records = records.filter((item) => item.name !== name);
      render();
    } }, "Delete") : null);
  function render() {
    const stored = records.filter((item) => item.data?.kind === "layout");
    saved.replaceChildren(...(stored.length ? stored.map((item) => row(item, true)) : [
      h("p", { class: "muted small" }, "Save your current layout to reuse it on another project."),
    ]));
  }
  dlg.append(h("h2", { id: "stLayoutsHeading" }, "Layouts"),
    h("p", { class: "muted small" }, "Reuse webcam placement, caption style and input overlay settings."),
    h("div", { class: "tpl-list" }, ...ST_LAYOUT_PRESETS.map((item) => row(item))),
    h("h3", {}, "Saved layouts"), saved,
    h("div", { class: "st-row" }, nameIn, saveButton),
    h("div", { class: "st-row end" }, h("button", { class: "btn ghost small", onclick: () => dlg.close() }, "Close")));
  render();
  dlg.addEventListener("close", () => { dlg.remove(); if (previousFocus?.isConnected) previousFocus.focus(); }, { once: true });
  document.body.append(dlg);
  dlg.showModal();
}

async function stTemplatesDialog() {
  let list = [];
  try { list = (await invoke("template_list")) || []; } catch {}
  const parts = { intro: false, outro: false, titles: true, overlays: true, fx: true, music: false, subs: true, look: true, shape: false };
  const close = () => { bg.classList.add("closing"); setTimeout(() => bg.remove(), 120); document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape" && !e.target.closest?.("input")) { e.preventDefault(); close(); } };
  const nameIn = h("input", { class: "tpl-name", placeholder: "Template name, e.g. My Shorts", onkeydown: (e) => e.stopPropagation() });
  const listBox = h("div", { class: "tpl-list" });
  const has = (k) => ({ intro: st.clips.length > 1, outro: st.clips.length > 1, titles: st.titles.length, overlays: st.overlays.some((o) => !o.webcamOf), fx: st.fxr.some((r) => !r.censor), music: st.music.length }[k] ?? true);
  const short = { intro: "Intro", outro: "Outro" };
  const summary = (d) => (d.parts || []).map((k) => short[k] || ST_TPL_PARTS.find((p) => p[0] === k)?.[1]).filter(Boolean).join(" · ");
  const drawList = () => {
    const templates = list.filter((item) => item.data?.kind !== "layout");
    listBox.replaceChildren(...(templates.length ? templates.map((tp) => h("div", { class: "tpl-row" },
      h("div", { class: "tpl-info" }, h("b", {}, tp.name), h("span", { class: "muted small" }, summary(tp.data))),
      h("button", { class: "btn small", onclick: () => { stApplyTemplate(tp.data); close(); toast(`"${tp.name}" added to this video`, 2500); } }, "Use"),
      h("button", { class: "btn ghost small", title: "Delete template", onclick: async () => {
        if (!(await askConfirm(`Delete the template "${tp.name}"?`))) return;
        try { await invoke("template_delete", { name: tp.name }); } catch {}
        list = list.filter((x) => x !== tp); drawList();
      } }, "🗑"))) : [h("p", { class: "muted small" }, "No templates yet. Make one from a video you like below, then use it on any other video.")]));
  };
  const save = async () => {
    const name = nameIn.value.replace(/[\\/:*?"<>|]/g, "_").trim();
    if (!name) { nameIn.focus(); return toast("Give the template a name first"); }
    if (list.some((x) => x.data?.kind === "layout" && x.name.toLowerCase() === name.toLowerCase()))
      return toast("A layout already uses that name.");
    if (list.some((x) => x.name.toLowerCase() === name.toLowerCase()) && !(await askConfirm(`Replace the template "${name}"?`))) return;
    const data = stMakeTemplate(Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, v && !!has(k)])));
    try { await invoke("template_save", { name, template: data }); }
    catch (e) { return toast("Couldn't save the template: " + e, 5000); }
    list = [{ name, modified: Date.now() / 1000, data }, ...list.filter((x) => x.name.toLowerCase() !== name.toLowerCase())];
    nameIn.value = ""; drawList(); toast(`Saved "${name}"`, 2000);
  };
  const bg = h("div", { class: "cf-bg", onclick: (e) => { if (e.target === bg) close(); } },
    h("div", { class: "cf-box tpl-box", role: "dialog" },
      h("h3", {}, "Templates"),
      h("p", { class: "muted small" }, "Reuse an intro, an outro, your text and logos, or a whole look on other videos."),
      listBox,
      h("div", { class: "tpl-new" },
        h("b", {}, "Save this video as a template"),
        h("div", { class: "tpl-parts" }, ...ST_TPL_PARTS.map(([k, label, hint]) => {
          const ok = !!has(k);
          return h("label", { class: "ed-check" + (ok ? "" : " off"), title: ok ? hint || "" : "This video doesn't have any" },
            h("input", { type: "checkbox", checked: parts[k] && ok, disabled: !ok, onchange: (e) => (parts[k] = e.target.checked) }),
            h("span", {}, label, hint ? h("i", { class: "muted" }, " · " + hint) : null));
        })),
        h("div", { class: "st-row" }, nameIn, h("button", { class: "btn", onclick: save }, "Save"))),
      h("div", { class: "cf-btns" }, h("button", { class: "btn ghost", onclick: close }, "Close"))));
  document.body.append(bg);
  document.addEventListener("keydown", onKey, true);
  drawList();
}


// ---------------- Projects page ----------------
let projFilter = "";
async function stOpenProject(name) {
  if (st && stUi.file !== name) { try { await stSave(); } catch { /* stSave reports the error; project navigation should continue. */ } }
  if (!st || stUi.file !== name) {
    const pj = await invoke("studio_load", { name });
    if (!pj) return toast("Couldn't open that project");
    try {
      st = stMigrate(Object.assign(newStudio(), stReadProjectEffects(pj)));
    } catch (error) {
      return toast(error.message || "Couldn't open that project");
    }
    st.name = name;
    stUi.file = name; stUi.undo = []; stUi.redo = []; stUi.sel = null; stUi.multi = []; stUi.drag = null; stUi.t = 0; stUi.revision = 0; stUi.savedRevision = 0;
  }
  edTab = "studio";
  go("editor");
}
function stUniqueName(base, list) {
  const names = new Set(list.map((p) => p.name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!names.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}
async function stNewProject(list) {
  if (st) { try { await stSave(); } catch { /* stSave reports the error; creating a project should continue. */ } }
  st = newStudio();
  st.name = stUniqueName("My video", list || (await invoke("studio_list").catch(() => [])));
  stUi.file = ""; stUi.undo = []; stUi.redo = []; stUi.sel = null; stUi.multi = []; stUi.drag = null; stUi.t = 0; stUi.revision = 0; stUi.savedRevision = 0;
  edTab = "studio";
  go("editor");
}
async function stRenameProject(p, to, list) {
  to = to.trim().replace(/[\\/:*?"<>|]/g, "_");
  if (!to || to === p.name) return false;
  if (list.some((x) => x.name.toLowerCase() === to.toLowerCase())) { toast(`There's already a project called "${to}"`); return false; }
  if (st && stUi.file === p.name) { st.name = to; await stSave(); return true; }
  const pj = await invoke("studio_load", { name: p.name });
  if (!pj) return false;
  pj.name = to;
  await invoke("studio_save", { name: to, project: pj });
  await invoke("studio_delete", { name: p.name });
  return true;
}
function stAgo(secs) {
  const d = Date.now() / 1000 - secs;
  if (d < 60) return "just now";
  if (d < 3600) return Math.floor(d / 60) + " min ago";
  if (d < 86400) return Math.floor(d / 3600) + " h ago";
  if (d < 86400 * 7) return Math.floor(d / 86400) + " d ago";
  return new Date(secs * 1000).toLocaleDateString();
}
async function renderProjects() {
  const view = $("#view");
  if (st) { try { await stSave(); } catch { /* stSave already displays Save failed; keep rendering Projects. */ } }
  let list = await invoke("studio_list").catch(() => []);
  const grid = h("div", { class: "proj-grid" });
  const draw = () => {
    grid.innerHTML = "";
    const q = projFilter.toLowerCase();
    const shown = list.filter((p) => !q || p.name.toLowerCase().includes(q));
    grid.append(h("button", { class: "proj-card proj-new", onclick: () => stNewProject(list) }, h("span", { class: "proj-plus" }, "+"), h("b", {}, "New project"), h("small", { class: "muted" }, "Start a video from your clips")));
    for (const p of shown) {
      const lib = clips.find((c) => c.path === p.first);
      const img = h("img", { class: "thumb" + (lib?.thumb ? "" : " ph"), src: lib?.thumb ? convertFileSrc(lib.thumb) : "assets/app-icon.png", alt: "" });
      if (p.first && !lib?.thumb) queueThumb(lib || { path: p.first }, img);
      const vertical = p.canvas === "9:16";
      const isOpen = st && stUi.file === p.name;
      const nameEl = h("b", { class: "proj-name", title: p.name }, p.name);
      const card = h("div", { class: "proj-card" + (isOpen ? " open" : ""), onclick: (e) => { if (!e.target.closest("button,input")) stOpenProject(p.name); } },
        h("div", { class: "media" + (vertical ? " vertical" : "") }, img,
          h("span", { class: "proj-len" }, fmtT(p.duration || 0)),
          p.canvas && p.canvas !== "16:9" ? h("span", { class: "proj-shape" }, p.canvas) : null,
          isOpen ? h("span", { class: "proj-open" }, "Open now") : null),
        h("div", { class: "proj-info" }, nameEl,
          h("small", { class: "muted" }, `${stAgo(p.modified)} · ${p.clips} clip${p.clips === 1 ? "" : "s"}` + (p.titles ? ` · ${p.titles} text` : "") + (p.music ? ` · ${p.music} song${p.music === 1 ? "" : "s"}` : ""))),
        h("div", { class: "proj-actions" },
          h("button", { class: "btn small", onclick: () => stOpenProject(p.name) }, "Open"),
          h("button", { class: "btn ghost small", onclick: () => {
            const inp = h("input", { class: "proj-rename", value: p.name });
            let finished = false;
            const done = async (ok) => {
              if (finished) return;
              finished = true;
              if (ok && (await stRenameProject(p, inp.value, list))) { list = await invoke("studio_list").catch(() => []); draw(); }
              else inp.replaceWith(nameEl);
            };
            inp.onkeydown = (e) => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
            inp.onblur = () => done(true);
            nameEl.replaceWith(inp); inp.focus(); inp.select();
          } }, "Rename"),
          h("button", { class: "btn ghost small", onclick: async () => {
            const pj = await invoke("studio_load", { name: p.name });
            if (!pj) return;
            const name = stUniqueName(p.name + " copy", list);
            pj.name = name;
            await invoke("studio_save", { name, project: pj });
            list = await invoke("studio_list").catch(() => []); draw();
            toast(`Made a copy: ${name}`);
          } }, "Duplicate"),
          h("button", { class: "btn small danger", onclick: async () => {
            if (!(await askConfirm(`Delete project "${p.name}"? Your clips are not touched.`))) return;
            await invoke("studio_delete", { name: p.name });
            if (st && stUi.file === p.name) { st = null; stUi.file = ""; }
            list = list.filter((x) => x !== p); draw();
          } }, "Delete")));
      grid.append(card);
    }
    if (!shown.length && list.length) grid.append(h("p", { class: "muted" }, `No projects match "${projFilter}".`));
  };
  view.append(h("div", { class: "libpage projpage" },
    h("div", { class: "proj-head" },
      h("div", {}, h("h1", {}, "Projects"), h("p", { class: "sub" }, "Your Studio videos. They save on their own while you edit.")),
      h("span", { class: "spacer" }),
      h("input", { class: "proj-search", placeholder: "Search projects", value: projFilter, oninput: (e) => { projFilter = e.target.value; draw(); } })),
    grid));
  draw();
}

// ---------------- export + render queue ----------------
const ST_VLAYOUTS = [["crop", "Crosshair crop", "Fills the screen, centred on your aim"], ["split", "Full view + aim zoom", "Whole picture on top, zoom on your crosshair below"], ["blur", "Blurred background", "The whole picture with a blurred fill"]];
// export size for a preset; vertical presets use their own shape even if the project is 16:9
function stDims(p) {
  const ar = ST_CANVAS[p.canvas || st.canvas] || 16 / 9;
  const short = p.short || st.custom.short;
  const even = (n) => Math.round(n / 2) * 2;
  return ar >= 1 ? [even(short * ar), short] : [short, even(short / ar)];
}
// how the picture fills a preset whose shape differs from the project
function stFillFor(p) {
  if (!p.canvas || p.canvas === st.canvas) return st.fill;
  if (p.canvas === "9:16" && st.canvas !== "9:16") return stUi.vLayout || "crop";
  return "blur";
}
function stBuildSpec(fileName, presetKey, range = null, subtitles = "burn") {
  const p = ST_PRESETS[presetKey] || ST_PRESETS.yt1080;
  const [w, hgt] = stDims(p);
  const fps = p.fps ?? st.custom.fps;
  const total = stTotal();
  const kfOut = (it) => (kfAny(it) ? { kf: it.kf, kfEase: it.kfEase || "smooth" } : {});
  const name = (fileName || st.name || "video").replace(/[\\/:*?"<>|]/g, "_").trim() || "video";
  const dir = exportsDir(st.clips[0].src);
  return {
    out: dir + name + ".mp4",
    ...(range ? { rangeStart: range.start, rangeEnd: range.end } : {}),
    segments: st.clips.map((c, i) => ({ src: c.src, start: c.in, end: c.out, speed: c.speed, slowAudio: c.slowAudio || "tape", volume: c.vol, mute: c.mute, fadeIn: c.fadeIn, fadeOut: c.fadeOut, fadeColor: c.fadeColor,
      zoom: c.zoom, panX: c.panX, panY: c.panY, opacity: c.opacity, ...kfOut(c), brightness: c.bright, contrast: c.contrast, saturation: c.sat,
      ramp: c.ramp?.length ? c.ramp : undefined,
      color: { exposure: c.color.exposure, temp: c.color.temp, tint: c.color.tint, highlights: c.color.hi, shadows: c.color.sh, vibrance: c.color.vib,
        splitShadows: c.color.splitSh, splitHighlights: c.color.splitHi, splitAmount: c.color.splitAmt },
      freeze: c.freeze > 0 ? c.freeze : undefined, reverse: c.reverse ? true : undefined,
      smooth: c.smooth !== false, shutter: c.shutter > 0 ? c.shutter : undefined,
      fx: c.fx, kills: (c.fx.flash || c.fx.punch) ? stKills(c) : undefined,
      transition: c.tr && i + 1 < st.clips.length ? { type: c.tr.type, dur: c.tr.dur, ease: c.tr.ease, audio: stTrAudioMode(c.tr) } : undefined })),
    fadeStart: st.fadeStart || 0, fadeEnd: st.fadeEnd || 0, fadeMusic: st.fadeMusic !== false,
    gameVolume: stBus("game") * 100, micVolume: stBus("mic") * 100, ...(st.micClean > 0 ? { micClean: st.micClean } : {}), musicVolume: stBus("music") * 100, sfxVolume: stBus("sfx") * 100,
    duck: !!st.duck && st.duckSource === "mix", duckLevel: st.duckLevel, cutFade: st.cutFade || 0,
    ...stMicDuckExport(),
    ...stVoiceDuckExport(),
    ...(st.masterVolume != null && st.masterVolume !== 100 ? { masterVolume: st.masterVolume } : {}),
    audioAutomation: Object.fromEntries(ST_VOLUME_BUSES.filter((bus) => st.mix[bus].points?.length)
      .map((bus) => [bus, st.mix[bus].points])),
    ...(st.masterLimiter ? { limiterDb: st.limiterDb ?? -1 } : {}),
    ...stPulseSpec(total),
    censors: st.fxr.filter((r) => r.censor && r.at < total).map((r) => ({ start: r.at, end: Math.min(total, r.at + r.dur),
      ...(r.targetOverlay ? { targetOverlay: r.targetOverlay } : {}),
      x: r.box.x, y: r.box.y, w: r.box.w, h: r.box.h, mode: r.censor, amount: r.camt ?? 0.6, round: !!r.round, ...kfOut(r) })),
    visualizers: st.fxr.filter((r) => r.viz && r.at < total).map((r) => {
      const z = { ...ST_VIZ0, ...r.viz }, vd = stVizData(r);
      let b64 = "";
      for (let i = 0; i < vd.data.length; i += 0x8000) b64 += String.fromCharCode.apply(null, vd.data.subarray(i, i + 0x8000));
      return { start: r.at, end: Math.min(total, r.at + r.dur), x: r.box.x, y: r.box.y, w: r.box.w, h: r.box.h, ...kfOut(r), fps: vd.fps, style: z.style, bars: z.bars,
        thick: z.thick, round: !!z.round, opacity: z.opacity, color: z.color, outline: z.outline, outlineColor: z.outlineColor, glow: z.glow, glowColor: z.glowColor || z.color,
        shadowX: z.shadowX, shadowY: z.shadowY, shadowBlur: z.shadowBlur, shadowColor: z.shadowColor, shadowOpacity: z.shadowOpacity, data: btoa(b64) };
    }),
    audioCensors: st.fxr.filter((r) => r.audioCensor && !r.bypassed && r.at < total).map((r) => ({
      start: r.at, end: Math.min(total, r.at + r.dur), ...r.audioCensor,
    })),
    fxRegions: st.fxr.filter((r) => !r.audioCensor && !r.censor && !r.viz && !r.bypassed && r.at < total)
      .map((r) => stExportFxRegion(r, total, kfOut(r))),
    ...(st.cameraCuts?.length ? { cameraCuts: st.cameraCuts.filter((cut) => cut.t < total).map(({ t, mode }) => ({ t, mode })) } : {}),
    overlays: stVisibleOverlays().filter((o) => o.dur > 0 && o.at < total).map(stOverlayWithPresets).map((o) => ({ id: o.id, src: o.src, ...(o.webcamOf && o.kind === "video" ? { webcam: true } : {}), image: o.kind === "image", at: o.at, from: o.from || 0, dur: Math.min(o.dur, total - o.at), duration: o.dur,
      x: o.x, y: o.y, w: o.w, opacity: o.opacity, radius: o.radius, borderW: o.borderW, border: o.border, volume: o.vol, mute: o.mute, fadeIn: o.fadeIn, fadeOut: o.fadeOut, layer: o.layer, ...kfOut(o),
      ...Object.fromEntries(ST_OVERLAY_PARAMETERS.map((key) => [key, o[key] ?? ST_OVFX0[key]])) })),
    width: w, height: hgt, fill: stFillFor(p), aspect: p.canvas || st.canvas, ...(stFillFor(p) === "camtop" ? { camBand: st.camBand ?? 0.32 } : {}),
    ...(subtitles !== "burn" ? { subtitleSrt: stFormatSrt(st.subs, range, total) } : {}),
    titles: [...(subtitles === "srt" ? [] : stSubsToTitles(total)), ...st.titles.filter((t) => t.text.trim() && t.at < total).sort((a, b) => a.at - b.at).map((t) => ({ text: t.text, start: t.at, end: Math.min(total, t.at + t.dur), pos: t.pos, size: t.size, color: t.color, style: t.style,
      font: t.font, bold: t.bold, x: t.x, y: t.y, outline: t.outline, outlineW: t.outlineW, boxColor: t.boxColor, boxAlpha: t.boxAlpha, animIn: t.animIn, animOut: t.animOut, ...kfOut(t) }))],
    audio: st.music.filter((m) => m.at < total).map((m) => ({ src: m.src, track: m.track || "music", at: m.at, from: m.from, dur: Math.min(m.dur, total - m.at), volume: m.vol, fadeIn: m.fadeIn, fadeOut: m.fadeOut })),
    inputs: stInputsVisible(), exact: true, ...inputsPlacement(st.inputsPos), render: get("export.render") || "auto",
    maxFps: fps || 0, targetMB: p.targetMB || 0, bitrateKbps: p.targetMB ? 0 : p.kbps || st.custom.mbps * 1000,
  };
}
// The queue keeps running after the export dialog closes.
const stQueue = [];
let stQueueRunning = false;
function stQueueAdd(fileName, presetKey, range = null, subtitles = "burn") {
  const p = ST_PRESETS[presetKey];
  const duck = stMicDuckCurve();
  if (duck?.pending) return toast("Mic analysis is still running. Try again when it finishes.");
  if (duck?.failed) return toast("Mic analysis failed. Reopen Studio to retry, or turn off ducking to export.");
  const spec = structuredClone(stBuildSpec(fileName, presetKey, range, subtitles));
  const name = spec.out.split("\\").pop();
  if (stQueue.some((j) => j.spec.out.toLowerCase() === spec.out.toLowerCase() && j.status !== "done")) return toast(name + " is already in the queue");
  stQueue.push({ id: uid(), name, label: p.label + (range ? ` · ${fmtT(range.start)} → ${fmtT(range.end)}` : "") + (spec.fill === "split" ? " · full + zoom" : spec.fill === "blur" && p.canvas !== st.canvas ? " · blurred" : ""), spec, status: "waiting", progress: 0 });
  stDrawQueue();
  return true;
}
async function stExportCommand(cmd) {
  return JSON.parse(await invoke("studio_export", { cmd }));
}
function stCancelExport(job) {
  if (job.status !== "running" || job.cancelRequest) return;
  job.cancelRequest = job.startRequest.then(async (started) => {
    if (!started.ok || job.status !== "running") return;
    const reply = await stExportCommand("export_cancel");
    if (!reply.ok) throw new Error(reply.error || "Studio could not cancel the export");
  }).catch((error) => toast(String(error)));
  stDrawQueue();
}
async function stQueueRun() {
  if (stQueueRunning) return;
  stQueueRunning = true;
  let finished = 0, last;
  try {
    for (const j of stQueue) {
      if (j.status !== "waiting") continue;
      j.status = "running";
      j.startRequest = stExportCommand("export\t" + JSON.stringify(j.spec))
        .catch((error) => ({ ok: false, error: String(error) }));
      stDrawQueue();
      const started = await j.startRequest;
      if (!started?.ok) {
        j.status = "failed";
        j.error = started?.error || "Studio could not start the export";
      }
      const t0 = Date.now();
      while (j.status === "running") {
        await waitMs(500);
        let status;
        try {
          status = await stExportCommand("export_status");
          if (typeof status?.running !== "boolean") throw new Error("Invalid export status response");
        } catch (error) {
          j.status = "failed";
          j.error = String(error);
          break;
        }
        j.progress = clamp(Number(status.progress) || 0, 0, 1);
        j.eta = j.progress > 0.03 ? ((Date.now() - t0) / j.progress) * (1 - j.progress) / 1000 : 0;
        if (status.running) { stDrawQueue(); continue; }
        if (status.error) { j.status = status.error === "cancelled" ? "cancelled" : "failed"; j.error = status.error; }
        else if (status.out) {
          j.status = "done"; j.out = status.out; j.renderer = status.renderer; j.stats = status.stats;
          j.subtitleOut = status.subtitleOut; j.subtitleError = status.subtitleError;
          if (j.subtitleError) toast("Video exported. Couldn't save its SRT: " + j.subtitleError, 6000);
          finished++; last = j;
        }
        else { j.status = "failed"; j.error = "Studio ended the export without returning an output file."; }
        break;
      }
      // A late cancel must finish before the worker can be replaced by another job.
      await j.cancelRequest;
      delete j.cancelRequest;
      delete j.startRequest;
      stDrawQueue();
    }
  } finally {
    stQueueRunning = false;
    stDrawQueue();
  }
  if (finished) {
    exportDoneToast(last.out, (finished > 1 ? `${finished} videos exported` : "Export done") + (last.renderer ? ` · ${last.renderer.split(" · ")[0]}` : ""), last.stats);
  }
}
function stDrawQueue() {
  const box = $("#stQueue");
  if (!box) return;
  box.innerHTML = "";
  if (!stQueue.length) { box.append(h("p", { class: "muted small" }, "Queue several versions (say YouTube + Shorts + TikTok) and export them in one go.")); return; }
  for (const j of stQueue) {
    const pct = Math.round(j.progress * 100);
    box.append(h("div", { class: "st-qrow " + j.status },
      h("div", { class: "st-qname" }, h("b", {}, j.name), h("small", {}, j.label)),
      j.status === "running" ? h("div", { class: "st-qprog" }, h("div", { class: "ed-progress" }, h("div", { style: `width:${pct}%` })), h("small", {}, `${pct}%${j.eta ? " · " + fmtTime(j.eta) + " left" : ""}`)) :
        h("small", { class: "st-qstat" }, j.status === "done" ? "✓ Done" + (j.stats?.fps ? " · " + exportSpeed(j.stats) : "") + (j.renderer ? " · " + j.renderer.split(" (")[0] : "") + (j.subtitleOut ? " · SRT saved" : j.subtitleError ? " · SRT failed" : "") : j.status === "failed" ? "✕ " + (j.error || "failed") : j.status === "cancelled" ? "Cancelled" : "Waiting"),
      j.status === "done" ? h("button", { class: "btn ghost small", onclick: () => invoke("show_in_folder", { path: j.out }) }, "Show") :
      j.status === "running" ? h("button", { class: "btn ghost small", disabled: !!j.cancelRequest, onclick: () => stCancelExport(j) }, j.cancelRequest ? "Cancelling…" : "Cancel") :
      j.status === "failed" ? h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", disabled: stQueueRunning, onclick: () => {
          j.status = "waiting"; j.progress = 0; j.eta = 0; j.error = ""; stQueueRun();
        } }, "Retry"),
        h("button", { class: "x", title: "Remove", disabled: stQueueRunning, onclick: () => { stQueue.splice(stQueue.indexOf(j), 1); stDrawQueue(); } }, "✕")) :
      h("button", { class: "x", title: "Remove", disabled: stQueueRunning, onclick: () => { stQueue.splice(stQueue.indexOf(j), 1); stDrawQueue(); } }, "✕")));
  }
  const waiting = stQueue.filter((j) => j.status === "waiting").length;
  box.append(h("div", { class: "st-row end" },
    h("button", { class: "btn ghost small", onclick: () => { for (let i = stQueue.length - 1; i >= 0; i--) if (stQueue[i].status !== "running" && stQueue[i].status !== "waiting") stQueue.splice(i, 1); stDrawQueue(); } }, "Clear finished"),
    h("button", { class: "btn small", disabled: !waiting || stQueueRunning, onclick: stQueueRun }, stQueueRunning ? "Exporting…" : `▶ Export queue (${waiting})`)));
}
function stExportDialog(rangeOnly = false) {
  stStop();
  if (!st.clips.length) return toast("Add at least one clip first");
  const body = h("div", { class: "st-exp" });
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg) dlg.remove(); } },
    h("div", { class: "st-modal wide" }, h("div", { class: "st-row" }, h("h2", {}, "Export video"), h("span", { class: "spacer" }), h("button", { class: "x", onclick: () => dlg.remove() }, "✕")), body,
      h("h4", {}, "Render queue"), h("div", { id: "stQueue", class: "st-queue" })));
  const selectedRange = stSelectedRange();
  let useRange = rangeOnly === true && !!selectedRange;
  let subtitles = "burn";
  let nameIn;
  const draw = () => {
    body.innerHTML = "";
    const p = ST_PRESETS[st.preset] || ST_PRESETS.yt1080;
    const groups = {};
    for (const [k, v] of Object.entries(ST_PRESETS)) (groups[v.group] ??= []).push([k, v]);
    for (const [g, items] of Object.entries(groups))
      body.append(h("h4", {}, g), h("div", { class: "st-presets" }, items.map(([k, v]) => h("button", { class: "st-preset" + (st.preset === k ? " on" : ""), onclick: () => { st.preset = k; stChanged(); draw(); } },
        h("b", {}, v.label), h("small", {}, v.canvas || "any shape")))));
    const [w, hgt] = stDims(p);
    const fps = p.fps ?? st.custom.fps;
    const range = useRange ? selectedRange : null;
    const total = range ? range.end - range.start : stTotal();
    const hasSubs = st.subs.some((cue) => cue.at < (range?.end ?? total) && cue.at + cue.dur > (range?.start ?? 0) && stCueText(cue));
    const captionMode = () => hasSubs ? subtitles : "burn";
    if (selectedRange) body.append(h("label", { class: "ed-check" },
      h("input", { type: "checkbox", checked: useRange, onchange: (e) => { useRange = e.target.checked; draw(); } }),
      h("span", {}, `Export selected range (${fmtT(selectedRange.start)} → ${fmtT(selectedRange.end)})`)));
    body.append(h("p", { class: "muted small" }, p.note));
    if (st.preset === "custom")
      body.append(h("div", { class: "st-row" },
        h("select", { onchange: (e) => { st.custom.short = Number(e.target.value); draw(); } }, [[720, "720p"], [1080, "1080p"], [1440, "1440p"], [2160, "4K"]].map(([v, l]) => h("option", { value: v, selected: st.custom.short === v }, l))),
        h("select", { onchange: (e) => { st.custom.fps = Number(e.target.value); draw(); } }, [[30, "Up to 30 fps"], [60, "Up to 60 fps"], [0, "Same as first clip"]].map(([v, l]) => h("option", { value: v, selected: st.custom.fps === v }, l))),
        h("input", { type: "number", min: 2, max: 150, value: st.custom.mbps, style: "width:80px", onchange: (e) => { st.custom.mbps = clamp(Number(e.target.value) || 16, 2, 150); draw(); } }), h("span", { class: "muted small" }, "Mbps")));
    // smart vertical: a 9:16 version of a 16:9 project
    if (p.canvas === "9:16" && st.canvas !== "9:16") {
      stUi.vLayout ??= "crop";
      body.append(h("h4", {}, "Vertical version"), h("div", { class: "st-vlayouts" }, ST_VLAYOUTS.map(([k, l, d]) =>
        h("button", { class: "st-vl" + (stUi.vLayout === k ? " on" : ""), onclick: () => { stUi.vLayout = k; draw(); } },
          h("i", { class: "st-vlpic " + k }, h("span", {}), h("span", {})), h("b", {}, l), h("small", {}, d)))));
    } else if (p.canvas && p.canvas !== st.canvas) body.append(h("p", { class: "muted small" }, `Your project is ${st.canvas}; this ${p.canvas} version gets a blurred background.`));
    body.append(h("div", { class: "st-kv" },
      h("span", {}, "Size"), h("b", {}, `${w}×${hgt}`), h("span", {}, "Frame rate"), h("b", {}, fps ? `Up to ${fps} fps` : "Same as first clip"),
      h("span", {}, "Length"), h("b", {}, fmtT(total)),
      h("span", {}, p.targetMB ? "File size" : "Bitrate"), h("b", {}, p.targetMB ? `under ${Math.ceil(p.targetMB)} MB` : `${((p.kbps || st.custom.mbps * 1000) / 1000).toFixed(0)} Mbps · about ${Math.round((p.kbps || st.custom.mbps * 1000) * total / 8000)} MB`)));
    if (p.max && total > p.max) body.append(h("p", { class: "warnline" }, `⚠ ${p.label} allows up to ${fmtTime(p.max)}; this video is ${fmtTime(total)}. Trim it down or it may be rejected.`));
    const suffix = { shorts: "_shorts", tiktok: "_tiktok", reels: "_reels", x: "_x", discord10: "_discord", discord50: "_discord", yt1440: "_1440p", yt4k: "_4k" }[st.preset] || "";
    nameIn = h("input", { type: "text", value: st.name + (range ? "_range" : "") + suffix, style: "flex:1" });
    body.append(h("div", { class: "st-row" }, h("span", { class: "muted small" }, "File name"), nameIn, h("span", { class: "muted small" }, ".mp4")),
      stInputsCheck("Show my inputs (keys + mouse)"),
      hasSubs ? h("label", { class: "st-row" }, "Subtitles",
        h("select", { "aria-label": "Subtitle export", onchange: (e) => { subtitles = e.target.value; } },
          ...[["burn", "Burn into video"], ["srt", "Save as .srt"], ["both", "Both"]].map(([v, label]) =>
            h("option", { value: v, selected: v === subtitles }, label)))) : null,
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Draw effects with"),
        h("div", { class: "seg" }, [["auto", "Auto"], ["gpu", "GPU"], ["cpu", "CPU"]].map(([v, l]) => h("button", { class: (get("export.render") || "auto") === v ? "on" : "",
          title: v === "auto" ? "Graphics card, falls back to the CPU if needed" : v === "gpu" ? "Graphics card: fastest for heavy effects" : "All CPU cores",
          onclick: (e) => { set("export.render", v); changed("export.render"); e.target.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.target)); } }, l)))),
      h("div", { class: "st-row end" },
        h("button", { class: "btn ghost", onclick: () => {
          stUi.vLayout ??= "crop";
          for (const k of ["yt1080", "shorts", "tiktok"]) stQueueAdd(st.name + (range ? "_range" : "") + ({ yt1080: "", shorts: "_shorts", tiktok: "_tiktok" }[k]), k, range, captionMode());
        } }, "+ Queue YouTube, Shorts & TikTok"),
        h("button", { class: "btn ghost", onclick: () => stQueueAdd(nameIn.value, st.preset, range, captionMode()) }, "+ Add to queue"),
        h("button", { class: "btn", onclick: async () => {
          const spec = stBuildSpec(nameIn.value, st.preset, range);
          if (clips.some((c) => c.path.toLowerCase() === spec.out.toLowerCase()) && !(await askConfirm(`${spec.out.split("\\").pop()} already exists. Replace it?`))) return;
          if (stQueueAdd(nameIn.value, st.preset, range, captionMode()) === true) stQueueRun();
        } }, "Export now")));
  };
  draw();
  document.body.append(dlg);
  stDrawQueue();
}

// ---------------- speed ramps ----------------
const RAMP_W = 256, RAMP_H = 120, RAMP_MIN = Math.log2(0.1), RAMP_MAX = Math.log2(4);
const rampY = (v) => RAMP_H - 8 - (Math.log2(v) - RAMP_MIN) / (RAMP_MAX - RAMP_MIN) * (RAMP_H - 16);
const rampV = (y) => Math.round(clamp(2 ** (RAMP_MIN + (RAMP_H - 8 - y) / (RAMP_H - 16) * (RAMP_MAX - RAMP_MIN)), 0.1, 4) * 100) / 100;
function stRampPreset(c, kind) {
  const L = stTimes(), i = st.clips.indexOf(c), lt = stUi.t - L.start[i];
  const len = c.out - c.in;
  const at = lt > 0 && lt < L.dur[i] ? cMap(c).src(lt) : c.in + len / 2;
  const k = (x, v) => [clamp(Math.round(x * 1000) / 1000, c.in, c.out), v];
  if (kind === "fast") c.ramp = [k(c.in + len * 0.2, 1), k(c.in + len * 0.3, 3), k(c.in + len * 0.7, 3), k(c.in + len * 0.8, 1)];
  else c.ramp = [k(at - 0.35, 1), k(at - 0.05, 0.3), k(at + 0.9, 0.3), k(at + 1.25, 1)];
  // drop duplicates created by clamping at the clip edges
  c.ramp = c.ramp.filter((p, j, a) => j === 0 || p[0] > a[j - 1][0] + 0.01);
}
function stRampEditor(c) {
  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "st-ramp");
  svg.setAttribute("viewBox", `0 0 ${RAMP_W} ${RAMP_H}`);
  const X = (sv) => ((sv - c.in) / Math.max(0.01, c.out - c.in)) * RAMP_W;
  const S = (x) => c.in + (x / RAMP_W) * (c.out - c.in);
  const draw = () => {
    const keys = c.ramp.slice().sort((a, b) => a[0] - b[0]);
    let html = "";
    for (const [v, l] of [[4, "4×"], [2, "2×"], [1, "1×"], [0.5, "½×"], [0.25, "¼×"], [0.1, "0.1×"]])
      html += `<line x1="0" x2="${RAMP_W}" y1="${rampY(v)}" y2="${rampY(v)}" class="${v === 1 ? "one" : "grid"}"/><text x="3" y="${rampY(v) - 2}">${l}</text>`;
    const pts = [[0, rampY(keys[0][1])], ...keys.map(([sv, v]) => [X(sv), rampY(v)]), [RAMP_W, rampY(keys.at(-1)[1])]];
    html += `<polyline points="${pts.map((p) => p.join(",")).join(" ")}" class="curve"/>`;
    html += `<line id="stRampHead" x1="-10" x2="-10" y1="0" y2="${RAMP_H}" class="head"/>`;
    keys.forEach(([sv, v], j) => (html += `<circle cx="${X(sv)}" cy="${rampY(v)}" r="5" data-k="${c.ramp.indexOf(keys[j])}"/>`));
    svg.innerHTML = html;
    stDrawRampHead();
  };
  const toLocal = (e) => { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left) * RAMP_W / r.width, (e.clientY - r.top) * RAMP_H / r.height]; };
  svg.addEventListener("pointerdown", (e) => {
    const k = e.target.dataset?.k;
    if (k === undefined) return;
    e.preventDefault();
    stPush();
    const key = c.ramp[Number(k)];
    const mv = (ev) => {
      const [x, y] = toLocal(ev);
      const others = c.ramp.filter((p) => p !== key).map((p) => p[0]);
      const lo = Math.max(c.in, ...others.filter((o) => o < key[0])) + 0.02, hi = Math.min(c.out, ...others.filter((o) => o > key[0])) - 0.02;
      key[0] = Math.round(clamp(S(x), lo, hi) * 1000) / 1000;
      key[1] = rampV(y);
      draw();
      stDrawTimeline();
      stPlace(stUi.t);
    };
    window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
    window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
  });
  svg.addEventListener("dblclick", (e) => {
    stPush();
    const k = e.target.dataset?.k;
    if (k !== undefined) { if (c.ramp.length > 1) c.ramp.splice(Number(k), 1); }
    else { const [x, y] = toLocal(e); c.ramp.push([Math.round(S(x) * 1000) / 1000, rampV(y)]); c.ramp.sort((a, b) => a[0] - b[0]); }
    stChanged(true);
  });
  draw();
  const m = cMap(c);
  return h("div", { class: "st-rampbox" }, svg, h("div", { class: "muted small" }, `Plays for ${fmtT(m.dur)} (${fmtT(c.out - c.in)} of footage)`));
}
function stDrawRampHead() {
  const line = $("#stRampHead"), it = stSelItem();
  if (!line || stUi.sel?.kind !== "clip" || !it) return;
  const L = stTimes(), i = st.clips.indexOf(it), lt = stUi.t - L.start[i];
  const x = lt >= 0 && lt <= L.dur[i] ? ((cMap(it).src(lt) - it.in) / Math.max(0.01, it.out - it.in)) * RAMP_W : -10;
  line.setAttribute("x1", x);
  line.setAttribute("x2", x);
}

// Opt-in monitoring uses the Studio session only. Ordinary playback retains
// the existing HTML media path until the user asks to monitor the mix.
function stPreviewAudioFallback(media, path) {
  media.addEventListener("error", () => {
    if (!media.crossOrigin) return;
    media.removeAttribute("crossorigin");
    media.src = convertFileSrc(path);
    if (!stSession?.audioMonitor?.warned) {
      if (stSession?.audioMonitor) stSession.audioMonitor.warned = true;
      toast("Some preview audio could not be routed. Export still includes it.");
    }
  }, { once: true, signal: stSession?.controller.signal });
}
async function stStartAudioMonitor() {
  const session = stSession;
  if (!session || session.audioMonitor || !st.clips.length) return;
  try {
    const context = new AudioContext();
    const monitor = session.audioMonitor = { context, routes: new Map(), node: null };
    await Promise.all([context.resume(), context.audioWorklet.addModule("studio-audio-worklet.js")]);
    if (stSession !== session) return;
    const node = monitor.node = new AudioWorkletNode(context, "studio-audio-monitor",
      { numberOfInputs: 4, outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
    node.connect(context.destination);
    node.port.onmessage = (event) => { if (stSession === session && stUi.playing) stPaintAudioMeters(event.data); };
    stSetPreviewLimiter();
    // Reload audio and overlay media with CORS enabled before routing it.
    stReleaseMicPreview(session);
    for (const el of stUi.audio.values()) stReleaseMedia(el);
    stUi.audio.clear();
    for (const el of stUi.ovEls.values()) { stReleaseMedia(el.querySelector("video")); el.remove(); }
    stUi.ovEls.clear();
    if (!stUi.playing) await context.suspend();
    if (stSession !== session) return;
    stPlace(stUi.t);
    stRenderInspector();
  } catch {
    if (stSession !== session) return;
    session.audioMonitor?.context.close().catch(() => {});
    session.audioMonitor = null;
    toast("Audio monitoring is unavailable in this preview. Export settings are still available.");
  }
}
function stSetPreviewLimiter() {
  const monitor = stSession?.audioMonitor;
  if (!monitor?.node) return;
  const enabled = st.masterLimiter && !monitor.bypass;
  monitor.node.parameters.get("ceiling").value = enabled ? 10 ** ((st.limiterDb ?? -1) / 20) : 0;
  monitor.node.parameters.get("master").value = stMasterGain();
}
function stPreviewVolume(media, volume, bus) {
  const monitor = stSession?.audioMonitor;
  let route = monitor?.routes.get(media);
  if (!route && monitor?.node && media.crossOrigin && media.readyState >= 2) {
    try {
      const gain = monitor.context.createGain();
      const source = monitor.context.createMediaElementSource(media);
      source.connect(gain);
      route = { source, gain, bus: -1 };
      monitor.routes.set(media, route);
    } catch {}
  }
  if (!route) { media.volume = clamp(volume * stMasterGain(), 0, 1); return; }
  if (route.bus !== bus) {
    route.gain.disconnect();
    route.gain.connect(monitor.node, 0, bus);
    route.bus = bus;
  }
  media.volume = 1;
  route.gain.gain.value = media.muted ? 0 : Math.max(0, volume);
}
const ST_METER_LABELS = ["Game", "Music", "SFX", "Mic", "Before limiter", "Output"];
function stPaintAudioMeters(peaks) {
  for (let i = 0; i < ST_METER_LABELS.length; i++) {
    const el = $("#stMeter" + i);
    if (!el) continue;
    const peak = peaks[i];
    const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    el.firstChild.value = clamp(db + 60, 0, 60);
    el.classList.toggle("over", peak >= 1);
    el.lastChild.textContent = Number.isFinite(db) ? db.toFixed(1) + " dBFS" : "−∞";
  }
}

// ---------------- mixer ----------------
const ST_MICCLEAN = [[0, "Off"], [0.35, "Light"], [0.6, "Normal"], [1, "Strong"]];
function stMixerPanel() {
  const row = (key, label, note) => {
    const b = st.mix[key];
    const out = h("span", { class: "val" }, b.vol + "%");
    return h("div", { class: "st-mixrow" },
      h("span", { title: note }, label),
      h("input", { type: "range", min: 0, max: 200, step: 5, value: b.vol, onpointerdown: stPush,
        oninput: (e) => { b.vol = Number(e.target.value); out.textContent = b.vol + "%"; stUi.revision++; if (key === "mic" && st.duck) stDrawTimeline(); stPlace(stUi.t); stScheduleSave(); } }), out,
      h("button", { class: "st-ms" + (b.mute ? " m" : ""), title: "Mute", onclick: () => { stPush(); b.mute = !b.mute; stChanged(true); } }, "M"),
      h("button", { class: "st-ms" + (b.solo ? " s" : ""), title: "Solo", onclick: () => { stPush(); b.solo = !b.solo; stChanged(true); } }, "S"));
  };
  const monitor = stSession?.audioMonitor;
  return panel("Mixer",
    stSlider("Master volume", 0, 200, 1, () => st.masterVolume ?? 100, (value) => {
      st.masterVolume = value;
      stSetPreviewLimiter();
    }, (value) => value + "%"),
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: !!st.masterLimiter, onchange: (e) => {
      stPush(); st.masterLimiter = e.target.checked; stSetPreviewLimiter(); stChanged(true);
    } }), h("span", {}, "Master limiter")),
    st.masterLimiter ? stSlider("Ceiling", -12, -0.1, 0.1, () => st.limiterDb ?? -1, (v) => {
      st.limiterDb = v; stSetPreviewLimiter();
    }, (v) => v.toFixed(1) + " dB") : null,
    monitor?.node ? h("div", { class: "st-audio-meters" },
      ...ST_METER_LABELS.map((label, i) => h("label", { class: "st-audio-meter" }, label,
        h("span", { id: "stMeter" + i }, h("meter", { min: 0, max: 60, value: 0, "aria-label": label + " level" }), h("output", {}, "−∞")))),
      st.masterLimiter ? h("button", { class: "btn ghost small", "aria-pressed": String(!!monitor.bypass), onclick: (e) => {
        monitor.bypass = !monitor.bypass;
        e.currentTarget.setAttribute("aria-pressed", String(monitor.bypass));
        e.currentTarget.textContent = monitor.bypass ? "Hear with limiter" : "Hear without limiter";
        stSetPreviewLimiter();
      } }, monitor.bypass ? "Hear with limiter" : "Hear without limiter") : null)
      : h("button", { class: "btn ghost small", disabled: !!monitor || !st.clips.length, onclick: stStartAudioMonitor }, "Monitor preview audio"),
    row("game", "Game", "A1: game sound of your clips (plus picture-in-picture sound)"),
    row("mic", "Mic", "A2: your voice, when it was recorded as its own track"),
    h("div", { class: "st-micclean" },
      h("span", { class: "muted small" }, "🎙 Mic noise removal"),
      stSegBtns(ST_MICCLEAN, ST_MICCLEAN.reduce((b, [v]) => (Math.abs(v - (st.micClean || 0)) < Math.abs(b - (st.micClean || 0)) ? v : b), 0), (v) => (st.micClean = v)),
      h("small", { class: "muted" }, st.micClean
        ? "Removes fan, PC hum, buzz and hiss, and quiets keyboard and mouse clicks between words. Heard in the export."
        : "Off. Turn it on if your mic picks up fans, hum, hiss or your keyboard.")),
    row("music", "Music", "A3"),
    row("sfx", "SFX", "A4: sound effects"),
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.duck, onchange: (e) => { stPush(); st.duck = e.target.checked; stChanged(true); } }),
      h("span", {}, st.duck && st.duckSource === "mix" ? "Duck under game & voice" : "Duck under mic",
        h("small", {}, "Mic mode uses the separate A2 track. Dips appear on A3 Music."))),
    st.duck ? stSlider("Amount", 0, 100, 1, () => 100 - st.duckLevel, (v) => (st.duckLevel = 100 - v), (v) => v + "%") : null,
    st.duck ? h("details", { class: "st-micclean", open: !!stUi.duckAdvanced, ontoggle: (e) => { stUi.duckAdvanced = e.currentTarget.open; } },
      h("summary", {}, "Advanced ducking"),
      h("label", { class: "st-row" }, "Trigger",
        h("select", { onchange: (e) => { stPush(); st.duckSource = e.target.value; stChanged(true); } },
          h("option", { value: "mic", selected: st.duckSource === "mic" }, "Separate mic"),
          h("option", { value: "mix", selected: st.duckSource === "mix" }, "Game & voice"))),
      ...(st.duckSource === "mic" ? [
        stSlider("Threshold", -60, -10, 1, () => st.duckThreshold, (v) => (st.duckThreshold = v), (v) => v + " dBFS"),
        stSlider("Fade down", 20, 500, 10, () => st.duckAttack, (v) => (st.duckAttack = v), (v) => v + " ms"),
        stSlider("Fade up", 80, 2000, 10, () => st.duckRelease, (v) => (st.duckRelease = v), (v) => v + " ms"),
      ] : [])) : null,
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.cutFade > 0, onchange: (e) => { stPush(); st.cutFade = e.target.checked ? 0.04 : 0; stChanged(true); } }),
      h("span", {}, "Soften audio at cuts", h("small", {}, "A tiny fade at every hard cut so the sound doesn't click or pop."))),
    h("label", { class: "ed-check" },
      h("input", { type: "checkbox", checked: !!stUi.scrubAudioEnabled, onchange: (e) => {
        stUi.scrubAudioEnabled = e.target.checked;
        if (!stUi.scrubAudioEnabled && stUi.audioScrub) stStop();
      } }), h("span", {}, "Audio scrubbing", h("small", {}, "Hear short previews as you move the playhead on the timeline."))));
}


// ---------------- keyframes ----------------
// it.kf = { prop: [[t, v], ...] } sorted by t. t = seconds from the item's start on the timeline
// (clips: seconds of the clip's own footage, so trimming doesn't move them). Smooth ease between keys.
const KF_BOX = new Set(["x", "y", "w", "h"]);  // blur / visualizer boxes keep these in it.box
function kfStatic(it, prop) { return it.box && KF_BOX.has(prop) ? it.box[prop] : it[prop]; }
function kfSetStatic(it, prop, v) { if (it.box && KF_BOX.has(prop)) it.box[prop] = v; else it[prop] = v; }
const ST_KF_CURVES = [
  ["Linear", "linear"], ["Ease in", [0.42, 0, 1, 1]],
  ["Ease out", [0, 0, 0.58, 1]], ["Ease in/out", [0.42, 0, 0.58, 1]],
  ["Classic smooth", "smooth"],
];
function kfBezier(ease) {
  return Array.isArray(ease) && ease.length === 4 && ease.every((v) => Number.isFinite(v) && v >= 0 && v <= 1);
}
function kfBezierCoord(t, a, b) {
  return ((1 - t) * (3 * ((1 - t) * a + t * b)) + t * t) * t;
}
function kfProgress(p, ease) {
  if (ease === "linear" || p <= 0 || p >= 1) return p;
  if (!kfBezier(ease)) return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
  let lo = 0, hi = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (kfBezierCoord(mid, ease[0], ease[2]) < p) lo = mid;
    else hi = mid;
  }
  return kfBezierCoord((lo + hi) / 2, ease[1], ease[3]);
}
function kfAt(it, prop, t, def = kfStatic(it, prop)) {
  const k = it?.kf?.[prop];
  if (!k?.length) return def;
  if (t <= k[0][0]) return k[0][1];
  const n = k.length;
  if (t >= k[n - 1][0]) return k[n - 1][1];
  let i = 1;
  while (k[i][0] < t) i++;
  const [t0, v0] = k[i - 1], [t1, v1] = k[i];
  const p = kfProgress((t - t0) / Math.max(1e-6, t1 - t0), it.kfEase);
  return v0 + (v1 - v0) * p;
}
const kfHas = (it, prop) => !!it?.kf?.[prop]?.length;
const kfAny = (it) => !!it?.kf && Object.values(it.kf).some((k) => k.length);
const kfIdx = (it, prop, t) => it?.kf?.[prop]?.findIndex(([x]) => Math.abs(x - t) < 0.035) ?? -1;
// with keyframes: change (or add) the key at t. Without: change the plain value.
function kfPut(it, prop, t, v) {
  if (!kfHas(it, prop)) return kfSetStatic(it, prop, v);
  const k = it.kf[prop], i = kfIdx(it, prop, t);
  if (i >= 0) k[i][1] = v;
  else { k.push([t, v]); k.sort((a, b) => a[0] - b[0]); }
}
function kfToggle(it, prop, t) {
  it.kf ??= {};
  const i = kfIdx(it, prop, t);
  if (i >= 0) { it.kf[prop].splice(i, 1); if (!it.kf[prop].length) { kfSetStatic(it, prop, kfAt(it, prop, t)); delete it.kf[prop]; } }
  else { const v = kfAt(it, prop, t); (it.kf[prop] ??= []).push([t, v]); it.kf[prop].sort((a, b) => a[0] - b[0]); }
}
// the item's own time at the playhead
function stItemLt(kind, it) {
  if (kind === "clip") {
    const L = stTimes(), i = st.clips.indexOf(it), lt = stUi.t - (L.start[i] ?? 0);
    return stClipFrameTime(it, lt >= 0 && lt < (L.dur[i] ?? 0) ? cMap(it).src(lt) : it.in);
  }
  return stUi.t - it.at;
}
// timeline seconds (from the block's left edge) of every key, for the diamonds
function kfTimes(kind, it) {
  if (!kfAny(it)) return [];
  const ts = [...new Set(Object.values(it.kf).flat().map(([t]) => +t.toFixed(3)))];
  return kind === "clip" ? ts.map((t) => cMap(it).out(stClipFrameTime(it, t))) : ts;
}
// a slider that can be keyframed: the ◆ adds / removes a key at the playhead
function stKfSlider(kind, it, prop, label, min, max, step, fmt) {
  const boundTime = kind === "fxr" || (kind === "ov" && Object.hasOwn(ST_OVERLAY_ANIMATED, prop));
  const lt = () => {
    const localTime = stItemLt(kind, it);
    return boundTime ? clamp(localTime, 0, it.dur) : localTime;
  };
  const row = stSlider(label, min, max, step, () => kfAt(it, prop, lt()), (v) => kfPut(it, prop, lt(), v), fmt);
  const here = kfIdx(it, prop, lt()) >= 0, has = kfHas(it, prop);
  row.append(h("button", { class: "st-kf" + (here ? " on" : has ? " has" : ""), title: here ? "Remove the keyframe here" : "Add a keyframe here (animate this)",
    "aria-label": (here ? "Remove " : "Add ") + label + " keyframe",
    onclick: () => { stPush(); kfToggle(it, prop, lt()); stChanged(true); } }, "◆"));
  return row;
}
function stKfCurveEditor(it) {
  const W = 264, H = 124, pad = 12;
  const px = (v) => pad + v * (W - pad * 2);
  const py = (v) => H - pad - v * (H - pad * 2);
  const canvas = h("canvas", { width: W, height: H, "aria-hidden": "true" });
  const graph = h("div", { class: "st-kfgraph" }, canvas);
  let controls = kfBezier(it.kfEase) ? [...it.kfEase]
    : it.kfEase === "linear" ? [0.33, 0.33, 0.67, 0.67] : [0.42, 0, 0.58, 1];
  let drag = null;
  const handles = [0, 2].map((index) => {
    const move = (x, y) => {
      const next = [...controls];
      next[index] = Math.round(clamp(x, 0, 1) * 1000) / 1000;
      next[index + 1] = Math.round(clamp(y, 0, 1) * 1000) / 1000;
      if (next[index] === controls[index] && next[index + 1] === controls[index + 1]) return;
      if (!drag?.changed) stPush();
      if (drag) drag.changed = true;
      controls = next;
      it.kfEase = controls;
      stUi.revision++;
      stScheduleSave();
      stRefreshFrame();
      draw();
    };
    const finish = (e) => {
      if (e.pointerId !== drag?.id) return;
      const changed = drag.changed;
      drag = null;
      if (changed) stUpdateHistoryButtons();
    };
    return h("button", { type: "button", class: "st-kfhandle", title: "Drag or use arrow keys",
      onpointerdown: (e) => {
        if (e.button !== 0 || drag) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, fromX: controls[index], fromY: controls[index + 1], changed: false };
      },
      onpointermove: (e) => {
        if (e.pointerId !== drag?.id) return;
        const rect = graph.getBoundingClientRect();
        move(drag.fromX + (e.clientX - drag.x) * W / rect.width / (W - pad * 2),
          drag.fromY - (e.clientY - drag.y) * H / rect.height / (H - pad * 2));
      },
      onpointerup: finish, onpointercancel: finish, onlostpointercapture: finish,
      onkeydown: (e) => {
        const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowDown: [0, -1], ArrowUp: [0, 1] }[e.key];
        if (!delta) return;
        e.preventDefault();
        e.stopPropagation();
        const step = e.shiftKey ? 0.05 : 0.01;
        move(controls[index] + delta[0] * step, controls[index + 1] + delta[1] * step);
        stUpdateHistoryButtons();
      },
    });
  });
  graph.append(...handles);
  const presets = ST_KF_CURVES.map(([name, value]) => h("button", { type: "button", class: "btn ghost small", onclick: () => {
    stPush();
    it.kfEase = Array.isArray(value) ? [...value] : value;
    stChanged(true);
  } }, name));
  function draw() {
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = "#555";
    ctx.strokeRect(px(0), py(1), px(1) - px(0), py(0) - py(1));
    ctx.beginPath();
    for (let i = 0; i < handles.length; i++) {
      const x = controls[i * 2], y = controls[i * 2 + 1];
      ctx.moveTo(px(i), py(i));
      ctx.lineTo(px(x), py(y));
      handles[i].style.left = px(x) / W * 100 + "%";
      handles[i].style.top = py(y) / H * 100 + "%";
      handles[i].setAttribute("aria-label", `Curve handle ${i + 1}, time ${Math.round(x * 100)}%, progress ${Math.round(y * 100)}%`);
    }
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(px(0), py(0));
    for (let i = 1; i <= 96; i++) ctx.lineTo(px(i / 96), py(kfProgress(i / 96, it.kfEase)));
    ctx.strokeStyle = "#fcc800";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.lineWidth = 1;
    for (let i = 0; i < presets.length; i++) {
      const active = String(ST_KF_CURVES[i][1]) === String(it.kfEase || "smooth");
      presets[i].classList.toggle("on", active);
      presets[i].setAttribute("aria-pressed", String(active));
    }
  }
  draw();
  return h("details", { class: "st-kfcurve", open: !!stUi.kfCurveOpen,
    ontoggle: (e) => { stUi.kfCurveOpen = e.currentTarget.open; } },
    h("summary", {}, "Easing curve"),
    h("p", { class: "muted small" }, "Applies between all keyframes on this item. Drag a handle to customize the curve."),
    h("div", { class: "st-kfpresets" }, ...presets), graph,
    h("div", { class: "st-kfaxes muted small" }, h("span", {}, "Progress ↑"), h("span", {}, "Time →")));
}
function stKfPanel(kind, it) {
  if (!kfAny(it)) return panel("Keyframes",
    h("p", { class: "muted small" }, "Animate it: move the playhead, press ◆ next to a setting, change the value, then move the playhead and change it again. It glides between them."));
  const L = stTimes(), base = kind === "clip" ? L.start[st.clips.indexOf(it)] : it.at;
  const times = kfTimes(kind, it).sort((a, b) => a - b).map((t) => base + t), now = stUi.t;
  const prev = [...times].reverse().find((t) => t < now - 0.02), next = times.find((t) => t > now + 0.02);
  return panel("Keyframes",
    h("div", { class: "st-kv" }, h("span", {}, "Keys"), h("b", {}, String(times.length))),
    h("div", { class: "st-row" },
      h("button", { class: "btn ghost small", disabled: prev === undefined, onclick: () => stSeek(prev + 0.001) }, "◀ Previous"),
      h("button", { class: "btn ghost small", disabled: next === undefined, onclick: () => stSeek(next + 0.001) }, "Next ▶")),
    Object.values(it.kf).some((keys) => keys.length >= 2) ? stKfCurveEditor(it)
      : h("p", { class: "muted small" }, "Add a second keyframe to a setting to edit its easing."),
    h("button", { class: "btn ghost small", onclick: () => { stPush(); for (const p of Object.keys(it.kf)) kfSetStatic(it, p, kfAt(it, p, stItemLt(kind, it))); delete it.kf; stChanged(true); } }, "Remove all keyframes"));
}

// ---------------- overlays in the preview ----------------
function stWebcamRegionFrame(el, video, overlay, t, width, height) {
  let slot = el.fxSlot;
  if (!slot) {
    const k = uid();
    const elements = {
      Fxc: h("canvas", { class: "st-fxc hidden" }), Pix: h("canvas", { class: "st-pix hidden" }),
      Grain: h("div", { class: "st-grain" }), Vig: h("div", { class: "st-vig" }),
      BarT: h("div", { class: "st-bar t" }), BarB: h("div", { class: "st-bar b" }),
    };
    const flash = h("div", { class: "st-fade" });
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.style.position = "absolute";
    const filter = document.createElementNS(svg.namespaceURI, "filter");
    filter.id = "stF" + k;
    filter.setAttribute("color-interpolation-filters", "sRGB");
    svg.append(filter);
    const box = h("div", { class: "st-clipbox" }, video, ...Object.values(elements), flash, svg);
    el.prepend(box);
    slot = el.fxSlot = { k, v: video, box, elements, flash, overlay: {} };
  }
  const base = stClipDefaults({ in: 0, zoom: 1, panX: 0.5, panY: 0.5, bright: 1, contrast: 1, sat: 1 });
  const effect = stEffClip(base, t, overlay.id);
  const motion = stMotion(effect.c, t, 0, true);
  motion.z *= effect.zoom;
  motion.px = effect.panX;
  motion.py = effect.panY;
  slot.overlay.width = width;
  slot.overlay.height = height;
  stFrame(slot, effect.c, 0, motion);
  slot.flash.style.cssText = `background:#fff;opacity:${motion.flash}`;
}

const ST_CAMERA_ANGLES = [[1, "Gameplay"], [2, "Facecam"], [3, "Gameplay + facecam"]];
function stCameraModeAt(t) {
  const cuts = st.cameraCuts || [];
  let lo = 0, hi = cuts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cuts[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return cuts[lo - 1]?.mode ?? 3;
}
function stCameraAt(overlays, t) {
  let camera = null;
  for (const o of overlays) {
    if (o.webcamOf && o.kind === "video" && t >= o.at && t < o.at + o.dur &&
        (!camera || (o.layer || 2) >= (camera.layer || 2))) camera = o;
  }
  return camera;
}
function stWriteCameraCut(t, mode, edited = null) {
  const cuts = st.cameraCuts ??= [];
  const time = Math.floor(clamp(t, 0, Math.max(0, stTotal() - 0.001)) * 1000 + 1e-8) / 1000;
  const exact = cuts.find((cut) => Math.abs(cut.t - time) < 0.001);
  if (!edited && (exact?.mode === mode || (!exact && stCameraModeAt(time) === mode))) return;
  if (!edited && !exact && cuts.length >= 10000) return toast("This project has reached the camera cut limit.");
  stPush();
  st.cameraCuts = cuts.filter((cut) => cut !== edited && cut !== exact);
  st.cameraCuts.push({ id: edited?.id || exact?.id || uid(), t: time, mode });
  st.cameraCuts.sort((a, b) => a.t - b.t);
  stUi.revision++;
  stScheduleSave();
  stDrawTimeline();
  stPlace(stUi.t);
}
function stSwitchCamera(mode) {
  if (!st.clips.length || stUi.tracking) return;
  if (mode === 2 && !stCameraAt(stVisibleOverlays(), stUi.t)) return toast("There’s no linked webcam at this point.");
  stWriteCameraCut(stUi.t, mode);
}
function stCameraCutDialog(cut) {
  stStop();
  const project = st;
  const dlg = h("dialog", { class: "st-modal st-camera-dialog", "aria-label": "Edit camera cut" });
  const time = h("input", { type: "number", min: 0, max: stTotal(), step: 0.001, value: cut.t, "aria-label": "Cut time in seconds" });
  const angle = h("select", { "aria-label": "Camera angle" }, ST_CAMERA_ANGLES.map(([mode, label]) =>
    h("option", { value: mode, selected: mode === cut.mode }, label)));
  dlg.append(h("h2", {}, "Edit camera cut"),
    h("label", { class: "st-row" }, "Time (seconds)", time),
    h("label", { class: "st-row" }, "Angle", angle),
    h("div", { class: "st-row end" },
      h("button", { class: "btn ghost small", onclick: () => dlg.close() }, "Cancel"),
      h("button", { class: "btn ghost small", onclick: () => {
        if (st === project) { stPush(); st.cameraCuts = st.cameraCuts.filter((item) => item !== cut); stChanged(); }
        dlg.close();
      } }, "Delete cut"),
      h("button", { class: "btn small", onclick: () => {
        if (!time.reportValidity() || time.value === "") return;
        if (st === project) stWriteCameraCut(Number(time.value), Number(angle.value), cut);
        dlg.close();
      } }, "Save")));
  dlg.addEventListener("close", () => dlg.remove(), { once: true });
  document.body.append(dlg);
  dlg.showModal();
}
function stCameraMonitors() {
  return h("div", { class: "st-camera-monitors hidden", id: "stCameraMonitors", role: "group", "aria-label": "Multicam angles" },
    ...ST_CAMERA_ANGLES.map(([mode, label]) =>
      h("button", { class: "st-camera-angle", "data-angle": mode, "aria-pressed": "false", onclick: () => stSwitchCamera(mode) },
        mode === 3 ? null : h("canvas", { width: 160, height: 90, "aria-hidden": "true" }),
        h("span", {}, `${mode} ${label}`))));
}
function stPaintCameraMonitors(game, camera, mode) {
  const host = $("#stCameraMonitors");
  if (!host || !stUi.multicam) return;
  const buttons = host.querySelectorAll("button");
  for (const b of buttons) b.setAttribute("aria-pressed", String(Number(b.dataset.angle) === mode));
  buttons[1].disabled = !camera;
  const now = performance.now();
  if (stUi.playing && now - (stUi.cameraPaint ?? 0) < 75) return;
  stUi.cameraPaint = now;
  [game, camera ? stUi.ovEls.get(camera.id)?.querySelector("video") : null].forEach((v, i) => {
    const canvas = buttons[i].firstChild, ctx = canvas.getContext("2d"), W = canvas.width, H = canvas.height;
    ctx.fillStyle = "#080808";
    ctx.fillRect(0, 0, W, H);
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
    const scale = Math.min(W / v.videoWidth, H / v.videoHeight), w = v.videoWidth * scale, h = v.videoHeight * scale;
    try { ctx.drawImage(v, (W - w) / 2, (H - h) / 2, w, h); } catch {}
  });
}

function stSyncOverlays(t, gf, mode, camera) {
  const host = $("#stOvs");
  if (!host) return;
  const SW = $("#stStage").clientWidth, SH = $("#stStage").clientHeight;
  const overlays = stVisibleOverlays(), ids = new Set(overlays.map((o) => o.id));
  for (const [id, el] of stUi.ovEls) if (!ids.has(id) || !host.contains(el)) { stReleaseMedia(el.querySelector("video")); el.remove(); stUi.ovEls.delete(id); }
  for (const o of overlays) {
    let el = stUi.ovEls.get(o.id);
    if (!el || el.dataset.src !== o.src) {
      stReleaseMedia(el?.querySelector("video"));
      el?.remove();
      const media = o.kind === "image" ? h("img", { src: convertFileSrc(o.src), draggable: false })
        : h("video", { preload: "auto", playsinline: true, crossorigin: stSession?.audioMonitor?.node ? "anonymous" : null });
      if (o.kind !== "image") {
        if (media.crossOrigin) stPreviewAudioFallback(media, o.src);
        if (o.webcamOf) for (const event of ["loadeddata", "seeked"])
          media.addEventListener(event, () => { if (!stUi.playing) stRefreshFrame(); }, { signal: stSession?.controller.signal });
        media.src = convertFileSrc(o.src);
      }
      el = h("div", { class: "st-ov", "data-id": o.id }, media, h("div", { class: "st-ovborder" }), h("div", { class: "st-ovhandle" }));
      el.dataset.src = o.src;
      el.addEventListener("pointerdown", (e) => { if (!el.classList.contains("st-camera-full")) stOvDrag(e, o.id); });
      host.append(el);
      stUi.ovEls.set(o.id, el);
    }
    const lt = t - o.at, on = lt >= 0 && lt < o.dur;
    const full = mode === 2 && o === camera;
    el.classList.toggle("hidden", !on);
    el.classList.toggle("st-camera-off", !!o.webcamOf && (mode === 1 || (mode === 2 && !full)));
    el.classList.toggle("st-camera-full", full);
    el.classList.toggle("sel", !full && stUi.sel?.kind === "ov" && stUi.sel.id === o.id);
    const v = el.querySelector("video");
    if (!on) { if (v && !v.paused) v.pause(); if (el.fxSlot) el.fxSlot.trail = null; continue; }
    let fade = 1;
    if (o.fadeIn > 0 && lt < o.fadeIn) fade = Math.min(fade, lt / o.fadeIn);
    if (o.fadeOut > 0 && o.dur - lt < o.fadeOut) fade = Math.min(fade, (o.dur - lt) / o.fadeOut);
    const aspect = full && v?.videoWidth ? v.videoHeight / v.videoWidth : o.aspect;
    const ox = full ? 0.5 : kfAt(o, "x", lt), oy = full ? 0.5 : kfAt(o, "y", lt);
    const w = full ? Math.max(SW, SH / aspect) : kfAt(o, "w", lt) * SW;
    const hh = w * aspect, short = Math.min(w, hh);
    const fx = stOvFxNow(o, lt, SH, w);
    Object.assign(el.style, { left: ox * SW - w / 2 + "px", top: oy * SH - hh / 2 + "px", width: w + "px", height: hh + "px", zIndex: o.layer,
      opacity: full ? 1 : clamp(kfAt(o, "opacity", lt) * fade * fx.op, 0, 1), borderRadius: (full ? 0 : o.radius * short) + "px", transform: full ? `scale(${o.flipH ? -1 : 1}, ${o.flipV ? -1 : 1})` : fx.transform, filter: fx.filter });
    Object.assign(el.querySelector(".st-ovborder").style, { borderRadius: o.radius * short + "px", border: !full && o.borderW > 0 ? `${o.borderW * short}px solid ${o.border}` : "none" });
    if (v) {
      if (st.fxr.some((r) => !r.censor && !r.bypassed && r.targetOverlay === o.id && t >= r.at && t < r.at + r.dur)) {
        stWebcamRegionFrame(el, v, o, t, w, hh);
      } else if (el.fxSlot) {
        const { box, elements } = el.fxSlot;
        el.prepend(v);
        v.removeAttribute("style");
        box.remove();
        for (const cv of [elements.Fxc, elements.Pix]) cv.width = cv.height = 0;
        el.fxSlot = null;
      }
      const want = o.from + lt, fwd = stUi.playing && stUi.rate > 0;
      // Keep picture-in-picture video aligned without repeatedly restarting an in-flight seek.
      if (v.readyState >= 1 && !v.seeking && Math.abs(v.currentTime - want) > (fwd ? 0.12 : 0.04)) v.currentTime = want;
      v.playbackRate = fwd ? clamp(stUi.rate, 0.0625, 16) : 1;
      v.muted = o.mute || stUi.rate !== 1;
      stPreviewVolume(v, (stUi.audioCensorMask & 1) ? 0 : (o.vol / 100) * fade * stBusAt("game", t) * (1 - gf) * stVoiceDuckGain(t), 0);
      if (fwd && v.paused) v.play().catch(() => {});
      if (!fwd && !v.paused) v.pause();
    }
  }
}
// ---- image / picture-in-picture effects ----
const ST_OVERLAY_PRESETS = {
  monochrome: ["Monochrome", { sat: 0, contrast: 1.2 }],
  softFocus: ["Soft focus", { blur: 5, bright: 1.08, contrast: 0.92 }],
  neonEdge: ["Neon edge", { glow: 38, glowColor: "#4cc3ff" }],
  cameraShake: ["Camera shake", { shake: 0.8 }],
  popIn: ["Pop in", { anim: "pop", animDur: 0.4 }],
};

function stActiveOverlayPresets(overlay) {
  if (Array.isArray(overlay.activePresets)) return overlay.activePresets;
  // Older builds wrote preset values directly. An exact static match can be
  // toggled off using defaults because the earlier values were never saved.
  return Object.entries(ST_OVERLAY_PRESETS)
    .filter(([, [, settings]]) => Object.entries(settings).every(([key, value]) => overlay[key] === value && !kfHas(overlay, key)))
    .map(([id]) => id);
}

function stToggleOverlayPreset(overlay, id) {
  const active = stActiveOverlayPresets(overlay);
  if (!Array.isArray(overlay.activePresets)) {
    for (const preset of active) {
      for (const key of Object.keys(ST_OVERLAY_PRESETS[preset][1])) overlay[key] = ST_OVFX0[key];
    }
  }
  overlay.activePresets = active.includes(id) ? active.filter((preset) => preset !== id) : [...active, id];
}

function stOverlayWithPresets(overlay) {
  if (!Array.isArray(overlay.activePresets) || !overlay.activePresets.length) return overlay;
  const effective = { ...overlay, kf: { ...overlay.kf } };
  for (const id of overlay.activePresets) {
    if (!Object.hasOwn(ST_OVERLAY_PRESETS, id)) continue;
    const [, settings] = ST_OVERLAY_PRESETS[id];
    Object.assign(effective, settings);
    for (const key of Object.keys(settings)) delete effective.kf[key];
  }
  return effective;
}

// the CSS that matches what the export draws at time lt into the overlay
function stOvFxNow(overlay, lt, SH, width) {
  const o = stOverlayWithPresets(overlay);
  const e = { ...ST_OVFX0, ...o }, S = SH / 1080;
  for (const [key, [min, max]] of Object.entries(ST_OVERLAY_ANIMATED)) {
    e[key] = clamp(kfAt(o, key, lt, e[key]), min, max);
  }
  let rot = kfAt(o, "rot", lt, e.rot) + e.spin * lt, scale = 1, dy = 0, op = 1;
  if (e.anim !== "none" && lt < e.animDur) {
    const k = clamp(lt / e.animDur, 0, 1), out3 = 1 - Math.pow(1 - k, 3);
    if (e.anim === "pop") { const c1 = 1.70158, c3 = c1 + 1; scale = 0.5 + 0.5 * (1 + c3 * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2)); op = k; }
    else if (e.anim === "slide") { dy = (1 - out3) * 0.15 * SH; op = k; }
    else { rot -= (1 - out3) * 180; scale = Math.max(0.01, out3); }
  }
  const travel = e.shake * width * 0.035;
  const dx = travel * (Math.sin(31 * lt) + 0.5 * Math.sin(53 * lt));
  dy += travel * (Math.sin(27 * lt) + 0.5 * Math.sin(47 * lt));
  const transform = `translate(${dx}px, ${dy}px) rotate(${rot}deg) scale(${(e.flipH ? -1 : 1) * scale}, ${(e.flipV ? -1 : 1) * scale})`;
  const f = [];
  if (e.blur > 0) f.push(`blur(${(e.blur * S) / 2}px)`);
  if (e.bright !== 1) f.push(`brightness(${e.bright})`);
  if (e.contrast !== 1) f.push(`contrast(${e.contrast})`);
  if (e.sat !== 1) f.push(`saturate(${e.sat})`);
  if (e.glow > 0) { const g = `drop-shadow(0 0 ${(e.glow * S) / 2}px ${e.glowColor})`; f.push(g, g); }
  if (e.shadowOpacity > 0) f.push(`drop-shadow(${e.shadowX * S}px ${e.shadowY * S}px ${(e.shadowBlur * S) / 2}px ${stRgba(e.shadowColor, e.shadowOpacity)})`);
  return { transform, filter: f.join(" ") || "none", op };
}
function stOvFxPanels(o) {
  for (const [k, v] of Object.entries(ST_OVFX0)) if (o[k] === undefined) o[k] = v;
  const swatches = (key, cols) => h("div", { class: "st-row" }, ...cols.map((c) =>
    h("button", { class: "st-swatch" + (o[key] === c ? " on" : ""), style: `background:${c}`, onclick: () => { stPush(); o[key] = c; stChanged(true); } })),
    h("input", { type: "color", value: o[key], onchange: (e) => { stPush(); o[key] = e.target.value; stChanged(true); } }));
  const active = stActiveOverlayPresets(o);
  const percent = (v) => Math.round(v * 100) + "%";
  return [
    panel(o.webcamOf ? "Webcam effects" : "Overlay effects",
      h("div", { class: "st-looks" }, Object.entries(ST_OVERLAY_PRESETS).map(([id, [label]]) => {
        const on = active.includes(id);
        return h("button", { type: "button", class: on ? "on" : "", "aria-pressed": String(on), onclick: () => {
          stPush();
          stToggleOverlayPreset(o, id);
          stChanged(true);
        } }, label);
      })),
      stKfSlider("ov", o, "shake", "Shake", 0, 1, 0.01, percent),
      o.kind !== "image" ? h("button", { class: "btn ghost small", onclick: () => stAddFxRegion(null, null, o) },
        o.webcamOf ? "Add webcam FX block" : "Add overlay FX block") : null),
    o.kind !== "image" ? panel(o.webcamOf ? "Webcam masks" : "Overlay masks",
      h("div", { class: "st-row" }, Object.entries(ST_CENSOR_NAMES).map(([mode, label]) =>
        h("button", { class: "btn ghost small", onclick: () => stAddCensor(mode, stUi.t, o) }, label)))) : null,
    panel("Rotate & flip",
      stKfSlider("ov", o, "rot", "Rotation", -180, 180, 1, (v) => Math.round(v) + "°"),
      h("div", { class: "st-row" },
        ...[[-90, "↺ 90°"], [90, "↻ 90°"]].map(([d, l]) => h("button", { class: "btn ghost small", onclick: () => { stPush(); o.rot = ((o.rot + d + 180) % 360 + 360) % 360 - 180; stChanged(true); } }, l)),
        h("button", { class: "btn ghost small" + (o.flipH ? " on" : ""), onclick: () => { stPush(); o.flipH = !o.flipH; stChanged(true); } }, "⇋ Flip"),
        h("button", { class: "btn ghost small" + (o.flipV ? " on" : ""), onclick: () => { stPush(); o.flipV = !o.flipV; stChanged(true); } }, "⇵ Flip"),
        h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(o, { rot: 0, spin: 0, flipH: false, flipV: false }); stChanged(true); } }, "Reset")),
      stSlider("Spin", -360, 360, 5, () => o.spin, (v) => (o.spin = v), (v) => (v ? Math.round(v) + "°/s" : "off"))),
    panel("Adjust",
      stKfSlider("ov", o, "bright", "Brightness", 0, 2, 0.01, percent),
      stKfSlider("ov", o, "contrast", "Contrast", 0, 2, 0.01, percent),
      stKfSlider("ov", o, "sat", "Saturation", 0, 2, 0.01, (v) => (v === 0 ? "black & white" : percent(v))),
      stKfSlider("ov", o, "blur", "Blur", 0, 60, 0.5, (v) => (v ? v + " px" : "off"))),
    panel("Glow",
      stKfSlider("ov", o, "glow", "Size", 0, 100, 1, (v) => (v ? v + " px" : "off")),
      swatches("glowColor", ["#ffffff", "#fcc800", "#e0234e", "#4cc3ff", "#3ddc84", "#b06cff"])),
    panel("Drop shadow",
      stSlider("Strength", 0, 1, 0.01, () => o.shadowOpacity, (v) => (o.shadowOpacity = v), (v) => (v ? Math.round(v * 100) + "%" : "off")),
      stSlider("Blur", 0, 80, 1, () => o.shadowBlur, (v) => (o.shadowBlur = v), (v) => v + " px"),
      stSlider("Left / right", -80, 80, 1, () => o.shadowX, (v) => (o.shadowX = v), (v) => v + " px"),
      stSlider("Up / down", -80, 80, 1, () => o.shadowY, (v) => (o.shadowY = v), (v) => v + " px"),
      swatches("shadowColor", ["#000000", "#ffffff", "#e0234e", "#fcc800"])),
    panel("Animation",
      h("span", { class: "muted small" }, "How it comes in"),
      stSegBtns([["none", "None"], ["pop", "Pop"], ["slide", "Slide up"], ["spin", "Spin in"]], o.anim, (v) => (o.anim = v)),
      o.anim !== "none" ? stSlider("Length", 0.1, 2, 0.05, () => o.animDur, (v) => (o.animDur = v), (v) => v.toFixed(2) + "s") : null),
  ];
}
// move / resize an overlay right in the preview
function stOvDrag(e, id) {
  if (e.button !== 0) return;
  e.stopPropagation();
  e.preventDefault();
  const o = st.overlays.find((x) => x.id === id);
  if (!o) return;
  stUi.sel = { kind: "ov", id };
  stRenderInspector();
  stDrawTimeline();
  stPush();
  const SW = $("#stStage").clientWidth, SH = $("#stStage").clientHeight;
  const resize = e.target.classList.contains("st-ovhandle");
  const lt0 = stUi.t - o.at;
  const p0 = { x: e.clientX, y: e.clientY, ox: kfAt(o, "x", lt0), oy: kfAt(o, "y", lt0), w: kfAt(o, "w", lt0) };
  const mv = (ev) => {
    const dx = (ev.clientX - p0.x) / SW, dy = (ev.clientY - p0.y) / SH;
    if (resize) kfPut(o, "w", lt0, clamp(p0.w + dx * 2, 0.03, 2));
    else {
      let nx = p0.ox + dx, ny = p0.oy + dy;
      // snap to centre lines
      if (Math.abs(nx - 0.5) < 0.012) nx = 0.5;
      if (Math.abs(ny - 0.5) < 0.012) ny = 0.5;
      kfPut(o, "x", lt0, nx); kfPut(o, "y", lt0, ny);
    }
    stPlace(stUi.t);
  };
  window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
  window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
}

// ---------------- waveforms ----------------
function stPeaks(src) {
  return stAudioAnalysis(stUi.peaks, "peaks", src, 60, 1200, (j) => ({
    rate: j.rate, streams: (j.streams || []).map((b) => Uint8Array.from(atob(b), (ch) => ch.charCodeAt(0))),
  }), () => {
    stUi.micDuck = null;
    clearTimeout(stUi.waveT);
    stUi.waveT = setTimeout(stDrawTimeline, 150);
  }, true);
}

function stAudioAnalysis(cache, kind, src, retries, delay, decode, redraw, redrawOnFailure = false, fileOnly = false) {
  const session = stSession;
  if (!session) return null;
  const hit = cache.get(src);
  if (hit) return hit.data;
  const job = { data: null, done: false };
  cache.set(src, job);
  const { signal } = session.controller;
  let tries = 0, timer = 0;
  const cancel = () => clearTimeout(timer);
  const ask = async () => {
    await stAnalysisStopped;
    if (signal.aborted) return;
    try {
      session.requestedAnalysis = true;
      const request = rec(kind + "\t" + src);
      session.analysisRequests.add(request);
      let reply;
      try { reply = await request; }
      finally { session.analysisRequests.delete(request); }
      if (signal.aborted) return;
      if (reply.ok && reply.file) {
        const data = fileOnly ? reply.file : await (await fetch(convertFileSrc(reply.file), { signal })).json();
        if (signal.aborted) return;
        job.data = decode(data);
      } else if (reply.pending && tries++ < retries) {
        timer = setTimeout(ask, delay);
        return;
      }
    } catch {
      if (!signal.aborted && tries++ < 5) {
        timer = setTimeout(ask, 3000);
        return;
      }
    }
    job.done = true;
    if (!signal.aborted && (job.data || redrawOnFailure)) redraw();
    signal.removeEventListener("abort", cancel);
  };
  signal.addEventListener("abort", cancel, { once: true });
  ask();
  return null;
}
// Generate one timeline gain curve from the separate mic's cached peaks. Preview
// and export interpolate the same samples, including when starting at a range.
function stMicDuckCurve() {
  if (!st.duck || st.duckSource !== "mic" || st.duckLevel >= 100 ||
      !st.music.some((m) => (m.track || "music") === "music") || !stBus("mic") || !stBus("music")) return null;
  const cached = stUi.micDuck;
  if (cached?.project === st && cached.revision === stUi.revision) return cached.curve;
  const layout = stTimes(), mic = stBus("mic");
  const tracks = [];
  let pending = false, failed = false;
  st.clips.forEach((clip, i) => {
    if (clip.mute || !clip.vol || clip.freeze > 0) return;
    const data = stPeaks(clip.src);
    if (!data) {
      if (stUi.peaks.get(clip.src)?.done) failed = true;
      else pending = true;
      return;
    }
    if (data.streams[1]?.length && data.rate > 0) tracks.push({ clip, i, data, map: cMap(clip) });
  });
  const curve = { pending, failed };
  stUi.micDuck = { project: st, revision: stUi.revision, curve };
  if (!tracks.length) return curve;

  // Bound work and payload for very long projects.
  const step = Math.max(0.02, layout.total / 90000);
  const levels = new Uint8Array(Math.ceil(layout.total / step) + 1);
  const threshold = 10 ** (st.duckThreshold / 20);
  for (const { clip, i, data, map } of tracks) {
    const peaks = data.streams[1], start = layout.start[i], dur = layout.dur[i];
    const first = Math.ceil(start / step), end = Math.min(levels.length, Math.ceil((start + dur) / step));
    for (let k = first; k < end; k++) {
      const local = k * step - start, source = map.src(local);
      if (clip.slowAudio === "mute" && Math.abs(map.v(source) - 1) > 0.02) continue;
      const index = clamp(Math.floor(stClipFrameTime(clip, source) * data.rate + 1e-7), 0, peaks.length - 1);
      const peak = (peaks[index] / 255) ** 2 * stClipGain(layout, i, local) * mic * stAutomationAt(st.mix.mic.points, k * step);
      if (peak >= threshold) levels[k] = 1;
    }
  }

  for (const r of st.fxr) {
    if (!r.audioCensor || r.bypassed || !["mic", "all"].includes(r.audioCensor.bus)) continue;
    levels.fill(0, Math.ceil(r.at / step), Math.ceil((r.at + r.dur) / step));
  }
  const floor = st.duckLevel / 100;
  const down = step * 1000 * (1 - floor) / st.duckAttack;
  const up = step * 1000 * (1 - floor) / st.duckRelease;
  let gain = 1, holdUntil = -1;
  for (let k = 0; k < levels.length; k++) {
    if (levels[k]) holdUntil = k * step + 0.12;
    levels[k] = Math.round(gain * 255);
    gain = k * step <= holdUntil ? Math.max(floor, gain - down) : Math.min(1, gain + up);
  }
  curve.gains = levels;
  curve.step = step;
  return curve;
}
function stMicDuckGain(curve, t) {
  if (!curve?.gains) return 1;
  const f = clamp(t / curve.step, 0, curve.gains.length - 1);
  const i = Math.floor(f);
  const a = curve.gains[i], b = curve.gains[Math.min(i + 1, curve.gains.length - 1)];
  return (a + (b - a) * (f - i)) / 255;
}
function stMicDuckExport() {
  const curve = stMicDuckCurve();
  return curve?.gains ? { micDuckStep: curve.step, micDuckGains: Array.from(curve.gains) } : {};
}
// loudness of the game + mic tracks around time t (0..1), from the waveform
function stGameLevel(t) {
  const L = stTimes();
  let lvl = 0;
  st.clips.forEach((c, i) => {
    const lt = t - L.start[i];
    if (lt < 0 || lt >= L.dur[i] || c.mute) return;
    const p = stPeaks(c.src);
    if (!p) return;
    const src = cMap(c).src(lt);
    for (const s of p.streams) {
      const a = Math.floor((src - 0.05) * p.rate), b = Math.ceil((src + 0.1) * p.rate);
      for (let k = Math.max(0, a); k <= Math.min(s.length - 1, b); k++) lvl = Math.max(lvl, (s[k] / 255) ** 2);
    }
  });
  return lvl;
}
// waveform picture for a block: srcAt(px) -> source seconds (or -1 for silence)
function stWave(src, stream, widthPx, heightPx, srcAt, color) {
  const cv = document.createElement("canvas");
  const w = Math.min(8000, Math.max(1, Math.round(widthPx)));
  cv.width = w; cv.height = heightPx;
  cv.className = "st-wave";
  const p = stPeaks(src);
  if (!p || !p.streams[stream]) return cv;
  const s = p.streams[stream], ctx = cv.getContext("2d"), mid = heightPx / 2;
  ctx.fillStyle = color;
  const k = widthPx / w;
  for (let x = 0; x < w; x++) {
    const a = srcAt(x * k), b = srcAt((x + 1) * k);
    if (a < 0) continue;
    let m = 0;
    for (let j = Math.floor(Math.min(a, b) * p.rate); j <= Math.floor(Math.max(a, b) * p.rate); j++) if (j >= 0 && j < s.length) m = Math.max(m, s[j]);
    const hh = Math.max(0.5, (m / 255) * (heightPx / 2 - 1));
    ctx.fillRect(x, mid - hh, 1, hh * 2);
  }
  return cv;
}

// ---------------- colour page + effects ----------------
const ST_LOOKS = [
  ["none", "None", {}],
  ["cinematic", "Cinematic", { contrast: 1.1, sat: 0.9, hi: -0.2, sh: 0.1, splitSh: "#1f6f8b", splitHi: "#ffa54a", splitAmt: 0.55 }],
  ["vibrant", "Vibrant", { sat: 1.25, vib: 0.35, contrast: 1.08, exposure: 0.1 }],
  ["cs2pop", "CS2 Pop", { contrast: 1.15, sat: 1.2, vib: 0.3, hi: -0.25, sh: 0.25 }],
  ["warm", "Warm", { temp: 0.45, tint: 0.05, sat: 1.05 }],
  ["cool", "Cool", { temp: -0.45, contrast: 1.05 }],
  ["faded", "Faded film", { contrast: 0.82, sh: 0.35, sat: 0.8, splitSh: "#3a4a6b", splitHi: "#ffe2b0", splitAmt: 0.3 }],
  ["noir", "Noir", { sat: 0, contrast: 1.35, sh: -0.2 }],
  ["night", "Night", { temp: -0.6, exposure: -0.35, sat: 0.7, splitSh: "#102050", splitHi: "#9fb8ff", splitAmt: 0.5 }],
];
function stClipDefaults(c) {
  c.opacity ??= 1;
  // fill in missing settings IN PLACE: the inspector holds references to these objects
  c.color ??= {};
  for (const [k, v] of Object.entries(ST_GRADE0)) if (c.color[k] === undefined) c.color[k] = v;
  c.fx ??= {};
  for (const [k, v] of Object.entries(ST_FX0)) if (c.fx[k] === undefined) c.fx[k] = v;
  const evs = () => clips.find((x) => x.path === c.src)?.events || [];
  if (!c.kills) c.kills = evs().filter((e) => e.type === "kill").map((e) => e.t);
  if (!c.marks) c.marks = evs().filter((e) => e.type === "mark").map((e) => e.t);
  return c;
}
function stApplyLook(c, key) {
  const look = ST_LOOKS.find((l) => l[0] === key);
  Object.assign(c.color, ST_GRADE0, look ? look[2] : {});
  c.bright = 1;
  c.contrast = look?.[2].contrast ?? 1;
  c.sat = look?.[2].sat ?? 1;
  delete c.color.contrast; delete c.color.sat;
  c.color.look = key;
}
const hexOff = (hx) => {  // colour -> offset from its own grey, [r, g, b]
  const v = parseInt((hx || "#808080").slice(1), 16), r = ((v >> 16) & 255) / 255, g = ((v >> 8) & 255) / 255, b = (v & 255) / 255, m = (r + g + b) / 3;
  return [r - m, g - m, b - m];
};
// per-channel curve, identical to the exporter (x 0..1, ch 0=R 1=G 2=B)
function stCurve(c, ch, x) {
  const k = c.color, gain = [1 + 0.12 * k.temp + 0.04 * k.tint, 1 - 0.08 * k.tint, 1 - 0.12 * k.temp + 0.04 * k.tint][ch];
  const sm = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  x = x * c.bright * 2 ** k.exposure * gain;
  x += k.hi * 0.25 * sm(0.5, 1, x);
  x += k.sh * 0.25 * (1 - sm(0, 0.5, x));
  x = (x - 0.5) * c.contrast + 0.5;
  x += k.splitAmt * 0.6 * (hexOff(k.splitSh)[ch] * (1 - x) * (1 - x) + hexOff(k.splitHi)[ch] * x * x);
  return clamp(x, 0, 1);
}
const stGradeIdentity = (c) => c.bright === 1 && c.contrast === 1 && c.sat === 1 && !c.color.vib && !c.color.exposure && !c.color.temp && !c.color.tint && !c.color.hi && !c.color.sh && !c.color.splitAmt;
// SVG filter for one preview player (grade + blur / sharpen / glow / chromatic aberration)
function stFilterFor(k, c) {
  stClipDefaults(c);
  if (stUi.bypass) return "none";
  const fx = c.fx;
  const key = JSON.stringify([c.bright, c.contrast, c.sat, c.color, fx.blur, fx.sharpen, fx.glow, fx.chroma, fx.posterize]);
  const f = $("#stF" + k);
  if (!f) return "none";
  if (stGradeIdentity(c) && !fx.blur && !fx.sharpen && !fx.glow && !fx.chroma && !fx.posterize) return "none";
  if (f.dataset.key !== key) {
    f.dataset.key = key;
    const tbl = (ch) => Array.from({ length: 33 }, (_, i) => stCurve(c, ch, i / 32).toFixed(4)).join(" ");
    const sat = c.sat * (1 + (c.color.vib || 0) * 0.5);
    let x = `<feComponentTransfer in="SourceGraphic" result="g"><feFuncR type="table" tableValues="${tbl(0)}"/><feFuncG type="table" tableValues="${tbl(1)}"/><feFuncB type="table" tableValues="${tbl(2)}"/></feComponentTransfer>`;
    x += `<feColorMatrix in="g" type="saturate" values="${Math.max(0, sat)}" result="c0"/>`;
    let last = "c0";
    if (fx.sharpen > 0) { const s = (fx.sharpen * 0.9).toFixed(3); x += `<feConvolveMatrix in="${last}" order="3" preserveAlpha="true" kernelMatrix="0 -${s} 0 -${s} ${(1 + 4 * fx.sharpen * 0.9).toFixed(3)} -${s} 0 -${s} 0" result="sh"/>`; last = "sh"; }
    if (fx.glow > 0) {
      x += `<feComponentTransfer in="${last}" result="bp"><feFuncR type="table" tableValues="0 0 0 0 0.2 0.6 1"/><feFuncG type="table" tableValues="0 0 0 0 0.2 0.6 1"/><feFuncB type="table" tableValues="0 0 0 0 0.2 0.6 1"/></feComponentTransfer>`;
      x += `<feGaussianBlur in="bp" stdDeviation="10" result="bl"/><feComposite in="${last}" in2="bl" operator="arithmetic" k1="0" k2="1" k3="${(fx.glow * 1.6).toFixed(2)}" k4="0" result="gw"/>`;
      last = "gw";
    }
    if (fx.chroma > 0) {
      const d = (fx.chroma * 5).toFixed(2);
      x += `<feColorMatrix in="${last}" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r"/><feOffset in="r" dx="-${d}" result="ro"/>`;
      x += `<feColorMatrix in="${last}" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="gg"/>`;
      x += `<feColorMatrix in="${last}" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="b"/><feOffset in="b" dx="${d}" result="bo"/>`;
      x += `<feComposite in="ro" in2="gg" operator="arithmetic" k2="1" k3="1" result="rg"/><feComposite in="rg" in2="bo" operator="arithmetic" k2="1" k3="1" result="ca"/>`;
      last = "ca";
    }
    if (fx.posterize > 0) {
      const n = Math.max(2, Math.round(16 - fx.posterize * 13)), tv = Array.from({ length: n }, (_, i) => (i / (n - 1)).toFixed(3)).join(" ");
      x += `<feComponentTransfer in="${last}" result="pz"><feFuncR type="discrete" tableValues="${tv}"/><feFuncG type="discrete" tableValues="${tv}"/><feFuncB type="discrete" tableValues="${tv}"/></feComponentTransfer>`;
      last = "pz";
    }
    if (fx.blur > 0) { x += `<feGaussianBlur in="${last}" stdDeviation="${(fx.blur * 8).toFixed(2)}" result="bb"/>`; last = "bb"; }
    f.innerHTML = x;
  }
  return `url(#stF${k})`;
}
// shake / punch-in / kill flash for a clip at output time t and source time src (same formulas as the export)
function stMotion(c, t, src, overlay = false) {
  const fx = c.fx || ST_FX0;
  let z = 1, ox = 0, oy = 0, flash = fx.lightFlash || 0;
  if (fx.shake > 0) {
    const A = fx.shake * 0.025;
    ox = A * (Math.sin(t * 13.1) + 0.5 * Math.sin(t * 29.7 + 1.3) + 0.25 * Math.sin(t * 51.3 + 2.1)) / 1.75;
    oy = A * (Math.sin(t * 11.3 + 0.7) + 0.5 * Math.sin(t * 23.9 + 2.4) + 0.25 * Math.sin(t * 47.1)) / 1.75;
    z *= 1 + 2.2 * A;
  }
  if (overlay) return { z, ox, oy, flash };
  for (const k of stKills(c)) {
    const dk = src - k;
    if (dk < 0 || dk > 0.4) continue;
    if (fx.punch) { const p = 1 - dk / 0.4; z *= 1 + 0.12 * p * p; }
    if (fx.flash && dk < 0.25) flash = Math.max(flash, 0.65 * (1 - dk / 0.25) ** 2);
  }
  const pb = stPulseAt(t);
  z *= pb.z; ox += pb.ox; oy += pb.oy; flash = Math.max(flash, pb.flash);
  return { z, ox, oy, flash };
}
// beat pulse: a quick zoom bump on every beat of songs that have it switched on (same curve as the export)
function stPulseList() {
  const out = [];
  let amt = 0, flash = 0, shake = 0;
  for (const m of st.music || []) {
    if (!(m.pulse > 0 || m.beatFlash > 0 || m.beatShake > 0)) continue;
    const b = stBeats(m);
    if (!b) continue;
    amt = Math.max(amt, m.pulse || 0); flash = Math.max(flash, m.beatFlash || 0); shake = Math.max(shake, m.beatShake || 0);
    for (const t of b.beats.filter((_, i) => i % (m.pulseEvery || 1) === 0)) if (t >= m.at && t <= m.at + m.dur) out.push(Math.round(t * 1000) / 1000);
  }
  out.sort((a, b) => a - b);
  return { pulses: out, amt, flash, shake };
}
// what the beat does at time t: zoom bump, white flash, camera kick (same curves as the export)
function stPulseAt(t) {
  const k = (st.music || []).map((m) => `${m.id}:${m.pulse}:${m.beatFlash}:${m.beatShake}:${m.pulseEvery}:${m.at}:${m.from}:${m.dur}`).join("|");
  const L = stUi.pulseList;
  if (stUi.pulseKey !== k || ((L?.amt || L?.flash || L?.shake) && !L.pulses.length)) { stUi.pulseKey = k; stUi.pulseList = stPulseList(); }
  const { pulses, amt, flash, shake } = stUi.pulseList;
  const none = { z: 1, flash: 0, ox: 0, oy: 0 };
  if (!(amt || flash || shake) || !pulses.length) return none;
  let lo = 0, hi = pulses.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (pulses[mid] <= t) lo = mid + 1; else hi = mid; }
  if (!lo) return none;
  const dt = t - pulses[lo - 1];
  if (dt >= 0.35) return none;
  const kick = shake * 0.014 * Math.exp(-dt / 0.1);
  return { z: (1 + amt * 0.07 * Math.exp(-dt / 0.09)) * (1 + 2.2 * kick), flash: dt < 0.3 ? flash * 0.55 * Math.exp(-dt / 0.07) : 0,
    ox: kick * Math.sin(dt * 95 + lo * 2.1), oy: kick * Math.cos(dt * 83 + lo * 1.3) };
}
function stPulseSpec(total) {
  const { pulses, amt, flash, shake } = stPulseList();
  return (amt || flash || shake) && pulses.length ? { pulses: pulses.filter((t) => t < total), pulseAmount: amt, pulseFlash: flash, pulseShake: shake } : {};
}
function stColorPanel(c) {
  stClipDefaults(c);
  const k = c.color;
  return panel("Color",
    h("div", { class: "st-looks" }, ST_LOOKS.map(([key, label]) => h("button", { class: k.look === key ? "on" : "", onclick: () => { stPush(); stApplyLook(c, key); stChanged(true); } }, label))),
    stSlider("Exposure", -2, 2, 0.05, () => k.exposure, (v) => (k.exposure = v), (v) => (v > 0 ? "+" : "") + v.toFixed(2)),
    stSlider("Contrast", 0.5, 1.6, 0.01, () => c.contrast, (v) => (c.contrast = v), (v) => Math.round(v * 100) + "%"),
    stSlider("Highlights", -1, 1, 0.02, () => k.hi, (v) => (k.hi = v), (v) => Math.round(v * 100)),
    stSlider("Shadows", -1, 1, 0.02, () => k.sh, (v) => (k.sh = v), (v) => Math.round(v * 100)),
    stSlider("Temp", -1, 1, 0.02, () => k.temp, (v) => (k.temp = v), (v) => (v > 0 ? "warm " : v < 0 ? "cool " : "") + Math.round(Math.abs(v) * 100)),
    stSlider("Tint", -1, 1, 0.02, () => k.tint, (v) => (k.tint = v), (v) => (v > 0 ? "pink " : v < 0 ? "green " : "") + Math.round(Math.abs(v) * 100)),
    stSlider("Saturation", 0, 2, 0.01, () => c.sat, (v) => (c.sat = v), (v) => Math.round(v * 100) + "%"),
    stSlider("Vibrance", -1, 1, 0.02, () => k.vib, (v) => (k.vib = v), (v) => Math.round(v * 100)),
    h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Split tone"),
      h("label", { class: "st-colpick", title: "Shadows colour" }, "Shadows", h("input", { type: "color", value: k.splitSh, onchange: (e) => { stPush(); k.splitSh = e.target.value; if (!k.splitAmt) k.splitAmt = 0.4; stChanged(true); } })),
      h("label", { class: "st-colpick", title: "Highlights colour" }, "Highlights", h("input", { type: "color", value: k.splitHi, onchange: (e) => { stPush(); k.splitHi = e.target.value; if (!k.splitAmt) k.splitAmt = 0.4; stChanged(true); } }))),
    stSlider("Split amount", 0, 1, 0.02, () => k.splitAmt, (v) => (k.splitAmt = v), (v) => Math.round(v * 100) + "%"),
    h("div", { class: "st-row" },
      h("button", { class: "btn ghost small", onpointerdown: () => { stUi.bypass = true; stPlace(stUi.t); }, onpointerup: () => { stUi.bypass = false; stPlace(stUi.t); }, onpointerleave: () => { if (stUi.bypass) { stUi.bypass = false; stPlace(stUi.t); } } }, "Hold to compare"),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); for (const x of st.clips) { stClipDefaults(x); x.color = { ...k }; x.bright = c.bright; x.contrast = c.contrast; x.sat = c.sat; } stChanged(true); toast("Grade copied to every clip"); } }, "Copy to all clips"),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); stApplyLook(c, "none"); stChanged(true); } }, "Reset")));
}
// effects come in four groups so the list stays short
const ST_FX_GROUPS = {
  Look: [["Blur", "blur"], ["Sharpen", "sharpen"], ["Glow", "glow"], ["Vignette", "vignette"], ["Color pop", "colorPop"]],
  Motion: [["Camera shake", "shake"], ["Ghost trail", "motionBlur"], ["Zoom blur", "zoomBlur"]],
  Stylize: [["RGB split", "chroma"], ["Glitch", "glitch"], ["Pixelate", "pixelate"], ["Posterize", "posterize"]],
  Retro: [["Film grain", "grain"], ["VHS / CRT", "vhs"], ["Cinema bars", "letterbox"]],
};
// the clip inspector is split into tabs; each panel belongs to one
const ST_CLIP_TABS = [["clip", "Clip"], ["speed", "Speed"], ["color", "Color"], ["fx", "Effects"]];
const ST_TAB_EXTRA = { "st-fxhint": "fx", "st-fxfoot": "fx" };
const ST_TAB_OF = { Speed: "speed", Smoothness: "speed", "Speed for a section": "speed", Fades: "clip", Audio: "clip", "Instant replay": "clip", "Zoom & position": "clip", "Vertical reframe": "clip", Color: "color", Look: "fx", Motion: "fx", Stylize: "fx", Retro: "fx", "Kill effects": "fx" };
function stClipTabs(box) {
  stUi.clipTab ??= "clip";
  const panels = [...box.children];
  const tabOf = (el) => Object.entries(ST_TAB_EXTRA).find(([c]) => el.classList.contains(c))?.[1] || ST_TAB_OF[el.querySelector(":scope > h3")?.textContent] || null;
  const apply = () => {
    for (const el of panels) { const t = tabOf(el); if (t) el.classList.toggle("hidden", t !== stUi.clipTab); }
    bar.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.t === stUi.clipTab));
  };
  const it = stSelItem();
  const dot = (t) => panels.some((el) => tabOf(el) === t && el.querySelector(":scope > h3") && stPanelActive(el.querySelector(":scope > h3").textContent, it, "clip"));
  const bar = h("div", { class: "st-tabs" }, ST_CLIP_TABS.map(([t, l]) => h("button", { "data-t": t, onclick: () => { stUi.clipTab = t; apply(); } }, l, dot(t) ? h("i", { class: "st-tabdot" }) : null)));
  panels[0].after(bar);
  apply();
}
// kill moments for the flash / punch-in: CS2 kills, plus your marks (F7) when that's on.
// "auto" (the default) uses marks only for clips with no CS2 kills: Valorant, Siege, any other game.
function stUseMarks(c) {
  const v = c.fx?.marksAsKills ?? "auto";
  return v === "auto" ? !(c.kills || []).length : !!v;
}
function stKills(c) {
  return stUseMarks(c) ? [...(c.kills || []), ...(c.marks || [])].sort((a, b) => a - b) : c.kills || [];
}
function stFxPanel(c) {
  stClipDefaults(c);
  const f = c.fx, inClip = (arr) => (arr || []).filter((k) => k >= c.in && k <= c.out).length;
  const nk = inClip(c.kills), nm = inClip(c.marks), useMarks = stUseMarks(c);
  const sl = ([label, key]) => stSlider(label, 0, 1, 0.02, () => f[key], (v) => (f[key] = v), (v) => Math.round(v * 100));
  const chk = (key, label) => h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: f[key], onchange: (e) => { stPush(); f[key] = e.target.checked; stChanged(true); } }), h("span", {}, label));
  return [
    h("div", { class: "st-fxhint" },
      h("b", {}, "Only want an effect for part of the video?"),
      h("ol", {},
        h("li", {}, "Put the playhead where it should start."),
        h("li", {}, "Click ", h("span", { class: "st-fxbtn" }, "✦ FX A→B"), " under the preview. A purple block appears on the FX 1 track."),
        h("li", {}, "Drag its ends to set where it starts and stops, then pick effects for it on the right.")),
      h("small", { class: "muted" }, "The sliders below change this whole clip.")),
    panel("Look", ...ST_FX_GROUPS.Look.map(sl), stPopHue(f), stCensorBtns(c)),
    panel("Motion", ...ST_FX_GROUPS.Motion.map(sl),
      h("span", { class: "muted small" }, "Mirror / flip"),
      stSegBtns([["none", "Off"], ["h", "Flip ↔"], ["v", "Flip ↕"], ["sym", "Mirror"]], f.mirror || "none", (v) => (f.mirror = v))),
    panel("Stylize", ...ST_FX_GROUPS.Stylize.map(sl)),
    panel("Retro", ...ST_FX_GROUPS.Retro.map(sl)),
    panel("Kill effects", chk("flash", "White flash on every kill"), chk("punch", "Punch-in zoom on every kill"),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: useMarks, onchange: (e) => { stPush(); f.marksAsKills = e.target.checked; stChanged(true); } }),
        h("span", {}, "Use my marks (F7) as kills")),
      h("p", { class: "muted small" },
        nk || (useMarks && nm)
          ? [nk ? `${nk} CS2 kill${nk === 1 ? "" : "s"}` : "", useMarks && nm ? `${nm} mark${nm === 1 ? "" : "s"}` : ""].filter(Boolean).join(" + ") + " in this clip."
          : useMarks ? `No marks in this clip. Press your Mark key (${S.markHotkey || "F7"}) the moment you get a kill in Valorant, Siege or any game.` : "No kills recorded in this clip."),
      h("p", { class: "muted small" }, "CS2 kills are found automatically. In other games, tap your Mark key right after each kill.")),
    h("div", { class: "st-row st-fxfoot" },
      h("button", { class: "btn ghost small", onclick: () => { stPush(); for (const x of st.clips) { stClipDefaults(x); x.fx = { ...f }; } stChanged(true); toast("Effects copied to every clip"); } }, "Copy effects to all clips"),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); c.fx = { ...ST_FX0 }; stChanged(true); } }, "Reset effects")),
  ];
}
// colour pop: which colour stays in colour (the rest goes black and white)
const ST_POP_HUES = [[0, "#ff3030", "Red"], [30, "#ff9a1f", "Orange"], [55, "#ffe11f", "Yellow"], [120, "#2fdc4a", "Green"], [190, "#25c8ff", "Cyan"], [225, "#3a6cff", "Blue"], [285, "#b04cff", "Purple"], [320, "#ff4cc4", "Pink"]];
function stPopHue(o) {
  return h("div", { class: "st-row st-hues" }, h("span", { class: "muted small", style: "min-width:52px" }, "Keep"),
    ...ST_POP_HUES.map(([hue, col, name]) => h("button", { class: "st-hue" + (Math.round(o.popHue || 0) === hue ? " on" : ""), title: name, style: `background:${col}`,
      onclick: (e) => { stPush(); o.popHue = hue; if (!o.colorPop) o.colorPop = 1; e.target.parentElement.querySelectorAll(".st-hue").forEach((x) => x.classList.toggle("on", x === e.target)); stChanged(true); } })));
}
function stABBox() {
  return h("div", { class: "st-abbox" },
      h("b", {}, "Only for part of the video?"),
      h("p", { class: "muted small" }, "1) Set the sliders above. 2) Playhead to the start → ⚑ Set A (I). 3) Playhead to the end → ⚑ Set B (O). 4) Make it A→B only: the settings move into a region and the rest of the clip goes back to normal."),
      h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("A") }, "⚑ Set A"),
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("B") }, "⚑ Set B"),
        h("button", { class: "btn small", onclick: () => stAddFxRegion(null, stUi.sel?.kind === "clip" ? stSelItem() : null) }, "✦ Make it A→B only")),
      h("p", { class: "muted small" }, stUi.markA != null || stUi.markB != null ? `A: ${stUi.markA != null ? fmtT(stUi.markA) : "–"} · B: ${stUi.markB != null ? fmtT(stUi.markB) : "–"}` : "No flags set yet."));
}

// ---------------- text in the preview (mirrors the exporter's DrawTitle) ----------------
function stTitleAnim(ti, t) {
  const lt = t - ti.at, d = ti.dur;
  const ease3 = (p) => 1 - (1 - clamp(p, 0, 1)) ** 3;
  let a = 1, sc = 1, dx = 0, dy = 0, n = ti.text.length;
  const ein = clamp(lt / 0.35, 0, 1);
  switch (ti.animIn) {
    case "fade": a = ein; break;
    case "pop": { const c1 = 1.70158, c3 = c1 + 1; sc = 0.4 + 0.6 * (1 + c3 * (ein - 1) ** 3 + c1 * (ein - 1) ** 2); a = Math.min(1, ein * 2.5); break; }
    case "slide_up": dy = (1 - ease3(ein)) * 0.08; a = ein; break;
    case "slide_left": dx = (1 - ease3(ein)) * 0.25; a = ein; break;
    case "bounce": { const p = Math.min(1, lt / 0.7); dy = -Math.sin(p * Math.PI * 3) * (1 - p) * 0.06; a = Math.min(1, lt / 0.12); break; }
    case "typewriter": n = Math.floor(ti.text.length * clamp(lt / Math.max(0.3, ti.text.length * 0.035), 0, 1)); break;
  }
  const eo = clamp((d - lt) / 0.3, 0, 1);
  if (ti.animOut === "fade") a *= eo;
  else if (ti.animOut === "slide_down") { dy += (1 - eo) * 0.08; a *= eo; }
  else if (ti.animOut === "pop") { sc *= 0.5 + 0.5 * eo; a *= eo; }
  return { a, sc, dx, dy, n };
}
function stTitleEl(ti, t, SH, SW) {
  const an = stTitleAnim(ti, t);
  if (an.a <= 0.004 || an.n === 0) return null;
  const kfs = ti.style === "killfeed", tlt = t - ti.at;
  const tsize = kfAt(ti, "size", tlt), tx = kfAt(ti, "x", tlt), ty = kfAt(ti, "y", tlt);
  const px = SH * (kfs ? tsize * 0.55 : tsize) / 100 * an.sc;
  const rgba = (hx, al) => { const v = parseInt((hx || "#000000").slice(1), 16); return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${al})`; };
  const span = h("span", {}, ti.text.slice(0, an.n), an.n < ti.text.length ? h("i", { class: "st-tw" }, ti.text.slice(an.n)) : null);
  const o = Math.max(1, (px / 14) * (ti.outlineW ?? 1));
  let css = `font-size:${px}px;color:${ti.color};font-family:'${ti.font || "Segoe UI"}';font-weight:${ti.bold === false ? 400 : 900};opacity:${an.a};`;
  if (ti.style === "outline" || ti.style === "card") css += `--o:${o}px;--oc:${ti.outline || "#000"};`;
  if (ti.style === "box") span.style.background = rgba(ti.boxColor, ti.boxAlpha ?? 0.6);
  const move = `translate(${an.dx * SW}px,${an.dy * SH}px)`;
  const cls = `st-title ${ti.style}${stUi.sel?.id === ti.id ? " sel" : ""}`;
  if (kfs) return h("div", { class: cls, style: css + `transform:${move};` }, span);
  if (ti.style === "card") return h("div", { class: cls, style: css + `background:${rgba(ti.boxColor, ti.boxAlpha ?? 0.75)};` }, h("div", { style: `transform:${move}` }, span));
  if (ti.pos === "custom") {
    const el = h("div", { class: cls + " custom", "data-title": ti.id, style: css + `left:${tx * 100}%;top:${ty * 100}%;transform:translate(-50%,-50%) ${move};` }, span);
    return el;
  }
  return h("div", { class: cls + " " + ti.pos, "data-title": ti.id, style: css + `transform:${ti.pos === "center" ? "translateY(-50%) " : ""}${move};` }, span);
}
// drag the selected text around the preview (switches it to free position)
document.addEventListener("pointerdown", (e) => {
  const el = e.target.closest?.(".st-title.sel[data-title]");
  if (!el || e.button !== 0) return;
  const ti = st.titles.find((x) => x.id === el.dataset.title);
  if (!ti || ti.style === "killfeed" || ti.style === "card") return;
  e.preventDefault(); e.stopPropagation();
  stPush();
  const stage = $("#stStage").getBoundingClientRect();
  if (ti.pos !== "custom") {
    const r = el.getBoundingClientRect();
    ti.x = (r.left + r.width / 2 - stage.left) / stage.width; ti.y = (r.top + r.height / 2 - stage.top) / stage.height; ti.pos = "custom";
  }
  const lt0 = stUi.t - ti.at;
  const p0 = { x: e.clientX, y: e.clientY, tx: kfAt(ti, "x", lt0), ty: kfAt(ti, "y", lt0) };
  const mv = (ev) => {
    let nx = clamp(p0.tx + (ev.clientX - p0.x) / stage.width, 0, 1);
    if (Math.abs(nx - 0.5) < 0.012) nx = 0.5;
    kfPut(ti, "x", lt0, nx);
    kfPut(ti, "y", lt0, clamp(p0.ty + (ev.clientY - p0.y) / stage.height, 0, 1));
    stPaint();
  };
  window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
  window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
}, true);

// ---------------- AI subtitles ----------------
const ST_SUBSTYLE0 = { mode: "phrase", font: "Segoe UI", bold: true, size: 6, color: "#ffffff", hl: "#fcc800", style: "outline", upper: false, x: 0.5, y: 0.82, maxChars: 30,
  chunk: 3, hlKind: "color", hlBox: "#fcc800", hlText: "#000000", pop: 0 };
// one-click looks; anything not listed keeps its current value
const ST_SUB_PRESETS = [
  ["TikTok box", { mode: "chunk", chunk: 3, upper: true, font: "Arial Black", bold: true, size: 7, style: "outline", color: "#ffffff", hlKind: "box", hlBox: "#fcc800", hlText: "#000000", pop: 0.15, y: 0.62 }],
  ["Big pop", { mode: "chunk", chunk: 2, upper: true, font: "Impact", bold: true, size: 9, style: "outline", color: "#ffffff", hlKind: "color", hl: "#3ddc84", pop: 0.3, y: 0.6 }],
  ["One word", { mode: "word", upper: true, font: "Impact", bold: true, size: 11, style: "outline", color: "#fcc800", pop: 0.25, y: 0.5 }],
  ["Karaoke", { mode: "phrase", upper: false, font: "Segoe UI", bold: true, size: 6, style: "outline", color: "#ffffff", hlKind: "color", hl: "#fcc800", pop: 0, y: 0.82 }],
  ["Clean", { mode: "phrase", upper: false, font: "Segoe UI", bold: false, size: 5, style: "box", color: "#ffffff", hlKind: "none", pop: 0, y: 0.86 }],
];
const subText = (w) => (st.subStyle.upper ? w.toUpperCase() : w);
// words of a phrase -> phrase objects (fractions of the phrase length, so trimming scales them)
function stGroupSubs(words) {
  const ss = st.subStyle, out = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    const at = cur[0].T0, end = cur.at(-1).T1, dur = Math.max(0.2, end - at);
    out.push({ id: uid(), at, dur, words: cur.map((w) => ({ w: w.w, a: (w.T0 - at) / dur, b: (w.T1 - at) / dur })) });
    cur = [];
  };
  for (const w of words) {
    const prev = cur.at(-1);
    const len = cur.reduce((n, x) => n + x.w.length + 1, 0);
    const chunkFull = ss.mode === "chunk" && (cur.length >= (ss.chunk || 3) || len + w.w.length > 22 || w.T0 - prev?.T1 > 0.35 || /[,;:]$/.test(prev?.w || ""));
    if (prev && (ss.mode === "word" || chunkFull || w.T0 - prev.T1 > 0.7 || len + w.w.length > ss.maxChars || /[.!?]$/.test(prev.w))) flush();
    cur.push(w);
  }
  flush();
  // hold each line a little longer, but never into the next one
  for (let i = 0; i < out.length; i++) {
    const nx = out[i + 1]?.at ?? Infinity, end = Math.min(out[i].at + out[i].dur + 0.25, nx);
    const k = out[i].dur / (end - out[i].at);
    out[i].words.forEach((w) => { w.a *= k; w.b *= k; });
    out[i].dur = end - out[i].at;
  }
  return out;
}
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function stEnsureModel(status) {
  const name = S.subtitles?.model || "small";
  let ms = await invoke("whisper_models");
  let m = ms.find((x) => x.name === name);
  if (!m) return false;
  if (m.present) return true;
  if (!m.download?.running && !(await askConfirm(`Subtitles need the ${m.label} speech model (${m.sizeMB} MB, one-time download). Download it now?`))) return false;
  await invoke("download_model", { name });
  for (;;) {
    await waitMs(800);
    ms = await invoke("whisper_models");
    m = ms.find((x) => x.name === name);
    const d = m.download || {};
    if (m.present) return true;
    if (d.error) { toast("Download failed: " + d.error, 6000); return false; }
    status(`Downloading the speech model… ${d.total ? Math.round((d.done / d.total) * 100) : 0}%`);
  }
}
async function stGenerateSubs(source) {
  if (st.trackLocks?.sub) return toast("The Subtitles track is locked. Unlock it before generating subtitles.");
  if (!st.clips.length) return toast("Add clips first");
  if (st.subs.length && !(await askConfirm("Replace the subtitles you already have?"))) return;
  const status = (msg) => { const el = $("#stSubStatus"); if (el) el.textContent = msg; };
  if (!(await ensureRecorder())) return;
  if (!(await stEnsureModel(status))) { status(""); return; }
  const srcs = [...new Set(st.clips.map((c) => c.src))];
  const words = new Map();
  for (let k = 0; k < srcs.length; k++) {
    const src = srcs[k];
    let stream = -1;
    if (source === "mic") {
      for (let i = 0; i < 20 && !stPeaks(src); i++) await waitMs(300);
      const p = stPeaks(src);
      if (p && p.streams.length > 1) stream = 1;
    }
    const spec = JSON.stringify({ src, stream, model: S.subtitles?.model || "small", lang: S.subtitles?.lang || "auto" });
    for (;;) {
      let r;
      try { r = await rec("transcribe\t" + spec); } catch { await waitMs(1500); continue; }
      if (r.ok) { const j = await (await fetch(convertFileSrc(r.file))).json(); words.set(src, j.words || []); break; }
      if (r.error) { toast(`Subtitles failed for a clip: ${r.error}`, 6000); break; }
      status(`Listening to clip ${k + 1} of ${srcs.length}… ${r.phase === "audio" ? "reading audio" : (r.progress || 0) + "%"}`);
      await waitMs(1000);
    }
  }
  // place every word on the timeline (follows trims, speed and ramps)
  const L = stTimes(), all = [];
  st.clips.forEach((c, i) => {
    const m = cMap(c);
    for (const [t0, t1, w] of words.get(c.src) || []) {
      if (t1 < c.in || t0 > c.out) continue;
      const T0 = L.start[i] + m.out(clamp(t0, c.in, c.out)), T1 = Math.max(T0 + 0.12, L.start[i] + m.out(clamp(t1, c.in, c.out)));
      all.push({ T0, T1, w: w.trim() });
    }
  });
  all.sort((a, b) => a.T0 - b.T0);
  stPush();
  if (st.canvas === "9:16" && st.subStyle.maxChars > 22) st.subStyle.maxChars = 18;  // shorter lines for vertical video
  st.subWords = all;
  st.subs = stGroupSubs(all);
  stUi.sel = null;
  stChanged(true);
  status(all.length ? `✓ ${all.length} words. Click a subtitle on the CC track to fix a word.` : "No speech found. Try 'All sound', or another language in Settings.");
}
const ST_SRT_LIMIT = 8 * 1024 * 1024;
function stCueText(cue) {
  return cue.words.map((word) => word.w).join(" ").trim();
}
function stParseSrt(text) {
  const timestamp = (value) => {
    const m = /^(\d{2,6}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : NaN;
  };
  const cues = [];
  let skipped = 0;
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  for (const block of normalized ? normalized.split(/\n[ \t]*\n+/) : []) {
    const lines = block.split("\n");
    if (/^\s*\d+\s*$/.test(lines[0])) lines.shift();
    const times = /^\s*(\S+)\s*-->\s*(\S+)(?:\s+.*)?$/.exec(lines.shift() || "");
    const start = times ? timestamp(times[1]) : NaN, end = times ? timestamp(times[2]) : NaN;
    const content = lines.join("\n").replace(/<\/?(?:b|i|u|s|font)\b[^>]*>/gi, "").trim();
    if (!(end > start) || !content) { skipped++; continue; }
    cues.push({ start, end, text: content });
  }
  return { cues: cues.sort((a, b) => a.start - b.start || a.end - b.end), skipped };
}
function stFormatSrt(cues, range, total) {
  const start = range?.start ?? 0, end = Math.min(range?.end ?? total, total);
  const stamp = (ms) => [
    Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60,
  ].map((part) => String(part).padStart(2, "0")).join(":") + "," + String(ms % 1000).padStart(3, "0");
  const blocks = [];
  for (const cue of [...cues].sort((a, b) => a.at - b.at)) {
    const a = Math.round((Math.max(cue.at, start) - start) * 1000);
    const b = Math.round((Math.min(cue.at + cue.dur, end) - start) * 1000);
    const text = stCueText(cue).replace(/\r\n?/g, "\n").replace(/\n[ \t]*\n+/g, "\n");
    if (b > a && text) blocks.push(`${blocks.length + 1}\n${stamp(a)} --> ${stamp(b)}\n${text}\n`);
  }
  return blocks.join("\n");
}
async function stImportSrt(file) {
  if (!file || !st?.clips.length || st.trackLocks?.sub) return toast("Add a clip and unlock the Subtitles track first.");
  if (file.size > ST_SRT_LIMIT) return toast("Choose an SRT file under 8 MB.");
  const project = st, session = stSession;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
    const { cues, skipped } = stParseSrt(new TextDecoder(encoding, { fatal: true }).decode(bytes));
    if (st !== project || stSession !== session) return;
    const total = stTotal();
    const usable = cues.filter((cue) => cue.start < total);
    if (!usable.length) return toast("No valid SRT captions fit this timeline.");
    if (st.subs.length && !(await askConfirm("Replace the current subtitles? You can undo the import."))) return;
    if (st !== project || stSession !== session || st.trackLocks?.sub || stTotal() !== total) return;
    stPush();
    st.subWords = [];
    st.subs = usable.map(({ start, end, text }) => ({
      id: uid(), at: start, dur: Math.min(total, end) - start,
      plain: true, words: [{ w: text, a: 0, b: 1 }],
    }));
    stUi.sel = { kind: "sub", id: st.subs[0].id };
    stUi.multi = [];
    stChanged(true);
    const omitted = skipped + cues.length - usable.length;
    toast(`Imported ${usable.length} captions${omitted ? ` · ${omitted} skipped` : ""}.`);
  } catch {
    toast("Couldn't read the SRT file. Save it as UTF-8 and try again.");
  }
}
function stSubPanel() {
  const fileIn = h("input", { type: "file", accept: ".srt", hidden: true,
    onchange: (e) => { const file = e.target.files[0]; e.target.value = ""; if (file) stImportSrt(file); } });
  return h("div", { class: "st-subgen" },
    h("b", {}, "🗨 Auto subtitles"),
    h("p", { class: "muted small" }, "Writes what's said in your clips, timed word by word. Runs offline on your PC."),
    h("div", { class: "st-row" },
      h("button", { class: "btn small", onclick: () => stGenerateSubs("mic") }, "From my mic"),
      h("button", { class: "btn ghost small", onclick: () => stGenerateSubs("all") }, "From all sound"),
      h("button", { class: "btn ghost small", disabled: !st.clips.length || !!st.trackLocks?.sub, onclick: () => fileIn.click() }, "Import SRT"), fileIn),
    h("div", { class: "muted small", id: "stSubStatus" }),
    h("button", { class: "linkbtn small", onclick: () => go("app") }, "Model & language settings →"));
}
function stSubStylePanel() {
  const ss = st.subStyle;
  const sel = (opts, cur, on) => h("select", { onchange: (e) => { stPush(); on(e.target.value); stChanged(true); } }, opts.map(([v, l]) => h("option", { value: v, selected: v === cur }, l)));
  const swatches = (get, put) => h("div", { class: "st-row" }, ...["#ffffff", "#fcc800", "#ff3b3b", "#3ddc84", "#4cc3ff", "#000000"].map((col) =>
    h("button", { class: "st-swatch" + (get() === col ? " on" : ""), style: `background:${col}`, onclick: () => { stPush(); put(col); stChanged(true); } })),
    h("input", { type: "color", value: get(), onchange: (e) => { stPush(); put(e.target.value); stChanged(true); } }));
  return panel("Subtitle style (all)",
    h("span", { class: "muted small" }, "Quick looks"),
    h("div", { class: "st-subpresets" }, ...ST_SUB_PRESETS.map(([name, p]) => h("button", { class: "btn ghost small", onclick: () => {
      stPush(); Object.assign(ss, p); if (st.subWords?.length) st.subs = stGroupSubs(st.subWords); stChanged(true); } }, name))),
    stSegBtns([["phrase", "Lines"], ["chunk", "2–4 words"], ["word", "1 word"]], ss.mode, (v) => { ss.mode = v; if (st.subWords?.length) st.subs = stGroupSubs(st.subWords); }),
    ss.mode === "chunk" ? stSlider("Words", 2, 4, 1, () => ss.chunk || 3, (v) => { ss.chunk = v; if (st.subWords?.length) st.subs = stGroupSubs(st.subWords); }, (v) => v + " at a time") : null,
    stSegBtns([["outline", "Outline"], ["box", "Box"], ["shadow", "Shadow"]], ss.style, (v) => (ss.style = v)),
    h("div", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:52px" }, "Font"), sel(ST_FONTS.map((f) => [f, f]), ss.font, (v) => (ss.font = v)),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: ss.upper, onchange: (e) => { stPush(); ss.upper = e.target.checked; stChanged(true); } }), h("span", {}, "CAPS"))),
    stSlider("Size", 3, 14, 0.25, () => ss.size, (v) => (ss.size = v), (v) => v + "%"),
    h("span", { class: "muted small" }, "Text"), swatches(() => ss.color, (v) => (ss.color = v)),
    ss.mode !== "word" ? h("span", { class: "muted small" }, "Word being said") : null,
    ss.mode !== "word" ? stSegBtns([["color", "Coloured"], ["box", "Box behind"], ["none", "Same"]], ss.hlKind || "color", (v) => (ss.hlKind = v)) : null,
    ss.mode !== "word" && ss.hlKind === "box" ? h("span", { class: "muted small" }, "Box") : null,
    ss.mode !== "word" && ss.hlKind === "box" ? swatches(() => ss.hlBox, (v) => (ss.hlBox = v)) : null,
    ss.mode !== "word" && ss.hlKind !== "none" ? h("span", { class: "muted small" }, ss.hlKind === "box" ? "Word on the box" : "Word colour") : null,
    ss.mode !== "word" && ss.hlKind !== "none" ? swatches(() => (ss.hlKind === "box" ? ss.hlText : ss.hl), (v) => (ss.hlKind === "box" ? (ss.hlText = v) : (ss.hl = v))) : null,
    stSlider("Pop", 0, 0.5, 0.05, () => ss.pop || 0, (v) => (ss.pop = v), (v) => (v ? "+" + Math.round(v * 100) + "%" : "Off")),
    ss.mode === "phrase" ? stSlider("Line length", 10, 60, 1, () => ss.maxChars, (v) => (ss.maxChars = v), (v) => v + " chars") : null,
    st.subWords?.length ? h("button", { class: "btn ghost small", onclick: async () => { if (!(await askConfirm("Re-split the lines? Word fixes you made are lost."))) return; stPush(); st.subs = stGroupSubs(st.subWords); stChanged(true); } }, "Re-split lines") : null,
    h("p", { class: "muted small" }, "Drag the subtitles in the preview to move them (for Shorts, a bit above the middle works best)."));
}
// preview: the line at time t, current word highlighted
function stSubEl(t, SH) {
  const sb = st.subs.find((x) => t >= x.at && t < x.at + x.dur);
  if (!sb) return null;
  const ss = st.subStyle, rel = (t - sb.at) / sb.dur;
  let cur = sb.words.findIndex((w) => rel >= w.a && rel < w.b);
  if (cur < 0) cur = sb.words.reduce((k, w, i) => (w.a <= rel ? i : k), -1);
  const px = (SH * ss.size) / 100;
  const sel = stUi.sel?.kind === "sub";
  // pop: the spoken word grows quickly with a little overshoot, then stays a bit bigger (same curve as the export)
  const popAt = (t0) => { if (!ss.pop) return 1; const p = clamp((t - t0) / 0.16, 0, 1); return 1 + ss.pop * (0.6 * (1 - Math.pow(1 - p, 3)) + 0.5 * Math.sin(p * Math.PI)); };
  const wStart = (i) => (i <= 0 ? sb.at : sb.at + sb.words[i].a * sb.dur);
  const kind = sb.plain || ss.mode === "word" ? "none" : ss.hlKind || "color";
  const spans = sb.words.flatMap((w, i) => {
    const on = i === cur;
    let css = "";
    if (on && kind === "color") css += `color:${ss.hl};`;
    if (on && kind === "box") css += `background:${ss.hlBox};color:${ss.hlText};-webkit-text-stroke:0;text-shadow:none;padding:0 .18em;margin:0 -.18em;border-radius:.12em;`;
    if (!sb.plain && on && ss.pop) css += `font-size:${popAt(wStart(i))}em;line-height:0;`;  // grows and pushes its neighbours aside, like the export
    return [i ? " " : "", h("span", { class: on ? "on" : "", style: css }, subText(w.w))];
  });
  return h("div", { class: `st-sub st-title ${ss.style}${sb.plain ? " st-sub-plain" : ""}${sel ? " sel" : ""}`, style: `left:${ss.x * 100}%;top:${ss.y * 100}%;font-size:${px}px;color:${ss.color};font-family:'${ss.font}';font-weight:${ss.bold ? 900 : 400};--o:${Math.max(1, px / 14)}px;--oc:#000` },
    h("span", {}, ...spans));
}
// export: one title per word-slice so the spoken word lights up
function stSubsToTitles(total) {
  const ss = st.subStyle, out = [];
  for (const sb of st.subs) {
    if (sb.at >= total) continue;
    const ws = sb.words.map((w) => subText(w.w));
    const full = ws.join(" ");
    let off = 0;
    sb.words.forEach((w, i) => {
      const start = i === 0 ? sb.at : sb.at + w.a * sb.dur;
      const end = i + 1 < sb.words.length ? sb.at + sb.words[i + 1].a * sb.dur : sb.at + sb.dur;
      const base = { start, end: Math.min(total, end), pos: "custom", x: ss.x, y: ss.y, size: ss.size, color: ss.color, style: ss.style, font: ss.font, bold: ss.bold,
        outline: "#000000", outlineW: 1, boxColor: "#000000", boxAlpha: 0.6, animIn: "none", animOut: "none" };
      if (end > start + 0.01)
        out.push(sb.plain ? { ...base, text: full } : ss.mode === "word" ? { ...base, text: ws[i], ...(ss.pop ? { hlStart: 0, hlLen: ws[i].length, hlColor: ss.color, hlPop: ss.pop } : {}) }
          : (ss.hlKind || "color") === "none" && !ss.pop ? { ...base, text: full }
          : { ...base, text: full, hlStart: off, hlLen: ws[i].length, hlPop: ss.pop || 0,
              hlColor: ss.hlKind === "box" ? ss.hlText : ss.hlKind === "none" ? ss.color : ss.hl, ...(ss.hlKind === "box" ? { hlBox: ss.hlBox } : {}) });
      off += ws[i].length + 1;
    });
  }
  return out;
}
// drag the subtitles around the preview
document.addEventListener("pointerdown", (e) => {
  const el = e.target.closest?.(".st-sub.sel");
  if (!el || e.button !== 0) return;
  e.preventDefault(); e.stopPropagation();
  stPush();
  const stage = $("#stStage").getBoundingClientRect(), ss = st.subStyle;
  const p0 = { x: e.clientX, y: e.clientY, sx: ss.x, sy: ss.y };
  const mv = (ev) => {
    ss.x = clamp(p0.sx + (ev.clientX - p0.x) / stage.width, 0, 1);
    ss.y = clamp(p0.sy + (ev.clientY - p0.y) / stage.height, 0, 1);
    if (Math.abs(ss.x - 0.5) < 0.012) ss.x = 0.5;
    stPaint();
  };
  window.addEventListener("pointermove", mv, { signal: stSession?.controller.signal });
  window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true, signal: stSession?.controller.signal });
}, true);

// ---------------- beat sync ----------------
// tempo + beat grid from the song's waveform (onset strength -> autocorrelation -> phase), then nudged onto real hits
function stBeats(m) {
  const key = `${m.src}|${m.from}|${m.dur}|${m.at}`;
  stUi.beatMemo ??= new Map();
  const hit = stUi.beatMemo.get(key);
  if (hit) return hit;
  const b = stBeatsRaw(m);
  if (b) { if (stUi.beatMemo.size > 40) stUi.beatMemo.clear(); stUi.beatMemo.set(key, b); }
  return b;
}
function stBeatsRaw(m) {
  const p = stPeaks(m.src);
  if (!p || !p.streams[0]) return null;
  const r = p.rate, e = p.streams[0];
  const i0 = Math.max(0, Math.floor(m.from * r)), i1 = Math.min(e.length, Math.ceil((m.from + m.dur) * r));
  if (i1 - i0 < r * 4) return null;
  const on = new Float32Array(i1 - i0);
  for (let i = i0 + 1; i < i1; i++) on[i - i0] = Math.max(0, (e[i] / 255) ** 2 - (e[i - 1] / 255) ** 2);
  const ac = (lag) => { let s = 0; for (let i = 0; i + lag < on.length; i++) s += on[i] * on[i + lag]; return s / (on.length - lag); };
  let best = 0, bestLag = 0;
  const lo = Math.floor((60 * r) / 180), hi = Math.ceil((60 * r) / 70);
  const vals = [];
  for (let lag = lo; lag <= hi; lag++) { const v = ac(lag); vals[lag] = v; if (v > best) { best = v; bestLag = lag; } }
  if (!bestLag) return null;
  // sub-sample lag (parabola through the peak)
  const a = vals[bestLag - 1] ?? best, c = vals[bestLag + 1] ?? best;
  const lag = bestLag + (a - c) / (2 * (a - 2 * best + c) || 1) * 1;
  let bestPh = 0, bestSum = -1;
  for (let ph = 0; ph < lag; ph += 0.5) {
    let sum = 0;
    for (let x = ph; x < on.length; x += lag) sum += on[Math.round(x)] || 0;
    if (sum > bestSum) { bestSum = sum; bestPh = ph; }
  }
  const beats = [];
  for (let x = bestPh; x < on.length; x += lag) {
    let k = Math.round(x), bk = k;
    for (let d = -2; d <= 2; d++) if ((on[k + d] || 0) > (on[bk] || 0)) bk = k + d;
    beats.push(m.at + bk / r);
  }
  return { bpm: Math.round((60 * r) / lag), beats };
}
// Re-time every clip so each cut lands on a beat: each clip becomes a whole number of beats long
// (closest to how long it is now), trimmed around its kill so the action stays in.
function stCutToBeat(m, every) {
  const b = stBeats(m);
  if (!b) return null;
  const grid = b.beats.filter((_, i) => i % every === 0);
  const unit = (grid[1] - grid[0]) || 0.5;
  stPush();
  let moved = 0;
  for (let i = 0; i + 1 < st.clips.length; i++) {
    const L = stTimes(), c = st.clips[i];
    if (c.freeze > 0) continue;
    const start = L.start[i], cut = start + L.dur[i] - L.tr[i];
    if (cut > grid[grid.length - 1] + unit * 0.75) break;  // past the end of the song: leave the rest alone
    // the beat nearest the current cut, but at least one beat after the clip starts
    const cands = grid.filter((t) => t > start + Math.max(0.5, unit * 0.9));
    if (!cands.length) break;
    const sorted = [...cands].sort((p, q) => Math.abs(p - cut) - Math.abs(q - cut));
    const per = srcPer(c), kill = stKills(c).find((k) => k >= c.in && k <= c.out);
    for (const tgt of sorted) {
      const len = (tgt - start + L.tr[i]) * per;  // source seconds needed
      if (len > c.dur - 0.01) continue;           // the clip isn't that long: try the next nearest beat
      // keep the kill (or the middle) where it sits in the clip, slide the window around it
      const anchor = kill ?? (c.in + c.out) / 2;
      const fr = clamp((anchor - c.in) / Math.max(0.01, c.out - c.in), 0.15, 0.85);
      let nIn = anchor - fr * len;
      nIn = clamp(nIn, 0, c.dur - len);
      if (Math.abs(nIn - c.in) > 0.001 || Math.abs(nIn + len - c.out) > 0.001) moved++;
      c.in = nIn; c.out = nIn + len;
      break;
    }
  }
  stChanged(true);
  return { bpm: b.bpm, moved };
}
function stBeatPanel(m) {
  const out = h("div", { class: "muted small" }, "Finds the song's beat so cuts can land on it.");
  stUi.beatEvery ??= 2;
  const get = () => {
    const b = stBeats(m);
    if (!b) { out.textContent = stPeaks(m.src) ? "Couldn't find a steady beat in this part of the song." : "Reading the song… try again in a moment."; return null; }
    return { ...b, use: b.beats.filter((_, i) => i % stUi.beatEvery === 0) };
  };
  const bpm = stBeats(m)?.bpm;
  if (bpm) out.textContent = `~${bpm} BPM. The ticks on the song are its beats (bright = start of a bar).`;
  return panel("Beat sync",
    out,
    h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Cut every"),
      ...[[1, "beat"], [2, "2 beats"], [4, "bar (4)"]].map(([n, l]) => h("button", { class: "btn ghost small" + (stUi.beatEvery === n ? " on" : ""), onclick: (e) => { stUi.beatEvery = n; e.target.parentElement.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === e.target)); } }, l))),
    h("button", { class: "btn", onclick: () => {
      if (st.clips.length < 2) return toast("Cutting to the beat changes where clips switch. Add more clips first.");
      const r = stCutToBeat(m, stUi.beatEvery);
      if (!r) return get();
      toast(`~${r.bpm} BPM · ${r.moved} clip(s) re-timed so every cut hits the beat`, 3500);
    } }, "🥁 Cut to the beat"),
    h("p", { class: "muted small" }, "Every clip switch lands on a beat. Clips are trimmed around their kill so the action stays in."),
    h("span", { class: "muted small" }, "On every beat"),
    stSlider("Zoom pulse", 0, 1, 0.05, () => m.pulse || 0, (v) => { m.pulse = v; stUi.pulseKey = null; }, (v) => (v ? Math.round(v * 100) : "off")),
    stSlider("Flash", 0, 1, 0.05, () => m.beatFlash || 0, (v) => { m.beatFlash = v; stUi.pulseKey = null; }, (v) => (v ? Math.round(v * 100) : "off")),
    stSlider("Camera kick", 0, 1, 0.05, () => m.beatShake || 0, (v) => { m.beatShake = v; stUi.pulseKey = null; }, (v) => (v ? Math.round(v * 100) : "off")),
    h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Effects on"),
      ...[[1, "every beat"], [2, "every 2"], [4, "every bar"]].map(([n, l]) => h("button", { class: "btn ghost small" + ((m.pulseEvery || 1) === n ? " on" : ""), onclick: () => { stPush(); m.pulseEvery = n; stUi.pulseKey = null; stChanged(true); } }, l))),
    h("div", { class: "st-row" },
      h("button", { class: "btn ghost small", onclick: () => {
        const b = get(); if (!b) return;
        stPush();
        st.markers = st.markers.filter((x) => !x.beat);
        for (const t of b.use) if (t < stTotal()) st.markers.push({ id: uid(), t: Math.round(t * 1000) / 1000, label: "", beat: true });
        stChanged(true);
        toast(`~${b.bpm} BPM · ${b.use.length} beat markers (↑ ↓ jumps between them)`, 3500);
      } }, "Add beat markers"),
      h("button", { class: "btn ghost small", title: "Only nudges each clip's end onto the nearest beat (up to 2 s)", onclick: () => {
        const b = get(); if (!b) return;
        if (st.clips.length < 2) return toast("Snapping moves the cuts between clips. Add more clips first.");
        stPush();
        let moved = 0;
        for (let i = 0; i + 1 < st.clips.length; i++) {
          const L = stTimes(), cut = L.start[i] + L.dur[i] - L.tr[i];
          let tgt = b.use.reduce((best, t) => (Math.abs(t - cut) < Math.abs(best - cut) ? t : best), Infinity);
          if (!isFinite(tgt) || Math.abs(tgt - cut) > 2) continue;
          const c = st.clips[i], per = srcPer(c);
          const nOut = clamp(c.out + (tgt - cut) * per, c.in + 0.3, c.dur);
          if (Math.abs(nOut - c.out) > 0.001) { c.out = nOut; moved++; }
        }
        stChanged(true);
        toast(`~${b.bpm} BPM · ${moved} cut(s) moved onto the beat`, 3500);
      } }, "Snap cuts to the beat")),
    h("button", { class: "linkbtn small", onclick: () => { stPush(); st.markers = st.markers.filter((x) => !x.beat); stChanged(true); } }, "Remove beat markers"));
}

// ---------------- auto-edit ----------------
// The moments worth keeping in a set of clips: a few seconds around each kill / marker, with
// moments that touch merged. Each part counts its kills (a 3K window scores 3).
async function stHighlightParts(src, opt) {
  const parts = [];
  for (const c of src) {
    const evs = (clips.find((x) => x.path === c.path)?.events || []).filter((e) => (opt.kills && e.type === "kill") || (opt.marks && e.type === "mark")).map((e) => e.t).sort((a, b) => a - b);
    if (!evs.length) continue;
    const info = await probeMedia(c.path, "video");
    if (!info?.dur) continue;
    let cur = null;
    for (const t of evs) {
      const a = Math.max(0, t - opt.before), b = Math.min(info.dur, t + opt.after);
      if (cur && a <= cur.b + 0.5) { cur.b = Math.max(cur.b, b); cur.score++; }
      else { if (cur) parts.push(cur); cur = { path: c.path, name: c.name, dur: info.dur, a, b, score: 1 }; }
    }
    if (cur) parts.push(cur);
  }
  return parts;
}
function stClipSources(opt) {
  const today = new Date().toDateString();
  return {
    timeline: () => st.clips.map((c) => ({ path: c.src, name: c.name })),
    starred: () => clips.filter((c) => c.starred),
    today: () => clips.filter((c) => new Date(c.modified * 1000).toDateString() === today),
    all: () => clips.slice(0, 200),
  }[opt.from]?.() || [];
}
function stAutoEditDialog() {
  const opt = stUi.autoOpt ??= { from: st.clips.length ? "timeline" : "starred", kills: true, marks: true, before: 2.5, after: 1.5, flash: true, punch: false, trans: true, feed: false };
  const body = h("div", { class: "st-exp" });
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg) dlg.remove(); } }, h("div", { class: "st-modal" }, h("h2", {}, "⚡ Auto-edit"), body));
  const chk = (k, l, d) => h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: opt[k], onchange: (e) => (opt[k] = e.target.checked) }), h("span", {}, l, d ? h("small", {}, d) : null));
  const num = (k, l) => h("label", { class: "st-row" }, h("span", { class: "muted small", style: "min-width:120px" }, l),
    h("input", { type: "number", min: 0.5, max: 15, step: 0.5, value: opt[k], style: "width:70px", onchange: (e) => (opt[k] = clamp(Number(e.target.value) || 1, 0.5, 15)) }), h("span", { class: "muted small" }, "s"));
  body.append(
    h("p", { class: "muted small" }, "Builds a highlight video from the moments CS2 auto-clipping and your marker hotkey saved: it keeps a few seconds around each one and drops the rest."),
    h("h4", {}, "Clips"),
    h("div", { class: "seg wide" }, [["timeline", "On the timeline"], ["starred", "Starred"], ["today", "Today"], ["all", "All"]].map(([v, l]) =>
      h("button", { class: opt.from === v ? "on" : "", onclick: (e) => { opt.from = v; e.target.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.target)); } }, l))),
    h("h4", {}, "Keep"), chk("kills", "Kills"), chk("marks", "Your markers (mark hotkey)"),
    num("before", "Seconds before"), num("after", "Seconds after"),
    h("h4", {}, "Extras"), chk("flash", "White flash on kills"), chk("punch", "Punch-in zoom on kills"), chk("trans", "Quick cross dissolve between moments"), chk("feed", "Kill-feed line on every kill"),
    h("div", { class: "st-row end" },
      h("button", { class: "btn ghost", onclick: () => dlg.remove() }, "Cancel"),
      h("button", { class: "btn", onclick: async () => {
        const src = stClipSources(opt);
        if (!src.length) return toast("No clips there");
        const parts = await stHighlightParts(src, opt);
        if (!parts.length) return toast("No kills or markers found in those clips", 4000);
        if (st.clips.length && !(await askConfirm(`Replace the timeline with ${parts.length} highlight moment(s)?`))) return;
        stPush();
        st.clips = parts.map((p) => {
          const c = mkClip(p.path, p.name, p.dur, p.a, p.b);
          c.fx.flash = opt.flash; c.fx.punch = opt.punch;
          return c;
        });
        if (opt.trans) st.clips.slice(0, -1).forEach((c) => (c.tr = { type: "dissolve", dur: 0.3, ease: "inout" }));
        st.titles = st.titles.filter((t) => t.style !== "killfeed");
        stUi.sel = null;
        stChanged(true);
        if (opt.feed) stAutoKillfeed();
        stAttachWebcams();
        dlg.remove();
        toast(`Auto-edit: ${parts.length} moment(s), ${fmtT(stTotal())} long`, 3500);
      } }, "Build highlight video")));
  document.body.append(dlg);
}

// ---------------- one-click montage ----------------
// Your kills + a song: cuts around every recorded kill, orders the moments, lands every cut on
// the beat and adds beat effects. Everything it makes is normal timeline stuff you can tweak after.
const ST_MONTAGE_STYLES = {
  hype: { label: "Hype", note: "Zoom pulse and camera kick on the beat, white flash and punch-in on kills.", pulse: 0.35, shake: 0.3, flash: 0, killFlash: true, punch: true, trans: null },
  smooth: { label: "Smooth", note: "Soft cross dissolves, a gentle pulse, a flash on kills.", pulse: 0.15, shake: 0, flash: 0, killFlash: true, punch: false, trans: 0.25 },
  clean: { label: "Clean", note: "Just the cuts on the beat. Add your own effects after.", pulse: 0, shake: 0, flash: 0, killFlash: false, punch: false, trans: null },
};
function stMontageDialog() {
  const opt = stUi.montageOpt ??= { from: "starred", kills: true, marks: true, before: 2, after: 1.2, order: "build", every: 2, style: "hype", fit: true, song: null };
  if (opt.from === "timeline" && !st.clips.length) opt.from = "starred";
  const body = h("div", { class: "st-exp" });
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg && !busy) dlg.remove(); } }, h("div", { class: "st-modal" }, h("h2", {}, "🎬 Make a montage"), body));
  let busy = false;
  const seg = (key, items, onPick) => h("div", { class: "seg wide" }, items.map(([v, l]) =>
    h("button", { class: opt[key] === v ? "on" : "", onclick: (e) => { opt[key] = v; e.target.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.target)); onPick?.(); } }, l)));
  const chk = (k, l, d) => h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: opt[k], onchange: (e) => (opt[k] = e.target.checked) }), h("span", {}, l, d ? h("small", {}, d) : null));
  const songName = h("span", { class: "muted small" });
  const projectSongs = [...new Map(st.music.filter((m) => (m.track || "music") === "music").map((m) => [m.src, m])).values()];
  if (!opt.song && projectSongs.length) opt.song = { src: projectSongs[0].src, name: projectSongs[0].name };
  const showSong = () => (songName.textContent = opt.song ? "♪ " + opt.song.name : "No song picked yet");
  showSong();
  const styleNote = h("p", { class: "muted small" });
  const showStyle = () => (styleNote.textContent = ST_MONTAGE_STYLES[opt.style].note);
  showStyle();
  const status = h("p", { class: "muted small" });
  const go = h("button", { class: "btn" }, "Make my montage");
  body.append(
    h("p", { class: "muted small" }, "Picks the moments around your kills, puts them to a song and cuts on the beat. You can change anything after; Undo takes it all back."),
    h("h4", {}, "Clips"),
    seg("from", [["starred", "Starred"], ["today", "Today"], ["all", "All"], ...(st.clips.length ? [["timeline", "On the timeline"]] : [])]),
    chk("marks", "Also use your markers (mark hotkey)"),
    h("h4", {}, "Song"),
    h("div", { class: "st-row" }, songName,
      h("button", { class: "btn ghost small", onclick: async () => {
        const p = await invoke("pick_media", { kind: "audio" });
        if (p) { opt.song = { src: p, name: p.split(/[\\/]/).pop().replace(/\.[^.]+$/, "") }; showSong(); }
      } }, "Choose a song…"),
      ...projectSongs.filter((m) => m.src !== opt.song?.src).slice(0, 3).map((m) => h("button", { class: "btn ghost small", onclick: () => { opt.song = { src: m.src, name: m.name }; showSong(); } }, "♪ " + m.name))),
    h("p", { class: "muted small" }, "Only use music you have the rights to, or YouTube / TikTok may mute the video."),
    h("h4", {}, "Order"),
    seg("order", [["build", "Build up to the best"], ["best", "Best first"], ["time", "As it happened"]]),
    h("h4", {}, "Cut on"),
    seg("every", [[1, "Every beat"], [2, "Every 2 beats"], [4, "Every bar"]]),
    h("h4", {}, "Style"),
    seg("style", Object.entries(ST_MONTAGE_STYLES).map(([k, v]) => [k, v.label]), showStyle), styleNote,
    chk("fit", "Fit it to the song", "Ends with the song: the weakest moments are left out if there are too many."),
    status,
    h("div", { class: "st-row end" },
      h("button", { class: "btn ghost", onclick: () => { if (!busy) dlg.remove(); } }, "Cancel"), go));
  go.onclick = async () => {
    if (busy) return;
    if (!opt.song) return toast("Pick a song first: the cuts follow its beat.");
    if (st.trackLocks?.clip || st.trackLocks?.["music:music"]) return toast("Unlock the Video and Music tracks first.");
    const src = stClipSources(opt);
    if (!src.length) return toast(opt.from === "starred" ? "No starred clips yet. Star some, or pick Today / All." : "No clips there");
    busy = true; go.disabled = true;
    let made = false;
    try { made = await stBuildMontage(opt, src, (msg) => (status.textContent = msg)); }
    catch (e) { status.textContent = ""; toast("Couldn't make the montage: " + e, 6000); }
    finally { busy = false; go.disabled = false; }
    if (made) dlg.remove();
  };
  document.body.append(dlg);
}

// returns true once the montage is on the timeline
async function stBuildMontage(opt, src, say) {
  const style = ST_MONTAGE_STYLES[opt.style] || ST_MONTAGE_STYLES.hype;
  say("Finding your kills…");
  const parts = await stHighlightParts(src, { kills: true, marks: opt.marks, before: opt.before, after: opt.after });
  if (!parts.length) { say(""); toast("No kills or markers found in those clips. They come from CS2 auto-clipping and the mark hotkey.", 5000); return false; }
  const songDur = await probeDur(opt.song.src, "audio");
  if (!songDur) { say(""); toast("Couldn't read that song", 4000); return false; }
  if ((st.clips.length || st.music.some((m) => (m.track || "music") === "music")) &&
      !(await askConfirm(`Replace the timeline and music with a montage of ${parts.length} moment(s)?`))) { say(""); return false; }
  // order: as it happened (by clip date + time), or by how many kills each moment has
  const when = new Map(clips.map((c) => [c.path, c.modified || 0]));
  const timeOrder = (a, b) => (when.get(a.path) || 0) - (when.get(b.path) || 0) || a.a - b.a;
  parts.sort(timeOrder);
  if (opt.order === "best") parts.sort((a, b) => b.score - a.score || timeOrder(a, b));
  if (opt.order === "build") parts.sort((a, b) => a.score - b.score || timeOrder(a, b));
  const score = new Map();

  stPush();
  const base = stUi.undo.length;  // the montage is one undo step, whatever the helpers push
  stStop();
  st.clips = parts.map((p) => {
    const c = mkClip(p.path, p.name, p.dur, p.a, p.b);
    c.fx.flash = style.killFlash; c.fx.punch = style.punch;
    c.vol = 75;  // the song leads; shots and callouts still come through
    score.set(c.id, p.score);
    return c;
  });
  st.music = st.music.filter((m) => (m.track || "music") !== "music");
  const song = { id: uid(), src: opt.song.src, name: opt.song.name, track: "music", at: 0, from: 0, srcDur: songDur, dur: songDur, vol: 85, fadeIn: 0, fadeOut: 2,
    pulse: style.pulse, beatFlash: style.flash, beatShake: style.shake, pulseEvery: opt.every };
  st.music.push(song);
  st.titles = st.titles.filter((t) => t.style !== "killfeed");
  stUi.sel = null; stUi.pulseKey = null;
  stChanged(true);

  // the beat comes from the song's waveform, which the recorder reads in the background
  say("Listening to the song for its beat…");
  const t0 = performance.now();
  while (!stPeaks(song.src) && !stUi.peaks.get(song.src)?.done && performance.now() - t0 < 90000) {
    await new Promise((r) => setTimeout(r, 400));
    if (!stSession) return false;
  }
  const cut = () => { stCutToBeat(song, opt.every); while (stUi.undo.length > base) stUi.undo.pop(); };
  let bpm = 0;
  if (stBeats(song)) {
    say("Cutting on the beat…");
    cut();
    bpm = stBeats(song)?.bpm || 0;
    // too long for the song: drop the weakest moments (keeping the order), then re-cut
    if (opt.fit) {
      while (st.clips.length > 1 && stTotal() > songDur + 0.05) {
        // the weakest moment goes; on a tie, the earliest one in a build-up, otherwise the latest
        let drop = 0;
        for (let i = 1; i < st.clips.length; i++) {
          const si = score.get(st.clips[i].id) || 0, sd = score.get(st.clips[drop].id) || 0;
          if (si < sd || (si === sd && opt.order !== "build")) drop = i;
        }
        st.clips.splice(drop, 1);
        cut();
      }
    }
  } else toast("Couldn't find a steady beat in that song, so the cuts aren't on the beat. Try another song or cut manually.", 6000);
  if (style.trans) st.clips.slice(0, -1).forEach((c) => (c.tr = { type: "dissolve", dur: style.trans, ease: "inout" }));
  const total = stTotal();
  song.dur = Math.min(songDur, total);
  song.fadeOut = Math.min(2, song.dur / 4);
  st.fadeEnd = Math.min(1, total / 10);
  stUi.pulseKey = null;
  stChanged(true);
  await stAttachWebcams({ noUndo: true });  // the webcams are part of the montage: one Undo takes it all back
  say("");
  toast(`Montage: ${st.clips.length} moment(s), ${fmtT(total)}${bpm ? ` · ~${bpm} BPM, every cut on the beat` : ""}. Press Space to watch it.`, 5000);
  return true;
}

// ---------------- effect regions (A -> B) ----------------
const ST_FXR_PRESETS = [
  ["Chromatic recoil", { kf: { chroma: [[0, 0], [0.13, 0.85], [0.45, 0]], shake: [[0, 0.6], [0.4, 0]], zoom: [[0, 1.12], [0.6, 1]] } }, "Animated"],
  ["Neon surges", { kf: { glow: [[0, 0], [0.22, 0.8], [0.45, 0.18], [0.65, 0.65], [1, 0]], colorPop: [[0, 0], [0.45, 0.95], [1, 0]] }, popHue: 300 }, "Animated"],
  ["Tape recovery", { kf: { glitch: [[0, 0.9], [0.28, 0.2], [0.5, 0]], vhs: [[0, 1], [0.45, 0.65], [1, 0]], pixelate: [[0, 0.6], [0.33, 0]] } }, "Animated"],
  ["Lens snap", { kf: { blur: [[0, 0.65], [0.3, 0]], sharpen: [[0, 0], [0.35, 0.65], [1, 0]], zoomBlur: [[0, 0.5], [0.3, 0]] } }, "Animated"],
  ["Impact punch", { kf: { zoom: [[0, 1], [0.12, 1.28], [0.65, 1]], lightFlash: [[0, 0], [0.12, 0.54], [0.4, 0]] } }, "Animated"],
  ["Rack focus", { blur: 0.65, glow: 0.3, kf: { strength: [[0, 1], [0.48, 0], [1, 0]] } }, "Animated"],
  ["Crash zoom", { zoomBlur: 0.55, kf: { zoom: [[0, 1], [0.42, 1.52], [0.72, 1.52], [1, 1]], strength: [[0, 0.25], [0.42, 1], [1, 0]] } }, "Animated"],
  ["Side sweep", { zoomBlur: 0.3, kf: { zoom: [[0, 1.3], [0.8, 1.3], [1, 1]], panX: [[0, -1], [0.8, 1]] } }, "Animated"],
  ["Signal dropout", { glitch: 0.7, pixelate: 0.35, chroma: 0.45, kf: { strength: [[0, 0], [0.18, 1], [0.34, 0], [0.52, 0.8], [0.78, 0]] } }, "Animated"],
  ["Afterimage", { motionBlur: 0.7, glow: 0.3, kf: { strength: [[0, 0], [0.24, 0.95], [1, 0]] } }, "Animated"],
  ["Light sweep", { glow: 0.45, temp: 0.35, kf: { strength: [[0, 0], [0.4, 1], [1, 0]], lightFlash: [[0, 0], [0.4, 0.45], [0.75, 0]] } }, "Animated"],
  ["Neon noir", { sat: 0.86, contrast: 1.23, splitAmt: 0.72, splitSh: "#443390", splitHi: "#ff65a7", glow: 0.43, vignette: 0.48 }, "Color & Light"],
  ["Cold steel", { temp: -0.5, sat: 0.68, contrast: 1.25, sharpen: 0.28, vignette: 0.25 }, "Color & Light"],
  ["Arcade bloom", { sat: 1.36, contrast: 1.1, glow: 0.52, posterize: 0.45, chroma: 0.22 }, "Distortion"],
  ["Camera shake", { shake: 0.7, chroma: 0.4, rampIn: 0.05, rampOut: 0.3 }, "Motion"],
  ["Glitch hit", { glitch: 0.8, chroma: 0.3, rampIn: 0.02, rampOut: 0.2 }, "Distortion"],
  ["Rush", { zoomBlur: 0.7, zoom: 1.15, rampIn: 0.15, rampOut: 0.3 }, "Motion"],
  ["Smooth trail", { motionBlur: 0.7, glow: 0.4, rampIn: 0.3, rampOut: 0.3 }, "Motion"],
  ["Retro tape", { vhs: 0.8, sat: 0.85, rampIn: 0.1, rampOut: 0.1 }, "Distortion"],
  ["Red only", { colorPop: 1, popHue: 0, rampIn: 0.2, rampOut: 0.2 }, "Color & Light"],
  ["Zoom in", { zoom: 1.35, rampIn: 0.4, rampOut: 0.4 }, "Motion"],
  ["Flashbang", { exposure: 2, glow: 0.6, rampIn: 0.05, rampOut: 1.2 }, "Color & Light"],
  ["B&W moment", { sat: 0, contrast: 1.25, vignette: 0.5 }, "Color & Light"],
  ["Dreamy", { blur: 0.25, glow: 0.7, vignette: 0.4, sat: 1.2 }, "Color & Light"],
  ["Intense", { contrast: 1.3, sat: 1.4, vignette: 0.6, sharpen: 0.4, chroma: 0.3 }, "Color & Light"],
  ["Cinematic bars", { letterbox: 0.8, contrast: 1.1, grain: 0.3, rampIn: 0.4, rampOut: 0.4 }, "Color & Light"],
  ["Old film", { grain: 0.7, sat: 0.3, vignette: 0.6, contrast: 1.15, temp: 0.3 }, "Color & Light"],
  ["Whip zoom", { zoom: 1.45, panX: 0.65, zoomBlur: 0.42, rampIn: 0.12, rampOut: 0.45 }, "Motion"],
  ["Handheld drift", { shake: 0.25, zoom: 1.08, rampIn: 0.5, rampOut: 0.5 }, "Motion"],
  ["Signal tear", { glitch: 0.65, vhs: 0.45, chroma: 0.45, rampIn: 0.04, rampOut: 0.2 }, "Distortion"],
  ["Soft focus", { blur: 0.38, glow: 0.48, rampIn: 0.3, rampOut: 0.45 }, "Color & Light"],
  ["Impact flash", { lightFlash: 0.7, rampIn: 0.02, rampOut: 0.35 }, "Color & Light"],
  ["Teal shadows", { splitAmt: 0.55, splitSh: "#167e92", splitHi: "#f4b179", contrast: 1.12, vignette: 0.28 }, "Color & Light"],
  ["Suspense creep", {
    vignette: 0.55, sat: 0.77,
    kf: { zoom: [[0, 1], [0.8, 1.18], [1, 1]], strength: [[0, 0], [0.25, 1], [0.85, 1], [1, 0]] },
  }, "Animated"],
  ["Double take", {
    kf: { zoom: [[0, 1], [0.16, 1.19], [0.35, 1], [0.53, 1.27], [0.86, 1]],
      zoomBlur: [[0, 0], [0.09, 0.3], [0.2, 0], [0.47, 0.5], [0.62, 0]] },
  }, "Animated"],
  ["Pixel dissolve", {
    kf: { pixelate: [[0, 0], [0.35, 0.22], [0.65, 0.9], [1, 0]],
      posterize: [[0, 0], [0.65, 0.78], [1, 0]], chroma: [[0, 0], [0.66, 0.28], [1, 0]] },
  }, "Animated"],
  ["Vertigo", { zoom: 1.28, zoomBlur: 0.32, panY: -0.35, vignette: 0.42, rampIn: 0.55, rampOut: 0.4 }, "Motion"],
  ["8-bit palette", { pixelate: 0.36, posterize: 0.83, sat: 1.25, contrast: 1.15, rampIn: 0.16, rampOut: 0.16 }, "Distortion"],
  ["Golden hour", { temp: 0.42, hi: -0.18, sh: 0.12, glow: 0.23, splitAmt: 0.32, splitSh: "#7f5471", splitHi: "#ffd087" }, "Color & Light"],
  ["Bleach bypass", { sat: 0.38, contrast: 1.34, hi: 0.12, sh: -0.22, grain: 0.26 }, "Color & Light"],
  ["Moonlit", { temp: -0.42, exposure: -0.25, sat: 0.67, splitAmt: 0.48, splitSh: "#304d88", splitHi: "#b6daf2", vignette: 0.36 }, "Color & Light"],
  ["Censor", { pixelate: 0.8, rampIn: 0, rampOut: 0 }, "Utility"],
];

const ST_MY_FX_KEY = "ezgg.studio.fxPresets";
function stReadFxPresets() {
  try {
    const presets = JSON.parse(localStorage.getItem(ST_MY_FX_KEY) || "[]");
    if (!Array.isArray(presets)) return [];
    return presets.filter((entry) => Array.isArray(entry) && typeof entry[0] === "string"
      && entry[1] && typeof entry[1] === "object" && !Array.isArray(entry[1]));
  } catch { return []; }
}
function stFxPresets() {
  return [...ST_FXR_PRESETS, ...stReadFxPresets().map(([name, settings]) => [name, settings, "My presets"])];
}
function stUpdateFxPreset(name, region) {
  const presets = stReadFxPresets().filter(([saved]) => saved !== name);
  if (region) presets.push([name, Object.fromEntries(Object.keys(ST_FXR0).map((key) => [key, region[key] ?? ST_FXR0[key]]))]);
  try { localStorage.setItem(ST_MY_FX_KEY, JSON.stringify(presets)); }
  catch { return toast("Studio couldn't save your presets on this device."); }
  stRenderBin();
  stRenderInspector();
}
function stSetFlag(which) {
  // a selected effect region: A / B move its start / end to the playhead
  const sel = stUi.sel?.kind === "fxr" ? stSelItem() : null;
  if (sel) {
    const t = stUi.t, end = sel.at + sel.dur;
    if (which === "A") { if (t >= end - 0.1) return toast("A has to be before B (the region's end)"); stPush(); sel.dur = end - t; sel.at = t; }
    else { if (t <= sel.at + 0.1) return toast("B has to be after A (the region's start)"); stPush(); sel.dur = t - sel.at; }
    stChanged(true);
    return toast(`Region now ${fmtT(sel.at)} → ${fmtT(sel.at + sel.dur)}`, 1800);
  }
  stUi["mark" + which] = Math.round(stUi.t * 100) / 100;
  if (stUi.markA != null && stUi.markB != null && stUi.markB < stUi.markA) [stUi.markA, stUi.markB] = [stUi.markB, stUi.markA];
  stDrawTimeline();
  stRenderInspector();
  toast(`Flag ${which} at ${fmtT(stUi.t)}${stUi.markA != null && stUi.markB != null ? " · now press ✦ Add effect A→B" : ""}`, 1800);
}
// fromClip: the clip whose panel the button was pressed in. Its zoom / colour / effects move into the region
// (that's what "only for part of the video" means), and the rest of the clip goes back to normal.
// an FX block from a preset, dropped at time t (2 s long, or until the end of the video)
// Built-in animated presets use normalized times so their motion fits any block.
function stFxPresetSettings(settings, category, duration) {
  const copy = structuredClone(settings || {});
  if (category === "Animated") {
    copy.rampIn = copy.rampOut = 0;
    for (const keys of Object.values(copy.kf)) for (const key of keys) key[0] *= duration;
  }
  return copy;
}
function stDropPreset(name, t, layer, category, target = "") {
  if (!st.clips.length) return toast("Add a clip first");
  const preset = name ? stFxPresets().find(([l, , group]) => l === name && (!category || group === category)) : null;
  if (name && !preset) return toast("That preset is no longer available.");
  const overlay = target ? st.overlays.find((o) => o.id === target && o.kind !== "image") : null;
  if (target && !overlay) return toast("Choose an available video overlay.");
  const start = overlay?.at ?? 0, end = Math.min(stTotal(), overlay ? overlay.at + overlay.dur : Infinity);
  if (end - start <= 0.02) return toast("The effect target has no visible time.");
  const a = clamp(t, start, Math.max(start, end - 0.3)), b = Math.min(end, a + 2);
  const busy = (n) => st.fxr.some((x) => (x.layer || 1) === n && x.at < b && x.at + x.dur > a);
  const targetLayer = layer || (!busy(1) && !st.trackLocks?.["fxr:1"] ? 1 : !busy(2) && !st.trackLocks?.["fxr:2"] ? 2 : !st.trackLocks?.["fxr:1"] ? 1 : 2);
  if (st.trackLocks?.["fxr:" + targetLayer]) return toast("That Effects track is locked. Unlock it before adding effects.");
  stPush();
  const r = { id: uid(), at: a, dur: b - a, layer: targetLayer, ...ST_FXR0, ...stFxPresetSettings(preset?.[1], preset?.[2], b - a), ...(target ? { targetOverlay: target } : {}) };
  st.fxr.push(r);
  stUi.sel = { kind: "fxr", id: r.id };
  stChanged(true);
}
function stAddFxRegion(preset, fromClip, overlay) {
  let a = stUi.markA, b = stUi.markB;
  if (a == null || b == null || b - a < 0.1) {
    if (overlay) { a = clamp(stUi.t, overlay.at, Math.max(overlay.at, overlay.at + overlay.dur - 0.1)); b = Math.min(a + 3, overlay.at + overlay.dur); }
    else if (!fromClip) { a = stUi.t; b = Math.min(stUi.t + 3, Math.max(stUi.t + 1, stTotal())); }
    else return toast("Set A and B first: move the playhead to the start and press ⚑ Set A (or I), then to the end and press ⚑ Set B (or O).", 5000);
  }
  if (overlay) {
    a = Math.max(a, overlay.at);
    b = Math.min(b, overlay.at + overlay.dur);
    if (b - a <= 0.02) return toast("Place the FX block within the overlay on the timeline.");
  }
  const busy = (n) => st.fxr.some((x) => (x.layer || 1) === n && x.at < b && x.at + x.dur > a);
  const layer = !busy(1) && !st.trackLocks?.["fxr:1"] ? 1 : !busy(2) && !st.trackLocks?.["fxr:2"] ? 2 : !st.trackLocks?.["fxr:1"] ? 1 : !st.trackLocks?.["fxr:2"] ? 2 : 0;
  if (!layer) return toast("Both Effects tracks are locked. Unlock one before adding an effect region.");
  stPush();
  const moved = {};
  if (fromClip) {
    const c = stClipDefaults(fromClip), k = c.color, f = c.fx;
    if (c.zoom > 1.001 || c.panX !== 0.5 || c.panY !== 0.5) { Object.assign(moved, { zoom: c.zoom, panX: (c.panX - 0.5) * 2, panY: (c.panY - 0.5) * 2 }); c.zoom = 1; c.panX = c.panY = 0.5; }
    const col = { exposure: k.exposure, temp: k.temp, tint: k.tint, hi: k.hi, sh: k.sh, vib: k.vib, contrast: c.contrast, sat: c.sat, splitSh: k.splitSh, splitHi: k.splitHi, splitAmt: k.splitAmt, look: k.look };
    if (!stGradeIdentity(c)) { Object.assign(moved, col); stApplyLook(c, "none"); }
    const fx = {};
    for (const n of ST_FXKEYS) if (f[n]) { fx[n] = f[n]; f[n] = 0; }
    if (fx.colorPop) fx.popHue = f.popHue;
    Object.assign(moved, fx);
  }
  const r = { id: uid(), at: a, dur: b - a, layer, ...ST_FXR0, ...(preset || {}), ...moved, ...(overlay ? { targetOverlay: overlay.id } : {}) };
  st.fxr.push(r);
  stUi.markA = stUi.markB = null;
  stUi.sel = { kind: "fxr", id: r.id };
  stChanged(true);
  toast(Object.keys(moved).length ? `Your settings now only apply from ${fmtT(a)} to ${fmtT(b)} (purple block on the FX track).` :
    `Effect region ${fmtT(a)} → ${fmtT(b)} added. Pick a preset or move the sliders on the right.`, 4500);
}
// the clip as it should look at time t, with any effect regions on top (same maths as the export)
function stRegionValue(region, key, localTime) {
  const [min, max] = ST_REGION_ANIMATED[key];
  return clamp(kfAt(region, key, localTime, region[key] ?? ST_FXR0[key]), min, max);
}
function stEffClip(c, t, targetOverlay = "") {
  const rs = st.fxr.filter((r) => !r.audioCensor && !r.censor && !r.viz && !r.bypassed && (r.targetOverlay || "") === targetOverlay && t >= r.at && t < r.at + r.dur);
  if (!rs.length) return { c, zoom: 1, panX: 0, panY: 0 };
  const e = { ...c, color: { ...c.color }, fx: { ...c.fx } };
  let zoom = 1, panX = 0, panY = 0;
  for (const r of rs) {
    let k = 1;
    if (r.rampIn > 0) k = Math.min(k, (t - r.at) / r.rampIn);
    if (r.rampOut > 0) k = Math.min(k, (r.at + r.dur - t) / r.rampOut);
    k = clamp(k, 0, 1); k = k * k * (3 - 2 * k);
    const lt = t - r.at;
    k *= stRegionValue(r, "strength", lt);
    if (k <= 0) continue;
    e.fx.lightFlash = Math.max(e.fx.lightFlash || 0, stRegionValue(r, "lightFlash", lt) * k);
    for (const f of ST_FXKEYS) {
      const amount = stRegionValue(r, f, lt);
      if (amount <= 0 && !(r.blend === "mix" && kfHas(r, f))) continue;
      const base = e.fx[f] || 0;
      e.fx[f] = r.blend === "mix" ? base + (amount - base) * k : Math.min(1, base + amount * k);
    }
    if (stRegionValue(r, "colorPop", lt) > 0) e.fx.popHue = r.popHue || 0;
    e.color.exposure += r.exposure * k;
    for (const f of ["temp", "tint", "hi", "sh", "vib"]) e.color[f] = clamp((e.color[f] || 0) + r[f] * k, -1, 1);
    e.contrast *= 1 + (r.contrast - 1) * k;
    e.sat *= 1 + (r.sat - 1) * k;
    zoom *= 1 + (stRegionValue(r, "zoom", lt) - 1) * k;
    panX += stRegionValue(r, "panX", lt) * k;
    panY += stRegionValue(r, "panY", lt) * k;
    if (r.splitAmt > 0) { e.color.splitSh = r.splitSh; e.color.splitHi = r.splitHi; e.color.splitAmt = (e.color.splitAmt || 0) * (1 - k) + r.splitAmt * k; }
  }
  return { c: e, zoom, panX: clamp(panX, -1, 1), panY: clamp(panY, -1, 1) };
}
// what this region does, at a glance (each one jumps to its slider)
function stFxrSummary(r) {
  const names = { zoom: "Zoom", lightFlash: "White flash", blur: "Blur", sharpen: "Sharpen", glow: "Glow", vignette: "Vignette", shake: "Shake", chroma: "RGB split", grain: "Film grain",
    letterbox: "Cinema bars", pixelate: "Pixelate", posterize: "Posterize", motionBlur: "Ghost trail", zoomBlur: "Zoom blur", glitch: "Glitch", vhs: "VHS", colorPop: "Color pop",
    exposure: "Exposure", temp: "Temp", tint: "Tint", hi: "Highlights", sh: "Shadows", vib: "Vibrance", contrast: "Contrast", sat: "Saturation", splitAmt: "Split tone" };
  const on = Object.entries(names).filter(([k]) => (k === "zoom" || k === "contrast" || k === "sat") ? (r[k] ?? 1) !== 1 : !!r[k])
    .map(([k, n]) => [n, k === "zoom" ? r[k].toFixed(2) + "×" : (k === "contrast" || k === "sat") ? Math.round(r[k] * 100) + "%" : k === "exposure" ? (r[k] > 0 ? "+" : "") + r[k].toFixed(1) : Math.round(r[k] * 100)]);
  return h("div", { class: "st-fxsum" }, h("small", { class: "muted" }, on.length ? "In this region:" : "Nothing set yet. Pick a preset or move the sliders below."),
    on.map(([n, v]) => h("span", { class: "st-chip" }, n, " ", h("b", {}, v))));
}
const ST_CENSOR_BUSES = [["game", "Game", 1], ["mic", "Mic", 2], ["music", "Music", 4], ["sfx", "SFX", 8], ["all", "All audio", 15]];
function stAudioCensorAt(t) {
  let mask = 0, tone = 0;
  for (const r of st.fxr) {
    const c = r.audioCensor, elapsed = t - r.at;
    if (!c || r.bypassed || elapsed < 0 || elapsed >= r.dur) continue;
    const target = ST_CENSOR_BUSES.find(([id]) => id === c.bus)?.[2] || 0;
    mask |= target;
    if (c.mode === "bleep" && ST_CENSOR_BUSES.some(([key, , bit]) => key !== "all" && (bit & target) && stBus(key) > 0)) {
      const edge = Math.min(1, elapsed / 0.005, (r.dur - elapsed) / 0.005);
      tone = Math.max(tone, clamp(c.level, 0, 100) / 100 * edge);
    }
  }
  return { mask, tone };
}
function stStartBleep() {
  const session = stSession;
  if (!session || !st.fxr.some((r) => r.audioCensor?.mode === "bleep" && !r.bypassed)) return;
  try {
    if (!session.bleep) {
      const context = new AudioContext();
      const gain = context.createGain(), oscillator = context.createOscillator();
      gain.gain.value = 0;
      oscillator.frequency.value = 1000;
      oscillator.connect(gain).connect(context.destination);
      oscillator.start();
      session.bleep = { context, gain, level: 0 };
    }
    session.bleep.context.resume().catch(() => {});
  } catch { /* The export renderer still generates the bleep. */ }
}
function stSyncBleep(tone) {
  const bleep = stSession?.bleep;
  if (!bleep) return;
  const level = stUi.playing && stUi.rate === 1 ? tone * stMasterGain() : 0;
  if (level === bleep.level) return;
  bleep.level = level;
  const now = bleep.context.currentTime;
  bleep.gain.gain.cancelScheduledValues(now);
  bleep.gain.gain.setTargetAtTime(level, now, 0.002);
}
function stAddAudioCensor(mode) {
  const range = stSelectedRange() || (stUi.markA != null && stUi.markB != null ? { start: stUi.markA, end: stUi.markB } : null);
  if (!range || range.end - range.start < 0.02) return toast("Select a timeline range or mark it with I and O first.");
  const a = clamp(range.start, 0, stTotal()), b = clamp(range.end, 0, stTotal());
  if (b - a < 0.02) return toast("Select a range inside the video.");
  const layers = [1, 2].filter((n) => !st.trackLocks?.["fxr:" + n]);
  if (!layers.length) return toast("Unlock an Effects track to add an audio censor.");
  const layer = layers.find((n) => !st.fxr.some((r) => (r.layer || 1) === n && r.at < b && r.at + r.dur > a)) || layers[0];
  stPush();
  const region = { ...ST_FXR0, id: uid(), at: a, dur: b - a, layer, rampIn: 0, rampOut: 0,
    audioCensor: { mode, bus: "mic", level: 18 } };
  st.fxr.push(region);
  stUi.sel = { kind: "fxr", id: region.id };
  stUi.multi = [];
  stChanged(true);
}
function stAudioCensorPanel(r) {
  const c = r.audioCensor;
  return [panel("Audio censor",
    stSegBtns([["mute", "Mute"], ["bleep", "Bleep"]], c.mode, (mode) => { c.mode = mode; }),
    h("label", { class: "st-row" }, "Track",
      h("select", { "aria-label": "Audio censor track", onchange: (e) => {
        stPush(); c.bus = e.target.value; stChanged(true);
      } }, ST_CENSOR_BUSES.map(([key, name]) => h("option", { value: key, selected: c.bus === key }, name)))),
    c.mode === "bleep" ? stSlider("Bleep volume", 1, 100, 1, () => c.level, (value) => { c.level = value; }, (value) => value + "%") : null,
    h("p", { class: "muted small" }, `${fmtT(r.at)} → ${fmtT(r.at + r.dur)} · Drag the block edges to adjust its timing.`),
    c.bus === "mic" ? h("p", { class: "muted small" }, "Mic censoring uses the separate recorded mic track in the export. Preview plays the bleep with your game audio.") : null,
    h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: !r.bypassed, onchange: (e) => {
      stPush(); r.bypassed = !e.target.checked; stChanged(true);
    } }), "Enable censor"))];
}

function stFxrPanel(r) {
  if (r.audioCensor) return stAudioCensorPanel(r);
  if (r.viz) return stVizPanel(r);
  if (r.censor) return stCensorPanel(r);
  const S2 = (label, min, max, step, key, fmt = (v) => Math.round(v * 100)) =>
    Object.hasOwn(ST_REGION_ANIMATED, key)
      ? stKfSlider("fxr", r, key, label, min, max, step, fmt)
      : stSlider(label, min, max, step, () => r[key], (v) => (r[key] = v), fmt);
  const presetName = h("input", { type: "text", maxlength: 60, placeholder: "Preset name", "aria-label": "Preset name" });
  const saved = stReadFxPresets();
  return [
    panel("Effect region (A → B)",
      h("label", { class: "ed-check" },
        h("input", { type: "checkbox", checked: !r.bypassed, onchange: (e) => {
          stPush(); r.bypassed = !e.target.checked; stChanged(true);
        } }), h("span", {}, "Enable this effect")),
      h("label", { class: "st-row" }, "Apply to",
        h("select", { "aria-label": "Effect target", onchange: (e) => {
          stPush(); r.targetOverlay = e.target.value || undefined; stChanged(true);
        } },
        h("option", { value: "", selected: !r.targetOverlay }, "Gameplay"),
        ...st.overlays.filter((o) => o.kind !== "image").map((o) =>
          h("option", { value: o.id, selected: r.targetOverlay === o.id }, o.name || (o.webcamOf ? "Webcam" : "Video overlay"))),
        r.targetOverlay && !st.overlays.some((o) => o.id === r.targetOverlay)
          ? h("option", { value: r.targetOverlay, selected: true }, "Missing video overlay") : null)),
      h("div", { class: "st-kv" }, h("span", {}, "A"), h("b", {}, fmtT(r.at)), h("span", {}, "B"), h("b", {}, fmtT(r.at + r.dur)), h("span", {}, "Length"), h("b", {}, fmtT(r.dur))),
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Track"),
        ...[1, 2].map((n) => h("button", { class: "btn ghost small" + ((r.layer || 1) === n ? " on" : ""), disabled: !!st.trackLocks?.["fxr:" + n], onclick: () => { stPush(); r.layer = n; stChanged(true); } }, "FX " + n))),
      h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("A") }, "⚑ Start (A) at playhead"),
        h("button", { class: "btn ghost small", onclick: () => stSetFlag("B") }, "⚑ End (B) at playhead")),
      h("p", { class: "muted small" }, "Works on whatever video is under it. Drag the purple block to move it, drag its ends, or use the buttons / I and O keys while it's selected."),
      stFxrSummary(r),
      S2("Strength", 0, 1, 0.01, "strength", (v) => Math.round(v * 100) + "%")),
    panel("Presets",
      h("select", { "aria-label": "Built-in effect preset", onchange: (e) => {
        if (!e.target.value) return;
        const [, settings, category] = ST_FXR_PRESETS[Number(e.target.value)];
        stPush();
        Object.assign(r, ST_FXR0, stFxPresetSettings(settings, category, r.dur));
        stChanged(true);
      } },
      h("option", { value: "", selected: true, disabled: true }, "Choose a built-in preset…"),
      ...[...new Set(ST_FXR_PRESETS.map(([, , category]) => category))].map((category) =>
        h("optgroup", { label: category }, ST_FXR_PRESETS.flatMap(([name, , group], i) =>
          group === category ? [h("option", { value: i }, name)] : [])))),
      h("div", { class: "st-row" }, presetName,
        h("button", { class: "btn ghost small", onclick: () => {
          const name = presetName.value.trim();
          if (!name) return presetName.focus();
          if (saved.some(([label]) => label === name) && !window.confirm("Replace your saved preset?")) return;
          stUpdateFxPreset(name, r);
        } }, "Save preset")),
      ...saved.map(([name, settings]) => h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(r, ST_FXR0, structuredClone(settings)); stChanged(true); } }, name),
        h("button", { class: "btn ghost small", "aria-label": "Delete preset " + name, onclick: () => stUpdateFxPreset(name) }, "Delete")))),
    panel("Timing and blending",
      h("p", { class: "muted small" }, "Add builds up overlapping filter amounts. Mix moves each active filter toward this block’s setting."),
      stSegBtns([["add", "Add"], ["mix", "Mix"]], r.blend, (v) => (r.blend = v)),
      S2("Ease in", 0, 3, 0.05, "rampIn", (v) => v.toFixed(2) + "s"),
      S2("Ease out", 0, 3, 0.05, "rampOut", (v) => v.toFixed(2) + "s")),
    stKfPanel("fxr", r),
    panel("Zoom & position",
      S2("Zoom", 1, 3, 0.01, "zoom", (v) => v.toFixed(2) + "×"),
      S2("Left/right", -1, 1, 0.02, "panX", (v) => (v < 0 ? "left " : v > 0 ? "right " : "") + Math.round(Math.abs(v) * 100)),
      S2("Up/down", -1, 1, 0.02, "panY", (v) => (v < 0 ? "up " : v > 0 ? "down " : "") + Math.round(Math.abs(v) * 100)),
      h("p", { class: "muted small" }, "Zooms in between A and B (eased with the ease in / out above). Left/right and up/down choose where to zoom.")),
    panel("Look", S2("White flash", 0, 1, 0.02, "lightFlash"), ...ST_FX_GROUPS.Look.map(([l, k]) => S2(l, 0, 1, 0.02, k)), stPopHue(r), r.targetOverlay ? null : stCensorBtns(null, r)),
    panel("Motion", ...ST_FX_GROUPS.Motion.map(([l, k]) => S2(l, 0, 1, 0.02, k))),
    panel("Stylize", ...ST_FX_GROUPS.Stylize.map(([l, k]) => S2(l, 0, 1, 0.02, k))),
    panel("Retro", ...ST_FX_GROUPS.Retro.map(([l, k]) => S2(l, 0, 1, 0.02, k))),
    panel("Color",
      h("div", { class: "st-looks" }, ST_LOOKS.map(([key, label, v]) => h("button", { class: (r.look || "none") === key ? "on" : "", onclick: () => {
        stPush();
        for (const f of ["exposure", "temp", "tint", "hi", "sh", "vib", "splitAmt"]) r[f] = 0;
        r.contrast = 1; r.sat = 1; r.splitSh = r.splitHi = "#808080";
        Object.assign(r, v, { look: key });
        stChanged(true);
      } }, label))),
      S2("Exposure", -2, 2.5, 0.05, "exposure", (v) => (v > 0 ? "+" : "") + v.toFixed(2)),
      S2("Contrast", 0.5, 1.6, 0.01, "contrast", (v) => Math.round(v * 100) + "%"),
      S2("Highlights", -1, 1, 0.02, "hi"), S2("Shadows", -1, 1, 0.02, "sh"),
      S2("Temp", -1, 1, 0.02, "temp"), S2("Tint", -1, 1, 0.02, "tint"),
      S2("Saturation", 0, 2, 0.01, "sat", (v) => Math.round(v * 100) + "%"), S2("Vibrance", -1, 1, 0.02, "vib"),
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Split tone"),
        h("label", { class: "st-colpick" }, "Shadows", h("input", { type: "color", value: r.splitSh || "#808080", onchange: (e) => { stPush(); r.splitSh = e.target.value; if (!r.splitAmt) r.splitAmt = 0.4; stChanged(true); } })),
        h("label", { class: "st-colpick" }, "Highlights", h("input", { type: "color", value: r.splitHi || "#808080", onchange: (e) => { stPush(); r.splitHi = e.target.value; if (!r.splitAmt) r.splitAmt = 0.4; stChanged(true); } }))),
      S2("Split amount", 0, 1, 0.02, "splitAmt", (v) => Math.round(v * 100) + "%"),
      h("p", { class: "muted small" }, "Added on top of the clip's own grade, only between A and B."),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(r, ST_FXR0, { rampIn: r.rampIn, rampOut: r.rampOut }); stChanged(true); } }, "Reset everything")),
  ];
}

function stFxrName(r) {
  if (r.audioCensor) return (r.audioCensor.mode === "bleep" ? "Bleep" : "Mute") + " · " +
    (ST_CENSOR_BUSES.find(([id]) => id === r.audioCensor.bus)?.[1] || "Audio");
  if (r.viz) return "Sound visualizer";
  if (r.censor) return ST_CENSOR_NAMES[r.censor] || "Censor";
  const p = ST_FXR_PRESETS.find(([, settings, category]) => {
    if (category !== "Animated") return Object.entries(settings).every(([key, value]) => r[key] === value);
    if (!r.kf) return false;
    const fit = stFxPresetSettings(settings, category, r.dur);
    return Object.entries(fit).every(([key, value]) => key === "kf" ? JSON.stringify(r.kf) === JSON.stringify(value) : r[key] === value);
  });
  if (p) return p[0];
  const on = [["zoom", r.zoom > 1], ["flash", r.lightFlash], ["blur", r.blur], ["glow", r.glow], ["shake", r.shake], ["vignette", r.vignette], ["RGB split", r.chroma], ["sharpen", r.sharpen], ["grain", r.grain], ["bars", r.letterbox], ["pixelate", r.pixelate], ["posterize", r.posterize], ["motion blur", r.motionBlur], ["zoom blur", r.zoomBlur], ["glitch", r.glitch], ["VHS", r.vhs], ["colour pop", r.colorPop],
    ["colour", r.exposure || r.temp || r.hi || r.sh || r.contrast !== 1 || r.sat !== 1]].filter(([, v]) => v).map(([n]) => n);
  return on.length ? on.join(" + ") : "Effect region";
}