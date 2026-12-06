// EZGG Game Clipper - built-in clip editor.
// Preview runs in the page (plain <video>); export is done by the recorder:
// lossless when you only cut, GPU re-encode for crop / speed / text / volume / size.
// Shares helpers with main.js ($, h, rec, invoke, convertFileSrc, toast, fmtTime, clips, S).

const ED_PRESETS = {
  original: { label: "Original quality", note: "Lossless if you only cut", size: 0, targetMB: 0, maxFps: 0 },
  discord10: { label: "Discord (under 10 MB)", note: "720p, fits the free upload limit", size: 720, targetMB: 9.5, maxFps: 60 },
  discord50: { label: "Discord Nitro (under 50 MB)", note: "1080p", size: 1080, targetMB: 48, maxFps: 60 },
  youtube: { label: "YouTube", note: "Full resolution, high bitrate", size: 0, targetMB: 0, maxFps: 0, bitrateKbps: 0, forceEncode: true },
  vertical: { label: "TikTok / Shorts / Reels", note: "9:16 vertical, 1080p", size: 1080, targetMB: 0, maxFps: 60, aspect: "9:16" },
};

let ed = null; // editor project
let edPlay = { idx: 0, raf: 0, playing: false };
let edExportTimer = null;
let edResizeBound = false;

function newProject(clipList) {
  return {
    segs: clipList.map((c) => ({ src: c.path, name: c.name, start: 0, end: null, speed: 1, events: c.events || [] })),
    sel: 0, aspect: "original", cropX: 0.5, text: "", textPos: "bottom", textSize: 7,
    gameVolume: 100, micVolume: 100, preset: "original", exact: true, burnInputs: false,
    name: (clipList[0]?.name || "clip") + "_edit", subtitles: [], subtitleStyle: "outline",
  };
}
function openEditor(clipList) {
  ed = newProject(clipList);
  go("editor");
  edCheckInputs();
}
// does any clip in the edit have recorded keys / mouse? (then "show my inputs" burns them in)
async function edCheckInputs() {
  const e = ed;
  if (!e) return false;
  const r = await Promise.all(e.segs.map((g) => loadInputs(g.src).catch(() => null)));
  e.hasInputs = r.some(Boolean);
  if (ed === e && typeof updateMode === "function") try { updateMode(); } catch {}
  return e.hasInputs;
}

const segOut = (g) => ((g.end ?? 0) - g.start) / g.speed;
const totalOut = () => ed.segs.reduce((a, g) => a + segOut(g), 0);
const outStartOf = (i) => ed.segs.slice(0, i).reduce((a, g) => a + segOut(g), 0);
const frontTrimmed = () => ed.segs.some((g) => g.start > 0.05);
const needsEncode = () => {
  const p = ED_PRESETS[ed.preset];
  return (S.ui?.showInputs !== false && ed.hasInputs) || (ed.exact && frontTrimmed()) || ed.segs.some((g) => g.src !== ed.segs[0].src || g.speed !== 1) || ed.aspect !== "original" || ed.text.trim() ||
    ed.gameVolume !== 100 || ed.micVolume !== 100 || p.size || p.targetMB || p.maxFps || p.forceEncode;
};

