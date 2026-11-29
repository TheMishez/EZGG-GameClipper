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
const stUi = { pps: 40, sel: null, playing: false, t: 0, idx: 0, raf: 0, undo: [], redo: [], drag: null, audio: new Map(), thumbs: new Map(), saveT: 0, binTab: "clips", file: "" };
let stExportTimer = null;
let edTab = "simple";

const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const cOut = (c) => (c.out - c.in) / c.speed;
const stTotal = () => (st?.clips || []).reduce((a, c) => a + cOut(c), 0);
const cStart = (i) => st.clips.slice(0, i).reduce((a, c) => a + cOut(c), 0);
const fmtT = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`; };

function newStudio() {
  return { v: 1, name: "My video", canvas: "16:9", fill: "crop", clips: [], titles: [], music: [], preset: "yt1080", custom: { short: 1080, fps: 60, mbps: 16 }, burnInputs: false };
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
  return { id: uid(), src, name, dur, in: inT, out: outT ?? dur, speed: 1, vol: 100, mute: false, zoom: 1, panX: 0.5, panY: 0.5, bright: 1, contrast: 1, sat: 1, fadeIn: 0, fadeOut: 0, fadeColor: "black" };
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
  stSeek(Math.min(stUi.t, stTotal()), false);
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
  const video = h("video", { id: "stVideo", preload: "auto", playsinline: true });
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
            h("div", { class: "st-clipbox", id: "stClipBox" }, video),
            h("div", { class: "st-fade", id: "stFade" }),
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

  video.addEventListener("loadedmetadata", stLayout);
  video.addEventListener("seeked", stPaint);
  const ov = createInputOverlay($("#stStage"), () => video.currentTime);
  stUi.ov = ov;
  $("#stInputsBtn").append(inputsToggle(ov));
  ov.setVisible(S.ui?.showInputs !== false);
  stRenderBin();
  stRenderInspector();
  stDrawTimeline();
  stSetupTimelineInput();
  stLayout();
  stSeek(Math.min(stUi.t, stTotal()), false);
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
  bin.append(h("div", { class: "seg wide" }, tab("clips", "Clips"), tab("audio", "Music"), tab("titles", "Text")));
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
  const arr = s.kind === "clip" ? st.clips : s.kind === "title" ? st.titles : st.music;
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
      h("p", { class: "muted small" }, "Click anything on the timeline to edit it. Space plays, S splits, Del deletes, Ctrl+Z undoes, ← → step a frame (Shift = 1 s), + − zoom."),
      h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: st.burnInputs, onchange: (e) => { st.burnInputs = e.target.checked; stChanged(); } }),
        h("span", {}, "Burn input overlay into the export", h("small", {}, "Keys, mouse and spray trail on every clip that recorded them.")))),
      panel("Export", h("p", { class: "muted small" }, (ST_PRESETS[st.preset] || ST_PRESETS.yt1080).label), h("button", { class: "btn", style: "width:100%", onclick: stExportDialog }, "⬆ Export video")));
    return;
  }
  if (kind === "clip") {
    const c = it;
    box.append(
      panel("Clip · " + c.name,
        h("div", { class: "st-kv" }, h("span", {}, "In"), h("b", {}, fmtT(c.in)), h("span", {}, "Out"), h("b", {}, fmtT(c.out)), h("span", {}, "Length"), h("b", {}, fmtT(cOut(c)))),
        h("span", { class: "muted small" }, "Speed"),
        stSegBtns([[0.25, "0.25×"], [0.5, "0.5×"], [1, "1×"], [1.5, "1.5×"], [2, "2×"], [4, "4×"]], c.speed, (v) => { c.speed = v; }),
        h("p", { class: "muted small" }, "Slow-mo and fast parts are exported without sound.")),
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
          h("button", { class: "btn ghost small", onclick: () => { stPush(); Object.assign(c, { bright: 1, contrast: 1, sat: 1 }); stChanged(true); } }, "Reset"))),
      panel("Transitions",
        stSlider("Fade in", 0, 3, 0.1, () => c.fadeIn, (v) => (c.fadeIn = v), (v) => v.toFixed(1) + "s"),
        stSlider("Fade out", 0, 3, 0.1, () => c.fadeOut, (v) => (c.fadeOut = v), (v) => v.toFixed(1) + "s"),
        stSegBtns([["black", "Dip to black"], ["white", "Flash white"]], c.fadeColor, (v) => (c.fadeColor = v)),
        h("button", { class: "btn ghost small", onclick: () => { stPush(); st.clips.forEach((x) => { x.fadeIn = 0.3; x.fadeOut = 0.3; x.fadeColor = c.fadeColor; }); stChanged(true); } }, "Apply short fades to every clip")));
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
function stCanvasAr() { return ST_CANVAS[st.canvas] || 16 / 9; }
function stLayout() {
  const wrap = $("#stWrap"), stage = $("#stStage");
  if (!wrap || !stage) return;
  const ar = stCanvasAr();
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const w = Math.min(W, H * ar);
  stage.style.width = w + "px";
  stage.style.height = w / ar + "px";
  const bg = $("#stBg");
  bg.width = 48; bg.height = Math.max(8, Math.round(48 / ar));
  stFrame();
  stPaint();
}
// position the <video> so the visible part matches what the export will render
function stFrame() {
  const v = $("#stVideo"), stage = $("#stStage"), box = $("#stClipBox");
  const c = st.clips[stUi.idx];
  if (!v || !stage || !c) return;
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
  stage.classList.toggle("blur", st.fill === "blur");
  stage.dataset.zoomable = c.zoom > 1 || st.fill === "crop" ? "1" : "";
}
// everything that depends on the current time: fades, titles, blur background, playhead
function stPaint() {
  if (!$("#stStage")) return;
  const t = stUi.t;
  const c = st.clips[stUi.idx];
  $("#stEmpty").classList.toggle("hidden", st.clips.length > 0);
  $("#stClipBox").classList.toggle("hidden", !c);
  // fade
  let fa = 0;
  if (c) {
    const tin = t - cStart(stUi.idx), len = cOut(c);
    if (c.fadeIn > 0 && tin < c.fadeIn) fa = Math.max(fa, 1 - tin / c.fadeIn);
    if (c.fadeOut > 0 && tin > len - c.fadeOut) fa = Math.max(fa, (tin - (len - c.fadeOut)) / c.fadeOut);
    const fade = $("#stFade");
    fade.style.background = c.fadeColor === "white" ? "#fff" : "#000";
    fade.style.opacity = clamp(fa, 0, 1);
    stFrame();
  }
  // titles
  const tl = $("#stTitles"), SH = $("#stStage").clientHeight;
  tl.innerHTML = "";
  for (const ti of st.titles) {
    if (t < ti.at || t >= ti.at + ti.dur || !ti.text.trim()) continue;
    tl.append(h("div", { class: `st-title ${ti.pos} ${ti.style}` + (stUi.sel?.id === ti.id ? " sel" : ""),
      style: `font-size:${SH * ti.size / 100}px;color:${ti.color};--o:${Math.max(1, SH * ti.size / 100 / 14)}px` }, h("span", {}, ti.text)));
  }
  // blurred background
  const v = $("#stVideo");
  if (st.fill === "blur" && c && v.readyState >= 2) {
    const bg = $("#stBg"), ctx = bg.getContext("2d");
    const W = v.videoWidth, H = v.videoHeight, ar = bg.width / bg.height;
    let sw = W, sh = H;
    if (W / H > ar) sw = H * ar; else sh = W / ar;
    try { ctx.drawImage(v, (W - sw) / 2, (H - sh) / 2, sw, sh, 0, 0, bg.width, bg.height); } catch {}
  }
  // audio levels follow fades
  if (c) {
    v.playbackRate = c.speed;
    v.muted = c.mute || c.speed !== 1;
    v.volume = clamp((c.vol / 100) * (1 - fa), 0, 1);
  }
  stSyncMusic();
  // clock + playhead
  const total = stTotal();
  $("#stTime").textContent = `${fmtT(t)} / ${fmtT(total)}`;
  const ph = $("#stHead");
  if (ph) ph.style.left = 90 + t * stUi.pps + "px";
}
function stSyncMusic() {
  const t = stUi.t;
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
      el.volume = clamp(g, 0, 1);
      if (el.paused) { el.currentTime = want; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
    } else if (!el.paused) el.pause();
  }
  for (const [id, el] of stUi.audio) if (!live.has(id)) { el.pause(); stUi.audio.delete(id); }
}

// ---------------- playback ----------------
function stLoad(i, srcTime, then) {
  const v = $("#stVideo"), c = st.clips[i];
  if (!v || !c) return;
  stUi.idx = i;
  const done = () => { v.currentTime = srcTime; stFrame(); then?.(); };
  if (v.dataset.src !== c.src) {
    v.dataset.src = c.src;
    v.src = convertFileSrc(c.src);
    v.addEventListener("loadedmetadata", done, { once: true });
    if (stUi.ov) { stUi.ov.setData(null); loadInputs(c.src).then((inp) => { if (v.dataset.src === c.src) stUi.ov.setData(inp); }); }
  } else done();
}
function stSeek(t, keepPlaying = true) {
  if (!st) return;
  const total = stTotal();
  stUi.t = clamp(t, 0, total);
  if (!st.clips.length) { stPaint(); return; }
  let i = 0;
  while (i < st.clips.length - 1 && stUi.t >= cStart(i + 1)) i++;
  const c = st.clips[i];
  const src = c.in + Math.min(cOut(c) - 0.001, Math.max(0, stUi.t - cStart(i))) * c.speed;
  stLoad(i, src, () => { if (stUi.playing && keepPlaying) $("#stVideo").play().catch(() => {}); stPaint(); });
  stPaint();
}
function stTick() {
  if (!stUi.playing) return;
  const v = $("#stVideo");
  if (!v) return stStop();
  const c = st.clips[stUi.idx];
  if (!c) return stStop();
  stUi.t = cStart(stUi.idx) + Math.max(0, v.currentTime - c.in) / c.speed;
  if (v.currentTime >= c.out - 0.02 || v.ended) {
    if (stUi.idx + 1 < st.clips.length) {
      const n = st.clips[stUi.idx + 1];
      stUi.t = cStart(stUi.idx + 1);
      stLoad(stUi.idx + 1, n.in, () => v.play().catch(() => {}));
    } else { stStop(); stSeek(0); return; }
  }
  stPaint();
  stFollow();
  stUi.raf = requestAnimationFrame(stTick);
}
function stToggle() {
  if (stUi.playing) return stStop();
  if (!st.clips.length) return;
  if (stUi.t >= stTotal() - 0.05) stSeek(0);
  stUi.playing = true;
  $("#stVideo").play().catch(() => {});
  $("#stPlay").textContent = "⏸";
  stTick();
}
function stStop() {
  stUi.playing = false;
  cancelAnimationFrame(stUi.raf);
  $("#stVideo")?.pause();
  for (const el of stUi.audio.values()) el.pause();
  if ($("#stPlay")) $("#stPlay").textContent = "▶";
}
// keep the playhead visible while playing
function stFollow() {
  const tl = $("#stTl");
  if (!tl) return;
  const x = 90 + stUi.t * stUi.pps;
  if (x > tl.scrollLeft + tl.clientWidth - 40 || x < tl.scrollLeft + 90) tl.scrollLeft = x - 120;
}

// ---------------- timeline ----------------
const ST_HEAD = 90; // track label column (px)
function stDrawTimeline() {
  const tl = $("#stTl");
  if (!tl || !st) return;
  const scroll = tl.scrollLeft;
  const pps = stUi.pps, total = stTotal();
  const end = Math.max(total, ...st.titles.map((t) => t.at + t.dur), ...st.music.map((m) => m.at + m.dur), 10) + 10;
  const width = ST_HEAD + end * pps;
  tl.innerHTML = "";
  const inner = h("div", { class: "st-inner", style: `width:${width}px` });
  // ruler
  const ruler = h("div", { class: "st-ruler", id: "stRuler" }, h("div", { class: "st-lbl" }, ""));
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => s * pps >= 70) || 600;
  for (let s = 0; s <= end; s += step)
    ruler.append(h("span", { class: "st-tick", style: `left:${ST_HEAD + s * pps}px` }, fmtTime(s)));
  inner.append(ruler);
  // tracks
  const track = (kind, label, kids) => h("div", { class: "st-track " + kind, "data-kind": kind }, h("div", { class: "st-lbl" }, label), ...kids);
  const block = (kind, item, x, w, body, cls = "") => {
    const sel = stUi.sel?.id === item.id;
    return h("div", { class: `st-block ${kind}${sel ? " sel" : ""} ${cls}`, "data-id": item.id, "data-kind": kind, style: `left:${ST_HEAD + x * pps}px;width:${Math.max(6, w * pps)}px` },
      h("div", { class: "st-h l", "data-edge": "l" }), body, h("div", { class: "st-h r", "data-edge": "r" }));
  };
  let acc = 0;
  const vBlocks = st.clips.map((c) => {
    const b = block("clip", c, acc, cOut(c),
      h("div", { class: "st-bbody" }, h("span", {}, c.name), h("small", {}, `${fmtT(cOut(c))}${c.speed !== 1 ? ` · ${c.speed}×` : ""}${c.mute ? " · muted" : ""}${c.zoom > 1 ? ` · zoom ${c.zoom.toFixed(1)}×` : ""}`)),
      c.speed !== 1 ? "speed" : "");
    const th = stUi.thumbs.get(c.src);
    if (th) b.style.backgroundImage = `linear-gradient(rgba(20,20,24,.55),rgba(20,20,24,.55)),url("${th}")`;
    else stThumb(c.src);
    if (c.fadeIn > 0) b.append(h("i", { class: "st-fadein", style: `width:${c.fadeIn / c.speed * pps}px` }));
    if (c.fadeOut > 0) b.append(h("i", { class: "st-fadeout", style: `width:${c.fadeOut * pps}px` }));
    acc += cOut(c);
    return b;
  });
  inner.append(track("clip", "🎬 Video", vBlocks));
  inner.append(track("title", "T  Text", st.titles.map((t) => block("title", t, t.at, t.dur, h("div", { class: "st-bbody" }, h("span", {}, t.text || "(empty)"))))));
  inner.append(track("music", "♪ Music", st.music.map((m) => block("music", m, m.at, m.dur, h("div", { class: "st-bbody" }, h("span", {}, "♪ " + m.name), h("small", {}, m.vol + "%"))))));
  // end-of-video shade (text / music past the end is cut off on export)
  inner.append(h("div", { class: "st-after", style: `left:${ST_HEAD + total * pps}px` }));
  inner.append(h("div", { class: "st-head", id: "stHead", style: `left:${ST_HEAD + stUi.t * pps}px` }));
  tl.append(inner);
  tl.scrollLeft = scroll;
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
  const pts = [0, stUi.t, stTotal()];
  let acc = 0;
  for (const c of st.clips) { acc += cOut(c); pts.push(acc); }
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
  // drop clips from the bin
  tl.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  tl.addEventListener("drop", (e) => {
    e.preventDefault();
    let d;
    try { d = JSON.parse(e.dataTransfer.getData("text/plain")); } catch { return; }
    const kind = e.target.closest(".st-track")?.dataset.kind;
    const t = stTimeAt(e.clientX);
    if (kind === "music") stAddMusic(d.src, d.name, stSnap(t));
    else stAddClip(d.src, d.name, t);
  });
  tl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const b = e.target.closest(".st-block");
    const onRuler = e.target.closest(".st-ruler") || (!b && !e.target.closest(".st-lbl"));
    if (onRuler && !b) {
      stStop();
      stUi.drag = { type: "scrub" };
      stSeek(stTimeAt(e.clientX), false);
    } else if (b) {
      const kind = b.dataset.kind, id = b.dataset.id;
      stUi.sel = { kind, id };
      const it = stSelItem();
      stPush();
      const edge = e.target.dataset.edge || "";
      stUi.drag = { type: kind, id, edge, x0: e.clientX, orig: { ...it }, moved: false, origIdx: kind === "clip" ? st.clips.indexOf(it) : -1 };
      stRenderInspector();
      stDrawTimeline();
    } else return;
    e.preventDefault();
    window.addEventListener("pointermove", stDragMove);
    window.addEventListener("pointerup", stDragEnd, { once: true });
  });
  // drag the picture to reframe (zoomed or cropped clips)
  const stage = $("#stStage");
  stage.addEventListener("pointerdown", (e) => {
    const c = st.clips[stUi.idx];
    if (!c || e.button !== 0) return;
    stUi.sel = { kind: "clip", id: c.id };
    stPush();
    const p0 = { x: e.clientX, y: e.clientY, panX: c.panX, panY: c.panY };
    const box = $("#stClipBox").getBoundingClientRect(), v = $("#stVideo").getBoundingClientRect();
    const freeX = v.width - box.width, freeY = v.height - box.height;
    const mv = (ev) => {
      if (freeX > 1) c.panX = clamp(p0.panX - (ev.clientX - p0.x) / freeX, 0, 1);
      if (freeY > 1) c.panY = clamp(p0.panY - (ev.clientY - p0.y) / freeY, 0, 1);
      stFrame();
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", () => { window.removeEventListener("pointermove", mv); stChanged(true); }, { once: true });
  });
}
function stDragMove(e) {
  const d = stUi.drag;
  if (!d) return;
  if (d.type === "scrub") { stSeek(stTimeAt(e.clientX), false); return; }
  const dt = (e.clientX - d.x0) / stUi.pps;
  if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
  if (!d.moved) return;
  const it = stSelItem(), o = d.orig;
  if (!it) return;
  if (d.type === "clip") {
    if (d.edge === "l") it.in = clamp(o.in + dt * o.speed, 0, o.out - 0.2);
    else if (d.edge === "r") it.out = clamp(o.out + dt * o.speed, o.in + 0.2, o.dur);
    else {
      // reorder: drop where the pointer is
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
  if (d.type === "clip" && d.edge) {
    // show the frame at the edge being trimmed
    const i = st.clips.indexOf(it);
    stLoad(i, d.edge === "l" ? it.in : Math.max(it.in, it.out - 0.03));
    stUi.t = cStart(i) + (d.edge === "l" ? 0 : cOut(it));
    stPaint();
  }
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
  const i = stUi.idx, c = st.clips[i];
  if (!c) return;
  const src = c.in + (t - cStart(i)) * c.speed;
  if (src - c.in < 0.1 || c.out - src < 0.1) return toast("Move the playhead inside a clip to split it");
  stPush();
  const b = { ...c, id: uid(), in: src, fadeIn: 0 };
  c.out = src; c.fadeOut = 0;
  st.clips.splice(i + 1, 0, b);
  stUi.sel = { kind: "clip", id: b.id };
  stChanged(true);
}
function stDelete() {
  const s = stUi.sel;
  if (!s) return toast("Click a clip, text or music block first");
  stPush();
  if (s.kind === "clip") st.clips = st.clips.filter((x) => x.id !== s.id);
  else if (s.kind === "title") st.titles = st.titles.filter((x) => x.id !== s.id);
  else st.music = st.music.filter((x) => x.id !== s.id);
  stUi.sel = null;
  stChanged(true);
}
function stDuplicate() {
  const it = stSelItem(), s = stUi.sel;
  if (!it) return;
  stPush();
  const y = { ...it, id: uid() };
  if (s.kind === "clip") st.clips.splice(st.clips.indexOf(it) + 1, 0, y);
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
    segments: st.clips.map((c) => ({ src: c.src, start: c.in, end: c.out, speed: c.speed, volume: c.vol, mute: c.mute, fadeIn: c.fadeIn, fadeOut: c.fadeOut, fadeColor: c.fadeColor,
      zoom: c.zoom, panX: c.panX, panY: c.panY, brightness: c.bright, contrast: c.contrast, saturation: c.sat })),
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
