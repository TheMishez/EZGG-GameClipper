// EZGG Studio: the advanced editor tab. A multi-track timeline (video, titles, music)
// with per-clip zoom / colour / fades, a canvas you pick (16:9, 9:16, 1:1) and
// export presets for YouTube, Shorts, TikTok, Reels, X and Discord.
// Preview runs in the page; the export is rendered by the recorder on the GPU.
// Shares helpers with main.js ($, $$, h, rec, invoke, convertFileSrc, toast, fmtTime, clips, S, outDir, loadClips).

const ST_PRESETS = {
  yt1080: { group: "YouTube", label: "YouTube 1080p60", canvas: "16:9", short: 1080, fps: 60, kbps: 16000, note: "The standard upload: 1920×1080, 60 fps, 16 Mbps." },
  yt1440: { group: "YouTube", label: "YouTube 1440p60", canvas: "16:9", short: 1440, fps: 60, kbps: 30000, note: "Upscaled to 1440p. YouTube tends to keep 1440p+ uploads at higher quality, so they usually look cleaner, even from 1080p footage." },
  yt4k: { group: "YouTube", label: "YouTube 4K60", canvas: "16:9", short: 2160, fps: 60, kbps: 60000, note: "3840×2160. Biggest file, slowest export." },
  shorts: { group: "Vertical", label: "YouTube Shorts", canvas: "9:16", short: 1080, fps: 60, kbps: 16000, max: 180, note: "1080×1920 vertical. Shorts can be up to 3 minutes." },
  tiktok: { group: "Vertical", label: "TikTok", canvas: "9:16", short: 1080, fps: 60, kbps: 12000, note: "1080×1920 vertical, 60 fps." },
  reels: { group: "Vertical", label: "Instagram Reels", canvas: "9:16", short: 1080, fps: 30, kbps: 8000, note: "1080×1920 at 30 fps, what Instagram keeps anyway." },
  x: { group: "Other", label: "X / Twitter", canvas: "16:9", short: 1080, fps: 60, kbps: 12000, max: 140, note: "1080p60. Free accounts can post up to 2:20." },
  discord10: { group: "Other", label: "Discord (under 10 MB)", short: 720, fps: 60, targetMB: 9.5, note: "720p, squeezed to fit the free upload limit." },
  discord50: { group: "Other", label: "Discord Nitro (under 50 MB)", short: 1080, fps: 60, targetMB: 48, note: "1080p, fits Nitro's limit." },
  custom: { group: "Other", label: "Custom", note: "Pick resolution, frame rate and bitrate yourself." },
};
const ST_CANVAS = { "16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1 };
const ST_TITLES = [
  { label: "Title", text: "MY TITLE", pos: "center", size: 10, style: "outline", color: "#ffffff" },
  { label: "Caption", text: "Caption text", pos: "bottom", size: 6, style: "box", color: "#ffffff" },
  { label: "Top banner", text: "ACE ON MIRAGE", pos: "top", size: 7, style: "outline", color: "#fece12" },
  { label: "Big hype", text: "NO WAY", pos: "center", size: 16, style: "outline", color: "#ff3b3b" },
];

let st = null; // studio project
const stUi = { pps: 40, sel: null, playing: false, t: 0, t0: 0, clock0: 0, idx: 0, raf: 0, ovSlot: null, ovSrc: "", maps: new Map(), undo: [], redo: [], drag: null, audio: new Map(), thumbs: new Map(), saveT: 0, binTab: "clips", file: "" };
let stExportTimer = null;
let edTab = "simple";

const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ST_TRANS = [
  ["dissolve", "Cross dissolve", "◐"], ["dip_black", "Dip to black", "●"], ["dip_white", "Flash white", "○"], ["zoom", "Zoom punch", "⊕"],
  ["whip_left", "Whip pan left", "⇇"], ["whip_right", "Whip pan right", "⇉"],
  ["push_left", "Push left", "←"], ["push_right", "Push right", "→"], ["push_up", "Push up", "↑"], ["push_down", "Push down", "↓"],
  ["slide_left", "Slide in left", "⇠"], ["slide_right", "Slide in right", "⇢"],
  ["wipe_left", "Wipe left", "◧"], ["wipe_right", "Wipe right", "◨"], ["wipe_up", "Wipe up", "⬒"], ["wipe_down", "Wipe down", "⬓"],
];
const trName = (t) => (ST_TRANS.find((x) => x[0] === t) || [t, t])[1];

// output time <-> source time for a clip (constant speed or speed-ramp keyframes), same math as the exporter
function cMap(c) {
  const key = `${c.in}|${c.out}|${c.speed}|${JSON.stringify(c.ramp || [])}`;
  const hit = stUi.maps.get(c.id);
  if (hit && hit.key === key) return hit.m;
  const keys = (c.ramp || []).slice().sort((x, y) => x[0] - y[0]);
  let m;
  if (!keys.length) {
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
const cOut = (c) => cMap(c).dur;
// where every clip sits on the timeline; transitions overlap the clip before with the clip after
function stTimes() {
  const n = st?.clips.length || 0, start = [], dur = [], tr = [];
  for (let i = 0; i < n; i++) dur.push(cOut(st.clips[i]));
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const c = st.clips[i];
    let d = i + 1 < n && c.tr ? Math.min(c.tr.dur, 0.45 * Math.min(dur[i], dur[i + 1])) : 0;
    if (d < 0.02) d = 0;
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
  return { v: 2, name: "My video", canvas: "16:9", fill: "crop", clips: [], titles: [], music: [], preset: "yt1080", custom: { short: 1080, fps: 60, mbps: 16 }, burnInputs: false,
    fadeStart: 0, fadeEnd: 0, fadeMusic: true };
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
  return { id: uid(), src, name, dur, in: inT, out: outT ?? dur, speed: 1, vol: 100, mute: false, zoom: 1, panX: 0.5, panY: 0.5, bright: 1, contrast: 1, sat: 1, fadeIn: 0, fadeOut: 0, fadeColor: "black", ramp: [], tr: null };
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
function stPush() {
  stUi.undo.push(JSON.stringify(st));
  if (stUi.undo.length > 100) stUi.undo.shift();
  stUi.redo.length = 0;
}
function stUndo(redo = false) {
  const from = redo ? stUi.redo : stUi.undo, to = redo ? stUi.undo : stUi.redo;
  if (!from.length) return;
  to.push(JSON.stringify(st));
  st = JSON.parse(from.pop());
  stUi.sel = null;
  stChanged(true);
}
function stChanged(full = false) {
  stStop();
  clearTimeout(stUi.saveT);
  stUi.saveT = setTimeout(stSave, 800);
  if (full) { stRenderInspector(); stRenderBin(); }
  stDrawTimeline();
  stSeek(Math.min(stUi.t, stTotal()));
}
async function stSave() {
  if (!st || (!st.clips.length && !st.titles.length && !st.music.length)) return;
  try {
    await invoke("studio_save", { name: st.name, project: st });
    if (stUi.file && stUi.file !== st.name) invoke("studio_delete", { name: stUi.file }).catch(() => {});
    stUi.file = st.name;
    const n = $("#stSaved");
    if (n) { n.textContent = "✓ Saved"; setTimeout(() => n.textContent = "", 1500); }
  } catch {}
}

// ---------------- page ----------------
function renderStudio(view) {
  if (!st) st = newStudio();
  stStop();
  view.append(h("div", { class: "studio" },
    h("div", { class: "st-top" },
      h("input", { class: "title-input", id: "stName", value: st.name, onchange: (e) => { st.name = e.target.value.trim() || "My video"; stChanged(); } }),
      h("button", { class: "btn ghost small", onclick: stProjectsMenu }, "📁 Projects"),
      h("button", { class: "btn ghost small", title: "Undo (Ctrl+Z)", onclick: () => stUndo() }, "↶"),
      h("button", { class: "btn ghost small", title: "Redo (Ctrl+Y)", onclick: () => stUndo(true) }, "↷"),
      h("span", { class: "muted small", id: "stSaved" }),
      h("span", { class: "spacer" }),
      h("div", { class: "seg", id: "stCanvas" }, Object.keys(ST_CANVAS).map((k) => h("button", { "data-v": k, class: st.canvas === k ? "on" : "", onclick: () => { stPush(); st.canvas = k; stMark(); stLayout(); stChanged(); } }, k))),
      h("select", { id: "stFill", title: "How clips fill the frame", onchange: (e) => { stPush(); st.fill = e.target.value; stLayout(); stChanged(); } },
        [["crop", "Fill (crop)"], ["blur", "Fit + blurred background"], ["fit", "Fit (black bars)"]].map(([v, l]) => h("option", { value: v, selected: st.fill === v }, l))),
      h("button", { class: "btn", onclick: stExportDialog }, "⬆ Export")),
    h("div", { class: "st-mid" },
      h("div", { class: "st-bin", id: "stBin" }),
      h("div", { class: "st-viewer" },
        h("div", { class: "st-stagewrap", id: "stWrap" },
          h("div", { class: "st-stage", id: "stStage" },
            h("canvas", { id: "stBg", width: 48, height: 48 }),
            ...[0, 1].map((k) => h("div", { class: "st-clipbox hidden", id: "stBox" + k },
              h("video", { id: "stVid" + k, preload: "auto", playsinline: true }), h("div", { class: "st-fade", id: "stCFade" + k }))),
            h("div", { class: "st-fade", id: "stDip" }),
            h("div", { class: "st-fade", id: "stGFade" }),
            h("div", { class: "st-titles", id: "stTitles" }),
            h("div", { class: "st-empty", id: "stEmpty" }, "Drag clips from the left onto the timeline, or press + on a clip."))),
        h("div", { class: "st-transport" },
          h("button", { class: "btn ghost small", title: "Start (Home)", onclick: () => stSeek(0) }, "⏮"),
          h("button", { class: "btn small", id: "stPlay", onclick: stToggle }, "▶"),
          h("span", { class: "ed-time", id: "stTime" }, "0:00.0 / 0:00.0"),
          h("span", { id: "stInputsBtn" }),
          h("span", { class: "spacer" }),
          h("button", { class: "btn ghost small", title: "Split at playhead (S)", onclick: stSplit }, "✂ Split"),
          h("button", { class: "btn ghost small", title: "Duplicate (Ctrl+D)", onclick: stDuplicate }, "⧉ Duplicate"),
          h("button", { class: "btn ghost small", title: "Delete (Del)", onclick: stDelete }, "🗑 Delete"),
          h("span", { class: "muted small" }, "Zoom"),
          h("input", { type: "range", min: 4, max: 300, value: stUi.pps, style: "width:110px", oninput: (e) => { stUi.pps = Number(e.target.value); stDrawTimeline(); } }))),
      h("div", { class: "st-insp", id: "stInsp" })),
    h("div", { class: "st-tl", id: "stTl" })));

  for (const k of [0, 1]) $("#stVid" + k).addEventListener("seeked", () => { if (!stUi.playing) stPaint(); });
  const ov = createInputOverlay($("#stStage"), () => stUi.ovSlot?.v.currentTime || 0);
  stUi.ov = ov;
  $("#stInputsBtn").append(inputsToggle(ov));
  ov.setVisible(S.ui?.showInputs !== false);
  stRenderBin();
  stRenderInspector();
  stDrawTimeline();
  stSetupTimelineInput();
  for (const c of st.clips) { c.ramp ??= []; c.tr ??= null; }
  stLayout();
  stSeek(Math.min(stUi.t, stTotal()));
  if (!clips.length) loadClips().then(stRenderBin);
}
function stMark() { $$("#stCanvas button").forEach((b) => b.classList.toggle("on", b.dataset.v === st.canvas)); }
window.addEventListener("resize", () => { if ($("#stStage")) { stLayout(); stDrawTimeline(); } });

// ---------------- media bin ----------------
function stRenderBin() {
  const bin = $("#stBin");
  if (!bin) return;
  bin.innerHTML = "";
  const tab = (id, l) => h("button", { class: stUi.binTab === id ? "on" : "", onclick: () => { stUi.binTab = id; stRenderBin(); } }, l);
  bin.append(h("div", { class: "seg wide" }, tab("clips", "Clips"), tab("trans", "Transitions"), tab("audio", "Music"), tab("titles", "Text")));
  const list = h("div", { class: "st-binlist" });
  bin.append(list);
  if (stUi.binTab === "clips") {
    if (!clips.length) list.append(h("p", { class: "muted small" }, "No clips yet."));
    for (const c of clips.slice(0, 80)) {
      const img = h("img", { class: "ph", draggable: false });
      if (c.thumb) { img.src = convertFileSrc(c.thumb); img.classList.remove("ph"); } else queueThumb(c, img);
      list.append(h("div", { class: "st-bitem", draggable: true, title: "Drag onto the timeline, or press +",
        ondragstart: (e) => { e.dataTransfer.setData("text/plain", JSON.stringify({ src: c.path, name: c.name })); e.dataTransfer.effectAllowed = "copy"; } },
        img, h("span", {}, c.name),
        h("button", { class: "st-add", title: "Add to the end", onclick: () => stAddClip(c.path, c.name) }, "+")));
    }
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
      h("button", { class: "btn ghost small", onclick: () => { stPush(); st.clips.forEach((c) => (c.tr = null)); stChanged(true); } }, "Remove all transitions"));
  } else if (stUi.binTab === "audio") {
    list.append(
      h("button", { class: "btn small", style: "width:100%", onclick: async () => {
        const p = await invoke("pick_media", { kind: "audio" });
        if (p) stAddMusic(p, p.split(/[\\/]/).pop().replace(/\.[^.]+$/, ""), stUi.t);
      } }, "♪ Add a music file…"),
      h("p", { class: "muted small" }, "MP3, M4A, WAV or FLAC. It goes on the Music track at the playhead. You can also drag a clip onto the Music track to use its sound."),
      h("p", { class: "muted small" }, "Only use music you have the rights to, or YouTube / TikTok may mute or block the video."));
    const used = [...new Map(st.music.map((m) => [m.src, m])).values()];
    if (used.length) list.append(h("h4", {}, "In this project"));
    for (const m of used) list.append(h("div", { class: "st-bitem audio" }, h("span", {}, "♪ " + m.name), h("button", { class: "st-add", title: "Add again at the playhead", onclick: () => stAddMusic(m.src, m.name, stUi.t) }, "+")));
  } else {
    list.append(h("p", { class: "muted small" }, "Adds a text clip at the playhead. Edit it on the right."));
    for (const p of ST_TITLES)
      list.append(h("div", { class: "st-tpl", onclick: () => stAddTitle(p) },
        h("span", { style: `color:${p.color};font-size:${Math.min(22, 8 + p.size)}px;` + (p.style === "box" ? "background:rgba(0,0,0,.6);padding:2px 8px" : "-webkit-text-stroke:1px #000;paint-order:stroke fill") }, p.text),
        h("small", {}, p.label)));
  }
}
async function stAddClip(src, name, at = null) {
  const dur = await probeDur(src);
  if (!dur) return toast("Couldn't read that clip (HEVC clips need the free HEVC Video Extensions to preview)", 5000);
  stPush();
  const c = mkClip(src, name, dur);
  let i = st.clips.length;
  if (at !== null) { i = 0; while (i < st.clips.length && cStart(i) + cOut(st.clips[i]) / 2 < at) i++; }
  st.clips.splice(i, 0, c);
  stUi.sel = { kind: "clip", id: c.id };
  stChanged(true);
}
async function stAddMusic(src, name, at) {
  const dur = await probeDur(src, "audio");
  if (!dur) return toast("Couldn't read that audio file", 4000);
  stPush();
  const m = { id: uid(), src, name, at: Math.max(0, at), from: 0, srcDur: dur, dur: Math.min(dur, Math.max(1, stTotal() - at) || dur), vol: 60, fadeIn: 0, fadeOut: 2 };
  st.music.push(m);
  stUi.sel = { kind: "music", id: m.id };
  stChanged(true);
}
function stAddTitle(p) {
  stPush();
  const t = { id: uid(), text: p.text, at: stUi.t, dur: 3, pos: p.pos, size: p.size, color: p.color, style: p.style };
  st.titles.push(t);
  stUi.sel = { kind: "title", id: t.id };
  stChanged(true);
}

// ---------------- inspector ----------------
function stSelItem() {
  const s = stUi.sel;
  if (!s) return null;
  const arr = s.kind === "clip" || s.kind === "trans" ? st.clips : s.kind === "title" ? st.titles : st.music;
  return arr.find((x) => x.id === s.id) || null;
}
function stSlider(label, min, max, step, get, put, fmt = (v) => v) {
  const out = h("span", { class: "val" }, fmt(get()));
  return h("div", { class: "ed-slider" }, h("span", {}, label),
    h("input", { type: "range", min, max, step, value: get(),
      onpointerdown: stPush, onkeydown: stPush,
      oninput: (e) => { put(Number(e.target.value)); out.textContent = fmt(Number(e.target.value)); stDrawTimeline(); stPaint(); clearTimeout(stUi.saveT); stUi.saveT = setTimeout(stSave, 800); } }), out);
}
function stSegBtns(opts, cur, on) {
  return h("div", { class: "seg wide" }, opts.map(([v, l]) => h("button", { class: String(cur) === String(v) ? "on" : "", onclick: () => { stPush(); on(v); stChanged(true); } }, l)));
}
function stRenderInspector() {
  const box = $("#stInsp");
  if (!box) return;
  box.innerHTML = "";
  const it = stSelItem();
  const kind = stUi.sel?.kind;
  if (!it) {
    box.append(panel("Project",
      h("p", { class: "muted small" }, `${st.clips.length} clip(s) · ${fmtT(stTotal())} long`),
      h("p", { class: "muted small" }, "Click anything on the timeline to edit it. Space plays, S splits, T adds a transition at the nearest cut, Del deletes, Ctrl+Z undoes, ← → step a frame (Shift = 1 s), + − zoom.")),
    panel("Start & end",
      stSlider("Fade in", 0, 5, 0.1, () => st.fadeStart, (v) => (st.fadeStart = v), (v) => v ? v.toFixed(1) + "s" : "off"),
      stSlider("Fade out", 0, 5, 0.1, () => st.fadeEnd, (v) => (st.fadeEnd = v), (v) => v ? v.toFixed(1) + "s" : "off"),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.fadeMusic !== false, onchange: (e) => { stPush(); st.fadeMusic = e.target.checked; stChanged(); } }),
        h("span", {}, "Music fades with the video", h("small", {}, "Off = music keeps playing through the fade."))),
      h("p", { class: "muted small" }, "The whole video fades from and to black, sound included.")),
    panel("Options",
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.burnInputs, onchange: (e) => { st.burnInputs = e.target.checked; stChanged(); } }),
        h("span", {}, "Burn input overlay into the export", h("small", {}, "Keys, mouse and spray trail on every clip that recorded them.")))),
      panel("Export", h("p", { class: "muted small" }, (ST_PRESETS[st.preset] || ST_PRESETS.yt1080).label), h("button", { class: "btn", style: "width:100%", onclick: stExportDialog }, "⬆ Export video")));
    return;
  }
  if (kind === "trans") {
    const c = it, i = st.clips.indexOf(c), L = stTimes();
    box.append(panel("Transition",
      h("p", { class: "muted small" }, `Between “${c.name}” and “${st.clips[i + 1]?.name || ""}”`),
      h("div", { class: "st-trgrid small" }, ST_TRANS.map(([k, l, ic]) => h("div", { class: "st-tritem" + (c.tr.type === k ? " on" : ""), title: l, onclick: () => { stPush(); c.tr.type = k; stChanged(true); } }, h("i", {}, ic), h("span", {}, l)))),
      stSlider("Length", 0.1, 3, 0.05, () => c.tr.dur, (v) => (c.tr.dur = v), (v) => v.toFixed(2) + "s"),
      L.tr[i] + 0.01 < c.tr.dur ? h("p", { class: "warnline" }, `Shortened to ${L.tr[i].toFixed(2)}s: a transition can use at most about half of each clip.`) : null,
      h("span", { class: "muted small" }, "Easing"),
      stSegBtns([["linear", "Linear"], ["in", "Ease in"], ["out", "Ease out"], ["inout", "Smooth"]], c.tr.ease, (v) => (c.tr.ease = v)),
      h("div", { class: "st-row" },
        h("button", { class: "btn ghost small", onclick: () => { stPush(); st.clips.slice(0, -1).forEach((x) => (x.tr = { ...c.tr })); stChanged(true); } }, "Use on every cut"),
        h("button", { class: "btn ghost small", onclick: () => stSetTransition(i, null) }, "Remove")),
      h("p", { class: "muted small" }, "The clips overlap during a transition, so the video gets a little shorter.")));
    return;
  }
  if (kind === "clip") {
    const c = it;
    c.ramp ??= [];
    const ramped = c.ramp.length > 0;
    box.append(
      panel("Clip · " + c.name,
        h("div", { class: "st-kv" }, h("span", {}, "In"), h("b", {}, fmtT(c.in)), h("span", {}, "Out"), h("b", {}, fmtT(c.out)), h("span", {}, "Length"), h("b", {}, fmtT(cOut(c))))),
      panel("Speed",
        stSegBtns([["const", "Constant"], ["ramp", "Speed ramp"]], ramped ? "ramp" : "const", (v) => {
          if (v === "ramp" && !c.ramp.length) stRampPreset(c, "slowmo", false);
          if (v === "const") c.ramp = [];
        }),
        ramped ? stRampEditor(c) : stSegBtns([[0.25, "0.25×"], [0.5, "0.5×"], [1, "1×"], [1.5, "1.5×"], [2, "2×"], [4, "4×"]], c.speed, (v) => { c.speed = v; }),
        ramped ? h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", onclick: () => { stPush(); stRampPreset(c, "slowmo", true); stChanged(true); } }, "Slow-mo at playhead"),
          h("button", { class: "btn ghost small", onclick: () => { stPush(); stRampPreset(c, "fast", true); stChanged(true); } }, "Speed up the middle")) : null,
        h("p", { class: "muted small" }, ramped ? "Drag the dots. Double-click to add or remove one. Up = faster, down = slower. Slowed or sped-up moments export without sound." : "Slow-mo and fast parts are exported without sound.")),
      panel("Fades",
        stSlider("Fade in", 0, 3, 0.05, () => c.fadeIn, (v) => (c.fadeIn = v), (v) => v.toFixed(2) + "s"),
        stSlider("Fade out", 0, 3, 0.05, () => c.fadeOut, (v) => (c.fadeOut = v), (v) => v.toFixed(2) + "s"),
        stSegBtns([["black", "To black"], ["white", "To white"]], c.fadeColor, (v) => (c.fadeColor = v)),
        h("p", { class: "muted small" }, "Tip: drag the small handles on the top corners of the clip on the timeline.")),
      panel("Audio",
        stSlider("Volume", 0, 200, 5, () => c.vol, (v) => (c.vol = v), (v) => v + "%"),
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: c.mute, onchange: (e) => { stPush(); c.mute = e.target.checked; stChanged(); } }), h("span", {}, "Mute this clip"))),
      panel("Zoom & position",
        stSlider("Zoom", 1, 3, 0.05, () => c.zoom, (v) => (c.zoom = v), (v) => v.toFixed(2) + "×"),
        stSlider("Left/right", 0, 1, 0.01, () => c.panX, (v) => (c.panX = v), (v) => Math.round(v * 100) + "%"),
        stSlider("Up/down", 0, 1, 0.01, () => c.panY, (v) => (c.panY = v), (v) => Math.round(v * 100) + "%"),
        h("p", { class: "muted small" }, "Tip: you can also drag the picture in the preview to move it.")),
      panel("Color",
        stSlider("Bright", 0.5, 1.5, 0.01, () => c.bright, (v) => (c.bright = v), (v) => Math.round(v * 100) + "%"),
        stSlider("Contrast", 0.5, 1.5, 0.01, () => c.contrast, (v) => (c.contrast = v), (v) => Math.round(v * 100) + "%"),
        stSlider("Saturation", 0, 2, 0.01, () => c.sat, (v) => (c.sat = v), (v) => Math.round(v * 100) + "%"),
        h("div", { class: "st-row" },
          h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(c, { bright: 1.05, contrast: 1.15, sat: 1.35 }); stChanged(true); } }, "Vivid"),
          h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(c, { bright: 1, contrast: 1.2, sat: 0 }); stChanged(true); } }, "B&W"),
          h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(c, { bright: 1, contrast: 1, sat: 1 }); stChanged(true); } }, "Reset"))));
  } else if (kind === "title") {
    const t = it;
    box.append(panel("Text",
      h("textarea", { rows: 3, onfocus: stPush, oninput: (e) => { t.text = e.target.value; stDrawTimeline(); stPaint(); clearTimeout(stUi.saveT); stUi.saveT = setTimeout(stSave, 800); } }, t.text),
      stSegBtns([["top", "Top"], ["center", "Middle"], ["bottom", "Bottom"]], t.pos, (v) => (t.pos = v)),
      stSegBtns([["outline", "Outline"], ["box", "Box"]], t.style, (v) => (t.style = v)),
      stSlider("Size", 3, 22, 0.5, () => t.size, (v) => (t.size = v), (v) => v + "%"),
      h("div", { class: "st-row" }, h("span", { class: "muted small" }, "Color"),
        ...["#ffffff", "#fece12", "#ff3b3b", "#3ddc84", "#4cc3ff", "#000000"].map((col) =>
          h("button", { class: "st-swatch" + (t.color === col ? " on" : ""), style: `background:${col}`, onclick: () => { stPush(); t.color = col; stChanged(true); } })),
        h("input", { type: "color", value: t.color, onchange: (e) => { stPush(); t.color = e.target.value; stChanged(true); } })),
      h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(t.at)), h("span", {}, "Length"), h("b", {}, fmtT(t.dur))),
      h("p", { class: "muted small" }, "Drag the text block on the timeline to move it; drag its edges to change how long it shows.")));
  } else {
    const m = it;
    box.append(panel("Music · " + m.name,
      stSlider("Volume", 0, 200, 5, () => m.vol, (v) => (m.vol = v), (v) => v + "%"),
      stSlider("Fade in", 0, 10, 0.5, () => m.fadeIn, (v) => (m.fadeIn = v), (v) => v + "s"),
      stSlider("Fade out", 0, 10, 0.5, () => m.fadeOut, (v) => (m.fadeOut = v), (v) => v + "s"),
      h("div", { class: "st-kv" }, h("span", {}, "Starts"), h("b", {}, fmtT(m.at)), h("span", {}, "Song from"), h("b", {}, fmtT(m.from)), h("span", {}, "Length"), h("b", {}, fmtT(m.dur))),
      h("button", { class: "btn ghost small", onclick: () => { stPush(); m.at = 0; m.dur = Math.min(m.srcDur - m.from, stTotal()); stChanged(true); } }, "Fit to the whole video"),
      h("p", { class: "muted small" }, "Drag the left edge to skip the song's intro. Game audio stays at its own volume; lower the music if it drowns it out.")));
  }
}