// ---------------- page ----------------
function renderEditor() {
  const view = $("#view");
  stopEdPlayback();
  view.append(editorTabs());
  if (edTab === "studio") return renderStudio(view);
  if (!ed || !ed.segs.length) {
    view.append(h("div", { class: "page" }, h("h1", {}, "Editor"), h("p", { class: "sub" }, "Pick a clip to start. You can add more clips to make a montage."), clipPicker((c) => openEditor([c]))));
    return;
  }
  const video = h("video", { id: "edVideo", preload: "auto" });
  const cropBox = h("div", { class: "ed-crop", id: "edCrop" }, h("div", { class: "ed-text", id: "edText" }));
  const masks = [0, 1, 2, 3].map((i) => h("div", { class: "ed-mask", id: "edMask" + i }));
  const stage = h("div", { class: "ed-stage" }, h("div", { class: "ed-frame", id: "edFrame" }, video, ...masks, cropBox, h("div", { id: "edSubtitlePreview", class: "ed-sub-preview" })));
  const timeLbl = h("span", { class: "ed-time", id: "edTime" }, "0:00 / 0:00");

  view.append(h("div", { class: "editor" },
    h("div", { class: "ed-main" },
      h("div", { class: "ed-head" },
        h("input", { class: "title-input", value: ed.name, oninput: (e) => (ed.name = e.target.value) }),
        h("span", { class: "tag", id: "edMode" })),
      stage,
      h("div", { class: "ed-transport" },
        h("button", { class: "btn ghost small", id: "edPlayBtn", onclick: togglePlay }, "▶ Play"),
        timeLbl,
        h("span", { id: "edInputsBtn" }),
        h("span", { class: "spacer" }),
        h("button", { class: "btn ghost small", title: "C", onclick: splitAtPlayhead }, "✂ Split"),
        h("button", { class: "btn ghost small", title: "Delete", onclick: deleteSeg }, "🗑 Delete part"),
        h("span", { class: "muted small" }, "Speed"),
        h("div", { class: "seg", id: "edSpeed" }, [0.25, 0.5, 1, 2].map((sp) => h("button", { "data-sp": sp, onclick: () => setSpeed(sp) }, sp + "×")))),
      h("div", { class: "ed-strip", id: "edStrip" }),
      h("div", { class: "ed-timeline", id: "edTimeline" }),
      h("div", { class: "ed-add" },
        h("button", { class: "btn ghost small", onclick: toggleAddList }, "+ Add a clip (montage)"),
        h("span", { class: "muted small" }, "Trim with the bar above · [ ] trim to playhead · , . step a frame · C splits · Delete removes · Space plays"),
      ),
      h("div", { id: "edAddList", class: "hidden" }, clipPicker((c) => { edInvalidateSubtitlesForTimingChange(); ed.segs.push({ src: c.path, name: c.name, start: 0, end: null, speed: 1, events: c.events || [] }); $("#edAddList").classList.add("hidden"); loadDurations().then(drawTimeline); }))),
    h("div", { class: "ed-side" },
      panel("Trim", h("div", { id: "edTrim" })),
      panel("Crop", h("div", { class: "seg wide", id: "edAspect" }, [["original", "Original"], ["16:9", "16:9"], ["9:16", "9:16"], ["1:1", "1:1"]].map(([v, l]) =>
        h("button", { class: ed.aspect === v ? "on" : "", onclick: () => { ed.aspect = v; markSeg("#edAspect", v); drawOverlay(); updateMode(); } , "data-v": v }, l))),
        h("p", { class: "muted small" }, "Drag the box on the video to frame it.")),
      panel("Text", h("input", { type: "text", placeholder: "Add a title, e.g. ACE on Mirage", value: ed.text, oninput: (e) => { ed.text = e.target.value; drawOverlay(); updateMode(); } }),
        h("div", { class: "seg wide", id: "edTextPos" }, [["top", "Top"], ["center", "Middle"], ["bottom", "Bottom"]].map(([v, l]) =>
          h("button", { class: ed.textPos === v ? "on" : "", "data-v": v, onclick: () => { ed.textPos = v; markSeg("#edTextPos", v); drawOverlay(); } }, l))),
        sliderRow("Size", 3, 15, 1, ed.textSize, (v) => { ed.textSize = v; drawOverlay(); }, (v) => v + "%")),
      panel("AI subtitles",
        h("p", { class: "muted small" }, "Generate timed captions automatically. Runs offline on your PC."),
        h("button", { class: "btn", id: "edSubGenerate", style: "width:100%", onclick: edGenerateSubtitles }, "🗨 Generate AI subtitles"),
        h("div", { class: "seg wide", id: "edSubStyle" }, [["outline","Bold outline"],["box","Caption box"],["plain","Clean text"]].map(([v,l]) => h("button", { class: ed.subtitleStyle === v ? "on" : "", "data-v": v, onclick: () => { ed.subtitleStyle = v; markSeg("#edSubStyle", v); edDrawSubtitle(); } }, l))),
        h("div", { class: "muted small", id: "edSubStatus" }, ed.subtitles.length ? (ed.subtitles.length + " timed captions ready") : "No subtitles generated yet."),
        h("button", { class: "btn ghost small", onclick: () => { ed.subtitles = []; edDrawSubtitle(); $("#edSubStatus").textContent = "Subtitles cleared"; } }, "Clear subtitles")),
      panel("Audio",
        sliderRow("Game", 0, 200, 5, ed.gameVolume, (v) => { ed.gameVolume = v; video.volume = Math.min(1, v / 100); updateMode(); }, (v) => v + "%"),
        sliderRow("Mic track", 0, 200, 5, ed.micVolume, (v) => { ed.micVolume = v; updateMode(); }, (v) => v + "%"),
        h("span", { class: "muted small" }, "Sound in slowed / sped-up parts"),
        h("div", { class: "seg wide", id: "edSlowAudio" }, [["tape", "Slow-mo sound"], ["stretch", "Keep pitch"], ["mute", "Mute"]].map(([v, l]) =>
          h("button", { class: (ed.slowAudio || "tape") === v ? "on" : "", "data-v": v, onclick: () => { ed.slowAudio = v; markSeg("#edSlowAudio", v); } }, l))),
        h("p", { class: "muted small" }, "Slow-mo sound gets slower and deeper like a movie slow-mo; Keep pitch stretches it without changing voices. Mic track only applies to clips recorded with a separate mic track.")),
      panel("Export",
        h("select", { id: "edPreset", onchange: (e) => { ed.preset = e.target.value; const p = ED_PRESETS[ed.preset]; if (p.aspect) { ed.aspect = p.aspect; markSeg("#edAspect", p.aspect); drawOverlay(); } $("#edPresetNote").textContent = p.note; updateMode(); } },
          Object.entries(ED_PRESETS).map(([k, p]) => h("option", { value: k, selected: k === ed.preset }, p.label))),
        h("p", { class: "muted small", id: "edPresetNote" }, ED_PRESETS[ed.preset].note),
        h("label", { class: "ed-check" }, h("input", { type: "checkbox", checked: ed.exact, onchange: (e) => { ed.exact = e.target.checked; updateMode(); } }),
          h("span", {}, "Frame-exact cuts", h("small", {}, "Lossless export can only cut on keyframes (about every second). On = the clip starts exactly where you trimmed it (re-encodes)."))),
        inputsCheck("Show my inputs in the video", "Your keys, mouse and spray trail, same as the ⌨ Inputs button on the preview.", () => updateMode()),
        h("button", { class: "btn", id: "edExportBtn", style: "width:100%", onclick: doExport }, "Export"),
        h("div", { class: "ed-progress hidden", id: "edProg" }, h("div", { id: "edProgBar" })),
        h("div", { class: "muted small", id: "edExportMsg" })),
    )));

  video.addEventListener("loadedmetadata", drawOverlay);
  video.addEventListener("timeupdate", edDrawSubtitle);
  // input overlay follows whichever clip the playhead is in
  const ov = createInputOverlay($("#edFrame"), () => video.currentTime);
  ed._ov = ov;
  $("#edInputsBtn").append(inputsToggle(ov));
  ov.setVisible(S.ui?.showInputs !== false);
  setupCropDrag();
  loadDurations().then(() => { drawTimeline(); seekOut(0); updateMode(); });
  // once for the whole app (it used to be added on every open), and only while the editor is up
  if (!edResizeBound) { edResizeBound = true; window.addEventListener("resize", () => { if (ed && $("#edVideo")) drawOverlay(); }); }
}

function panel(title, ...kids) { return h("div", { class: "ed-panel" }, h("h3", {}, title), ...kids); }
function sliderRow(label, min, max, step, val, on, fmt) {
  const out = h("span", { class: "val" }, fmt(val));
  return h("div", { class: "ed-slider" }, h("span", {}, label),
    h("input", { type: "range", min, max, step, value: val, oninput: (e) => { out.textContent = fmt(Number(e.target.value)); on(Number(e.target.value)); } }), out);
}
function markSeg(sel, v) { $$(sel + " button").forEach((b) => b.classList.toggle("on", b.dataset.v === v)); }
function clipPicker(onPick) {
  const box = h("div", { class: "ed-picker" });
  const fill = () => {
    box.innerHTML = "";
    if (!clips.length) box.append(h("p", { class: "muted" }, "No clips yet."));
    for (const c of clips.slice(0, 60))
      box.append(h("div", { class: "ed-pick", onclick: () => onPick(c) },
        h("video", { preload: "metadata", muted: true, src: convertFileSrc(c.path) + "#t=0.5" }), h("span", {}, c.name)));
  };
  if (clips.length) fill(); else loadClips().then(fill);
  return box;
}
function toggleAddList() { $("#edAddList").classList.toggle("hidden"); }

// segment end = null until we know the clip's duration
async function loadDurations() {
  await Promise.all(ed.segs.filter((g) => g.end == null).map((g) => new Promise((res) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.onloadedmetadata = () => { g.end = v.duration || 0; g.full = v.duration; res(); };
    v.onerror = () => { g.end = 0; res(); };
    v.src = convertFileSrc(g.src);
  })));
}

// ---------------- timeline ----------------
function drawTimeline() {
  const tl = $("#edTimeline");
  if (!tl) return;
  tl.innerHTML = "";
  const total = totalOut() || 1;
  ed.segs.forEach((g, i) => {
    const blk = h("div", { class: "ed-seg" + (i === ed.sel ? " on" : "") + (g.speed !== 1 ? " speed" : ""), style: `flex:${segOut(g) / total}`,
      onclick: (e) => {
        if (e.target.classList.contains("ed-handle")) return;
        ed.sel = i;
        const r = e.currentTarget.getBoundingClientRect();
        seekOut(outStartOf(i) + ((e.clientX - r.left) / r.width) * segOut(g));
        drawTimeline();
      } },
      h("span", {}, `${g.name.replace(/^EZClip_/, "")}${g.speed !== 1 ? " · " + g.speed + "×" : ""}`),
      h("small", {}, fmtTime(segOut(g))));
    // drag handles: front (left) and back (right) edge trim this part
    // game events / marks inside this part
    for (const ev of g.events || []) if (ev.t >= g.start && ev.t <= g.end)
      blk.append(h("i", { class: "ed-ev", style: `left:${((ev.t - g.start) / (g.end - g.start)) * 100}%`, title: ev.type }, EV_ICON[ev.type] || "•"));
    tl.append(blk);
  });
  tl.append(h("div", { class: "ed-head-line", id: "edHead" }));
  markSeg("#edSpeed", "");
  $$("#edSpeed button").forEach((b) => b.classList.toggle("on", Number(b.dataset.sp) === ed.segs[ed.sel]?.speed));
  updateHead();
  updateMode();
  drawTrimPanel();
  drawStrip();
}