// ---------------- preview ----------------
// Two players (A/B) so transitions can show both clips; one wall clock drives everything.
function stCanvasAr() { return ST_CANVAS[st.canvas] || 16 / 9; }
function stSlots() { return [0, 1].map((k) => ({ k, box: $("#stBox" + k), v: $("#stVid" + k), fade: $("#stCFade" + k) })); }
function stLayout() {
  const wrap = $("#stWrap"), stage = $("#stStage");
  if (!wrap || !stage) return;
  const ar = stCanvasAr();
  const w = Math.min(wrap.clientWidth, wrap.clientHeight * ar);
  stage.style.width = w + "px";
  stage.style.height = w / ar + "px";
  const bg = $("#stBg");
  bg.width = 48; bg.height = Math.max(8, Math.round(48 / ar));
  stPlace(stUi.t);
}
// position a slot's <video> so the visible part matches what the export renders
function stFrame(slot, c) {
  const stage = $("#stStage"), v = slot.v, box = slot.box;
  const W = v.videoWidth || 1920, H = v.videoHeight || 1080, ar = stCanvasAr();
  let cw = W, ch = H;
  if (st.fill === "crop") { if (W / H > ar) cw = H * ar; else ch = W / ar; }
  cw /= c.zoom; ch /= c.zoom;
  const cx = (W - cw) * c.panX, cy = (H - ch) * c.panY;
  const SW = stage.clientWidth, SH = stage.clientHeight;
  let dx = 0, dy = 0, dw = SW, dh = SH;
  if (st.fill !== "crop") { const sa = cw / ch; if (sa > SW / SH) dh = SW / sa; else dw = SH * sa; dx = (SW - dw) / 2; dy = (SH - dh) / 2; }
  Object.assign(box.style, { left: dx + "px", top: dy + "px", width: dw + "px", height: dh + "px" });
  const s = dw / cw;
  Object.assign(v.style, { width: W * s + "px", height: H * s + "px", left: -cx * s + "px", top: -cy * s + "px",
    filter: `brightness(${c.bright}) contrast(${c.contrast}) saturate(${c.sat})` });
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
  const curve = (type, p, inc) => type.startsWith("dip") ? (inc ? Math.max(0, 2 * p - 1) : Math.max(0, 1 - 2 * p)) : (inc ? Math.sin(p * Math.PI / 2) : Math.cos(p * Math.PI / 2));
  if (i > 0 && L.tr[i - 1] > 0 && lt < L.tr[i - 1]) g *= curve(st.clips[i - 1].tr.type, lt / L.tr[i - 1], true);
  if (L.tr[i] > 0 && lt > L.dur[i] - L.tr[i]) g *= curve(c.tr.type, (lt - (L.dur[i] - L.tr[i])) / L.tr[i], false);
  return g;
}
function stLoadSlot(slot, c, srcTime, force) {
  const v = slot.v;
  if (v.dataset.src !== c.src) {
    v.dataset.src = c.src;
    v.src = convertFileSrc(c.src);
    v.addEventListener("loadedmetadata", () => { v.currentTime = srcTime; stPlace(stUi.t); }, { once: true });
    return;
  }
  if (v.readyState >= 1 && (force || Math.abs(v.currentTime - srcTime) > (stUi.playing ? 0.25 : 0.01))) v.currentTime = srcTime;
}
function stResetFx(slot) {
  Object.assign(slot.box.style, { transform: "", opacity: "", clipPath: "", filter: "", zIndex: "" });
}
// put the timeline at time t on screen (both players, effects, sound)
function stPlace(t) {
  if (!$("#stStage") || !st) return;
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
      // preload the next clip into the idle player
      const n = a + 1;
      if (n < st.clips.length && n % 2 === slot.k && L.start[n] - t < 2.5) stLoadSlot(slot, st.clips[n], st.clips[n].in, false);
      slot.v.pause();
      slot.box.classList.add("hidden");
      continue;
    }
    const c = st.clips[i], lt = clamp(t - L.start[i], 0, L.dur[i]);
    const m = cMap(c), src = m.src(lt), speed = m.v(src);
    slot.box.classList.remove("hidden");
    stLoadSlot(slot, c, src, false);
    stFrame(slot, c);
    slot.fade.style.background = c.fadeColor === "white" ? "#fff" : "#000";
    slot.fade.style.opacity = stClipFade(c, lt, L.dur[i]);
    slot.v.playbackRate = clamp(speed, 0.0625, 16);
    slot.v.muted = Math.abs(speed - 1) > 0.02;
    slot.v.volume = clamp(stClipGain(L, i, lt) * (1 - gf), 0, 1);
    if (stUi.playing && slot.v.paused && slot.v.readyState >= 2) slot.v.play().catch(() => {});
    if (!stUi.playing && !slot.v.paused) slot.v.pause();
    slot.box.style.zIndex = i === b ? 2 : 1;
  }
  // transition look (approximates the export)
  const dip = $("#stDip");
  dip.style.opacity = 0;
  if (b >= 0) {
    const A = slots[a % 2].box, B = slots[b % 2].box, q = p;
    const dirX = type.endsWith("_left") ? -1 : type.endsWith("_right") ? 1 : 0, dirY = type.endsWith("_up") ? -1 : type.endsWith("_down") ? 1 : 0;
    if (type.startsWith("dip")) {
      dip.style.background = type === "dip_white" ? "#fff" : "#000";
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
  // input overlay follows the clip that's mostly on screen
  const dom = b >= 0 && p > 0.5 ? b : a;
  if (dom >= 0) {
    const c = st.clips[dom], slot = slots[dom % 2];
    stUi.ovSlot = slot;
    if (stUi.ov && stUi.ovSrc !== c.src) { stUi.ovSrc = c.src; stUi.ov.setData(null); loadInputs(c.src).then((inp) => { if (stUi.ovSrc === c.src) stUi.ov.setData(inp); }); }
  }
  stPaint();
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
  for (const ti of st.titles) {
    if (t < ti.at || t >= ti.at + ti.dur || !ti.text.trim()) continue;
    tl.append(h("div", { class: `st-title ${ti.pos} ${ti.style}` + (stUi.sel?.id === ti.id ? " sel" : ""),
      style: `font-size:${SH * ti.size / 100}px;color:${ti.color};--o:${Math.max(1, SH * ti.size / 100 / 14)}px` }, h("span", {}, ti.text)));
  }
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
  const t = stUi.t, gf = st.fadeMusic === false ? 0 : stGlobalFade(t);
  const live = new Set();
  for (const m of st.music) {
    live.add(m.id);
    let el = stUi.audio.get(m.id);
    if (!el || el.dataset.src !== m.src) { el?.pause(); el = new Audio(convertFileSrc(m.src)); el.dataset.src = m.src; el.preload = "auto"; stUi.audio.set(m.id, el); }
    const inside = t >= m.at && t < m.at + m.dur && t < stTotal();
    if (stUi.playing && inside) {
      const want = m.from + (t - m.at), tl = t - m.at;
      let g = m.vol / 100;
      if (m.fadeIn > 0 && tl < m.fadeIn) g *= tl / m.fadeIn;
      if (m.fadeOut > 0 && m.dur - tl < m.fadeOut) g *= (m.dur - tl) / m.fadeOut;
      el.volume = clamp(g * (1 - gf), 0, 1);
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
    } else if (!el.paused) el.pause();
  }
  for (const [id, el] of stUi.audio) if (!live.has(id)) { el.pause(); stUi.audio.delete(id); }
}

// ---------------- playback ----------------
function stSeek(t) {
  if (!st) return;
  stUi.t = clamp(t, 0, stTotal());
  if (stUi.playing) { stUi.clock0 = performance.now(); stUi.t0 = stUi.t; }
  stPlace(stUi.t);
}
function stTick() {
  if (!stUi.playing) return;
  if (!$("#stStage")) return stStop();
  stUi.t = stUi.t0 + (performance.now() - stUi.clock0) / 1000;
  if (stUi.t >= stTotal()) { stStop(); stSeek(0); return; }
  stPlace(stUi.t);
  stFollow();
  stUi.raf = requestAnimationFrame(stTick);
}
function stToggle() {
  if (stUi.playing) return stStop();
  if (!st.clips.length) return;
  if (stUi.t >= stTotal() - 0.05) stUi.t = 0;
  stUi.playing = true;
  stUi.clock0 = performance.now();
  stUi.t0 = stUi.t;
  $("#stPlay").textContent = "⏸";
  stTick();
}
function stStop() {
  stUi.playing = false;
  cancelAnimationFrame(stUi.raf);
  for (const s of $("#stStage") ? stSlots() : []) s.v.pause();
  for (const el of stUi.audio.values()) el.pause();
  if ($("#stPlay")) $("#stPlay").textContent = "▶";
}
// keep the playhead visible while playing
function stFollow() {
  const tl = $("#stTl");
  if (!tl) return;
  const x = ST_HEAD + stUi.t * stUi.pps;
  if (x > tl.scrollLeft + tl.clientWidth - 40 || x < tl.scrollLeft + ST_HEAD) tl.scrollLeft = x - 120;
}

// ---------------- timeline ----------------
const ST_HEAD = 90; // track label column (px)
function stDrawTimeline() {
  const tl = $("#stTl");
  if (!tl || !st) return;
  const scroll = tl.scrollLeft;
  const pps = stUi.pps, L = stTimes(), total = L.total;
  const end = Math.max(total, ...st.titles.map((t) => t.at + t.dur), ...st.music.map((m) => m.at + m.dur), 10) + 10;
  tl.innerHTML = "";
  const inner = h("div", { class: "st-inner", style: `width:${ST_HEAD + end * pps}px` });
  const ruler = h("div", { class: "st-ruler", id: "stRuler" }, h("div", { class: "st-lbl" }, ""));
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((x) => x * pps >= 70) || 600;
  for (let x = 0; x <= end; x += step) ruler.append(h("span", { class: "st-tick", style: `left:${ST_HEAD + x * pps}px` }, fmtTime(x)));
  inner.append(ruler);
  const track = (kind, label, kids) => h("div", { class: "st-track k-" + kind, "data-kind": kind }, h("div", { class: "st-lbl" }, label), ...kids);
  const block = (kind, item, x, w, body, cls = "") =>
    h("div", { class: `st-block k-${kind}${stUi.sel?.id === item.id && stUi.sel?.kind === kind ? " sel" : ""} ${cls}`, "data-id": item.id, "data-kind": kind, style: `left:${ST_HEAD + x * pps}px;width:${Math.max(6, w * pps)}px` },
      h("div", { class: "st-h l", "data-edge": "l" }), body, h("div", { class: "st-h r", "data-edge": "r" }));
  const vKids = [];
  st.clips.forEach((c, i) => {
    const ramp = c.ramp?.length > 0;
    const info = [fmtT(L.dur[i]), ramp ? "ramp" : c.speed !== 1 ? `${c.speed}×` : "", c.mute ? "muted" : "", c.zoom > 1 ? `zoom ${c.zoom.toFixed(1)}×` : ""].filter(Boolean).join(" · ");
    const b = block("clip", c, L.start[i], L.dur[i], h("div", { class: "st-bbody" }, h("span", {}, c.name), h("small", {}, info)), ramp || c.speed !== 1 ? "speed" : "");
    const th = stUi.thumbs.get(c.src);
    if (th) b.style.backgroundImage = `linear-gradient(rgba(20,20,24,.55),rgba(20,20,24,.55)),url("${th}")`;
    else stThumb(c.src);
    // fade handles (Vegas style): drag the top corners inward
    b.append(h("i", { class: "st-fadein", style: `width:${c.fadeIn * pps}px` }), h("i", { class: "st-fadeout", style: `width:${c.fadeOut * pps}px` }),
      h("div", { class: "st-fh l", "data-edge": "fl", title: "Drag to fade in", style: `left:${c.fadeIn * pps}px` }),
      h("div", { class: "st-fh r", "data-edge": "fr", title: "Drag to fade out", style: `right:${c.fadeOut * pps}px` }));
    if (ramp) b.append(stRampSpark(c, L.dur[i] * pps));
    vKids.push(b);
  });
  // transitions sit over the overlap; plain cuts get a ◆ to add one
  st.clips.forEach((c, i) => {
    if (i + 1 >= st.clips.length) return;
    if (L.tr[i] > 0) {
      const sel = stUi.sel?.kind === "trans" && stUi.sel.id === c.id;
      vKids.push(h("div", { class: "st-trans" + (sel ? " sel" : ""), "data-trans": c.id, title: trName(c.tr.type) + " · click to edit",
        style: `left:${ST_HEAD + L.start[i + 1] * pps}px;width:${Math.max(14, L.tr[i] * pps)}px` },
        h("span", {}, (ST_TRANS.find((x) => x[0] === c.tr.type)?.[2] || "◆") + (L.tr[i] * pps > 70 ? " " + trName(c.tr.type) : ""))));
    } else {
      vKids.push(h("button", { class: "st-cut", "data-cut": c.id, title: "Add a transition", style: `left:${ST_HEAD + (L.start[i] + L.dur[i]) * pps}px` }, "◆"));
    }
  });
  inner.append(track("clip", "🎬 Video", vKids));
  inner.append(track("title", "T  Text", st.titles.map((t) => block("title", t, t.at, t.dur, h("div", { class: "st-bbody" }, h("span", {}, t.text || "(empty)"))))));
  inner.append(track("music", "♪ Music", st.music.map((m) => block("music", m, m.at, m.dur, h("div", { class: "st-bbody" }, h("span", {}, "♪ " + m.name), h("small", {}, m.vol + "%"))))));
  inner.append(h("div", { class: "st-after", style: `left:${ST_HEAD + total * pps}px` }));
  if (st.fadeStart > 0) inner.append(h("div", { class: "st-gfade l", style: `left:${ST_HEAD}px;width:${st.fadeStart * pps}px`, title: "Video fades in" }));
  if (st.fadeEnd > 0) inner.append(h("div", { class: "st-gfade r", style: `left:${ST_HEAD + (total - st.fadeEnd) * pps}px;width:${st.fadeEnd * pps}px`, title: "Video fades out" }));
  inner.append(h("div", { class: "st-head", id: "stHead", style: `left:${ST_HEAD + stUi.t * pps}px` }));
  tl.append(inner);
  tl.scrollLeft = scroll;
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
  svg.innerHTML = `<polyline points="${pts.join(" ")}" fill="none" stroke="#fece12" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
  return svg;
}
async function stThumb(src) {
  if (stUi.thumbs.has(src)) return;
  stUi.thumbs.set(src, "");
  try {
    const r = await rec("thumb\t" + src);
    if (r.ok) { stUi.thumbs.set(src, convertFileSrc(r.thumb)); stDrawTimeline(); }
  } catch {}
}

function stSnap(t, ignoreId) {
  const L = stTimes();
  const pts = [0, stUi.t, L.total];
  L.start.forEach((x, i) => pts.push(x, x + L.dur[i]));
  for (const x of [...st.titles, ...st.music]) if (x.id !== ignoreId) pts.push(x.at, x.at + x.dur);
  const tol = 8 / stUi.pps;
  let best = t, bd = tol;
  for (const p of pts) if (Math.abs(p - t) < bd) { bd = Math.abs(p - t); best = p; }
  return best;
}
function stTimeAt(clientX) {
  const tl = $("#stTl");
  return Math.max(0, (clientX - tl.getBoundingClientRect().left + tl.scrollLeft - ST_HEAD) / stUi.pps);
}
// the cut (clip index before it) closest to time t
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
  stPush();
  const c = st.clips[i];
  c.tr = type ? { type, dur: c.tr?.dur || 0.5, ease: c.tr?.ease || "inout" } : null;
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
function stSetupTimelineInput() {
  const tl = $("#stTl");
  tl.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const t = stTimeAt(e.clientX);
    stUi.pps = clamp(stUi.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), 4, 300);
    stDrawTimeline();
    tl.scrollLeft = ST_HEAD + t * stUi.pps - (e.clientX - tl.getBoundingClientRect().left);
  }, { passive: false });
  // drops from the bin: clips, music or transitions
  tl.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  tl.addEventListener("drop", (e) => {
    e.preventDefault();
    let d;
    try { d = JSON.parse(e.dataTransfer.getData("text/plain")); } catch { return; }
    const t = stTimeAt(e.clientX);
    if (d.trans) return stSetTransition(stNearestCut(t), d.trans);
    const kind = e.target.closest(".st-track")?.dataset.kind;
    if (kind === "music") stAddMusic(d.src, d.name, stSnap(t));
    else stAddClip(d.src, d.name, t);
  });
  tl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const cut = e.target.closest(".st-cut");
    if (cut) { e.preventDefault(); stTransMenu(st.clips.findIndex((c) => c.id === cut.dataset.cut), e.clientX - 20, e.clientY + 12); return; }
    const trn = e.target.closest(".st-trans");
    if (trn) { stUi.sel = { kind: "trans", id: trn.dataset.trans }; stRenderInspector(); stDrawTimeline(); return; }
    const b = e.target.closest(".st-block");
    if (!b && e.target.closest(".st-lbl")) return;
    if (!b) {
      stStop();
      stUi.drag = { type: "scrub" };
      stSeek(stTimeAt(e.clientX));
    } else {
      const kind = b.dataset.kind, id = b.dataset.id;
      stUi.sel = { kind, id };
      const it = stSelItem();
      stPush();
      stUi.drag = { type: kind, id, edge: e.target.dataset.edge || "", x0: e.clientX, orig: JSON.parse(JSON.stringify(it)), moved: false };
      stRenderInspector();
      stDrawTimeline();
    }
    e.preventDefault();
    window.addEventListener("pointermove", stDragMove);
    window.addEventListener("pointerup", stDragEnd, { once: true });
  });
  // drag the picture to reframe
  $("#stStage").addEventListener("pointerdown", (e) => {
    const slot = stUi.ovSlot, c = st.clips[stUi.idx];
    if (!c || !slot || e.button !== 0) return;
    stUi.sel = { kind: "clip", id: c.id };
    stPush();
    const p0 = { x: e.clientX, y: e.clientY, panX: c.panX, panY: c.panY };
    const box = slot.box.getBoundingClientRect(), v = slot.v.getBoundingClientRect();
    const freeX = v.width - box.width, freeY = v.height - box.height;
    const mv = (ev) => {
      if (freeX > 1) c.panX = clamp(p0.panX - (ev.clientX - p0.x) / freeX, 0, 1);
      if (freeY > 1) c.panY = clamp(p0.panY - (ev.clientY - p0.y) / freeY, 0, 1);
      stPlace(stUi.t);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true });
  });
}
function stDragMove(e) {
  const d = stUi.drag;
  if (!d) return;
  if (d.type === "scrub") { stSeek(stTimeAt(e.clientX)); return; }
  const dt = (e.clientX - d.x0) / stUi.pps;
  if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
  if (!d.moved) return;
  const it = stSelItem(), o = d.orig;
  if (!it) return;
  if (d.type === "clip") {
    const len = cOut(it);
    if (d.edge === "fl") it.fadeIn = Math.round(clamp(o.fadeIn + dt, 0, len / 2) * 20) / 20;
    else if (d.edge === "fr") it.fadeOut = Math.round(clamp(o.fadeOut - dt, 0, len / 2) * 20) / 20;
    else if (d.edge === "l") it.in = clamp(o.in + dt * (it.ramp?.length ? 1 : o.speed), 0, o.out - 0.2);
    else if (d.edge === "r") it.out = clamp(o.out + dt * (it.ramp?.length ? 1 : o.speed), o.in + 0.2, o.dur);
    else {
      const t = stTimeAt(e.clientX);
      const rest = st.clips.filter((c) => c.id !== it.id);
      let i = 0, acc = 0;
      while (i < rest.length && acc + cOut(rest[i]) / 2 < t) { acc += cOut(rest[i]); i++; }
      st.clips = [...rest.slice(0, i), it, ...rest.slice(i)];
    }
  } else if (d.type === "title") {
    if (d.edge === "l") { const a = clamp(stSnap(o.at + dt, it.id), 0, o.at + o.dur - 0.2); it.at = a; it.dur = o.at + o.dur - a; }
    else if (d.edge === "r") it.dur = Math.max(0.2, stSnap(o.at + o.dur + dt, it.id) - o.at);
    else it.at = Math.max(0, stSnap(o.at + dt, it.id));
  } else if (d.type === "music") {
    if (d.edge === "l") {
      const a = clamp(stSnap(o.at + dt, it.id), Math.max(0, o.at - o.from), o.at + o.dur - 0.5);
      it.from = o.from + (a - o.at); it.at = a; it.dur = o.dur - (a - o.at);
    } else if (d.edge === "r") it.dur = clamp(stSnap(o.at + o.dur + dt, it.id) - o.at, 0.5, o.srcDur - o.from);
    else it.at = Math.max(0, stSnap(o.at + dt, it.id));
  }
  stDrawTimeline();
  if (d.type === "clip" && (d.edge === "l" || d.edge === "r")) {
    const i = st.clips.indexOf(it), L = stTimes();
    stUi.t = clamp(L.start[i] + (d.edge === "l" ? 0 : L.dur[i] - 0.03), 0, L.total);
  }
  stPlace(stUi.t);
}
function stDragEnd() {
  window.removeEventListener("pointermove", stDragMove);
  const d = stUi.drag;
  stUi.drag = null;
  if (!d || d.type === "scrub") return;
  if (!d.moved) { stUi.undo.pop(); stRenderInspector(); return; } // just a click: select
  stChanged(true);
}

// ---------------- edit commands ----------------
function stSplit() {
  const t = stUi.t, s = stUi.sel;
  const pick = (arr) => arr.find((x) => x.id === s?.id && t > x.at + 0.1 && t < x.at + x.dur - 0.1);
  if (s?.kind === "title" || s?.kind === "music") {
    const arr = s.kind === "title" ? st.titles : st.music;
    const x = pick(arr);
    if (x) {
      stPush();
      const a = t - x.at;
      const y = { ...x, id: uid(), at: t, dur: x.dur - a };
      if (s.kind === "music") y.from = x.from + a;
      x.dur = a;
      arr.push(y);
      stUi.sel = { kind: s.kind, id: y.id };
      return stChanged(true);
    }
  }
  const L = stTimes();
  let i = stUi.idx;
  // during a transition, split the clip that's selected (or the outgoing one)
  if (s?.kind === "clip") { const k = st.clips.findIndex((c) => c.id === s.id); if (k >= 0 && t > L.start[k] && t < L.start[k] + L.dur[k]) i = k; }
  const c = st.clips[i];
  if (!c) return;
  const src = cMap(c).src(t - L.start[i]);
  if (src - c.in < 0.1 || c.out - src < 0.1) return toast("Move the playhead inside a clip to split it");
  stPush();
  const b = { ...JSON.parse(JSON.stringify(c)), id: uid(), in: src, fadeIn: 0 };
  c.out = src; c.fadeOut = 0; c.tr = null;
  st.clips.splice(i + 1, 0, b);
  stUi.sel = { kind: "clip", id: b.id };
  stChanged(true);
}
function stDelete() {
  const s = stUi.sel;
  if (!s) return toast("Click a clip, transition, text or music block first");
  stPush();
  if (s.kind === "trans") { const c = st.clips.find((x) => x.id === s.id); if (c) c.tr = null; }
  else if (s.kind === "clip") st.clips = st.clips.filter((x) => x.id !== s.id);
  else if (s.kind === "title") st.titles = st.titles.filter((x) => x.id !== s.id);
  else st.music = st.music.filter((x) => x.id !== s.id);
  stUi.sel = null;
  stChanged(true);
}
function stDuplicate() {
  const it = stSelItem(), s = stUi.sel;
  if (!it || s.kind === "trans") return;
  stPush();
  const y = { ...JSON.parse(JSON.stringify(it)), id: uid() };
  if (s.kind === "clip") { y.tr = null; st.clips.splice(st.clips.indexOf(it) + 1, 0, y); }
  else { y.at = it.at + it.dur; (s.kind === "title" ? st.titles : st.music).push(y); }
  stUi.sel = { kind: s.kind, id: y.id };
  stChanged(true);
}

document.addEventListener("keydown", (e) => {
  if (page !== "editor" || edTab !== "studio" || !$("#stStage")) return;
  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" && document.activeElement.type !== "range" && document.activeElement.type !== "checkbox" || tag === "TEXTAREA" || tag === "SELECT") return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && k === "z") { e.preventDefault(); stUndo(e.shiftKey); }
  else if (e.ctrlKey && k === "y") { e.preventDefault(); stUndo(true); }
  else if (e.ctrlKey && k === "d") { e.preventDefault(); stDuplicate(); }
  else if (e.ctrlKey) return;
  else if (k === " ") { e.preventDefault(); stToggle(); }
  else if (k === "s" || k === "c") stSplit();
  else if (k === "delete" || k === "backspace") stDelete();
  else if (k === "escape") { stUi.sel = null; stRenderInspector(); stDrawTimeline(); }
  else if (k === "arrowleft" || k === "arrowright") { e.preventDefault(); stStop(); stSeek(stUi.t + (k === "arrowleft" ? -1 : 1) * (e.shiftKey ? 1 : 1 / 60)); }
  else if (k === "t") { const i = stNearestCut(stUi.t); if (i >= 0) stSetTransition(i, st.clips[i].tr?.type || "dissolve"); }
  else if (k === "home") stSeek(0);
  else if (k === "end") stSeek(stTotal());
  else if (k === "=" || k === "+") { stUi.pps = clamp(stUi.pps * 1.25, 4, 300); stDrawTimeline(); }
  else if (k === "-") { stUi.pps = clamp(stUi.pps / 1.25, 4, 300); stDrawTimeline(); }
});

// ---------------- projects ----------------
async function stProjectsMenu() {
  stStop();
  const list = await invoke("studio_list").catch(() => []);
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg) dlg.remove(); } },
    h("div", { class: "st-modal" },
      h("h2", {}, "Projects"),
      h("p", { class: "muted small" }, "Projects save automatically while you edit."),
      h("button", { class: "btn", onclick: async () => { await stSave(); st = newStudio(); stUi.file = ""; stUi.undo = []; stUi.redo = []; stUi.sel = null; stUi.t = 0; dlg.remove(); renderPage(); } }, "+ New project"),
      h("div", { class: "st-projlist" }, list.length ? list.map((p) => h("div", { class: "st-proj" },
        h("b", {}, p.name), h("small", { class: "muted" }, new Date(p.modified * 1000).toLocaleString()),
        h("span", { class: "spacer" }),
        h("button", { class: "btn ghost small", onclick: async () => {
          await stSave();
          const pj = await invoke("studio_load", { name: p.name });
          if (!pj) return toast("Couldn't open that project");
          st = Object.assign(newStudio(), pj); stUi.file = p.name; stUi.undo = []; stUi.redo = []; stUi.sel = null; stUi.t = 0;
          dlg.remove(); renderPage();
        } }, "Open"),
        h("button", { class: "btn ghost small", onclick: async () => { if (!confirm(`Delete project "${p.name}"? Your clips are not touched.`)) return; await invoke("studio_delete", { name: p.name }); dlg.remove(); stProjectsMenu(); } }, "Delete")))
        : h("p", { class: "muted" }, "No saved projects yet."))));
  document.body.append(dlg);
}

// ---------------- export ----------------
function stDims(p) {
  const ar = stCanvasAr();
  const short = p.short || st.custom.short;
  const even = (n) => Math.round(n / 2) * 2;
  return ar >= 1 ? [even(short * ar), short] : [short, even(short / ar)];
}
function stExportDialog() {
  stStop();
  if (!st.clips.length) return toast("Add at least one clip first");
  const body = h("div", { class: "st-exp" });
  const dlg = h("div", { class: "st-modalbg", onclick: (e) => { if (e.target === dlg && !stExportTimer) dlg.remove(); } },
    h("div", { class: "st-modal wide" }, h("h2", {}, "Export video"), body));
  const draw = () => {
    body.innerHTML = "";
    const p = ST_PRESETS[st.preset] || ST_PRESETS.yt1080;
    const groups = {};
    for (const [k, v] of Object.entries(ST_PRESETS)) (groups[v.group] ??= []).push([k, v]);
    for (const [g, items] of Object.entries(groups))
      body.append(h("h4", {}, g), h("div", { class: "st-presets" }, items.map(([k, v]) => h("button", { class: "st-preset" + (st.preset === k ? " on" : ""), onclick: () => {
        st.preset = k;
        if (v.canvas && v.canvas !== st.canvas) {
          st.canvas = v.canvas;
          if (v.canvas === "9:16" && st.fill === "crop") st.fill = "blur";
          stMark(); $("#stFill").value = st.fill; stLayout();
          toast(`Canvas switched to ${v.canvas} for ${v.label}`);
        }
        stChanged(); draw();
      } }, h("b", {}, v.label), h("small", {}, v.canvas || "any shape")))));
    const [w, hgt] = stDims(p);
    const fps = p.fps ?? st.custom.fps;
    const total = stTotal();
    body.append(h("p", { class: "muted small" }, p.note));
    if (st.preset === "custom")
      body.append(h("div", { class: "st-row" },
        h("select", { onchange: (e) => { st.custom.short = Number(e.target.value); draw(); } }, [[720, "720p"], [1080, "1080p"], [1440, "1440p"], [2160, "4K"]].map(([v, l]) => h("option", { value: v, selected: st.custom.short === v }, l))),
        h("select", { onchange: (e) => { st.custom.fps = Number(e.target.value); draw(); } }, [[30, "30 fps"], [60, "60 fps"], [0, "Same as clips"]].map(([v, l]) => h("option", { value: v, selected: st.custom.fps === v }, l))),
        h("input", { type: "number", min: 2, max: 150, value: st.custom.mbps, style: "width:80px", onchange: (e) => { st.custom.mbps = clamp(Number(e.target.value) || 16, 2, 150); draw(); } }), h("span", { class: "muted small" }, "Mbps")));
    body.append(h("div", { class: "st-kv" },
      h("span", {}, "Size"), h("b", {}, `${w}×${hgt}`), h("span", {}, "Frame rate"), h("b", {}, fps ? fps + " fps" : "same as clips"),
      h("span", {}, "Length"), h("b", {}, fmtT(total)),
      h("span", {}, p.targetMB ? "File size" : "Bitrate"), h("b", {}, p.targetMB ? `under ${Math.ceil(p.targetMB)} MB` : `${((p.kbps || st.custom.mbps * 1000) / 1000).toFixed(0)} Mbps · about ${Math.round((p.kbps || st.custom.mbps * 1000) * total / 8000)} MB`)));
    if (p.max && total > p.max) body.append(h("p", { class: "warnline" }, `⚠ ${p.label} allows up to ${fmtTime(p.max)}; this video is ${fmtTime(total)}. Trim it down or it may be rejected.`));
    if (p.canvas && p.canvas !== st.canvas) body.append(h("p", { class: "warnline" }, `⚠ ${p.label} expects ${p.canvas}; your canvas is ${st.canvas}.`));
    const nameIn = h("input", { type: "text", value: st.name, style: "flex:1" });
    body.append(h("div", { class: "st-row" }, h("span", { class: "muted small" }, "File name"), nameIn, h("span", { class: "muted small" }, ".mp4")),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.burnInputs, onchange: (e) => { st.burnInputs = e.target.checked; stChanged(); } }), h("span", {}, "Burn input overlay (keys + mouse)")),
      h("div", { class: "ed-progress hidden", id: "stProg" }, h("div", { id: "stProgBar" })),
      h("div", { class: "muted small", id: "stExpMsg" }),
      h("div", { class: "st-row end" },
        h("button", { class: "btn ghost", onclick: () => { if (stExportTimer) rec("export_cancel"); else dlg.remove(); } }, "Close"),
        h("button", { class: "btn", id: "stGo", onclick: () => stDoExport(nameIn.value, [w, hgt], fps, p) }, "Export")));
  };
  draw();
  document.body.append(dlg);
}
async function stDoExport(fileName, [w, hgt], fps, p) {
  const total = stTotal();
  const name = (fileName || st.name || "video").replace(/[\\/:*?"<>|]/g, "_").trim() || "video";
  const dir = (outDir || st.clips[0].src.replace(/[^\\/]+$/, "")).replace(/[\\/]?$/, "\\");
  const spec = {
    out: dir + name + ".mp4",
    segments: st.clips.map((c, i) => ({ src: c.src, start: c.in, end: c.out, speed: c.speed, volume: c.vol, mute: c.mute, fadeIn: c.fadeIn, fadeOut: c.fadeOut, fadeColor: c.fadeColor,
      zoom: c.zoom, panX: c.panX, panY: c.panY, brightness: c.bright, contrast: c.contrast, saturation: c.sat,
      ramp: c.ramp?.length ? c.ramp : undefined,
      transition: c.tr && i + 1 < st.clips.length ? { type: c.tr.type, dur: c.tr.dur, ease: c.tr.ease } : undefined })),
    fadeStart: st.fadeStart || 0, fadeEnd: st.fadeEnd || 0, fadeMusic: st.fadeMusic !== false,
    width: w, height: hgt, fill: st.fill, aspect: st.canvas,
    titles: st.titles.filter((t) => t.text.trim() && t.at < total).map((t) => ({ text: t.text, start: t.at, end: Math.min(total, t.at + t.dur), pos: t.pos, size: t.size, color: t.color, style: t.style })),
    audio: st.music.filter((m) => m.at < total).map((m) => ({ src: m.src, at: m.at, from: m.from, dur: Math.min(m.dur, total - m.at), volume: m.vol, fadeIn: m.fadeIn, fadeOut: m.fadeOut })),
    inputs: !!st.burnInputs, exact: true,
    maxFps: fps || 0, targetMB: p.targetMB || 0, bitrateKbps: p.targetMB ? 0 : p.kbps || st.custom.mbps * 1000,
  };
  if (clips.some((c) => c.path.toLowerCase() === spec.out.toLowerCase()) && !confirm(`${name}.mp4 already exists. Replace it?`)) return;
  if (!(await ensureRecorder())) return;
  let r;
  try { r = await rec("export\t" + JSON.stringify(spec)); } catch (e) { return toast("Recorder isn't running: " + e); }
  if (!r.ok) return toast("Export failed: " + r.error, 5000);
  $("#stGo").disabled = true;
  $("#stProg").classList.remove("hidden");
  const msg = $("#stExpMsg");
  msg.textContent = "Rendering on your GPU…";
  const t0 = Date.now();
  clearInterval(stExportTimer);
  stExportTimer = setInterval(async () => {
    let s;
    try { s = await rec("export_status"); } catch { return; }
    if ($("#stProgBar")) $("#stProgBar").style.width = Math.round(s.progress * 100) + "%";
    if (s.running) {
      if (s.progress > 0.03 && msg) { const left = (Date.now() - t0) / s.progress * (1 - s.progress) / 1000; msg.textContent = `Rendering on your GPU… ${Math.round(s.progress * 100)}% · about ${fmtTime(left)} left`; }
      return;
    }
    clearInterval(stExportTimer);
    stExportTimer = null;
    if (!$("#stGo")) return;
    $("#stGo").disabled = false;
    msg.innerHTML = "";
    if (s.error) { msg.textContent = "✕ " + s.error; msg.style.color = "var(--danger)"; return; }
    msg.style.color = "";
    msg.append("✓ Saved ", h("b", {}, name + ".mp4"), " ",
      h("button", { class: "btn ghost small", onclick: () => invoke("show_in_folder", { path: s.out }) }, "Show in folder"),
      h("button", { class: "btn ghost small", onclick: () => invoke("open_path", { path: s.out }) }, "Play"));
    toast("Export done");
    loadClips();
  }, 400);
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
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true });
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