// ---------------- trim strip: the whole source clip, with the kept part between two handles ----------------
function drawStrip() {
  const strip = $("#edStrip");
  const g = ed.segs[ed.sel];
  if (!strip || !g) return;
  const full = g.full || g.end;
  strip.innerHTML = "";
  const track = h("div", { class: "st-track" });
  const keep = h("div", { class: "st-keep" });
  const hl = h("div", { class: "st-handle l", title: "Drag to trim the start" }, h("i"));
  const hr = h("div", { class: "st-handle r", title: "Drag to trim the end" }, h("i"));
  const lblL = h("span", { class: "st-lbl l" }), lblR = h("span", { class: "st-lbl r" });
  const head = h("div", { class: "st-head" });
  // event icons on the full clip
  for (const ev of g.events || []) track.append(h("i", { class: "st-ev", style: `left:${(ev.t / full) * 100}%`, title: ev.type }, EV_ICON[ev.type] || "•"));
  track.append(keep, hl, hr, head);
  strip.append(h("div", { class: "st-title" }, h("b", {}, `Trim part ${ed.sel + 1}`), h("span", { class: "muted small" }, "Drag the handles · hold Shift for fine control · click the bar to look around")), track, h("div", { class: "st-lbls" }, lblL, lblR));
  const place = () => {
    const a = g.start / full, b = g.end / full;
    keep.style.left = a * 100 + "%";
    keep.style.width = (b - a) * 100 + "%";
    hl.style.left = a * 100 + "%";
    hr.style.left = b * 100 + "%";
    lblL.textContent = "Start " + fmtPrecise(g.start);
    lblR.textContent = "End " + fmtPrecise(g.end) + ` · ${fmtPrecise(segOut(g))} kept`;
  };
  place();
  strip._place = place;
  strip._head = head;
  updateStripHead();

  const drag = (edge) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.classList.add("drag");
    const r = track.getBoundingClientRect();
    const x0 = e.clientX, t0 = g[edge];
    const move = (ev) => {
      const dx = ev.clientX - x0;
      const dt = (dx / r.width) * full * (ev.shiftKey ? 0.2 : 1);
      setEdge(ed.sel, edge, t0 + dt);
      place();
      refreshBlocks();
      const tv = $$("#edTrim .ed-tval")[edge === "start" ? 0 : 1];
      if (tv) tv.textContent = fmtPrecise(g[edge]);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.classList.remove("drag");
      drawTimeline();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  hl.addEventListener("pointerdown", drag("start"));
  hr.addEventListener("pointerdown", drag("end"));
  // click anywhere on the bar = preview that moment (even in the trimmed-off parts)
  track.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".st-handle")) return;
    const r = track.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * full;
    previewAt(ed.sel, Math.max(0, Math.min(full - 0.02, t)));
  });
}
function updateStripHead() {
  const strip = $("#edStrip"), v = $("#edVideo");
  const g = ed?.segs[ed.sel];
  if (!strip?._head || !v || !g) return;
  const full = g.full || g.end;
  const on = edPlay.idx === ed.sel;
  strip._head.style.display = on ? "" : "none";
  if (on) strip._head.style.left = (v.currentTime / full) * 100 + "%";
}

// ---------------- precise trimming ----------------
const FRAME = 1 / 60;
const fmtPrecise = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, "0")}`;
function edInvalidateSubtitlesForTimingChange() {
  if (!ed?.subtitles?.length) return;
  ed.subtitles = [];
  const status = $("#edSubStatus");
  if (status) status.textContent = "Subtitles cleared because clip timing changed. Generate them again to resync.";
  edDrawSubtitle();
}
function setEdge(i, edge, t, seek = true) {
  const g = ed.segs[i];
  const before = edge === "start" ? g.start : g.end;
  const max = g.full || g.end;
  if (edge === "start") g.start = Math.max(0, Math.min(t, g.end - 0.1));
  else g.end = Math.min(max, Math.max(t, g.start + 0.1));
  const after = edge === "start" ? g.start : g.end;
  if (Math.abs(after - before) > 0.0001) edInvalidateSubtitlesForTimingChange();
  if (seek) previewAt(i, edge === "start" ? g.start : Math.max(g.start, g.end - 0.02));
}
// show the exact frame at an edge while trimming
function previewAt(i, srcTime) {
  stopEdPlayback();
  loadSeg(i, srcTime);
  setTimeout(updateHead, 30);
}
function drawTrimPanel() {
  const box = $("#edTrim");
  if (!box || !ed.segs[ed.sel]) return;
  const i = ed.sel, g = ed.segs[i];
  const max = g.full || g.end;
  box.innerHTML = "";
  const edgeRow = (edge, label) => {
    const val = h("b", { class: "ed-tval" }, fmtPrecise(g[edge]));
    const rng = h("input", { type: "range", min: 0, max: max, step: FRAME, value: g[edge],
      oninput: (e) => { setEdge(i, edge, Number(e.target.value)); val.textContent = fmtPrecise(g[edge]); e.target.value = g[edge]; refreshBlocks(); $("#edStrip")?._place?.(); },
      onchange: () => drawTimeline() });
    const nudge = (d, txt, tip) => h("button", { class: "btn ghost small", title: tip, onclick: () => { setEdge(i, edge, g[edge] + d); drawTimeline(); } }, txt);
    return h("div", { class: "ed-trimrow" },
      h("div", { class: "ed-trimhead" }, h("span", {}, label), val),
      rng,
      h("div", { class: "ed-nudges" },
        nudge(-1, "−1s", "Back 1 second"), nudge(-0.1, "−0.1", "Back 0.1 s"), nudge(-FRAME, "−1f", "Back 1 frame"),
        nudge(FRAME, "+1f", "Forward 1 frame"), nudge(0.1, "+0.1", "Forward 0.1 s"), nudge(1, "+1s", "Forward 1 second"),
        h("button", { class: "btn ghost small", title: "Set to where the playhead is", onclick: () => {
          const v = $("#edVideo");
          if (edPlay.idx !== i) return toast("Move the playhead into this part first");
          setEdge(i, edge, v.currentTime, false); drawTimeline();
        } }, "⌖ Playhead")));
  };
  box.append(
    h("p", { class: "muted small" }, `Part ${i + 1} of ${ed.segs.length} · ${fmtPrecise(segOut(g))} long. Drag the handles on the trim bar, or fine-tune here.`),
    edgeRow("start", "Start (front)"), edgeRow("end", "End (back)"));
}
// live-update block sizes without rebuilding (keeps drags smooth)
function refreshBlocks() {
  const total = totalOut() || 1;
  $$("#edTimeline .ed-seg").forEach((b, i) => {
    const g = ed.segs[i];
    if (!g) return;
    b.style.flex = String(segOut(g) / total);
    const sm = $("small", b);
    if (sm) sm.textContent = fmtTime(segOut(g));
  });
  updateHead();
}
function startTrimDrag(e, i, edge) {
  e.stopPropagation();
  e.preventDefault();
  ed.sel = i;
  $$("#edTimeline .ed-seg").forEach((b, k) => b.classList.toggle("on", k === i));
  const g = ed.segs[i];
  const tl = $("#edTimeline");
  const pxPerOutSec = tl.clientWidth / (totalOut() || 1);  // fixed for the whole drag
  const x0 = e.clientX, t0 = g[edge];
  const move = (ev) => {
    const dSrc = ((ev.clientX - x0) / pxPerOutSec) * g.speed;
    // hold Shift for fine control (1/4 speed)
    setEdge(i, edge, t0 + (ev.shiftKey ? dSrc / 4 : dSrc));
    refreshBlocks();
    const tv = $$("#edTrim .ed-tval")[edge === "start" ? 0 : 1];
    if (tv) tv.textContent = fmtPrecise(g[edge]);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    drawTimeline();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}
function currentOut() {
  const v = $("#edVideo");
  const g = ed.segs[edPlay.idx];
  if (!v || !g) return 0;
  return outStartOf(edPlay.idx) + Math.max(0, v.currentTime - g.start) / g.speed;
}
function updateHead() {
  updateStripHead();
  const head = $("#edHead");
  if (!head) return;
  const t = currentOut();
  head.style.left = (t / (totalOut() || 1)) * 100 + "%";
  $("#edTime").textContent = `${fmtTime(t)} / ${fmtTime(totalOut())}`;
}

// ---------------- playback across segments ----------------
function loadSeg(i, srcTime) {
  const v = $("#edVideo");
  const g = ed.segs[i];
  edPlay.idx = i;
  const url = convertFileSrc(g.src);
  const apply = () => { v.currentTime = srcTime; v.playbackRate = g.speed; v.preservesPitch = ed.slowAudio === "stretch"; v.muted = g.speed !== 1 && ed.slowAudio === "mute"; v.volume = Math.min(1, ed.gameVolume / 100); };
  if (v.dataset.src !== g.src) {
    v.dataset.src = g.src; v.src = url; v.addEventListener("loadedmetadata", apply, { once: true });
    if (ed._ov) { ed._ov.setData(null); loadInputs(g.src).then((inp) => { if (v.dataset.src === g.src) ed._ov.setData(inp); }); }
  }
  else apply();
}
function seekOut(t) {
  let acc = 0;
  for (let i = 0; i < ed.segs.length; i++) {
    const d = segOut(ed.segs[i]);
    if (t <= acc + d || i === ed.segs.length - 1) { loadSeg(i, ed.segs[i].start + Math.max(0, Math.min(d, t - acc)) * ed.segs[i].speed); break; }
    acc += d;
  }
  setTimeout(updateHead, 50);
}
function tick() {
  const v = $("#edVideo");
  if (!v || !edPlay.playing) return;
  const g = ed.segs[edPlay.idx];
  if (v.currentTime >= g.end - 0.02 || v.ended) {
    if (edPlay.idx + 1 < ed.segs.length) { loadSeg(edPlay.idx + 1, ed.segs[edPlay.idx + 1].start); v.play().catch(() => {}); }
    else { stopEdPlayback(); seekOut(0); return; }
  }
  updateHead();
  edPlay.raf = requestAnimationFrame(tick);
}
function togglePlay() {
  const v = $("#edVideo");
  if (!v) return;
  if (edPlay.playing) { stopEdPlayback(); return; }
  edPlay.playing = true;
  v.play().catch(() => {});
  $("#edPlayBtn").textContent = "⏸ Pause";
  tick();
}
function stopEdPlayback() {
  edPlay.playing = false;
  cancelAnimationFrame(edPlay.raf);
  const v = $("#edVideo");
  if (v) v.pause();
  if ($("#edPlayBtn")) $("#edPlayBtn").textContent = "▶ Play";
}

// ---------------- editing ----------------
function splitAtPlayhead() {
  const v = $("#edVideo");
  const i = edPlay.idx, g = ed.segs[i];
  const t = v.currentTime;
  if (t - g.start < 0.2 || g.end - t < 0.2) return toast("Move the playhead inside a part to split it");
  edInvalidateSubtitlesForTimingChange();
  ed.segs.splice(i, 1, { ...g, end: t }, { ...g, start: t });
  ed.sel = i + 1;
  drawTimeline();
}
function deleteSeg() {
  if (ed.segs.length < 2) return toast("Split first, then delete the part you don't want");
  edInvalidateSubtitlesForTimingChange();
  ed.segs.splice(ed.sel, 1);
  ed.sel = Math.min(ed.sel, ed.segs.length - 1);
  drawTimeline();
  seekOut(outStartOf(ed.sel));
}
function setSpeed(sp) {
  if (ed.segs[ed.sel]?.speed !== sp) edInvalidateSubtitlesForTimingChange();
  ed.segs[ed.sel].speed = sp;
  drawTimeline();
  seekOut(outStartOf(ed.sel));
}

// ---------------- crop + text overlay ----------------
function cropRect() {
  const v = $("#edVideo");
  const W = v?.videoWidth || 16, H = v?.videoHeight || 9;
  const ar = ed.aspect === "16:9" ? 16 / 9 : ed.aspect === "9:16" ? 9 / 16 : ed.aspect === "1:1" ? 1 : W / H;
  let cw = W, ch = H;
  if (W / H > ar) cw = H * ar; else ch = W / ar;
  return { x: (W - cw) * ed.cropX / W, y: (H - ch) / 2 / H, w: cw / W, h: ch / H };
}
function drawOverlay() {
  const frame = $("#edFrame"), box = $("#edCrop"), txt = $("#edText");
  if (!frame || !box) return;
  // fit the frame to the video inside the stage (so the crop box lines up with real pixels)
  const v = $("#edVideo"), stage = frame.parentElement;
  const vw = v?.videoWidth || 16, vh = v?.videoHeight || 9;
  const sc = Math.min(stage.clientWidth / vw, stage.clientHeight / vh);
  frame.style.width = vw * sc + "px";
  frame.style.height = vh * sc + "px";
  const r = cropRect();
  Object.assign(box.style, { left: r.x * 100 + "%", top: r.y * 100 + "%", width: r.w * 100 + "%", height: r.h * 100 + "%" });
  box.classList.toggle("active", ed.aspect !== "original");
  // dim everything outside the crop (left, right, top, bottom)
  const on = ed.aspect !== "original";
  const P = (n) => n * 100 + "%";
  const m = [
    { left: "0", top: "0", width: P(r.x), height: "100%" },
    { left: P(r.x + r.w), top: "0", width: P(1 - r.x - r.w), height: "100%" },
    { left: P(r.x), top: "0", width: P(r.w), height: P(r.y) },
    { left: P(r.x), top: P(r.y + r.h), width: P(r.w), height: P(1 - r.y - r.h) },
  ];
  m.forEach((st, i) => { const el = $("#edMask" + i); Object.assign(el.style, st); el.classList.toggle("hidden", !on); });
  txt.textContent = ed.text;
  txt.className = "ed-text " + ed.textPos;
  txt.style.fontSize = (box.clientHeight * ed.textSize / 100) + "px";
  edDrawSubtitle();
}
function setupCropDrag() {
  const box = $("#edCrop");
  let drag = null;
  box.addEventListener("pointerdown", (e) => {
    if (ed.aspect === "original") return;
    drag = { x: e.clientX, cropX: ed.cropX };
    box.setPointerCapture(e.pointerId);
  });
  box.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const frameW = $("#edFrame").clientWidth;
    const r = cropRect();
    const free = (1 - r.w) * frameW;
    if (free <= 0) return;
    ed.cropX = Math.max(0, Math.min(1, drag.cropX + (e.clientX - drag.x) / free));
    drawOverlay();
  });
  box.addEventListener("pointerup", () => (drag = null));
}

function updateMode() {
  const m = $("#edMode");
  if (!m || !ed) return;
  const enc = needsEncode();
  m.textContent = enc ? "Re-encodes on your GPU" : frontTrimmed() ? "Lossless · start snaps to a keyframe" : "Lossless · instant";
  m.className = "tag" + (enc ? "" : " acc");
}

// ---------------- simple editor AI subtitles ----------------
async function edGenerateSubtitles() {
  if (!ed || !ed.segs.length) return;
  const btn = $("#edSubGenerate"), status = $("#edSubStatus");
  const say = (m) => { if (status) status.textContent = m; };
  btn.disabled = true;
  try {
    if (!(await ensureRecorder())) return;
    const model = S.subtitles?.model || "small";
    let models = await invoke("whisper_models"), selected = models.find(x => x.name === model);
    if (!selected) throw new Error("Selected speech model is unavailable. Check Settings → Subtitles.");
    if (!selected.present) {
      if (!(await askConfirm("AI subtitles need the " + selected.label + " speech model (" + selected.sizeMB + " MB, one-time download). Download it now?"))) return;
      await invoke("download_model", { name: model });
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 800));
        models = await invoke("whisper_models"); selected = models.find(x => x.name === model);
        if (selected?.present) break;
        if (selected?.download?.error) throw new Error(selected.download.error);
        say("Downloading speech model… " + (selected?.download?.total ? Math.round(selected.download.done / selected.download.total * 100) : 0) + "%");
      }
    }
    const sources = [...new Set(ed.segs.map(g => g.src))], bySource = new Map();
    for (let k = 0; k < sources.length; k++) {
      const src = sources[k]; say("Transcribing clip " + (k + 1) + " of " + sources.length + "…");
      for (;;) {
        const result = await rec("transcribe\t" + JSON.stringify({ src, stream: -1, model, lang: S.subtitles?.lang || "auto" }));
        if (result.ok) { const data = await (await fetch(convertFileSrc(result.file))).json(); bySource.set(src, data.words || []); break; }
        if (result.error) throw new Error(result.error);
        say("Transcribing clip " + (k + 1) + " of " + sources.length + "… " + (result.progress || 0) + "%");
        await new Promise(resolve => setTimeout(resolve, 900));
      }
    }
    const words = [];
    ed.segs.forEach((g, i) => {
      const base = outStartOf(i);
      for (const [t0, t1, word] of bySource.get(g.src) || []) {
        if (t1 < g.start || t0 > g.end) continue;
        const a = base + (Math.max(t0, g.start) - g.start) / g.speed;
        const b = base + (Math.min(t1, g.end) - g.start) / g.speed;
        if (b > a) words.push({ a, b, w: String(word).trim() });
      }
    });
    words.sort((a,b) => a.a - b.a);
    const titles = [];
    for (let i = 0; i < words.length;) {
      let j = i + 1;
      while (j < words.length && j - i < 5 && words[j].a - words[j-1].b < 0.55 && !/[.!?]$/.test(words[j-1].w)) j++;
      const group = words.slice(i,j), text = group.map(x => x.w).join(" "), style = ed.subtitleStyle || "outline";
      titles.push({ text, start: group[0].a, end: Math.min(totalOut(), group[group.length-1].b + 0.22), pos: "custom", x: 0.5, y: 0.84, size: 6.5, color: "#ffffff", style: style === "plain" ? "shadow" : style === "box" ? "box" : "outline", font: "Arial", bold: true, outline: "#000000", outlineW: 1.5, boxColor: "#000000", boxAlpha: 0.65, animIn: "none", animOut: "none" });
      i = j;
    }
    ed.subtitles = titles;
    say(titles.length ? "✓ Generated " + titles.length + " caption lines. Preview them, then export." : "No speech was detected in these clips.");
    edDrawSubtitle(); updateMode();
  } catch (e) { say("Subtitle generation failed: " + e); toast("AI subtitles failed: " + e, 6000); }
  finally { if (btn) btn.disabled = false; }
}
function edDrawSubtitle() {
  const el = $("#edSubtitlePreview"), v = $("#edVideo");
  if (!el || !ed || !v) return;
  const g = ed.segs[edPlay.idx], t = g ? outStartOf(edPlay.idx) + (v.currentTime - g.start) / g.speed : 0;
  const cap = ed.subtitles?.find(x => t >= x.start && t < x.end);
  el.textContent = cap?.text || ""; el.style.display = cap ? "block" : "none";
  el.className = "ed-sub-preview " + (ed.subtitleStyle || "outline");
}
// ---------------- export ----------------
async function doExport() {
  stopEdPlayback();
  await edCheckInputs();
  const p = ED_PRESETS[ed.preset];
  const dir = exportsDir(ed.segs[0].src);
  const name = (ed.name || "clip_edit").replace(/[\\/:*?"<>|]/g, "_");
  const spec = {
    out: dir + name + ".mp4",
    segments: ed.segs.map((g) => ({ src: g.src, start: g.start, end: g.end, speed: g.speed, slowAudio: ed.slowAudio || "tape" })),
    aspect: ed.aspect, cropX: ed.cropX, text: ed.text.trim(), textPos: ed.textPos, textSize: ed.textSize,
    titles: ed.subtitles.map((t) => ({ ...t, style: ed.subtitleStyle === "plain" ? "shadow" : ed.subtitleStyle === "box" ? "box" : "outline" })),
    gameVolume: ed.gameVolume, micVolume: ed.micVolume,
    exact: ed.exact && frontTrimmed(),
    inputs: S.ui?.showInputs !== false && !!ed.hasInputs, ...inputsPlacement(), render: get("export.render") || "auto",
    size: p.size, maxFps: p.maxFps, targetMB: p.targetMB, bitrateKbps: p.forceEncode ? Math.round(S.video?.bitrateKbps || 40000) : 0,
  };
  if (clips.some((c) => c.path.toLowerCase() === spec.out.toLowerCase()) && !(await askConfirm(`${name}.mp4 already exists. Replace it?`))) return;
  let r;
  try { r = await rec("export\t" + JSON.stringify(spec)); } catch (e) { return toast("Couldn't start the recorder, so the export can't run. Check Settings → Logs. (" + e + ")", 6000); }
  if (!r.ok) return toast("Export failed: " + r.error, 5000);
  $("#edExportBtn").disabled = true;
  $("#edProg").classList.remove("hidden");
  $("#edExportMsg").textContent = r.lossless ? "Copying (lossless)…" : "Encoding on your GPU…";
  const cancelBtn = h("button", { class: "btn ghost small", onclick: () => rec("export_cancel") }, "Cancel");
  $("#edExportMsg").append(" ", cancelBtn);
  clearInterval(edExportTimer);
  edExportTimer = setInterval(async () => {
    let s;
    try { s = await rec("export_status"); } catch { return; }
    if ($("#edProgBar")) $("#edProgBar").style.width = Math.round(s.progress * 100) + "%";
    if (s.running) return;
    clearInterval(edExportTimer);
    if (!$("#edExportBtn")) return;
    $("#edExportBtn").disabled = false;
    const msg = $("#edExportMsg");
    msg.innerHTML = "";
    if (s.error) { msg.textContent = "✕ " + s.error; msg.style.color = "var(--danger)"; return; }
    msg.style.color = "";
    msg.append("✓ Saved ", h("b", {}, name + ".mp4"), " ",
      h("button", { class: "btn ghost small", onclick: () => invoke("show_in_folder", { path: s.out }) }, "Show in folder"));
    exportDoneToast(s.out, "Export done" + (s.renderer && !s.lossless ? ` · ${s.renderer.split(" ·")[0]}` : ""), s.lossless ? null : s.stats);
  }, 300);
}

// editor keys
document.addEventListener("keydown", (e) => {
  if (page !== "editor" || !ed || !$("#edVideo") || document.activeElement.tagName === "INPUT") return;
  if (e.key === " ") { e.preventDefault(); togglePlay(); }
  else if (e.key === "c" || e.key === "C") splitAtPlayhead();
  else if (e.key === "Delete") deleteSeg();
  else if (e.key === "[" || e.key === "]") {
    const v = $("#edVideo");
    setEdge(edPlay.idx, e.key === "[" ? "start" : "end", v.currentTime, false);
    ed.sel = edPlay.idx;
    drawTimeline();
  } else if (e.key === ",") { stopEdPlayback(); $("#edVideo").currentTime -= FRAME; setTimeout(updateHead, 30); }
  else if (e.key === ".") { stopEdPlayback(); $("#edVideo").currentTime += FRAME; setTimeout(updateHead, 30); }
  else if (e.key === "ArrowLeft") seekOut(Math.max(0, currentOut() - (S.ui?.seekSec || 5)));
  else if (e.key === "ArrowRight") seekOut(Math.min(totalOut(), currentOut() + (S.ui?.seekSec || 5)));
});
