// EZGG Game Clipper UI. Plain JS on purpose: no framework, tiny footprint.
// Settings pages are described as data (PAGES) and rendered by one renderer,
// so search, auto-save and "show only when…" work the same everywhere.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
};

let S = null; // settings
let status = {};
let devices = { outputs: [], inputs: [] };
let monitors = [];
let clips = [];
let page = "recording";
let clipsMemoryMode = false;
let outDir = "";

// ---------------- helpers ----------------
const get = (path) => (path ? path.split(".").reduce((o, k) => (o == null ? o : o[k]), S) : undefined);
// Match the recorder's migration default while preserving an explicit user choice.
const streamerIdleConnection = () => get("streamer.keepConnectedWhenIdle") ?? !!get("streamer.enabled");
// EZGGco links (same as ezggco.com)
const LINKS = { discord: "https://discord.gg/Shy9t3n9yQ", x: "https://x.com/EZGGco", site: "https://ezggco.com" };
function openLink(url) { invoke("open_path", { path: url }).catch(() => {}); }
document.addEventListener("click", (e) => { const b = e.target.closest?.(".cbtn[data-url]"); if (b) openLink(b.dataset.url); });
function set(path, val) {
  const ks = path.split(".");
  let o = S;
  ks.slice(0, -1).forEach((k) => (o = o[k] ??= {}));
  o[ks.at(-1)] = val;
}
// live recorder load, refreshed with every status poll
function perfCard() {
  const box = h("div", { class: "perf", id: "perfCard" });
  const draw = () => {
    if (!document.body.contains(box) && box.isConnected === false && drawn) return;
    drawn = true;
    const st = status || {};
    const on = st.running && !st.error;
    const cpu = st.cpu ?? 0, ram = st.ramMB ?? 0, dropped = st.dropped ?? 0;
    const cell = (label, value, note, bad) => h("div", { class: "perf-cell" + (bad ? " bad" : "") }, h("small", { class: "muted" }, label), h("b", {}, value), note ? h("small", { class: "muted" }, note) : null);
    box.innerHTML = "";
    box.append(
      cell("CPU", st.cpu == null ? "–" : (cpu < 0.1 ? "<0.1" : cpu.toFixed(1)) + "%", "of your whole PC", cpu > 5),
      cell("Memory", st.ramMB == null ? "–" : (ram >= 1024 ? (ram / 1024).toFixed(1) + " GB" : Math.round(ram) + " MB"), !on ? "recorder idle" : st.bufferOnDisk ? "replay is on your SSD" : "mostly the replay"),
      cell("Dropped frames", on ? String(dropped) : "–", dropped ? "lower FPS or quality" : on ? "none, smooth" : "", dropped > 0),
      cell("Recording", on ? `${st.width}×${st.height} · ${st.fps} fps` : st.running ? "waiting for a game" : "off", on ? (st.encoder || "").replace(/ Encoder MFT| MFT/g, "") : ""));
  };
  let drawn = false;
  draw();
  clearInterval(perfCard.t);
  perfCard.t = setInterval(() => { if (!$("#perfCard")) return clearInterval(perfCard.t); draw(); }, 2000);
  return box;
}
// in-app confirm dialog (instead of the browser's plain popup). Resolves true / false.
// opts: { title, body, ok, cancel, danger, image, dontAsk: settings key to switch off with "Don't ask again" }
// host lets a confirmation stay inside an active native dialog.
function askConfirm(msg, opts = {}) {
  if (typeof msg === "object") { opts = msg; msg = ""; }
  let title = opts.title, body = opts.body;
  if (!title) {  // "Delete X? More text." -> title "Delete X?", body the rest
    const i = msg.indexOf("?");
    title = i > 0 ? msg.slice(0, i + 1) : msg;
    body ??= i > 0 ? msg.slice(i + 1).trim() : "";
  }
  const verb = (opts.ok || title.match(/^(Delete|Replace|Reset|Download|Remove|Re-split)/i)?.[1] || "OK");
  const danger = opts.danger ?? /^(Delete|Reset|Remove)/i.test(verb);
  return new Promise((resolve) => {
    let dont = false;
    const done = (v) => {
      document.removeEventListener("keydown", onKey, true);
      bg.classList.add("closing");
      setTimeout(() => bg.remove(), 120);
      if (v && dont && opts.dontAsk) { set(opts.dontAsk, false); changed(opts.dontAsk); }
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); done(true); }
    };
    const okBtn = h("button", { class: "btn" + (danger ? " solid-danger" : ""), onclick: () => done(true) }, (danger && /^delete/i.test(verb) ? "🗑 " : "") + verb[0].toUpperCase() + verb.slice(1));
    const bg = h("div", { class: "cf-bg", onclick: (e) => { if (e.target === bg) done(false); } },
      h("div", { class: "cf-box" + (danger ? " danger" : ""), role: "dialog" },
        opts.image ? h("img", { class: "cf-img", src: opts.image, alt: "" }) : h("div", { class: "cf-icon" }, danger ? "🗑" : "?"),
        h("h3", {}, title),
        body ? h("p", { class: "muted" }, body) : null,
        opts.dontAsk ? h("label", { class: "cf-dont" }, h("input", { type: "checkbox", onchange: (e) => (dont = e.target.checked) }), h("span", {}, "Don't ask me again")) : null,
        h("div", { class: "cf-btns" }, h("button", { class: "btn ghost", onclick: () => done(false) }, opts.cancel || "Cancel"), okBtn)));
    (opts.host || document.body).append(bg);
    document.addEventListener("keydown", onKey, true);
    okBtn.focus();
  });
}
// where exported videos go: an "Exports" folder inside the clips folder
function exportsDir(src) {
  let base = outDir || (src || "").replace(/[^\\/]+$/, "");
  base = base.replace(/[\\/]+$/, "").replace(/[\\/]Exports$/i, "");
  return base + "\\Exports\\";
}
// right-click menu. items: [label, onClick, { danger, disabled, hint }] or "-" for a divider
function ctxMenu(e, items) {
  e.preventDefault(); e.stopPropagation();
  $("#ctxMenu")?.remove();
  const m = h("div", { class: "ctx", id: "ctxMenu" }, items.filter(Boolean).map((it) => it === "-" ? h("div", { class: "ctx-sep" }) :
    h("button", { class: (it[2]?.danger ? "danger" : ""), disabled: !!it[2]?.disabled, onclick: () => { m.remove(); it[1](); } },
      h("span", {}, it[0]), it[2]?.hint ? h("kbd", {}, it[2].hint) : null)));
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(e.clientX, innerWidth - r.width - 8) + "px";
  m.style.top = Math.min(e.clientY, innerHeight - r.height - 8) + "px";
  const close = (ev) => { if (!m.contains(ev.target)) { m.remove(); off(); } };
  const esc = (ev) => { if (ev.key === "Escape") { m.remove(); off(); } };
  const off = () => { document.removeEventListener("pointerdown", close, true); document.removeEventListener("keydown", esc, true); window.removeEventListener("blur", blurOff); };
  const blurOff = () => { m.remove(); off(); };
  setTimeout(() => { document.addEventListener("pointerdown", close, true); document.addEventListener("keydown", esc, true); window.addEventListener("blur", blurOff); }, 0);
}
// a richer message with buttons, bottom-right (export done, clip saved...)
function actionToast(title, sub, actions = [], { ms = 8000, image = null } = {}) {
  let box = $("#actToasts");
  if (!box) { box = h("div", { id: "actToasts" }); document.body.append(box); }
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 200); };
  const el = h("div", { class: "act-toast" },
    image ? h("img", { src: image, alt: "" }) : h("div", { class: "act-ic" }, "✓"),
    h("div", { class: "act-main" }, h("b", {}, title), sub ? h("small", { class: "muted" }, sub) : null,
      h("div", { class: "act-btns" }, actions.map(([l, fn], i) => h("button", { class: "btn small" + (i ? " ghost" : ""), onclick: () => { close(); fn(); } }, l)))),
    h("button", { class: "act-x", title: "Close", onclick: close }, "✕"));
  box.append(el);
  while (box.children.length > 3) box.firstChild.remove();
  let t = setTimeout(close, ms);
  el.onmouseenter = () => clearTimeout(t);
  el.onmouseleave = () => { t = setTimeout(close, 3000); };
}
// after an export: play it, find it, or share it
// "2.4x real time · 144 fps · GPU" from the exporter's stats
function exportSpeed(st) {
  if (!st || !st.fps) return "";
  return `${st.speed >= 1 ? st.speed.toFixed(1) + "× real time" : "took " + Math.round(st.secs) + " s"} · ${Math.round(st.fps)} fps`;
}
async function exportDoneToast(outPath, label = "Export done", stats = null) {
  await loadClips().catch(() => {});
  const c = clips.find((x) => x.path.toLowerCase() === String(outPath || "").toLowerCase());
  const name = String(outPath || "").split("\\").pop();
  actionToast(label, [name, exportSpeed(stats)].filter(Boolean).join(" · "), [
    ["▶ Play", () => c ? openPlayer(c) : invoke("open_path", { path: outPath })],
    ["Show in Exports", () => go("exports")],
    ["📋 Copy for Discord", () => c ? copyClip(c) : toast("Open the Exports page to copy it")],
  ], { ms: 12000, image: c?.thumb ? convertFileSrc(c.thumb) : null });
}
function toast(msg, ms = 2500) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add("hidden"), ms);
}
const fmtSize = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : (b / 1e6).toFixed(0) + " MB");
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const fmtDate = (sec) => new Date(sec * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// talk to the background recorder; real actions (export, thumbnails, clips…) start it first if it isn't running
const REC_PASSIVE = /^(status|meter\t|devices|monitors|encoders|cameras|storage|quit|reload)/;
async function rec(cmd) {
  try {
    return JSON.parse(await invoke("recorder", { cmd }));
  } catch (e) {
    if (REC_PASSIVE.test(cmd) || !/not running/i.test(String(e))) throw e;
    if (!(await ensureRecorder())) throw e;
    return JSON.parse(await invoke("recorder", { cmd }));
  }
}
// make sure the background recorder is running (start it and wait up to ~6 s)
async function ensureRecorder() {
  try { await rec("status"); return true; } catch {}
  toast("Starting the recorder…", 2000);
  try { await invoke("start_recorder"); } catch (e) { toast("Couldn't start the recorder: " + e, 6000); return false; }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { await rec("status"); return true; } catch {}
  }
  toast("The recorder didn't start. Check Settings → Logs.", 6000);
  return false;
}

async function refreshDevices() { try { devices = await rec("devices"); } catch {} }

// auto-save: every change is saved ~0.7 s after you stop touching things
let saveTimer = null;
function changed(path) {
  if (QUALITY_KEYS.includes(path)) S.preset = "custom";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await invoke("save_settings", { settings: S });
      const n = $("#savedNote");
      n.textContent = status.matchRecording || status.manualRecording ? "✓ Saved · applies when the recording stops" : "✓ Saved";
      n.style.opacity = 1;
      setTimeout(() => (n.style.opacity = 0), status.matchRecording || status.manualRecording ? 3500 : 1500);
      updateChips();
    } catch (e) { toast("Couldn't save: " + e); }
  }, 700);
}

// ---------------- data ----------------
const PRESETS = {
  performance: { "video.outputHeight": 1080, "video.fps": 60, "video.bitrateKbps": 20000 },
  balanced: { "video.outputHeight": 0, "video.fps": 60, "video.bitrateKbps": 28000 },
  high: { "video.outputHeight": 0, "video.fps": 60, "video.bitrateKbps": 45000 },
  max: { "video.outputHeight": 0, "video.fps": 120, "video.bitrateKbps": 90000 },
};
const QUALITY_KEYS = ["video.outputHeight", "video.fps", "video.bitrateKbps"];

const KNOWN_GAMES = [
  ["Counter-Strike 2", "cs2.exe", "Auto-clips: kills, deaths, MVPs, plants, defuses, round wins"],
  ["Valorant", "VALORANT-Win64-Shipping.exe"], ["League of Legends", "League of Legends.exe"],
  ["Deadlock", "project8.exe"], ["Dota 2", "dota2.exe"], ["Fortnite", "FortniteClient-Win64-Shipping.exe"],
  ["Rainbow Six Siege", "RainbowSix.exe"], ["Apex Legends", "r5apex.exe"], ["Overwatch 2", "Overwatch.exe"],
  ["Rocket League", "RocketLeague.exe"], ["Call of Duty", "cod.exe"], ["PUBG", "TslGame.exe"],
  ["Marvel Rivals", "Marvel-Win64-Shipping.exe"], ["The Finals", "TheFinals.exe"], ["Escape from Tarkov", "EscapeFromTarkov.exe"],
  ["Rust", "Rust.exe"], ["Minecraft", "Minecraft.exe"], ["GTA V", "GTA5.exe"], ["Elden Ring", "eldenring.exe"],
  ["Helldivers 2", "helldivers2.exe"], ["Destiny 2", "destiny2.exe"], ["Dead by Daylight", "DeadByDaylight-Win64-Shipping.exe"],
  ["Team Fortress 2", "tf_win64.exe"], ["Left 4 Dead 2", "left4dead2.exe"], ["Battlefield 2042", "BF2042.exe"],
  ["Battlefield 6", "bf6.exe"], ["ARC Raiders", "PioneerGame.exe"], ["Lethal Company", "Lethal Company.exe"],
  ["Content Warning", "Content Warning.exe"], ["Propnight", "Propnight.exe"],
];

// ---------------- pages ----------------
// row types: toggle, select, seg, radio, range, number, text, hotkey, device, checks, button, custom
const PAGES = [
  { group: "Recorder" },
  {
    id: "recording", icon: "◉", title: "Recording", sub: "Your replay, what it captures, and at what quality.",
    sections: [
      { title: "Replay", desc: "The clipper keeps your last few moments in memory (RAM) so you can clip them. Nothing is saved to your disk until you press the clip key or an auto-clip fires. Older footage is thrown away as you play.", rows: [
        { k: "recordMode", type: "radio", options: [
          ["games", "Ready while I'm playing", "Keeps a replay ready only while a game is open. Lightest on your PC."],
          ["always", "Always ready", "Also keeps a replay ready on the desktop. Uses your GPU encoder all the time."],
          ["off", "Off", "No replay is kept, so the clip key does nothing. Turn it back on any time."],
        ] },
      ] },
      { show: () => get("recordMode") !== "off", rows: [
        { k: "bufferSeconds", type: "select", label: "Replay length", desc: () => get("replayStorage") === "disk"
            ? `How far back you can clip. Uses about ${replayMB()} MB on your SSD (and very little RAM) while a game is open.`
            : `How far back you can clip. Uses about ${replayMB()} MB of RAM while a game is open, and saves nothing to disk.`,
          options: [[15, "15 seconds"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"], [180, "3 minutes"], [300, "5 minutes"], [600, "10 minutes"]],
          after: () => {
            // the clip can't be longer than the replay; make sure the RAM cap fits it
            if (get("clipSeconds") > get("bufferSeconds")) set("clipSeconds", get("bufferSeconds"));
            const need = Math.ceil(replayMB() * 1.2 / 1024) * 1024;
            if (need > (get("maxBufferMB") || 2048)) set("maxBufferMB", Math.min(16384, need));
          } },
        { k: "replayStorage", type: "seg", label: "Keep the replay in",
          desc: () => get("replayStorage") === "disk"
            ? `On an SSD: frees about ${replayMB()} MB of RAM, but writes about ${Math.round((get("video.bitrateKbps") || 45000) / 8 / 1000 * 1.1)} MB/s to the drive while a game is open. Use an SSD (NVMe is best), not a hard drive. Temporary files are deleted on their own.`
            : "RAM is fastest and never touches your drives. Pick SSD if you're short on RAM and have a fast SSD.",
          options: [["ram", "RAM (default)"], ["disk", "SSD"]] },
        { k: "replayDiskDir", type: "text", label: "SSD folder", show: () => get("replayStorage") === "disk",
          desc: () => (status?.bufferDiskError ? "⚠ " + status.bufferDiskError + ". " : status?.bufferOnDisk ? "✓ In use. " : "") + "Leave empty to use a hidden folder next to your clips. Pick a folder on your fastest SSD.",
          placeholder: "Next to your clips (default)",
          extra: () => h("button", { class: "btn ghost small", onclick: async () => {
            const p = await invoke("pick_media", { kind: "folder" }).catch(() => null);
            if (p) { set("replayDiskDir", p); changed("replayDiskDir"); renderPage(); }
          } }, "Choose…") },
        { k: "clipSeconds", type: "select", label: "Clip length", desc: () => `What the clip key saves: the last ${get("clipSeconds")} seconds. You can trim it later in the editor.`,
          options: [[15, "15 seconds"], [30, "30 seconds"], [45, "45 seconds"], [60, "1 minute"], [120, "2 minutes"], [180, "3 minutes"], [300, "5 minutes"]],
          after: () => { if (get("clipSeconds") > get("bufferSeconds")) set("bufferSeconds", get("clipSeconds")); } },
      ] },
      { title: "What to capture", rows: [
        { k: "captureTarget", type: "seg", label: "Capture", desc: "Game window keeps Discord popups and notifications out.",
          options: [["game", "Game window"], ["monitor", "Whole monitor"]] },
        { type: "custom", render: monitorPicker, show: () => get("captureTarget") === "monitor" || get("recordMode") === "always" },
        { k: "video.captureCursor", type: "toggle", label: "Show the mouse cursor", desc: "Off is cleaner for FPS games." },
        { k: "recordInputs", type: "toggle", label: "Record keys & mouse (input overlay)", desc: "Works in every game. Saves your game keys (WASD, Space, Shift, Ctrl, Q E R F G C, 1-3, Tab) and mouse with each clip, so you can show them with ⌨ Inputs. Typing in chat is never recorded." },
      ] },
      { title: "Webcam", desc: "Record your face cam next to every clip. In the Studio it drops onto an overlay track by itself, already lined up, so you can move it, resize it or delete it.", rows: [
        { k: "webcam.enabled", type: "toggle", label: "Record my webcam", desc: () => !get("webcam.enabled")
          ? "Off: no camera is used."
          : status?.webcamError ? "⚠ " + status.webcamError
          : status?.webcam ? `✓ Recording ${status.webcamName || "your webcam"} while the replay is on.`
          : "Starts with the replay, so the camera light is on only while it records." },
        { type: "custom", render: cameraPicker, show: () => get("webcam.enabled") },
        { type: "custom", render: cameraPreview },
        { k: "webcam.height", type: "seg", label: "Webcam quality", desc: "720p looks sharp as a corner overlay.", show: () => get("webcam.enabled"),
          options: [[480, "480p"], [720, "720p"], [1080, "1080p"]] },
        { k: "webcam.fps", type: "seg", label: "Webcam frame rate", show: () => get("webcam.enabled"),
          options: [[30, "30"], [60, "60"]] },
      ] },
      { title: "Whole CS2 matches", desc: "Separate from clips. Only turn this on if you want full games saved, warmup to final scoreboard, with rounds and stats in the Matches tab.", rows: [
        { k: "cs2.recordMatches", type: "toggle", label: "Save whole CS2 matches to disk", desc: () => get("cs2.recordMatches")
          ? `On: every Competitive, Premier and Wingman match is saved, about ${(get("video.bitrateKbps") * 3600 / 8 / 1e6).toFixed(0)} GB per hour at this quality.`
          : "Off: only clips are saved. Matches aren't recorded." },
        { k: "cs2.matchCasual", type: "toggle", label: "Also record Casual and other modes", show: () => get("cs2.recordMatches") },
      ] },
      { title: "Performance", desc: "How heavy the clipper is on your PC right now. Check this while a game is open.", rows: [{ type: "custom", render: perfCard }] },
      { title: "Quality", desc: "A preset sets the three numbers under it. Change one and it becomes Custom.", rows: [
        { k: "preset", type: "select", label: "Preset", desc: "High is native resolution at 60 fps.",
          options: [["performance", "Performance (1080p, lightest)"], ["balanced", "Balanced (native, ~40% less RAM)"], ["high", "High (recommended)"], ["max", "Max"], ["custom", "Custom"]],
          onchange: (v) => { if (PRESETS[v]) { for (const [k, val] of Object.entries(PRESETS[v])) set(k, val); syncMaxBitrate(); renderPage(); } } },
        { k: "video.outputHeight", type: "seg", label: "Resolution", desc: "Native records at the size the game runs.",
          options: [[0, "Native"], [720, "720p"], [1080, "1080p"], [1440, "1440p"], [2160, "4K"]] },
        { k: "video.fps", type: "seg", label: "Frame rate", desc: "120+ doubles the file size. Great for slow-mo.",
          options: [[30, "30"], [60, "60"], [120, "120"], [144, "144"], [240, "240"]] },
        { k: "video.bitrateKbps", type: "range", label: "Bitrate", min: 5000, max: 150000, step: 1000,
          fmt: (v) => Math.round(v / 1000) + " Mbps", desc: () => `About ${(get("video.bitrateKbps") * 3600 / 8 / 1e6).toFixed(1)} GB per hour · ${Math.round(get("video.bitrateKbps") * get("clipSeconds") / 8 / 1000)} MB per clip`,
          after: syncMaxBitrate },
      ] },
      { rows: [
        { type: "custom", label: "Encoder", desc: "codec HEVC H.264 NVENC AMF QuickSync GPU", render: encoderPicker },
      ] },
      { title: "Advanced", rows: [
        { k: "video.rateControl", type: "select", label: "Rate control", desc: "VBR saves space on calm scenes.",
          options: [["vbr", "Variable bitrate (VBR)"], ["cbr", "Constant bitrate (CBR)"], ["quality", "Constant quality"]] },
        { k: "video.quality", type: "range", label: "Quality target", min: 0, max: 100, step: 1, fmt: (v) => v, desc: "Constant quality only.",
          show: () => get("video.rateControl") === "quality" },
        { k: "video.speedQuality", type: "range", label: "Encoder preset", min: 0, max: 100, step: 10,
          fmt: (v) => (v <= 20 ? "Fastest" : v <= 60 ? "Balanced" : "Quality"), desc: "Slower presets trade GPU time for quality." },
        { k: "video.keyframeSec", type: "seg", label: "Keyframe every", desc: "1 s gives exact cuts.", options: [[1, "1 s"], [2, "2 s"], [4, "4 s"]] },
        { k: "video.gpuPriority", type: "seg", label: "GPU priority", desc: () => ({
            7: "Recording first: clips stay smooth even when the game maxes out your graphics card. Can cost a frame or two in GPU-heavy games.",
            3: "Balanced: the game and the recording share the graphics card.",
            0: "Game first: the game's frames always go first. If your GPU is at 100%, clips may drop frames (see Dropped frames above)." })[get("video.gpuPriority") ?? 7],
          options: [[7, "Recording first"], [3, "Balanced"], [0, "Game first"]] },
        { k: "maxBufferMB", type: "select", label: "RAM cap", desc: "The buffer never grows past this.",
          options: [[1024, "1 GB"], [2048, "2 GB"], [4096, "4 GB"], [8192, "8 GB"]] },
      ] },
    ],
  },
  {
    id: "audio", icon: "♪", title: "Audio", sub: "What a clip hears, and how loud.",
    sections: [
      { title: "Sound", rows: [
        { k: "audio.desktop", type: "toggle", label: "Record sound", desc: "Turn off for silent clips." },
        { k: "audio.gameAudioSource", type: "radio", show: () => get("audio.desktop"), options: [
          ["game", "Game and voice chat", "The game plus Discord. Music and other apps stay out."],
          ["all", "Everything you hear", "All sound on this PC, music and browser tabs included."],
          ["exclude", "Everything except one app", "Like Everything, minus an app such as Spotify."],
        ] },
      ] },
      { show: () => get("audio.desktop"), rows: [
        { k: "audio.discord", type: "toggle", label: "Include Discord", desc: "Your friends' voices, mixed in.", show: () => get("audio.gameAudioSource") === "game" },
        { k: "audio.discordVolume", type: "range", label: "Discord level", min: 0, max: 200, step: 5, fmt: (v) => v + "%",
          show: () => get("audio.gameAudioSource") === "game" && get("audio.discord") },
        { k: "audio.excludeApp", type: "text", label: "App to leave out", desc: "Its .exe name.", placeholder: "spotify.exe",
          show: () => get("audio.gameAudioSource") === "exclude" },
        { k: "audio.desktopVolume", type: "range", label: "Sound level", desc: "100% is as loud as you hear it. More is a boost.",
          min: 0, max: 200, step: 5, fmt: (v) => v + "%" },
        { k: "audio.outputDevice", type: "device", flow: "outputs", label: "Main output device", desc: "The device you listen on.",
          show: () => get("audio.gameAudioSource") !== "game" },
      ] },
      { title: "More outputs", desc: "Record other output lines too, like a GoXLR's Chat or Music channel. Each has its own level and is mixed into the clip.",
        show: () => get("audio.desktop"), rows: [{ type: "custom", label: "More outputs", desc: "extra output devices channels goxlr chat music line", render: extraOutputs }] },
      { title: "Microphone", rows: [
        { k: "audio.mic", type: "toggle", label: "Microphone", desc: "Record your voice." },
        { k: "audio.inputDevice", type: "device", flow: "inputs", label: "Microphone device", desc: "The meter shows what the clipper hears right now.", meter: true },
        { type: "custom", render: () => h("div", { class: "meter-note", id: "meterNote" }, "Say something: the bars should move.") },
        { k: "audio.micVolume", type: "range", label: "Microphone level", desc: "100% is your mic as Windows sets it.", min: 0, max: 200, step: 5, fmt: (v) => v + "%" },
        { k: "audio.micMode", type: "select", label: "Mic in clips",
          desc: () => get("audio.micMode") === "separate"
            ? "⚠ Your voice is on a 2nd audio track. Discord, browsers and most players only play the 1st, so you won't hear yourself there. Exports from the editor include it."
            : "Your voice is mixed into the clip's sound, so it plays everywhere, including Discord.",
          options: [["mix", "Mixed into the sound (recommended)"], ["separate", "Separate track (editing only)"]] },
      ] },
      { rows: [
        { k: "audio.pushToTalk", type: "toggle", label: "Only while a key is held", desc: () => get("pttKey") ? `Push-to-talk on ${get("pttKey")}.` : "Set a push-to-talk key in Hotkeys first." },
        { k: "audio.micMono", type: "toggle", label: "Mono microphone", desc: "Fixes mics that only come out of one side." },
      ] },
      { title: "Advanced", rows: [
        { k: "audio.bitrateKbps", type: "seg", label: "Audio quality", options: [[96, "96k"], [128, "128k"], [160, "160k"], [192, "192k"]] },
      ] },
    ],
  },
  {
    id: "clips", icon: "✂", title: "Clips & marks", sub: "Clips you save, and marks on the timeline.",
    sections: [
      { title: "Clips", rows: [
        { k: "clipSeconds", type: "select", label: "Clip length", desc: "How far back a clip reaches.",
          options: [[15, "15 seconds"], [30, "30 seconds"], [45, "45 seconds"], [60, "1 minute"], [120, "2 minutes"]],
          after: () => { if (get("clipSeconds") > get("bufferSeconds")) set("bufferSeconds", get("clipSeconds")); } },
        { k: "sounds.clipSaved", type: "toggle", label: "Play a sound when a clip saves", sound: "clip_saved" },
      ] },
      { title: "Marks", desc: "Press the mark key during a game. Marks (and game events) show on the clip's timeline.", rows: [
        { k: "markHotkey", type: "hotkey", label: "Mark key", desc: "Drops a mark at this moment." },
        { k: "notify.marks", type: "toggle", label: "Show a notice when you mark" },
      ] },
    ],
  },
  {
    id: "auto", icon: "⚡", title: "Auto-clipping", sub: "Clips saved for you when something happens in a game.",
    sections: [
      { rows: [
        { k: "cs2.autoClipKills", type: "toggle", label: "CS2 auto-clip", desc: "Save a clip around the CS2 events you pick." },
        { k: "cs2.preRollSec", type: "range", label: "Seconds before", min: 2, max: 30, step: 1, fmt: (v) => v + " s" },
        { k: "cs2.secondsAfterKill", type: "range", label: "Seconds after", desc: "Events this close together become one clip.", min: 1, max: 15, step: 1, fmt: (v) => v + " s" },
        { k: "cs2.maxClipSec", type: "select", label: "Longest auto-clip", options: [[30, "30 s"], [60, "1 min"], [120, "2 min"]] },
      ] },
      { title: "Games", rows: [
        { type: "custom", render: cs2Events },
        { k: "deadlockAutoClip", type: "toggle", label: "Deadlock kill clips (beta)",
          desc: "Detect the red KILL badge in English gameplay. Works with Game window and Whole monitor capture while Deadlock is in the foreground. Uses the clip timing above." },
      ] },
    ],
  },
  {
    id: "stream", icon: "📺", title: "Streaming", sub: "Clips from your Twitch chat and your voice while you stream, and the best moments of the whole stream afterwards.",
    sections: [
      { rows: [
        { k: "streamer.enabled", type: "toggle", label: "Streamer mode", desc: () => !get("streamer.enabled") ? "Off." :
          !get("streamer.channel") ? "Type your Twitch channel below." :
          status?.chatConnected ? `✓ Reading #${status.chatChannel} chat · ${status.chatPerMin} messages in the last minute${status?.streamSession ? " · recording this stream for highlights" : ""}` :
          streamerIdleConnection() ? "Connecting to Twitch chat…" : "Twitch connects when capture starts. Turn on the option below to stay connected while waiting for a game." },
        { k: "streamer.channel", type: "text", label: "Twitch channel", placeholder: "yourname", show: () => get("streamer.enabled"),
          desc: "Just your channel name. Chat is read like a viewer who isn't logged in, so no password or account link is needed." },
        { k: "streamer.keepConnectedWhenIdle", type: "toggle", label: "Stay connected while waiting for a game", show: () => get("streamer.enabled"),
          desc: "Keeps Twitch chat and VOD monitoring connected when capture is stopped. Chat-triggered local clips still need an active recording buffer. Off saves background resources." },
        { type: "custom", render: twoPcInfo },
      ] },
      { title: "Clip while you stream", show: () => get("streamer.enabled"), desc: "Saved like any clip, a few seconds after the moment so the reactions are in it.", rows: [
        { k: "streamer.liveClips", type: "toggle", label: "Live clips" },
        { k: "streamer.command", type: "text", label: "Chat command", placeholder: "!clip", show: () => get("streamer.liveClips"),
          desc: "When someone types this in chat, a clip is saved." },
        { k: "streamer.commandWho", type: "seg", label: "Who can use it", show: () => get("streamer.liveClips"),
          options: [["everyone", "Everyone"], ["subs", "Subs"], ["vips", "VIPs"], ["mods", "Mods"]] },
        { k: "streamer.chatSpikes", type: "toggle", label: "Chat goes crazy", desc: "Clips when chat suddenly gets much busier than normal for your stream.", show: () => get("streamer.liveClips") },
        { k: "streamer.hypeWords", type: "toggle", label: "Hype words", desc: "Clips when lots of people spam words like W, LUL, POG or CLIP IT.", show: () => get("streamer.liveClips") },
        { k: "streamer.words", type: "text", label: "Hype word list", show: () => get("streamer.liveClips") && get("streamer.hypeWords"), desc: "Comma separated. Emotes work too." },
        { k: "streamer.chatSens", type: "seg", label: "Chat sensitivity", show: () => get("streamer.liveClips") && (get("streamer.chatSpikes") || get("streamer.hypeWords")),
          options: [[1, "Low"], [2, "Normal"], [3, "High"]] },
        { k: "streamer.micSpikes", type: "toggle", label: "You shout or laugh", desc: "Clips when your mic gets much louder than you normally talk. Your voice has to reach this PC: a mic plugged in here, or a line-in from your streaming PC picked as the microphone in Settings › Audio.", show: () => get("streamer.liveClips") },
        { k: "streamer.micSens", type: "seg", label: "Mic sensitivity", show: () => get("streamer.liveClips") && get("streamer.micSpikes"),
          options: [[1, "Low"], [2, "Normal"], [3, "High"]] },
        { k: "streamer.cooldownSec", type: "select", label: "Time between clips", show: () => get("streamer.liveClips"),
          options: [[15, "15 seconds"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"]] },
        { k: "streamer.clipSec", type: "select", label: "Clip length", show: () => get("streamer.liveClips"),
          options: [[20, "20 seconds"], [30, "30 seconds"], [45, "45 seconds"], [60, "1 minute"]] },
      ] },
      { title: "Highlights after the stream", show: () => get("streamer.enabled"), desc: "After you stop, the moments where chat, your voice and the game went off the most are saved as clips.", rows: [
        { k: "streamer.highlights", type: "toggle", label: "Make highlights", desc: () => !get("streamer.highlights") ? "Off." : status?.highlightsBusy ? "Making highlights now…" : "On." },
        { k: "streamer.highlightMode", type: "radio", show: () => get("streamer.highlights"), options: [
          ["smart", "Save moments as they happen (recommended)", () => `Keeps a short clip of every moment that could be a highlight, about ${Math.round(get("video.bitrateKbps") * 28 / 8 / 1000)} MB each, and never more than ${Math.max(12, get("streamer.highlightCount") * 3)} at once. At the end the best ones go to your library and the rest are deleted. No full recording, so it needs very little space.`],
          ["full", "Record the whole stream", () => `Most accurate: the whole session is recorded, then the best moments are cut out. Uses about ${(get("video.bitrateKbps") * 3600 / 8 / 1e6).toFixed(0)} GB per hour while you stream.`],
          ["vod", "From my Twitch VOD", "Nothing is recorded here. A few minutes after your stream ends, the clipper reads the VOD's chat replay and sound, then downloads only the best moments from Twitch. Works for streams from any PC. Needs “Store past broadcasts” on in Twitch. Uses Twitch's website API (not an official download feature), so it can stop working if Twitch changes it."],
        ] },
        { k: "streamer.vodQuality", type: "seg", label: "VOD clip quality", show: () => get("streamer.highlights") && get("streamer.highlightMode") === "vod",
          desc: () => status?.twitchLive ? "● You're live. Highlights are made a few minutes after the stream ends." : "Highlights are made a few minutes after your stream ends.",
          options: [["source", "Source"], ["720p", "720p"]] },
        { type: "custom", render: vodCard, show: () => get("streamer.highlights") && get("streamer.highlightMode") === "vod" },
        { k: "streamer.highlightCount", type: "select", label: "How many", show: () => get("streamer.highlights"),
          options: [[5, "Top 5"], [10, "Top 10"], [20, "Top 20"]] },
        { k: "streamer.keepRecording", type: "toggle", label: "Keep the full recording", show: () => get("streamer.highlights") && get("streamer.highlightMode") === "full",
          desc: "Off: deleted once the highlights are saved. On: kept in the Streams folder next to your clips." },
      ] },
      { title: "Scan a video", desc: "Already have a stream or an OBS recording? Pick it and the clipper finds the loudest, most sudden moments and saves them as clips.", rows: [
        { type: "custom", render: scanCard },
      ] },
    ],
  },
  {
    id: "hotkeys", icon: "⌨", title: "Hotkeys", sub: "Keys that work while you play.",
    sections: [
      { title: "In game", rows: [
        { k: "hotkey", type: "hotkey", label: "Save a clip", desc: () => `Saves the last ${get("clipSeconds")} seconds.` },
        { k: "markHotkey", type: "hotkey", label: "Mark a moment", desc: "Puts a mark on the timeline." },
        { k: "recordHotkey", type: "hotkey", label: "Start / stop recording", desc: "Records anything, even outside a game, until you press it again." },
        { k: "muteHotkey", type: "hotkey", label: "Mute the microphone", desc: "Mutes your voice in recordings, not in Discord." },
        { k: "pttKey", type: "hotkey", label: "Push to talk", desc: "Used only when the mic records while held. Mouse4/5 work.", mouse: true },
      ] },
      { title: "In the player", rows: [
        { type: "custom", render: () => h("div", {}, ...[["Play or pause", "Space"], ["Back / forward", "← →"], ["Previous / next frame", ", ."],
          ["Faster / slower", "↑ ↓"], ["Normal speed", "Backspace"], ["Set trim start / end", "[ ]"], ["Star", "S"], ["Close", "Esc"]]
          .map(([a, k]) => h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, a)), h("kbd", {}, k)))) },
        { k: "ui.seekSec", type: "range", label: "Seek amount", desc: "How far back and forward move.", min: 1, max: 15, step: 1, fmt: (v) => v + " s" },
      ] },
    ],
  },
  {
    id: "games", icon: "◈", title: "Games", sub: "Which games start a recording.",
    sections: [
      { title: "Add a game", desc: "Not detected? Add its .exe name (Task Manager → Details shows it).", rows: [{ type: "custom", render: addGame }] },
      { title: "Your games", rows: [{ type: "custom", render: customGames }] },
      { title: "Detection", rows: [
        { k: "detectFullscreen", type: "toggle", label: "Treat other full-screen games as games", desc: "Catches games that aren't in the list. Browsers, chat apps, launchers and video players are ignored, and the app has to stay full screen for a few seconds." },
      ] },
      { title: "Never a game", desc: "Apps that should never start a recording. Tip: when something that isn't a game starts recording, click “Not a game?” at the top.", rows: [{ type: "custom", render: notGamesList }] },
      { title: "Built in", desc: "Detected automatically.", rows: [{ type: "custom", render: builtInGames }] },
    ],
  },
  { group: "App" },
  {
    id: "notify", icon: "🔔", title: "Notifications", sub: "What the clipper tells you while you play.",
    sections: [
      { title: "In game", desc: "A small notice in the corner while you play. Nothing is injected into the game. Over a fullscreen game it stays hidden (the sound still plays), unless you turn that on below.", rows: [
        { k: "notify.recordingStarted", type: "toggle", label: "Recording started" },
        { k: "notify.clipSaved", type: "toggle", label: "Clip saved" },
        { k: "notify.marks", type: "toggle", label: "Mark saved" },
        { k: "notify.overFullscreen", type: "toggle", label: "Also show over fullscreen games",
          desc: "Windows has to take a fullscreen game out of its fastest display mode to put anything on top, so the game hitches for a moment when the notice appears and goes. Warnings (a failed save, a drive that can't keep up) always show." },
        { k: "notify.position", type: "custom", render: cornerPicker },
      ] },
      { title: "Sounds", desc: "Short sounds so you know it worked without looking. ▶ plays a preview.", rows: [
        { k: "sounds.volume", type: "range", label: "Sound volume", min: 0, max: 100, step: 5, fmt: (v) => (v ? v + "%" : "Off") },
        { k: "sounds.clipSaved", type: "toggle", label: "Clip saved", desc: "A failed save always plays a warning.", sound: "clip_saved" },
        { k: "sounds.recording", type: "toggle", label: "Recording started / stopped", desc: "When a game opens and closes.", sound: ["rec_start", "rec_stop"] },
        { k: "sounds.marks", type: "toggle", label: "Mark saved", sound: "mark" },
        { k: "sounds.mute", type: "toggle", label: "Mic muted / unmuted", sound: ["mute", "unmute"] },
        { type: "custom", label: "Clip failed sound", render: () => h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, "Clip failed"), h("span", {}, "Always on, so you never miss a failed save.")), h("div", { class: "ctl" }, previewBtn("clip_failed"))) },
        { type: "custom", render: () => h("p", { class: "muted small", style: "padding:10px 0;margin:0" }, "Tip: sounds play on your speakers, so \"Everything you hear\" clips can pick them up. Use \"Game and voice chat\" to keep them out.") },
      ] },
    ],
  },
  {
    id: "storage", icon: "▤", title: "Storage", sub: "Where clips live, and when old ones go.",
    sections: [
      { title: "On this PC", rows: [
        { k: "outputDir", type: "text", label: "Clips folder", desc: () => outDir || "Videos\\EZGG Clips", placeholder: "Videos\\EZGG Clips (default)",
          extra: () => h("button", { class: "btn ghost small", onclick: () => invoke("open_path", { path: outDir }) }, "Open") },
        { type: "custom", render: storageStats },
        { k: "storage.limitGB", type: "select", label: "Storage limit", desc: "Oldest clips go first. Starred clips stay.",
          options: [[0, "No limit"], [25, "25 GB"], [50, "50 GB"], [100, "100 GB"], [250, "250 GB"], [500, "500 GB"]] },
        { k: "storage.deleteAfterDays", type: "select", label: "Delete clips after", desc: "Starred clips stay.",
          options: [[0, "Never"], [7, "1 week"], [14, "2 weeks"], [30, "1 month"], [90, "3 months"]] },
        { k: "ui.confirmDelete", type: "toggle", label: "Ask before deleting a clip" },
      ] },
    ],
  },
  {
    id: "app", icon: "⚙", title: "App", sub: "Starting and resetting the clipper.",
    sections: [
      { title: "Startup", rows: [
        { k: "startWithWindows", type: "toggle", label: "Start with Windows", desc: "The recorder has to be running to clip. It's tiny when idle." },
      ] },
      { title: "CS2", rows: [
        { type: "button", label: "CS2 integration", desc: "Lets CS2 tell the clipper about kills and rounds. Restart CS2 after.", text: "Set up",
          action: async () => { try { toast("Installed: " + (await invoke("install_cs2", { port: Number(get("cs2.port")) }))); } catch (e) { toast("Couldn't install: " + e, 5000); } } },
        { k: "cs2.port", type: "number", label: "Integration port", desc: "Change only if something else uses it, then press Set up again." },
      ] },
      { title: "Editing & exports", rows: [
        { k: "export.render", type: "select", label: "Draw effects with",
          desc: "Your graphics card is fastest for heavy effects (zoom blur, glitch, VHS, colour pop). Auto uses it and falls back to the CPU if it can't. Everything else always uses all your CPU cores. Encoding always uses the GPU.",
          options: [["auto", "Auto (recommended)"], ["gpu", "GPU (graphics card)"], ["cpu", "CPU (all cores)"]] },
      ] },
      { title: "Subtitles (AI)", desc: "Studio can write subtitles from what's said in your clips. It runs on your PC, offline; the speech model downloads once.", rows: [
        { type: "custom", label: "Speech model", desc: "subtitles captions whisper speech to text transcribe ai", render: subtitleSettings },
      ] },
      { title: "Defaults", rows: [
        { type: "button", label: "Reset all settings", desc: "Puts every page back the way the clipper starts.", text: "Reset", danger: true,
          action: async () => { if (!(await askConfirm("Reset all settings?"))) return; await invoke("reset_settings"); S = await invoke("get_settings"); renderPage(); toast("Settings reset"); } },
      ] },
    ],
  },
  {
    id: "sharing", icon: "↗", title: "Sharing", sub: "Send clips straight to a Discord channel. No cloud needed.",
    sections: [
      { title: "Discord", desc: "In Discord: Channel settings → Integrations → Webhooks → New webhook → Copy webhook URL. Paste it here.", rows: [
        { k: "discord.webhook", type: "text", label: "Webhook URL", placeholder: "https://discord.com/api/webhooks/…" },
        { k: "discord.message", type: "text", label: "Message", desc: "Posted with the clip. {name} is the clip's name.", placeholder: "{name}" },
        { type: "button", label: "Test it", desc: "Posts a short message to the channel.", text: "Send test",
          action: async () => { try { await invoke("send_discord", { webhook: get("discord.webhook") || "", path: null, message: "EZGG Clipper is connected ✅" }); toast("Sent! Check the channel"); } catch (e) { toast(String(e), 5000); } } },
      ] },
      { title: "How it sends", rows: [{ type: "custom", render: () => h("p", { class: "muted small", style: "padding:10px 0;margin:0" },
        "Clips over 9.5 MB are shrunk first with the Discord (10 MB) export preset, on your GPU. The original stays untouched.") }] },
    ],
  },
  {
    id: "logs", icon: "≡", title: "Logs", sub: "What the recorder is doing. Send this if something breaks.",
    sections: [{ rows: [{ type: "custom", render: logView }] }],
  },
  {
    id: "about", icon: "ⓘ", title: "About", sub: "EZGG Game Clipper by EZGGco.",
    sections: [
      { rows: [{ type: "custom", render: () => {
        const v = h("b", {}, "…");
        invoke("app_version").then((x) => (v.textContent = "v" + x));
        return h("div", { class: "row block" }, h("p", {}, "Version ", v, " · Lightweight game clipper: GPU encoding, RAM replay buffer, nothing injected into games."),
          h("p", { class: "muted" }, "Recorder log: %APPDATA%\\EZGGClipper\\recorder.log"),
          h("div", { class: "st-row" }, h("button", { class: "btn ghost small", onclick: sendLogs }, "📦 Send logs (for bug reports)"),
            h("button", { class: "btn ghost small", onclick: showWelcome }, "Run the setup again"),
            h("button", { class: "btn ghost small", onclick: () => showWhatsNew(true) }, "What's new")),
          h("p", { class: "muted" }, "Questions, ideas or a bug? Come say hi:"),
          h("div", { class: "st-row" },
            h("button", { class: "btn small", onclick: () => openLink(LINKS.discord) }, "Join the Discord"),
            h("button", { class: "btn ghost small", onclick: () => openLink(LINKS.x) }, "Follow @EZGGco on X"),
            h("button", { class: "btn ghost small", onclick: () => openLink(LINKS.site) }, "ezggco.com")));
      } }] },
      { title: "Updates", rows: [
        { k: "ui.autoUpdate", type: "toggle", label: "Check for updates when the app opens" },
        { type: "button", label: "Check now", desc: "New versions come from the EZGG GitHub releases.", text: "Check for updates", action: () => checkUpdate(true) },
      ] },
    ],
  },
];

// ---------------- custom widgets ----------------
const replayMB = () => Math.round(((get("video.bitrateKbps") || 45000) * 1.33 + 2 * (get("audio.bitrateKbps") || 160)) * (get("bufferSeconds") || 60) / 8 / 1000);
function playSound(name) {
  const a = new Audio(`assets/sounds/${name}.wav`);
  a.volume = Math.max(0, Math.min(1, (get("sounds.volume") ?? 60) / 100));
  a.play().catch(() => {});
}
function previewBtn(names) {
  const list = [].concat(names);
  return h("button", { class: "btn ghost small", title: "Preview", onclick: () => list.forEach((n, i) => setTimeout(() => playSound(n), i * 650)) }, "▶");
}

function extraOutputs() {
  const box = h("div", {});
  const draw = () => {
    const list = get("audio.extraOutputs") || [];
    box.innerHTML = "";
    const outs = devices.outputs || [];
    const mainId = get("audio.outputDevice") || outs.find((d) => d.default)?.id || "";
    list.forEach((eo, i) => {
      const used = new Set(list.filter((_, j) => j !== i).map((x) => x.id).concat(mainId));
      const sel = h("select", { onchange: (e) => { list[i].id = e.target.value; set("audio.extraOutputs", list); changed("audio.extraOutputs"); draw(); } },
        outs.map((d) => h("option", { value: d.id, selected: d.id === eo.id, disabled: used.has(d.id) && d.id !== eo.id }, d.name + (used.has(d.id) && d.id !== eo.id ? " (already recorded)" : ""))),
        eo.id && !outs.some((d) => d.id === eo.id) ? h("option", { value: eo.id, selected: true }, "Saved device (not connected)") : null);
      const out = h("span", { class: "val" }, eo.volume + "%");
      const rng = h("input", { type: "range", min: 0, max: 200, step: 5, value: eo.volume,
        oninput: (e) => { out.textContent = e.target.value + "%"; },
        onchange: (e) => { list[i].volume = Number(e.target.value); set("audio.extraOutputs", list); changed("audio.extraOutputs"); } });
      box.append(h("div", { class: "row" },
        h("div", { class: "lbl" }, h("b", {}, `Output ${i + 2}`), sel),
        h("div", { class: "ctl" }, rng, out,
          h("button", { class: "x", title: "Remove", onclick: () => { list.splice(i, 1); set("audio.extraOutputs", list); changed("audio.extraOutputs"); draw(); } }, "✕"))));
    });
    if (!outs.length) {
      box.append(h("div", { class: "row" },
        h("div", { class: "lbl" }, h("span", {}, "Start the recorder to see your output devices (GoXLR channels etc.).")),
        h("button", { class: "btn small", onclick: async () => { if (await ensureRecorder()) { await refreshDevices(); draw(); } } }, "Start recorder")));
      return;
    }
    const free = outs.filter((d) => d.id !== mainId && !list.some((x) => x.id === d.id));
    box.append(h("div", { class: "row" },
      h("div", { class: "lbl" }, h("span", {}, list.length ? `${list.length} of 4 extra outputs` : "Only the main output is recorded.")),
      h("button", { class: "btn ghost small", disabled: list.length >= 4 || !free.length, onclick: () => {
        list.push({ id: free[0].id, volume: 100 });
        set("audio.extraOutputs", list); changed("audio.extraOutputs"); draw();
      } }, "+ Add an output")));
  };
  draw();
  return box;
}

const VENDOR = { nvidia: "NVIDIA NVENC", amd: "AMD AMF", intel: "Intel QuickSync", other: "GPU" };
const CODEC = { hevc: "HEVC", h264: "H.264" };
let encoders = null; // what this PC actually has, from the recorder
function encoderPicker() {
  const sel = h("select", { style: "max-width:300px" });
  const note = h("span", { class: "desc" });
  const hevcBox = h("div", { class: "info-box hevc-box", style: "display:none" });
  const fill = () => {
    const cur = `${get("video.encoder")}|${get("video.codec")}`;
    const opts = [["auto|hevc", "Automatic · HEVC if this PC can play it (default)"], ["auto|h264", "Automatic · H.264"]];
    const list = encoders ?? ["nvidia", "amd", "intel"].flatMap((v) => ["hevc", "h264"].map((c) => ({ vendor: v, codec: c })));
    const seen = new Set();
    for (const e of list) {
      const key = `${e.vendor}|${e.codec}`;
      if (seen.has(key)) continue;
      seen.add(key);
      opts.push([key, `${VENDOR[e.vendor] || e.vendor} · ${CODEC[e.codec] || e.codec}`]);
    }
    if (!opts.some(([k]) => k === cur)) opts.push([cur, `${VENDOR[get("video.encoder")] || get("video.encoder")} · ${CODEC[get("video.codec")]} (not found on this PC)`]);
    sel.innerHTML = "";
    for (const [k, l] of opts) sel.append(h("option", { value: k, selected: k === cur }, l));
    const codec = get("video.codec");
    note.textContent = (codec === "hevc"
      ? "HEVC: smaller files at the same quality. Some PCs need the free HEVC Video Extensions to play it, and Discord won't preview it."
      : "H.264: plays everywhere, including Discord previews and phones. Files are a bit bigger.")
      + (status.encoder ? ` In use: ${status.encoder}.` : "")
      + (encoders && !encoders.length ? " No hardware encoder was found." : "");
    hevcBox.replaceChildren(...(status?.hevcDecode === false ? [
      h("b", {}, status.codecAuto ? "Recording in H.264 so your clips play and edit everywhere." : "This PC can't play HEVC clips yet."),
      h("span", {}, " Want smaller files? Install the HEVC Video Extensions from Microsoft, then the clipper switches to HEVC by itself next time it starts."),
      h("div", { class: "row-btns" },
        h("button", { class: "btn small", onclick: () => invoke("open_path", { path: "ms-windows-store://pdp/?ProductId=9n4wgh0z6vhq" }) }, "Get HEVC (free version)"),
        h("button", { class: "btn ghost small", title: "If the free one says it won't work on your PC", onclick: () => invoke("open_path", { path: "ms-windows-store://pdp/?ProductId=9nmzlz57r3t7" }) }, "Paid version ($0.99)")),
    ] : []));
    hevcBox.style.display = status?.hevcDecode === false ? "" : "none";
  };
  sel.addEventListener("change", () => {
    const [enc, codec] = sel.value.split("|");
    set("video.encoder", enc);
    set("video.codec", codec);
    set("video.codecChosen", true);  // picked by hand: the recorder won't switch it for HEVC support
    changed("video.codec");
    fill();
  });
  fill();
  if (!encoders) rec("encoders").then((e) => { encoders = e; fill(); }).catch(() => {});
  return h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, "Encoder"), note, hevcBox), h("div", { class: "ctl" }, sel));
}

function syncMaxBitrate() { set("video.maxBitrateKbps", Math.round(get("video.bitrateKbps") * 1.33)); }

function monitorPicker() {
  const box = h("div", { class: "monitors" });
  const draw = () => {
    box.innerHTML = "";
    if (!monitors.length) { box.append(h("span", { class: "muted" }, "Start the recorder to see your monitors.")); return; }
    const minX = Math.min(...monitors.map((m) => m.x)), minY = Math.min(...monitors.map((m) => m.y));
    const maxX = Math.max(...monitors.map((m) => m.x + m.width)), maxY = Math.max(...monitors.map((m) => m.y + m.height));
    const scale = Math.min(520 / (maxX - minX), 110 / (maxY - minY));
    const offX = (600 - (maxX - minX) * scale) / 2;
    box.style.height = (maxY - minY) * scale + 40 + "px";
    for (const m of monitors) {
      const el = h("div", { class: "mon" + (get("video.monitor") === m.index ? " on" : ""), title: m.name,
        style: `left:${offX + (m.x - minX) * scale}px;top:${(m.y - minY) * scale}px;width:${m.width * scale - 4}px;height:${m.height * scale - 4}px`,
        onclick: () => { set("video.monitor", m.index); changed("video.monitor"); draw(); } },
        h("b", {}, m.index + 1), m.primary ? h("span", { class: "small" }, "Main") : null,
        h("small", {}, `${m.name} · ${m.width}×${m.height} · ${m.hz} Hz`));
      box.append(el);
    }
  };
  draw();
  rec("monitors").then((m) => { monitors = m; draw(); }).catch(() => {});
  return h("div", { class: "row block", style: "position:relative" }, h("div", { style: "position:relative;width:600px;margin:0 auto" }, box));
}

// "Two-PC setup?" explainer on the Streaming page
function twoPcInfo() {
  const li = (b, t) => h("li", {}, h("b", {}, b), " " + t);
  return h("details", { class: "row block info-box" },
    h("summary", {}, h("span", { class: "info-i" }, "i"), h("b", {}, "Using a two-PC setup (gaming PC + streaming PC)?"), h("span", { class: "muted small" }, "How to set it up")),
    h("div", { class: "info-body" },
      h("p", {}, "Install the clipper on your ", h("b", {}, "gaming PC"), ". It records the game itself, so clips are full quality and CS2 kills and your hotkeys keep working. Chat is read over the internet, so it doesn't matter which PC sends the stream."),
      h("ol", {},
        li("Gaming PC:", "turn on Streamer mode, type your channel, turn on Live clips, and pick “Save moments as they happen” for highlights."),
        li("Mic:", "“You shout or laugh” needs your voice on the gaming PC. Plug the mic in there, or send it over with a cable from the streaming PC (or GoXLR) into the gaming PC's line-in, then pick that line-in as the microphone in Settings › Audio. If your voice never reaches the gaming PC, leave it off. Chat clips still work."),
        li("Webcam:", "webcam recording only works if the camera is on the gaming PC. Usually it's on the streaming PC, so leave it off."),
        li("Want clips that look like your stream?", "Pick “From my Twitch VOD”. Those clips are what viewers saw, cam, alerts and overlays included. This works on either PC, because it doesn't need the game there."),
      ),
      h("p", { class: "muted small" }, "Don't turn on “From my Twitch VOD” on both PCs, or every highlight is made twice. On a streaming PC with no game, only “From my Twitch VOD” and “Scan a video” do anything."),
    ));
}

// Highlights from a Twitch VOD, on demand (latest past broadcast, or a pasted link)
function vodCard() {
  const link = h("input", { type: "text", placeholder: "Paste a VOD link, or leave empty for your latest stream", style: "min-width:300px" });
  const bar = h("div", { class: "scanbar hidden" }, h("i"));
  const msg = h("span", { class: "desc" }, "Run it now instead of waiting for the next stream to end.");
  const btn = h("button", { class: "btn small" }, "Get highlights");
  const stop = h("button", { class: "btn ghost small hidden" }, "Cancel");
  let timer = null;
  const poll = async () => {
    let s;
    try { s = await rec("vod_status"); } catch { return; }
    bar.classList.toggle("hidden", !s.running);
    bar.firstChild.style.width = Math.round((s.progress || 0) * 100) + "%";
    btn.disabled = s.running;
    stop.classList.toggle("hidden", !s.running);
    if (s.running) { msg.textContent = `${s.title ? "“" + s.title + "” · " : ""}${s.stage}… ${Math.round((s.progress || 0) * 100)}%`; timer = setTimeout(poll, 800); return; }
    if (timer === null) return;
    msg.textContent = s.error ? s.error : `✓ ${s.made} highlight${s.made === 1 ? "" : "s"} saved to your library`;
    if (s.made) { loadClips().catch(() => {}); actionToast(`${s.made} Twitch highlights saved`, s.title || "", [["▶ Open library", () => go("library")]]); }
    timer = null;
  };
  btn.onclick = async () => {
    if (!get("streamer.channel") && !link.value.trim()) return toast("Type your Twitch channel above, or paste a VOD link", 4000);
    try {
      const r = await rec("vod\t" + link.value.trim());
      if (!r.ok) return toast(r.error || "Couldn't start", 4000);
    } catch (e) { return toast("Couldn't start: " + e, 4000); }
    timer = 0;
    poll();
  };
  stop.onclick = () => rec("vod_cancel").catch(() => {});
  rec("vod_status").then((s) => { if (s.running) { timer = 0; poll(); } }).catch(() => {});
  return h("div", { class: "row block" },
    h("div", { class: "lbl" }, h("b", {}, "Make highlights from a VOD now"), msg, bar),
    h("div", { class: "ctl" }, link, btn, stop));
}

// "Scan a video" for highlights (any recording: a VOD, an OBS file)
function scanCard() {
  const count = h("select", {}, [[5, "Top 5"], [10, "Top 10"], [20, "Top 20"]].map(([v, l]) => h("option", { value: v, selected: v === 10 }, l)));
  const bar = h("div", { class: "scanbar hidden" }, h("i"));
  const msg = h("span", { class: "desc" }, "MP4 and MKV work. The video isn't changed; new clips go to your library.");
  const btn = h("button", { class: "btn small" }, "Choose a video…");
  const stop = h("button", { class: "btn ghost small hidden" }, "Cancel");
  let timer = null;
  const poll = async () => {
    let s;
    try { s = await rec("scan_status"); } catch { return; }
    bar.classList.toggle("hidden", !s.running);
    bar.firstChild.style.width = Math.round((s.progress || 0) * 100) + "%";
    btn.disabled = s.running;
    stop.classList.toggle("hidden", !s.running);
    if (s.running) { msg.textContent = `Listening through ${String(s.file).split(/[\\/]/).pop()}… ${Math.round((s.progress || 0) * 100)}%`; timer = setTimeout(poll, 700); return; }
    if (timer === null) return; // first look and nothing running
    msg.textContent = s.error ? s.error : `✓ ${s.made} highlight${s.made === 1 ? "" : "s"} saved to your library`;
    if (s.made) { loadClips().catch(() => {}); actionToast(`${s.made} highlights saved`, "From " + String(s.file).split(/[\\/]/).pop(), [["▶ Open library", () => go("library")]]); }
    timer = null;
  };
  btn.onclick = async () => {
    const p = await invoke("pick_media", { kind: "video" }).catch(() => null);
    if (!p) return;
    try {
      const r = await rec("scan\t" + p + "\t" + count.value);
      if (!r.ok) return toast(r.error || "Couldn't start the scan", 4000);
    } catch (e) { return toast("Couldn't start the scan: " + e, 4000); }
    timer = 0;
    poll();
  };
  stop.onclick = () => rec("scan_cancel").catch(() => {});
  rec("scan_status").then((s) => { if (s.running) { timer = 0; poll(); } }).catch(() => {});
  return h("div", { class: "row block" },
    h("div", { class: "lbl" }, h("b", {}, "Find highlights in a video"), msg, bar),
    h("div", { class: "ctl" }, count, btn, stop));
}

let cameras = null; // webcams Windows can see, from the recorder
function cameraPicker() {
  const sel = h("select", { onchange: (e) => { set("webcam.device", e.target.value); changed("webcam.device"); } });
  const fill = () => {
    sel.innerHTML = "";
    const list = Array.isArray(cameras) ? cameras : [];
    sel.append(h("option", { value: "", selected: !get("webcam.device") }, list.length ? `Default (${list[0].name})` : "Default camera"));
    for (const c of list) sel.append(h("option", { value: c.id, selected: get("webcam.device") === c.id }, c.name));
    if (Array.isArray(cameras) && !cameras.length) sel.append(h("option", { disabled: true }, "No webcam found"));
  };
  fill();
  rec("cameras").then((c) => { cameras = c; fill(); }).catch(() => {});
  return h("div", { class: "row" },
    h("div", { class: "lbl" }, h("b", {}, "Camera"),
      h("span", { class: "desc" }, "If another app (Discord, OBS) is using the camera, some webcams can't be shared. Windows Settings › Privacy › Camera must allow desktop apps.")),
    h("div", { class: "ctl" }, sel));
}

// live view of the camera, to check it works and is framed right. With the webcam on it shows the frames being
// recorded; with it off, the camera is only opened while you press "Show camera".
function cameraPreview() {
  const img = h("img", { class: "campv-img", alt: "" });
  const msg = h("div", { class: "campv-msg" });
  const badge = h("span", { class: "campv-badge" });
  const box = h("div", { class: "campv" }, img, msg, badge);
  let on = !!get("webcam.enabled"), timer = null, busy = false, seq = 0, got = false;
  const btn = h("button", { class: "btn ghost small" });
  const paint = () => {
    btn.textContent = on ? "Hide camera" : "📷 Show camera";
    box.classList.toggle("off", !on);
    if (!on) { msg.textContent = get("webcam.enabled") ? "Preview hidden." : "Check your camera before turning recording on."; badge.textContent = ""; img.removeAttribute("src"); got = false; }
  };
  const stop = () => { clearInterval(timer); timer = null; };
  const tick = async () => {
    if (!box.isConnected) return stop();
    if (busy || !on || document.hidden) return;  // minimized: no camera pictures nobody sees
    busy = true;
    try {
      const r = await rec("campreview\t" + (get("webcam.device") || ""));
      if (!on) return;
      if (r.ok) {
        const next = new Image();  // swap only once the new picture is ready, so it never flickers
        next.src = convertFileSrc(r.file) + "?n=" + ++seq;
        await next.decode().catch(() => {});
        if (!on) return;
        img.src = next.src;
        got = true;
        msg.textContent = "";
        badge.textContent = (r.recording ? "● Recording · " : "Preview · ") + (r.name || "camera");
        badge.classList.toggle("rec", !!r.recording);
      } else if (!got || r.error) {
        msg.textContent = r.error || "Starting the camera…";
        if (r.error) { img.removeAttribute("src"); got = false; badge.textContent = ""; }
      }
    } catch {
      msg.textContent = "Can't reach the recorder. Is the clipper running?";
    } finally { busy = false; }
  };
  // ask for the next picture as soon as the last one is up (about 30 a second)
  const start = () => { stop(); msg.textContent = "Starting the camera…"; tick(); timer = setInterval(tick, 33); };
  btn.onclick = () => { on = !on; paint(); on ? start() : stop(); };
  paint();
  if (on) start();
  return h("div", { class: "row campv-row" },
    h("div", { class: "lbl" }, h("b", {}, "Camera preview"),
      h("span", { class: "desc" }, "What your camera sees right now, so you can check it works and is framed right. Black or frozen? Another app may be using the camera.")),
    h("div", { class: "ctl campv-ctl" }, box, btn));
}

function cs2Events() {
  const ev = [["kills", "Kills"], ["multiOnly", "Multi-kills only"], ["deaths", "Deaths"], ["mvps", "MVPs"],
    ["plants", "Bomb plants"], ["defuses", "Defuses"], ["roundWins", "Round wins"]];
  const count = () => ev.filter(([k]) => get("cs2.events." + k)).length;
  const sub = h("span", {}, `${count()} of ${ev.length} events`);
  return h("div", {},
    h("div", { class: "list-item" }, h("div", { class: "gi" }, "CS"),
      h("div", { class: "grow" }, h("b", {}, "Counter-Strike 2"), sub),
      h("span", { class: "tag" }, "Needs CS2 integration · App page")),
    h("div", { class: "checks" }, ev.map(([k, label]) => h("label", {},
      h("input", { type: "checkbox", checked: !!get("cs2.events." + k),
        onchange: (e) => { set("cs2.events." + k, e.target.checked); sub.textContent = `${count()} of ${ev.length} events`; changed("cs2.events." + k); } }),
      h("span", {}, label)))),
    h("div", { class: "list-item" }, h("div", { class: "gi" }, "+"),
      h("div", { class: "grow" }, h("b", {}, "More games"), h("span", {}, "League, Dota 2 and others are on the roadmap."))));
}

const notGameList = () => (get("notGames") || "").split(",").map((s) => s.trim()).filter(Boolean);
function markNotGame(exe) {
  exe = exe.trim();
  if (!exe) return;
  if (!exe.toLowerCase().endsWith(".exe")) exe += ".exe";
  const list = notGameList();
  if (!list.some((x) => x.toLowerCase() === exe.toLowerCase())) list.push(exe);
  set("notGames", list.join(", "));
  // and take it off the user's own game list if it was there
  set("extraGames", customList().filter((x) => x.toLowerCase() !== exe.toLowerCase()).join(", "));
  changed("notGames");
}
function notGamesList() {
  const input = h("input", { type: "text", placeholder: "app.exe" });
  const add = () => { if (input.value.trim()) { markNotGame(input.value); renderPage(); } };
  input.addEventListener("keydown", (e) => e.key === "Enter" && add());
  const list = notGameList();
  return h("div", {},
    list.map((exe) => h("div", { class: "list-item" }, h("div", { class: "gi" }, "⊘"),
      h("div", { class: "grow" }, h("b", {}, exe.replace(/\.exe$/i, "")), h("span", {}, exe)),
      h("button", { class: "x", title: "Remove", onclick: () => { set("notGames", notGameList().filter((x) => x !== exe).join(", ")); changed("notGames"); renderPage(); } }, "✕"))),
    h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, list.length ? "Add another" : "Add an app")), h("div", { class: "ctl" }, input, h("button", { class: "btn small ghost", onclick: add }, "Add"))));
}
const customList = () => (get("extraGames") || "").split(",").map((s) => s.trim()).filter(Boolean);
function addGame() {
  const input = h("input", { type: "text", placeholder: "Search or type mygame.exe", list: "gameList" });
  const dl = h("datalist", { id: "gameList" }, KNOWN_GAMES.map(([n, exe]) => h("option", { value: exe }, n)));
  const add = () => {
    let v = input.value.trim();
    if (!v) return;
    const known = KNOWN_GAMES.find(([n]) => n.toLowerCase() === v.toLowerCase());
    if (known) v = known[1];
    if (!v.toLowerCase().endsWith(".exe")) v += ".exe";
    const list = customList();
    if (!list.some((x) => x.toLowerCase() === v.toLowerCase())) list.push(v);
    set("extraGames", list.join(", "));
    changed("extraGames");
    renderPage();
  };
  input.addEventListener("keydown", (e) => e.key === "Enter" && add());
  return h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, "Game")), h("div", { class: "ctl" }, input, dl, h("button", { class: "btn small", onclick: add }, "Add")));
}
function customGames() {
  const list = customList();
  if (!list.length) return h("div", { class: "row" }, h("span", { class: "muted" }, "None yet. Games you add show here."));
  return h("div", {}, list.map((exe) => h("div", { class: "list-item" }, h("div", { class: "gi" }, "🎮"),
    h("div", { class: "grow" }, h("b", {}, exe.replace(/\.exe$/i, "")), h("span", {}, exe)),
    status.game && status.game.toLowerCase() === exe.toLowerCase() ? h("span", { class: "tag acc" }, "Recording") : null,
    h("button", { class: "x", title: "Remove", onclick: () => { set("extraGames", customList().filter((x) => x !== exe).join(", ")); changed("extraGames"); renderPage(); } }, "✕"))));
}
function builtInGames() {
  return h("div", {}, KNOWN_GAMES.map(([n, exe, note]) => h("div", { class: "list-item" },
    h("div", { class: "gi" }, n[0]), h("div", { class: "grow" }, h("b", {}, n), h("span", {}, note || exe)),
    status.game && status.game.toLowerCase() === exe.toLowerCase() ? h("span", { class: "tag acc" }, "Recording") : h("span", { class: "tag" }, note ? "Integrated" : "Detected"))));
}

function cornerPicker() {
  const corners = [["top-left", "Top left"], ["top-right", "Top right"], ["bottom-left", "Bottom left"], ["bottom-right", "Bottom right"]];
  return h("div", { class: "row block" },
    h("div", { class: "lbl", style: "margin-bottom:10px" }, h("b", {}, "Position"), h("span", {}, "Where in-game notices appear.")),
    h("div", { class: "corners" }, corners.map(([v, l]) => h("button", { class: get("notify.position") === v ? "on" : "",
      onclick: (e) => { set("notify.position", v); changed("notify.position"); $$(".corners button").forEach((b) => b.classList.remove("on")); e.target.classList.add("on"); } }, v === get("notify.position") ? "✓ Clip saved" : l))));
}

function storageStats() {
  const el = h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, "Space"), h("span", {}, "Checking…")));
  rec("storage").then((s) => { el.querySelector("span").textContent = `${fmtSize(s.usedBytes)} in ${s.clips} videos in clips folder · ${fmtSize(s.freeBytes)} free on this drive`; })
    .catch(() => (el.querySelector("span").textContent = "Start the recorder to see space used."));
  return el;
}

async function sendLogs() {
  toast("Packing the logs…");
  try {
    const path = await invoke("export_logs");
    toast("Saved " + path.split("\\").pop() + " to " + (path.includes("\\Downloads\\") ? "Downloads" : "your Desktop") + ". Send that file to us.", 6000);
  } catch (e) { toast("Couldn't pack the logs: " + e, 5000); }
}
function logView() {
  const pre = h("pre", { class: "log" }, "Loading…");
  const load = async () => { pre.textContent = await invoke("read_log"); pre.scrollTop = pre.scrollHeight; };
  load();
  return h("div", { class: "row block" },
    h("div", { style: "display:flex;gap:8px;margin-bottom:10px" },
      h("button", { class: "btn ghost small", onclick: load }, "Refresh"),
      h("button", { class: "btn ghost small", onclick: async () => { await navigator.clipboard.writeText(pre.textContent); toast("Log copied"); } }, "Copy"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn small", onclick: sendLogs }, "📦 Send logs")),
    h("p", { class: "muted small", style: "margin:0 0 10px" }, "Something broke? “Send logs” puts the logs and any crash reports into one zip in your Downloads folder. Send that file to us (Discord or email). Your Discord webhook is removed first."),
    pre);
}

// ---------------- renderer ----------------
function control(r) {
  const v = r.k === "streamer.keepConnectedWhenIdle" ? streamerIdleConnection() : get(r.k);
  const commit = (val) => {
    set(r.k, val);
    r.onchange?.(val);
    r.after?.();
    changed(r.k);
    refreshVisibility();
  };
  switch (r.type) {
    case "toggle":
      return h("label", { class: "toggle" }, h("input", { type: "checkbox", checked: !!v, onchange: (e) => commit(e.target.checked) }), h("i"));
    case "select": {
      const s = h("select", { onchange: (e) => commit(typeof r.options[0][0] === "number" ? Number(e.target.value) : e.target.value) },
        r.options.map(([val, l]) => h("option", { value: val, selected: String(val) === String(v) }, l)));
      return s;
    }
    case "seg": {
      const box = h("div", { class: "seg" });
      for (const [val, l] of r.options)
        box.append(h("button", { class: String(val) === String(v) ? "on" : "", onclick: () => {
          $$("button", box).forEach((b) => b.classList.remove("on"));
          box.children[r.options.findIndex((o) => o[0] === val)].classList.add("on");
          commit(val);
        } }, l));
      return box;
    }
    case "range": {
      const out = h("span", { class: "val" }, r.fmt ? r.fmt(v) : v);
      const inp = h("input", { type: "range", min: r.min, max: r.max, step: r.step, value: v,
        oninput: (e) => { out.textContent = r.fmt ? r.fmt(Number(e.target.value)) : e.target.value; set(r.k, Number(e.target.value)); r.after?.(); refreshDescs(); },
        onchange: (e) => commit(Number(e.target.value)) });
      return h("div", { class: "ctl" }, inp, out);
    }
    case "number":
      return h("input", { type: "number", value: v, onchange: (e) => commit(Number(e.target.value)) });
    case "text":
      return h("div", { class: "ctl" }, h("input", { type: "text", value: v ?? "", placeholder: r.placeholder || "", onchange: (e) => commit(e.target.value.trim()) }), r.extra?.());
    case "hotkey":
      return hotkeyInput(r, commit);
    case "device": {
      const list = devices[r.flow] || [];
      const def = list.find((d) => d.default);
      const s = h("select", { onchange: (e) => { commit(e.target.value); if (r.meter) meterDevice = e.target.value; } },
        h("option", { value: "" }, `Default device${def ? " (" + def.name + ")" : ""}`),
        list.map((d) => h("option", { value: d.id, selected: d.id === v }, d.name)),
        v && !list.some((d) => d.id === v) ? h("option", { value: v, selected: true }, "Saved device (not connected)") : null);
      if (!v) s.value = "";
      if (!r.meter) return s;
      meterDevice = v || "";
      return h("div", { class: "ctl" }, h("div", { class: "meter", id: "meter" }, Array.from({ length: 12 }, () => h("i"))), s);
    }
    case "radio": {
      const box = h("div", { class: "radios", style: "width:100%" });
      for (const [val, l, d] of r.options)
        box.append(h("div", { class: "opt" + (val === v ? " on" : ""), onclick: (e) => {
          $$(".opt", box).forEach((o) => o.classList.remove("on"));
          e.currentTarget.classList.add("on");
          commit(val);
        } }, h("div", { class: "r" }), h("div", {}, h("b", {}, l), h("span", {}, valOf(d)))));
      return box;
    }
    case "button":
      return h("button", { class: "btn " + (r.danger ? "danger" : "ghost"), onclick: r.action }, r.text);
  }
}

function hotkeyInput(r, commit) {
  const v = get(r.k);
  const b = h("button", { class: "hotkey" + (v ? "" : " none") }, v || "None");
  const stop = () => { b.classList.remove("listening"); b.textContent = get(r.k) || "None"; b.classList.toggle("none", !get(r.k)); document.removeEventListener("keydown", onKey, true); document.removeEventListener("mousedown", onMouse, true); };
  const onKey = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    if (e.key === "Escape") return stop();
    if (e.key === "Backspace" || e.key === "Delete") { commit(""); return stop(); }
    const parts = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    parts.push(e.code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad(\d)$/, "Num$1"));
    commit(parts.join("+"));
    stop();
  };
  const onMouse = (e) => {
    if (!r.mouse || (e.button !== 3 && e.button !== 4)) return;
    e.preventDefault();
    commit(e.button === 3 ? "Mouse4" : "Mouse5");
    stop();
  };
  b.addEventListener("click", () => {
    b.classList.add("listening");
    b.textContent = "Press a key…";
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onMouse, true);
  });
  b.addEventListener("blur", stop);
  return h("div", { class: "ctl" }, b, h("span", { class: "muted small", title: "Backspace clears" }, "⌫ clears"));
}

const valOf = (x) => (typeof x === "function" ? x() : x);
function rowEl(r) {
  if (r.type === "custom") {
    const el = r.render();
    el._row = r;
    return el;
  }
  if (r.type === "radio") {
    const el = h("div", { class: "row" }, control(r));
    el._row = r;
    return el;
  }
  const el = h("div", { class: "row", "data-k": r.k || "" },
    h("div", { class: "lbl" }, h("b", {}, r.label), r.desc ? h("span", { class: "desc" }, valOf(r.desc)) : null),
    h("div", { class: "ctl" }, r.sound ? previewBtn(r.sound) : null, control(r)));
  el._row = r;
  return el;
}

function sectionEl(sec) {
  const rows = h("div", { class: "card" }, sec.rows.map(rowEl));
  const el = h("div", { class: "section" }, sec.title ? h("h3", {}, sec.title) : null, sec.desc ? h("p", { class: "sdesc" }, sec.desc) : null, rows);
  el._sec = sec;
  return el;
}

function refreshVisibility() {
  for (const el of $$("#view .section")) {
    if (el._sec?.show) el.classList.toggle("hidden", !el._sec.show());
  }
  for (const el of $$("#view .card > *")) {
    if (el._row?.show) el.classList.toggle("hidden", !el._row.show());
  }
  refreshDescs();
}
function refreshDescs() {
  for (const el of $$("#view .card > .row")) {
    const r = el._row;
    if (r && typeof r.desc === "function") {
      const d = $(".desc", el);
      if (d) d.textContent = r.desc();
    }
  }
}

function renderNav() {
  const nav = $("#nav");
  nav.innerHTML = "";
  for (const p of PAGES) {
    if (p.group) { nav.append(h("div", { class: "nav-group" }, p.group)); continue; }
    nav.append(h("button", { class: "nav-item" + (page === p.id ? " active" : ""), onclick: () => go(p.id) }, h("span", { class: "ico" }, p.icon), p.title));
  }
  $(".nav-item.lib").classList.toggle("active", page === "library");
  $(".nav-item.exp").classList.toggle("active", page === "exports");
  $(".nav-item.edit").classList.toggle("active", page === "editor");
  $(".nav-item.proj").classList.toggle("active", page === "projects");
  $(".nav-item.matches").classList.toggle("active", page === "matches" || page === "match");
}

function go(id) {
  page = id;
  if (id === "audio") rec("devices").then((d) => { devices = d; if (page === "audio" && !$("#search").value) renderPage(); }).catch(() => {});
  $("#search").value = "";
  renderNav();
  renderPage();
  $("#view").scrollTop = 0;
}

function renderPage() {
  const view = $("#view");
  const leftStudio = typeof stSuspend === "function" && stSuspend();
  resetClipThumbnails();
  view.innerHTML = "";
  if (page === "library" && leftStudio) {
    clipsMemoryMode = true;
    invoke("low_memory", { on: true }).catch(() => {});
  } else if (page !== "library" && clipsMemoryMode) {
    clipsMemoryMode = false;
    if (!document.hidden) invoke("low_memory", { on: false }).catch(() => {});
  }
  stopMeter();
  if (typeof stopEdPlayback === "function") stopEdPlayback();
  if (page === "library" || page === "exports") return renderLibrary();
  if (page === "editor") return renderEditor();
  if (page === "projects") return renderProjects();
  if (page === "matches") return renderMatches();
  if (page === "match") return renderMatchView();
  const p = PAGES.find((x) => x.id === page);
  view.append(h("div", { class: "page" }, h("h1", {}, p.title), h("p", { class: "sub" }, p.sub), p.sections.map(sectionEl)));
  refreshVisibility();
  if ($("#meter")) startMeter();
}

// search across every page's labels/descriptions
$("#search").addEventListener("input", (e) => {
  const q = e.target.value.trim().toLowerCase();
  if (!q) return renderPage();
  const view = $("#view");
  if (typeof stSuspend === "function") stSuspend();
  resetClipThumbnails();
  view.innerHTML = "";
  stopMeter();
  const pageEl = h("div", { class: "page" }, h("h1", {}, "Search"), h("p", { class: "sub" }, `Settings matching "${q}"`));
  let hits = 0;
  for (const p of PAGES) {
    if (!p.sections) continue;
    const rows = p.sections.flatMap((s) => s.rows).filter((r) => r.label && (r.label.toLowerCase().includes(q) || String(valOf(r.desc) || "").toLowerCase().includes(q)));
    if (!rows.length) continue;
    hits += rows.length;
    pageEl.append(h("div", { class: "search-group" }, p.title), h("div", { class: "card" }, rows.map(rowEl)));
  }
  if (!hits) pageEl.append(h("p", { class: "muted" }, "Nothing matches."));
  view.append(pageEl);
  if ($("#meter")) startMeter();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "/" && document.activeElement.tagName !== "INPUT" && $("#player").classList.contains("hidden")) { e.preventDefault(); $("#search").focus(); }
});

// ---------------- live mic meter ----------------
let meterDevice = "", meterTimer = null, lastSignal = 0;
function startMeter() {
  stopMeter();
  const bars = $$("#meter i");
  let busy = false, downUntil = 0;
  meterTimer = setInterval(async () => {
    if (!bars.length || !bars[0].isConnected) return stopMeter();  // left the page: stop listening to the mic
    if (document.hidden) return;  // minimized: don't keep the recorder's mic meter running
    if (busy || Date.now() < downUntil) return; // one call at a time; back off while the recorder is off
    busy = true;
    let lvl = 0, name = "";
    try { const r = await rec("meter\t" + meterDevice); lvl = r.level; name = r.device; } catch { lvl = -1; downUntil = Date.now() + 3000; }
    busy = false;
    if (!meterTimer) return;
    const on = Math.round(Math.max(0, lvl) * bars.length);
    bars.forEach((b, i) => { b.className = i < on ? "on" + (i >= 9 ? " hi" : "") + (i >= 11 ? " clip" : "") : ""; });
    const note = $("#meterNote");
    if (!note) return;
    if (lvl < 0) note.textContent = "The recorder isn't running, so the meter can't listen.";
    else if (lvl > 0.15) { lastSignal = Date.now(); note.textContent = `✓ Hearing you on ${name || "your mic"}.`; note.style.color = "var(--ok)"; }
    else if (Date.now() - lastSignal > 4000) { note.textContent = `Say something: the bars should move. Listening on ${name || "your mic"}.`; note.style.color = ""; }
  }, 100);
}
function stopMeter() { clearInterval(meterTimer); meterTimer = null; }

// ---------------- status ----------------
function updateChips() {
  $("#chipClip").innerHTML = "";
  $("#chipClip").append(h("kbd", {}, S.hotkey || "None"), `Clip ${S.clipSeconds}s`);
  $("#chipMark").innerHTML = "";
  $("#chipMark").append(h("kbd", {}, S.markHotkey || "None"), "Mark");
}
let statusPollInFlight = false;
async function pollStatus() {
  if (statusPollInFlight) return;
  statusPollInFlight = true;
  try {
    status = await rec("status");
    // once: tell people their clips are H.264 because Windows can't play HEVC here, and how to get smaller files
    if (status?.codecAuto && !localStorage.getItem("ezgg.hevcHint")) {
      try { localStorage.setItem("ezgg.hevcHint", "1"); } catch {}
      toast("Recording in H.264 so your clips play everywhere. For smaller files, install HEVC in Settings → Recording → Encoder.", 9000);
    }
    pollStatus.fails = 0;
    const waiting = !status.running && status.mode === "games" && !status.error;
    $("#dot").className = "dot " + (status.running ? (status.matchRecording || status.manualRecording ? "on" : "ready") : waiting ? "" : "err");
    $("#dot").title = status.running ? (status.matchRecording || status.manualRecording ? "Saving to disk" : "Replay ready in memory. Nothing is saved until you clip") : "";
    $("#statusText").textContent = status.running
      ? `${status.game ? status.game.replace(/\.exe$/i, "") + " · " : ""}Replay ready: last ${status.bufferSec}s${status.matchRecording ? " · saving match ●" : ""}${status.micMuted ? " · mic muted" : ""}${status.error ? " · ⚠ " + status.error : ""}`
      : status.mode === "off" ? "Recording off" : waiting ? "Waiting for a game" : `Not recording${status.error ? ": " + status.error : ""}`;
    // something that isn't a known game or one of yours started a recording: one click to say "not a game"
    if (status.running && status.game && !KNOWN_GAMES.some(([, exe]) => exe.toLowerCase() === status.game.toLowerCase()) &&
        !customList().some((x) => x.toLowerCase() === status.game.toLowerCase())) {
      const g = status.game;
      $("#statusText").append(" ", h("button", { class: "btn ghost small", title: `Stop recording ${g} and never treat it as a game`, onclick: () => {
        markNotGame(g);
        toast(`${g.replace(/\.exe$/i, "")} won't be treated as a game. Undo it on the Games page.`, 4000);
        if (page === "games") renderPage();
      } }, "Not a game?"));
    }
    // recording turned off: say so loudly and offer a one-click fix
    if (status.mode === "off" && !status.running) {
      $("#statusText").innerHTML = "";
      $("#statusText").append(h("b", { style: "color:var(--danger)" }, "Recording is off"), " · clips won't save ",
        h("button", { class: "btn small", onclick: () => { set("recordMode", "games"); changed("recordMode"); toast("Recording turned on: it starts when a game opens"); if (page === "recording") renderPage(); } }, "Turn on"));
    }
    const rb = $("#recBtn");
    rb.classList.toggle("on", !!status.manualRecording);
    rb.textContent = status.manualRecording ? `■ Stop ${fmtTime(status.manualSec || 0)}` : `● Record${status.recordHotkey ? " (" + status.recordHotkey + ")" : ""}`;
    $("#statusText").title = `Encoder: ${status.encoder || "?"} · ${status.width}×${status.height}@${status.fps} · dropped frames: ${status.dropped}`;
    if (status.outputDir && status.outputDir !== outDir) { outDir = status.outputDir; if (page === "library" || page === "exports") loadClips().catch(() => {}); }
    if (status.matchesSaved !== pollStatus.lastM) {
      if (pollStatus.lastM !== undefined && page === "matches") renderPage();
      pollStatus.lastM = status.matchesSaved;
    }
    if (status.clipsSaved !== pollStatus.last) {
      if (pollStatus.last !== undefined && status.clipsSaved > pollStatus.last) {
        queueSavedClipRefresh(status.lastClip);
      }
      pollStatus.last = status.clipsSaved;
    }
  } catch {
    $("#dot").className = "dot err";
    $("#statusText").innerHTML = "";
    pollStatus.fails = (pollStatus.fails || 0) + 1;
    if (pollStatus.fails === 2) {
      invoke("user_quit").then((quit) => {
        if (!quit) { toast("Recorder stopped. Restarting it…"); invoke("start_recorder").catch(() => {}); }
      });
    }
    $("#statusText").append("Recorder stopped ", h("button", { class: "btn small", onclick: async () => { try { await invoke("start_recorder"); toast("Starting…"); } catch (e) { toast(String(e), 5000); } } }, "Start"));
  } finally {
    statusPollInFlight = false;
  }
}
$("#recBtn").onclick = async () => { try { if (!(await ensureRecorder())) return; await rec("record"); setTimeout(pollStatus, 400); } catch (e) { toast(String(e)); } };
$("#clipNow").onclick = async () => { try { if (!(await ensureRecorder())) return; await rec("save"); toast("Saving clip…"); } catch (e) { toast(String(e)); } };
$(".nav-item.lib").onclick = () => go("library");
$(".nav-item.exp").onclick = () => go("exports");
$(".nav-item.edit").onclick = () => go("editor");
$(".nav-item.proj").onclick = () => go("projects");
$(".nav-item.matches").onclick = () => go("matches");

// ---------------- library ----------------
let filterText = "", filterKind = "";
let savedClipPending = "", savedClipTimer = 0, savedClipRefreshing = false;
function clipLibraryForeground() {
  return !document.hidden && document.hasFocus();
}
function queueSavedClipRefresh(path) {
  if (path) savedClipPending = path;
  if (!savedClipPending || savedClipTimer || savedClipRefreshing || !clipLibraryForeground()) return;
  savedClipTimer = setTimeout(refreshSavedClip, 600);
}
async function refreshSavedClip() {
  savedClipTimer = 0;
  if (!savedClipPending || !clipLibraryForeground()) return;
  const path = savedClipPending;
  savedClipPending = "";
  savedClipRefreshing = true;
  try {
    await loadClips();
    if (!clipLibraryForeground()) { savedClipPending ||= path; return; }
    if (savedClipPending) return; // the next scan handles the newest save
    const c = clips.find((clip) => clip.path.toLowerCase() === path.toLowerCase());
    if (c && !c.exported && Date.now() / 1000 - c.modified < 60)
      actionToast("Clip saved", c.name, [["▶ Play", () => openPlayer(c)], ["✂ Edit", () => openEditor([c])], ["📋 Copy", () => copyClip(c)]], { ms: 7000 });
  } catch {
    // Explicit Refresh and navigation can retry if the folder was unavailable.
  } finally {
    savedClipRefreshing = false;
    queueSavedClipRefresh();
  }
}
window.addEventListener("focus", () => queueSavedClipRefresh());
document.addEventListener("visibilitychange", () => queueSavedClipRefresh());

let clipLoadId = 0;
async function loadClips(resolveFolder = false) {
  const request = ++clipLoadId;
  const dir = resolveFolder || !outDir ? await invoke("output_dir") : outDir;
  const updated = await invoke("list_clips", { dir });
  if (request !== clipLoadId) return;
  outDir = dir;
  clips = updated;
  if (libSel) {
    const paths = new Set(clips.map((clip) => clip.path));
    for (const path of libSel) if (!paths.has(path)) libSel.delete(path);
  }
  if (page === "library" || page === "exports") renderGrid();
}
async function refreshLibrary(event) {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Refreshing…";
  try {
    await Promise.all([loadClips(true), libStorageBar()]);
    if (button.isConnected) toast("Library refreshed");
  } catch (error) {
    toast("Couldn't refresh the library. " + error, 5000);
  } finally {
    button.disabled = false;
    button.textContent = "Refresh";
  }
}
function renderLibrary() {
  const view = $("#view");
  view.append(h("div", { class: "libpage" },
    page === "exports" ? h("div", { class: "lib-head" }, h("h1", {}, "Exports"), h("p", { class: "muted" }, "Videos you made in the Editor and Studio. New exports are saved in the Exports folder inside your clips folder.")) : null,
    h("div", { class: "toolbar" },
      h("input", { type: "text", placeholder: page === "exports" ? "Search exports" : "Search clips", value: filterText, oninput: (e) => { filterText = e.target.value; renderGrid(); } }),
      page === "exports" ? null : h("select", { onchange: (e) => { filterKind = e.target.value; renderGrid(); } },
        [["", "All clips"], ["starred", "Starred"], ["auto", "Auto-clips"], ["stream", "Stream clips"], ["manual", "Hotkey clips"], ["recordings", "Recordings"]].map(([v, l]) => h("option", { value: v, selected: v === filterKind }, l))),
      h("select", { title: "Sort", onchange: (e) => { libSort = e.target.value; renderGrid(); } },
        [["new", "Newest first"], ["old", "Oldest first"], ["big", "Biggest first"], ["kills", "Most kills"], ["name", "Name A–Z"]].map(([v, l]) => h("option", { value: v, selected: v === libSort }, l))),
      h("span", { class: "muted spacer", id: "clipCount" }),
      h("button", { class: "btn ghost small", id: "libSelBtn", onclick: () => libSelectMode(!libSel) }, "Select"),
      h("button", { class: "btn ghost small", onclick: () => invoke("open_path", { path: page === "exports" ? exportsDir().replace(/\\$/, "") : outDir }) }, "Open folder"),
      h("button", { class: "btn ghost small", onclick: refreshLibrary }, "Refresh")),
    h("div", { class: "libsel hidden", id: "libSelBar" },
      h("b", { id: "libSelCount" }, "0 selected"),
      h("button", { class: "btn ghost small", onclick: () => { libShown().forEach((c) => libSel.add(c.path)); renderGrid(); } }, "Select all"),
      h("button", { class: "btn ghost small", onclick: () => { libSel.clear(); renderGrid(); } }, "Select none"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn ghost small", onclick: () => libStarSelected() }, "★ Star"),
      h("button", { class: "btn ghost small", onclick: () => { const pick = clips.filter((c) => libSel.has(c.path)); if (pick.length) { libSelectMode(false); openEditor(pick); } } }, "✂ Edit together"),
      h("button", { class: "btn small danger", onclick: libDeleteSelected }, "🗑 Delete"),
      h("button", { class: "btn ghost small", onclick: () => libSelectMode(false) }, "Done")),
    h("div", { class: "libstore", id: "libStore" }),
    h("div", { class: "grid", id: "grid" }),
    page === "exports"
      ? h("div", { class: "empty hidden", id: "empty" }, h("img", { src: "assets/app-icon.png", width: 96, style: "opacity:.9;margin-bottom:8px" }), h("h2", {}, "No exports yet"),
          h("p", {}, "Videos you export from the Editor or Studio show up here."))
      : h("div", { class: "empty hidden", id: "empty" }, h("img", { src: "assets/app-icon.png", width: 96, style: "opacity:.9;margin-bottom:8px" }), h("h2", {}, "No clips yet"),
          h("p", {}, "Press ", h("kbd", {}, S.hotkey), ` in a game to save the last ${S.clipSeconds} seconds.`))));
  loadClips().catch((error) => toast("Couldn't load the library. " + error, 5000));
  libStorageBar();
}
// ---- library: sorting, multi-select, storage bar ----
let libSort = "new", libSel = null;
const isGameAutoClip = (c) => /_(CS2|Deadlock)_/.test(c.name);
const killsOf = (c) => +(c.name.match(/_(?:CS2|Deadlock)_.*?(\d+)K$/)?.[1] || 0);
function libShown() {
  const fk = page === "exports" ? "" : filterKind;
  const q = filterText.toLowerCase();
  const shown = clips.filter((c) => !!c.exported === (page === "exports") && (!q || c.name.toLowerCase().includes(q)) &&
    (fk !== "starred" || c.starred) && (fk !== "auto" || isGameAutoClip(c)) &&
    (fk !== "stream" || /_(Stream_|Highlight_|Twitch_)/.test(c.name)) &&
    (fk !== "manual" || (!isGameAutoClip(c) && !/_(Stream_|Highlight_|Twitch_)/.test(c.name) && !c.name.startsWith("EZRec_"))) && (fk !== "recordings" || c.name.startsWith("EZRec_")));
  const by = { new: (a, b) => b.modified - a.modified, old: (a, b) => a.modified - b.modified, big: (a, b) => b.size - a.size,
    kills: (a, b) => killsOf(b) - killsOf(a) || b.modified - a.modified, name: (a, b) => a.name.localeCompare(b.name) }[libSort];
  return shown.sort(by);
}
function libSelectMode(on) {
  libSel = on ? new Set() : null;
  $("#libSelBar")?.classList.toggle("hidden", !on);
  $("#libSelBtn")?.classList.toggle("hidden", !!on);
  renderGrid();
}
function libSelUpdate() {
  if (!libSel) return;
  const n = libSel.size, bytes = clips.filter((c) => libSel.has(c.path)).reduce((a, c) => a + (c.size || 0), 0);
  $("#libSelCount").textContent = n ? `${n} selected · ${fmtSize(bytes)}` : "Click clips to select them";
}
async function deleteClipFlow(c, beforeDelete) {
  if (S.ui?.confirmDelete !== false && !(await askConfirm({ title: "Delete this clip?", body: `${c.name} · ${fmtSize(c.size)}. It's deleted from your PC and can't be undone.`, ok: "Delete", image: c.thumb ? convertFileSrc(c.thumb) : null, dontAsk: "ui.confirmDelete" }))) return false;
  beforeDelete?.();
  document.querySelectorAll("#grid video").forEach((v) => { if (v.src.includes(encodeURIComponent(c.name))) { v.pause(); v.removeAttribute("src"); v.load(); } });
  try {
    await invoke("delete_clip", { path: c.path });
    clips = clips.filter((x) => x.path !== c.path);
    renderGrid();
    toast("Deleted");
    return true;
  } catch (err) { toast("Couldn't delete: " + err, 4000); return false; }
}
// rename right on the card
function renameInline(c, nameEl) {
  const inp = h("input", { class: "clip-rename", value: c.name });
  let finished = false;
  const done = async (ok) => {
    if (finished) return;
    finished = true;
    const v = inp.value.trim();
    if (!ok || !v || v === c.name) { inp.replaceWith(nameEl); return; }
    try {
      const np = await invoke("rename_clip", { path: c.path, name: v });
      c.path = np; c.name = np.split("\\").pop().replace(/\.mp4$/i, ""); c.thumb = "";
      nameEl.textContent = c.name; inp.replaceWith(nameEl); toast("Renamed");
    } catch (err) { toast("Couldn't rename: " + err, 4000); inp.replaceWith(nameEl); }
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
  inp.onblur = () => done(true);
  nameEl.replaceWith(inp); inp.focus(); inp.select();
}
async function libDeleteSelected() {
  const pick = clips.filter((c) => libSel?.has(c.path));
  if (!pick.length) return toast("Select some clips first");
  const starred = pick.filter((c) => c.starred).length;
  if (!(await askConfirm({ title: `Delete ${pick.length} clip${pick.length === 1 ? "" : "s"}?`, ok: "Delete",
    body: `${fmtSize(pick.reduce((a, c) => a + (c.size || 0), 0))} will be freed.` + (starred ? ` ${starred} of them ${starred === 1 ? "is" : "are"} starred.` : "") + " This can't be undone." }))) return;
  document.querySelectorAll("#grid video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); });
  let ok = 0, fail = 0;
  for (const c of pick) {
    try { await invoke("delete_clip", { path: c.path }); clips = clips.filter((x) => x.path !== c.path); libSel.delete(c.path); ok++; }
    catch { fail++; }
  }
  renderGrid();
  libStorageBar();
  toast(`Deleted ${ok} clip${ok === 1 ? "" : "s"}` + (fail ? ` · ${fail} couldn't be deleted (open somewhere else?)` : ""), 3500);
}
async function libStarSelected() {
  const pick = clips.filter((c) => libSel?.has(c.path));
  if (!pick.length) return toast("Select some clips first");
  const on = pick.some((c) => !c.starred);
  for (const c of pick) if (!!c.starred !== on) { try { await invoke("star_clip", { path: c.path, starred: on }); c.starred = on; } catch {} }
  renderGrid();
}
async function libStorageBar() {
  const el = $("#libStore");
  if (!el) return;
  let s;
  try { s = await rec("storage"); } catch { return; }
  if (!s || s.usedBytes == null) return;
  const limit = (S.storage?.limitGB || 0) * 1024 ** 3, cap = limit || s.usedBytes + s.freeBytes;
  const pct = Math.min(100, (s.usedBytes / Math.max(1, cap)) * 100);
  el.innerHTML = "";
  el.append(
    h("div", { class: "libstore-text" },
      h("b", {}, fmtSize(s.usedBytes)), h("span", { class: "muted" }, limit ? ` of your ${S.storage.limitGB} GB limit` : " used"),
      h("span", { class: "muted" }, ` · ${s.clips} videos in clips folder · ${fmtSize(s.freeBytes)} free on this drive`),
      h("span", { class: "spacer" }),
      h("button", { class: "linkbtn small", onclick: () => go("storage") }, "Storage settings")),
    h("div", { class: "libstore-bar" }, h("i", { class: pct > 90 ? "full" : pct > 75 ? "warn" : "", style: `width:${pct.toFixed(1)}%` })));
}
let gridShown = 60;
const thumbQueue = [];
let thumbBusy = false, thumbObserver = null;
let thumbClips = new WeakMap();
function resetClipThumbnails() {
  thumbObserver?.disconnect();
  thumbObserver = null;
  thumbClips = new WeakMap();
  thumbQueue.length = 0;
}
function queueThumb(c, img) {
  thumbObserver ??= new IntersectionObserver((entries, observer) => {
    if (observer !== thumbObserver) return;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target, clip = thumbClips.get(img);
      if (clip && !thumbQueue.some(([, queued]) => queued === img)) thumbQueue.push([clip, img]);
    }
    nextThumb();
  });
  thumbClips.set(img, c);
  thumbObserver.observe(img);
}
async function requestClipThumbnail(path, active) {
  for (let attempt = 0; attempt < 100 && active(); attempt++) {
    const result = await rec("thumb\t" + path);
    if (!result.pending) return result;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return { ok: false };
}
async function nextThumb() {
  if (thumbBusy || !clipLibraryForeground()) return;
  let job;
  while ((job = thumbQueue.shift())) {
    const img = job[1];
    if (!img.isConnected) continue;
    const bounds = img.getBoundingClientRect();
    if (bounds.bottom > 0 && bounds.top < window.innerHeight && bounds.right > 0 && bounds.left < window.innerWidth) break;
  }
  if (!job) return;
  thumbBusy = true;
  const [c, img] = job;
  thumbObserver?.unobserve(img);
  try {
    const r = await requestClipThumbnail(c.path, () => img.isConnected && clipLibraryForeground());
    if (r.ok) { c.thumb = r.thumb; img.src = convertFileSrc(r.thumb); img.classList.remove("ph"); }
  } catch {
    // Keep the default image if the clip can't be decoded.
  } finally {
    thumbBusy = false;
    if (!c.thumb && img.isConnected && !clipLibraryForeground()) thumbObserver?.observe(img);
    nextThumb();
  }
}
window.addEventListener("focus", nextThumb);
document.addEventListener("visibilitychange", nextThumb);
function renderGrid() {
  const grid = $("#grid");
  if (!grid) return;
  resetClipThumbnails();
  const shown = libShown();
  libSelUpdate();
  $("#clipCount").textContent = `${shown.length} clip${shown.length === 1 ? "" : "s"}`;
  $("#empty").classList.toggle("hidden", clips.some((c) => !!c.exported === (page === "exports")));
  grid.innerHTML = "";
  for (const c of shown.slice(0, gridShown)) {
    const kills = c.name.match(/_(?:CS2|Deadlock)_.*?(\d+K)$/);
    // a still image per card (fast); the video only loads while you hover
    const img = h("img", { class: "thumb" + (c.thumb ? "" : " ph"), loading: "lazy", src: c.thumb ? convertFileSrc(c.thumb) : "assets/app-icon.png", alt: "" });
    if (!c.thumb) queueThumb(c, img);
    const scrub = h("i", { class: "scrubbar" });
    const media = h("div", { class: "media" }, img, scrub);
    let vid = null;
    const picked = libSel?.has(c.path);
    const nameEl = h("div", { class: "name", title: "Double-click to rename", ondblclick: (e) => { e.stopPropagation(); renameInline(c, nameEl); } }, c.name);
    const el = h("div", { class: "clip" + (libSel ? " selecting" : "") + (picked ? " picked" : ""), onclick: () => {
        if (!libSel) return openPlayer(c);
        if (libSel.has(c.path)) libSel.delete(c.path); else libSel.add(c.path);
        el.classList.toggle("picked", libSel.has(c.path));
        libSelUpdate();
      },
      onmouseenter: () => { vid = h("video", { muted: true, autoplay: true, loop: true, src: convertFileSrc(c.path) + "#t=0.5" }); media.append(vid); vid.play().catch(() => {}); },
      // move the mouse across the picture to skim through the clip
      onmousemove: (e) => {
        if (!vid || !vid.duration) return;
        const r = media.getBoundingClientRect(), f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        if (e.clientY > r.bottom) return;
        vid.pause();
        vid.currentTime = f * vid.duration;
        scrub.style.width = f * 100 + "%";
        scrub.style.opacity = 1;
      },
      oncontextmenu: (e) => {
        if (libSel) return;
        ctxMenu(e, [
          ["▶  Play", () => openPlayer(c), { hint: "Click" }],
          ["✂  Edit", () => openEditor([c])],
          ["🎬  Add to Studio", () => { if (typeof stAddClip === "function") { edTab = "studio"; go("editor"); setTimeout(() => stAddClip(c.path, c.name), 300); } }],
          "-",
          [c.starred ? "☆  Unstar" : "★  Star", async () => { c.starred = !c.starred; try { await invoke("star_clip", { path: c.path, starred: c.starred }); } catch {} renderGrid(); }],
          ["✎  Rename", () => renameInline(c, nameEl)],
          ["📋  Copy (paste in Discord)", () => copyClip(c)],
          ["➤  Send to Discord", () => sendToDiscord(c)],
          ["📂  Show in folder", () => invoke("show_in_folder", { path: c.path })],
          "-",
          ["🗑  Delete", () => deleteClipFlow(c, () => { if (vid) { vid.pause(); vid.removeAttribute("src"); vid.load(); vid.remove(); vid = null; } }), { danger: true }],
        ]);
      },
      onmouseleave: () => { scrub.style.opacity = 0; if (vid) { vid.pause(); vid.removeAttribute("src"); vid.load(); vid.remove(); vid = null; } } },
      media, libSel ? h("span", { class: "pickbox" }, "✓") : null, c.starred ? h("span", { class: "starred" }, "★") : null,
      c.name.startsWith("EZRec_") ? h("span", { class: "rectag" }, "REC") : null,
      h("div", { class: "qa" },
        h("button", { title: "Copy (then Ctrl+V in Discord)", onclick: (e) => { e.stopPropagation(); copyClip(c); } }, "📋"),
        h("button", { title: "Send to Discord", onclick: (e) => { e.stopPropagation(); sendToDiscord(c); } }, "➤"),
        h("button", { title: "Open in editor", onclick: (e) => { e.stopPropagation(); openEditor([c]); } }, "✂")),
      h("button", { class: "qdel", title: "Delete clip", onclick: (e) => {
        e.stopPropagation();
        deleteClipFlow(c, () => { if (vid) { vid.pause(); vid.removeAttribute("src"); vid.load(); vid.remove(); vid = null; } });
      } }, "🗑"),
      h("div", { class: "meta" }, nameEl,
        h("div", { class: "subl" }, h("span", {}, fmtDate(c.modified)),
          h("span", {}, kills ? h("span", { class: "tag acc" }, kills[1]) : null, " ", c.events?.length ? `${c.events.length} events · ` : "", fmtSize(c.size)))));
    grid.append(el);
  }
  if (shown.length > gridShown) {
    const more = h("button", { class: "btn ghost", style: "grid-column:1/-1", onclick: () => { gridShown += 60; renderGrid(); } }, `Show more (${shown.length - gridShown} left)`);
    grid.append(more);
    new IntersectionObserver((en, ob) => { if (en[0].isIntersecting) { ob.disconnect(); more.click(); } }).observe(more);
  }
  nextThumb();
}

// ---------------- sharing ----------------
async function copyClip(c) {
  try { await invoke("copy_clip", { path: c.path }); toast("Copied. Paste it in Discord with Ctrl+V"); }
  catch (e) { toast("Couldn't copy: " + e, 4000); }
}
async function sendToDiscord(c) {
  const webhook = get("discord.webhook");
  if (!webhook) { toast("Add your Discord webhook first"); closePlayer(); go("sharing"); return; }
  const message = (get("discord.message") || "{name}").replaceAll("{name}", c.name);
  let path = c.path;
  try {
    if (c.size > 9.5e6) {
      if (!(await ensureRecorder())) return;  // shrinking uses the recorder's GPU encoder
      // shrink with the Discord preset first (GPU), into a temp file
      toast("Shrinking for Discord…", 60000);
      const out = await invoke("temp_file", { name: c.name.replace(/[^\w.-]/g, "_") + "_discord.mp4" });
      const dur = await new Promise((res) => { const v = document.createElement("video"); v.preload = "metadata"; v.onloadedmetadata = () => res(v.duration); v.onerror = () => res(0); v.src = convertFileSrc(c.path); });
      const r = await rec("export\t" + JSON.stringify({ out, segments: [{ src: c.path, start: 0, end: dur || 600, speed: 1 }], size: 720, maxFps: 60, targetMB: 9.5, exact: true, inputs: S.ui?.showInputs !== false, ...inputsPlacement(), render: get("export.render") || "auto" }));
      if (!r.ok) throw r.error;
      for (;;) {
        await new Promise((r) => setTimeout(r, 400));
        const s = await rec("export_status");
        if (s.running) { toast(`Shrinking for Discord… ${Math.round(s.progress * 100)}%`, 60000); continue; }
        if (s.error) throw s.error;
        break;
      }
      path = out;
    }
    toast("Sending to Discord…", 60000);
    await invoke("send_discord", { webhook, path, message });
    toast("Sent to Discord ✅");
  } catch (e) { toast("Discord: " + e, 6000); }
}

// ---------------- updates ----------------
async function checkUpdate(manual) {
  try {
    const u = await invoke("check_update");
    const bar = $("#updateBar");
    if (!u.newer) { if (manual) toast(`You're up to date (v${u.current})`); return; }
    bar.innerHTML = "";
    bar.append(h("span", {}, h("b", {}, `EZGG Clipper v${u.latest} is out`), ` · you have v${u.current}`),
      h("span", { class: "spacer" }),
      h("button", { class: "btn small", onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = "Downloading…";
        try { await invoke("install_update", { url: u.url }); } catch (err) { toast("Update failed: " + err, 5000); e.target.disabled = false; e.target.textContent = "Update now"; }
      } }, "Update now"),
      h("button", { class: "x", title: "Later", onclick: () => bar.classList.add("hidden") }, "✕"));
    bar.classList.remove("hidden");
  } catch (e) { if (manual) toast("Couldn't check: " + e, 4000); }
}

// ---------------- player ----------------
const video = $("#video");
let current = null, trim = { start: 0, end: 0 };
const EV_ICON = { kill: "💀", death: "☠", mvp: "★", plant: "💣", defuse: "✂", roundwin: "🏆", mark: "🚩", stream: "📺" };
let playerOv = null;
async function attachPlayerOverlay(c) {
  if (!playerOv) {
    playerOv = createInputOverlay($("#playerHost"), () => video.currentTime);
    $("#playerInputsBtn").append(inputsToggle(playerOv));
  }
  playerOv.setData(null);
  playerOv.setVisible(S.ui?.showInputs !== false);
  const inp = await loadInputs(c.path);
  if (current === c) playerOv.setData(inp);
}
// webcam recorded with the clip, shown in the corner and kept in step with the clip
const camPip = $("#camPip");
function syncCam(force) {
  if (!current?.webcam || camPip.classList.contains("hidden")) return;
  const t = video.currentTime - (Number(current.webcam.offset) || 0);
  camPip.style.visibility = t < 0 || t > (camPip.duration || 1e9) ? "hidden" : "visible";
  if (force || Math.abs(camPip.currentTime - t) > 0.25) camPip.currentTime = Math.max(0, t);
  camPip.playbackRate = video.playbackRate;
  if (video.paused !== camPip.paused) video.paused ? camPip.pause() : camPip.play().catch(() => {});
}
for (const ev of ["play", "pause", "seeked", "ratechange"]) video.addEventListener(ev, () => syncCam(ev === "seeked"));
video.addEventListener("timeupdate", () => syncCam(false));
let playerGuard = Promise.resolve();
let playerGeneration = 0;
let playerOpening = false;
function setClipPlayerOpen(open) {
  playerGuard = playerGuard.then(() => invoke("clip_player_open", { open })).catch(() => {});
  return playerGuard;
}
async function openPlayer(c) {
  const generation = ++playerGeneration;
  playerOpening = true;
  await setClipPlayerOpen(true);
  if (generation !== playerGeneration) return;
  playerOpening = false;
  if (clipsMemoryMode) {
    clipsMemoryMode = false;
    invoke("low_memory", { on: false }).catch(() => {});
  }
  current = c;
  attachPlayerOverlay(c);
  if (c.webcam?.path) { camPip.src = convertFileSrc(c.webcam.path); camPip.classList.remove("hidden"); camPip.style.visibility = "hidden"; }
  else { camPip.classList.add("hidden"); camPip.removeAttribute("src"); camPip.load(); }
  $("#clipName").value = c.name;
  $("#starBtn").classList.toggle("on", !!c.starred);
  $("#starBtn").textContent = c.starred ? "★" : "☆";
  video.src = convertFileSrc(c.path);
  video.playbackRate = 1;
  $("#speedLabel").textContent = "1×";
  $("#player").classList.remove("hidden");
  video.onloadedmetadata = () => {
    trim = { start: 0, end: video.duration };
    drawTrim();
    const evBox = $("#tlEvents");
    evBox.innerHTML = "";
    for (const e of c.events || [])
      evBox.append(h("span", { class: "ev", title: `${e.type} at ${fmtTime(e.t)}`, style: `left:${(e.t / video.duration) * 100}%`,
        onclick: () => (video.currentTime = Math.max(0, e.t - 2)) }, EV_ICON[e.type] || "•"));
  };
  video.ontimeupdate = () => ($("#tlHead").style.left = (video.currentTime / (video.duration || 1)) * 100 + "%");
  video.play().catch(() => {});
}
function closePlayer() {
  ++playerGeneration;
  playerOpening = false;
  video.pause();
  video.removeAttribute("src");
  video.load(); // release the file so it can be renamed/deleted
  camPip.pause();
  camPip.removeAttribute("src");
  camPip.load();
  camPip.classList.add("hidden");
  $("#player").classList.add("hidden");
  current = null;
  setClipPlayerOpen(false);
}
function drawTrim() {
  const d = video.duration || 1;
  $("#trimSel").style.left = (trim.start / d) * 100 + "%";
  $("#trimSel").style.width = ((trim.end - trim.start) / d) * 100 + "%";
  $("#trimLabel").textContent = `${fmtTime(trim.start)} → ${fmtTime(trim.end)} (${(trim.end - trim.start).toFixed(1)}s)`;
}
$("#tlBar").onclick = (e) => { const r = e.currentTarget.getBoundingClientRect(); video.currentTime = ((e.clientX - r.left) / r.width) * (video.duration || 0); };
$("#closePlayer").onclick = closePlayer;
$("#player").onclick = (e) => { if (e.target.id === "player") closePlayer(); };
$("#setStart").onclick = () => { trim.start = Math.min(video.currentTime, trim.end - 0.5); drawTrim(); };
$("#setEnd").onclick = () => { trim.end = Math.max(video.currentTime, trim.start + 0.5); drawTrim(); };
$("#starBtn").onclick = async () => {
  if (!current) return;
  current.starred = !current.starred;
  await invoke("star_clip", { path: current.path, starred: current.starred });
  $("#starBtn").classList.toggle("on", current.starred);
  $("#starBtn").textContent = current.starred ? "★" : "☆";
  renderGrid();
};
$("#exportTrim").onclick = async () => {
  if (!current) return;
  const out = current.path.replace(/\.mp4$/i, `_trim_${Date.now() % 100000}.mp4`);
  const r = await rec(`trim\t${current.path}\t${out}\t${trim.start}\t${trim.end}`);
  toast(r.ok ? "Trimmed copy saved (lossless)" : "Trim failed: " + r.error);
  if (r.ok) loadClips();
};
$("#copyClip").onclick = () => current && copyClip(current);
$("#discordClip").onclick = () => current && sendToDiscord(current);
$("#editClip").onclick = () => { if (!current) return; const c = current; closePlayer(); openEditor([c]); };
$("#showFile").onclick = () => current && invoke("show_in_folder", { path: current.path });
$("#deleteClip").onclick = async () => {
  if (!current) return;
  if (S.ui?.confirmDelete !== false && !(await askConfirm({ title: "Delete this clip?", body: `${current.name}. It's deleted from your PC and can't be undone.`, ok: "Delete", image: current.thumb ? convertFileSrc(current.thumb) : null, dontAsk: "ui.confirmDelete" }))) return;
  const p = current.path;
  closePlayer();
  try { await invoke("delete_clip", { path: p }); toast("Deleted"); } catch (e) { toast(String(e)); }
  loadClips();
};
$("#renameClip").onclick = async () => {
  if (!current) return;
  const name = $("#clipName").value.trim();
  if (!name || name === current.name) return;
  const p = current.path;
  closePlayer();
  try { await invoke("rename_clip", { path: p, name }); toast("Renamed"); } catch (e) { toast(String(e)); }
  loadClips();
};
document.addEventListener("keydown", (e) => {
  if ($("#player").classList.contains("hidden") || document.activeElement === $("#clipName")) return;
  const seek = S.ui?.seekSec || 5;
  const frame = 1 / 60;
  const k = e.key;
  if (k === "Escape") closePlayer();
  else if (k === " ") { e.preventDefault(); video.paused ? video.play() : video.pause(); }
  else if (k === "ArrowLeft" && !e.shiftKey) video.currentTime -= seek;
  else if (k === "ArrowRight" && !e.shiftKey) video.currentTime += seek;
  else if (k === ",") { video.pause(); video.currentTime -= frame; }
  else if (k === ".") { video.pause(); video.currentTime += frame; }
  else if (k === "ArrowUp") { e.preventDefault(); video.playbackRate = Math.min(4, video.playbackRate + 0.25); }
  else if (k === "ArrowDown") { e.preventDefault(); video.playbackRate = Math.max(0.25, video.playbackRate - 0.25); }
  else if (k === "Backspace") video.playbackRate = 1;
  else if (k === "[") $("#setStart").click();
  else if (k === "]") $("#setEnd").click();
  else if (k === "s" || k === "S") $("#starBtn").click();
  else if (k === "Delete") $("#deleteClip").click();
  else if (k === "PageDown" || k === "PageUp" || (e.shiftKey && (k === "ArrowRight" || k === "ArrowLeft"))) {
    // next / previous clip in the order the library shows them
    e.preventDefault();
    const list = libShown(), i = list.findIndex((x) => x.path === current?.path);
    const n = list[i + (k === "PageDown" || k === "ArrowRight" ? 1 : -1)];
    if (n) { openPlayer(n); } else toast(k === "PageDown" || k === "ArrowRight" ? "That's the last clip" : "That's the first clip", 1200);
    return;
  }
  else return;
  $("#speedLabel").textContent = video.playbackRate + "×";
});

// ---------------- boot ----------------
(async () => {
  S = await invoke("get_settings");
  updateChips();
  try { devices = await rec("devices"); } catch {}
  renderNav();
  renderPage();
  await pollStatus();
  // every 2 s while you're looking; every 10 s while minimized (the window has nothing to show, a game may be running)
  let lastStatusPoll = Date.now();
  setInterval(() => {
    if (document.hidden && Date.now() - lastStatusPoll < 10000) return;
    lastStatusPoll = Date.now();
    pollStatus();
  }, 2000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { lastStatusPoll = Date.now(); pollStatus(); } });
  showWhatsNew();
  if (!S.ui?.welcomed) {
    if (document.readyState === "complete") showWelcome();
    else window.addEventListener("load", () => showWelcome(), { once: true });
  }
  if (S.ui?.autoUpdate !== false) setTimeout(() => checkUpdate(false), 3000);
})();

// ---------------- subtitles settings ----------------
const SUB_LANGS = [["auto", "Detect automatically"], ["en", "English"], ["es", "Spanish"], ["pt", "Portuguese"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["nl", "Dutch"],
  ["pl", "Polish"], ["ru", "Russian"], ["uk", "Ukrainian"], ["tr", "Turkish"], ["sv", "Swedish"], ["da", "Danish"], ["fi", "Finnish"], ["no", "Norwegian"], ["cs", "Czech"],
  ["ar", "Arabic"], ["hi", "Hindi"], ["zh", "Chinese"], ["ja", "Japanese"], ["ko", "Korean"], ["vi", "Vietnamese"], ["id", "Indonesian"]];
const SUB_NOTES = { base: "Quickest. Misses more words when people talk over game sound.", small: "Good accuracy on callouts and chatter. Recommended.", "large-v3-turbo-q5_0": "Most accurate, best with accents and slang. Slower." };
function subtitleSettings() {
  const box = h("div", { class: "subset" });
  let timer = null;
  const draw = async () => {
    if (!box.isConnected && timer) { clearInterval(timer); return; }
    let models = [];
    try { models = await invoke("whisper_models"); } catch {}
    const cur = get("subtitles.model") || "small";
    box.innerHTML = "";
    for (const m of models) {
      const dl = m.download || {};
      const pct = dl.running && dl.total ? Math.round((dl.done / dl.total) * 100) : 0;
      const status = dl.running ? h("span", { class: "muted small" }, `Downloading… ${pct}%`) :
        m.present ? h("span", { class: "ok small" }, "✓ Downloaded") :
        dl.error ? h("span", { class: "small", style: "color:var(--danger)" }, "✕ " + dl.error) : h("span", { class: "muted small" }, `${m.sizeMB} MB download`);
      box.append(h("label", { class: "subm" + (cur === m.name ? " on" : "") },
        h("input", { type: "radio", name: "submodel", checked: cur === m.name, onchange: () => { set("subtitles.model", m.name); changed("subtitles.model"); draw(); } }),
        h("div", { class: "subm-t" }, h("b", {}, m.label), h("small", {}, SUB_NOTES[m.name] || "")),
        h("div", { class: "subm-r" }, status,
          dl.running ? h("div", { class: "ed-progress" }, h("div", { style: `width:${pct}%` })) :
          m.present ? h("button", { class: "btn ghost small", onclick: async (e) => { e.preventDefault(); if (await askConfirm(`Delete the ${m.label} model (${m.sizeMB} MB)?`)) { await invoke("delete_model", { name: m.name }); draw(); } } }, "Delete") :
          h("button", { class: "btn small", onclick: async (e) => { e.preventDefault(); try { await invoke("download_model", { name: m.name }); } catch (er) { toast(String(er), 5000); } draw(); } }, "Download"))));
    }
    box.append(h("div", { class: "row" }, h("div", { class: "lbl" }, h("b", {}, "Language"), h("span", { class: "desc" }, "What's spoken in your clips. Automatic works for most.")),
      h("select", { onchange: (e) => { set("subtitles.lang", e.target.value); changed("subtitles.lang"); } },
        SUB_LANGS.map(([v, l]) => h("option", { value: v, selected: (get("subtitles.lang") || "auto") === v }, l)))));
    const busy = models.some((m) => m.download?.running);
    if (busy && !timer) timer = setInterval(draw, 700);
    if (!busy && timer) { clearInterval(timer); timer = null; }
  };
  draw();
  return box;
}

// ---------------- what's new (shown once after an update) ----------------
const WHATS_NEW = [
  ["1.0.6", [
    "🔊 New, higher-quality sounds for clip saved, clip failed, recording start and stop, marks and mic mute: richer stereo tones with a camera-shutter click, at the same volume as before. Try them in Settings → Notifications → Sounds with ▶",
  ]],
  ["1.0.5", [
    "🎬 One-click montage (Studio → Clips → Make a montage): pick your clips and a song, and the Studio builds the edit for you. Your best moments, cut on the beat, with a Hype, Smooth or Clean style, trimmed to fit the song. One undo puts your timeline back",
    "🎙 Voiceover recording (Studio → Audio → Record a voiceover): talk over your video while it plays, with a 3-2-1 countdown and a level meter. Takes go on their own Voice track, and the game and music get quieter while you speak, in the preview and the export",
    "Studio: the Music tab is now Audio, with clear sections for Music, Sound effects, Voiceover and the Sound visualizer. Re-adding something from “In this project” puts it back on its own track",
    "8 new Studio effects: Suspense creep, Double take, Pixel dissolve, Vertigo, 8-bit palette, Golden hour, Bleach bypass and Moonlit",
    "New Settings → Recording → Advanced → GPU priority: Recording first (the default), Balanced, or Game first",
    "Less load on your game while recording: smarter screen capture on Windows 11, a smoother webcam, a leaner encoder, and the ⌨ Inputs overlay reads your keys and mouse in small batches instead of one at a time",
    "If the recorder ever crashes, it now starts itself again, so clipping keeps working for the rest of your session even with the app closed",
    "Recordings that stop early (a full drive, an antivirus scan) are kept and play up to that point, and you get a warning in-game. The recorder also waits much longer before giving up on a busy disk",
    "Fixed: “Clip now” and the status could fail with “Recorder not running” while the recorder was busy, and the clip hotkey could stall when a CS2 match ended",
    "Fixed: a few rare crashes when settings were saved while recording, and F9 recordings are saved without pausing the recorder",
    "Exports and clips that fail are reported and removed, instead of leaving a broken file with frozen video, missing sound or 0 bytes",
    "Twitch: stopping no longer hangs when Twitch can't be reached, and VOD highlights never overwrite earlier ones",
    "Updates download more reliably on slow connections and are checked before they install",
    "Big libraries keep their thumbnails, waveforms and spectrums (only a size cap applies now), and leftover export files are cleaned up",
    "Settings and starred clips are saved safely, so a crash or power cut can't corrupt them. Deleting or renaming a clip also cleans up its thumbnail",
    "Smoother app: copying, loading matches and big input timelines no longer freeze the window, and it checks on the recorder less often while minimized",
  ]],
  ["0.1.141", [
    "Community buttons at the bottom of the sidebar (and on the About page): join the EZGGco Discord or follow @EZGGco on X",
  ]],
  ["0.1.140", [
    "Clips always play: if your PC can't play HEVC (it needs Microsoft's HEVC Video Extensions), the clipper records H.264 instead. Install HEVC from Settings → Recording → Encoder for smaller files, and it switches back by itself",
  ]],
  ["0.1.139", [
    "Studio: the transition panel shows readable clip names too",
  ]],
  ["0.1.138", [
    "Fixed: the ⌨ Inputs overlay exported smaller than it looked in a vertical (9:16) preview. The preview now shows its true size, so what you set is what you export",
  ]],
  ["0.1.137", [
    "New Studio layout for Shorts / TikTok / Reels: Face cam on top (vertical). Your webcam goes across the top and the gameplay fills the rest below, centred on your crosshair. Set the cam height in the Project panel",
  ]],
  ["0.1.136", [
    "The ⌨ Inputs overlay can be moved: drag it anywhere on the video, scroll over it to make it bigger or smaller, double-click to put it back. Exports use the same spot",
  ]],
  ["0.1.135", [
    "Fixed: dragging the edge of a slow-mo (or speed-up) section cut the video. Now it only makes the slow-mo shorter or longer and the normal-speed footage next to it fills in",
  ]],
  ["0.1.134", [
    "Studio timeline: empty tracks are slim so the busy ones get the room, and track names are easier to read",
    "Clips show readable names like “Inferno · 2K · 08:37” (hover for the full file name)",
  ]],
  ["0.1.133", [
    "Studio: a Find a setting box above the settings panel. Type blur, speed, shadow… and only the panels with it show, opened. ▴ Fold all closes everything",
    "Studio: tidier toolbar. Templates and Shortcuts are in the ⋯ menu, and the edit buttons are compact icons (hover for names)",
  ]],
  ["0.1.131", [
    "Trimming the start of a clip works like the end: grab its yellow handle, slide it in, and the cut part shows in red; the webcam stays in sync",
    "Crossfade by sliding: drag a clip onto the clip next to it and the overlap becomes a crossfade (slide back to shorten it, further to move the clip)",
    "Crossfade settings: length up to 5 s, easing, the look, and the Sound (crossfade, dip, or switch in the middle)",
  ]],
  ["0.1.129", [
    "Trimming clips is easier: grab the yellow handle at either end of a clip and slide it. The part you're cutting shows in red with how much is cut, and you can slide back out",
    "Clip panel: ✂ Cut the start / Cut the end at the playhead",
    "Your webcam now follows its clip: trim, move or split the clip and the face cam stays lined up and the same length",
  ]],
  ["0.1.127", [
    "Fixed: webcam recordings couldn't be played back. Your camera recorded fine, but the file's video header didn't match the video, so players and the Studio couldn't show it. New recordings are saved correctly, and webcam files you already have are repaired automatically",
  ]],
  ["0.1.125", [
    "Camera preview is smoother (about 30 fps) and sharper",
  ]],
  ["0.1.124", [
    "📷 Camera preview in Settings → Recording → Webcam: see what your camera sees to check it works and is framed right",
  ]],
  ["0.1.122", [
    "🎙 Mic noise removal (Studio → Mixer): removes fan noise, PC hum, buzz and hiss from your mic, and quiets keyboard and mouse clicks between words. Light, Normal or Strong",
  ]],
  ["0.1.120", [
    "Smooth slow-mo: slowed clips get made-up in-between frames in the export, so slow-mo glides instead of stuttering (on by default; Speed tab → Smoothness)",
    "Real motion blur: fast flicks and sped-up parts smear along the movement like a real camera (Speed tab → Smoothness: Light, Film, Heavy)",
    "Beat sync: 🥁 Cut to the beat re-times every clip so each switch lands on a beat, keeping the kill in; Flash and Camera kick on every beat; beat ticks on your songs",
    "The old Motion blur effect is now called Ghost trail",
  ]],
  ["0.1.117", [
    "Subtitles: TikTok-style 2–4 words at a time, a box behind the word being said, and a Pop that makes it jump",
    "Subtitle quick looks: TikTok box, Big pop, One word, Karaoke, Clean",
    "Studio templates (🧩 Templates): save your intro, outro, text, logos, effects, music and look, then add them to any video in one click",
  ]],
  ["0.1.114", [
    "Studio keyframes: press ◆ next to a setting to animate it. Works for image position, size, rotation and opacity; clip zoom and pan; text position and size; blur and visualizer boxes",
    "Blur boxes can follow something that moves: put the box on it and press Follow",
  ]],
  ["0.1.112", [
    "Studio: images and picture-in-picture can be rotated (or spin), flipped, and get brightness, contrast, saturation, blur, glow and drop shadow",
    "New entrance animations for images: Pop, Slide up, Spin in",
  ]],
  ["0.1.111", [
    "Studio: sound visualizer (Effects tab or Music tab). Bars, Mirror, Vertical, Circle or Wave that move with the music or game sound",
    "Style it: colour, bar count and thickness, outline, glow (blur) and drop shadow. Drag and resize it on the preview",
    "Blur / pixelate / black-box an area, now also in the Look group, and resizable from any corner or edge",
  ]],
  ["0.1.108", [
    "Studio: blur, pixelate or black-box part of the video (Effects tab → Hide part of the video, or right-click a clip). Drag the box over a name or chat on the preview",
    "Fixed: F9 / Record did nothing after a game closed (the recorder could freeze while stopping the webcam)",
    "Logs page shows the current run again",
  ]],
  ["0.1.105", [
    "Studio: Del on a speed section (time-lapse / slow-mo) now removes the speed and keeps the footage. Press Del again to delete the footage",
    "“Remove speed” in the right-click menu and the Speed tab joins the clip back together",
    "Webcam comes into the Studio however you open a clip (Edit, auto-edit, or already on the timeline)",
  ]],
  ["0.1.93", [
    "Streamer mode (Settings → Streaming): clips when chat types !clip, goes crazy or spams hype words, or when you shout or laugh",
    "Stream highlights: the best moments of your stream are saved as clips when you close the game. It saves moments as they happen, so it needs very little disk space (or record the whole stream, your choice)",
    "Scan a video: pick any stream or OBS recording and get its best moments as clips",
    "Highlights from your Twitch VOD: chat replay + sound pick the best moments, and only those get downloaded",
    "Two-PC setup? Settings → Streaming explains what to turn on, and on which PC",
    "New “Stream clips” filter in the library",
  ]],
  ["0.1.90", [
    "Webcam recording: Settings → Recording → Webcam. Your face cam is saved with every clip",
    "Clips with a webcam show it in the corner of the player, and the Studio adds it as an overlay, already lined up",
    "New look: the same colours as EZ Reticle",
  ]],
  ["0.1.82", [
    "Replay on an SSD: Recording → “Keep the replay in” → SSD frees the replay's RAM (RAM stays the default)",
    "New “Balanced” quality preset: native resolution at 60 fps with about 40% less RAM than High",
    "When the clipper window is minimized it now lets go of its memory, so your game gets it",
  ]],
  ["0.1.81", [
    "Much faster exports: clips are now decoded on your graphics card",
    "Frames go to the encoder in its own format, converted on all CPU cores, while the next frame is being drawn",
    "Resizing and cropping (zoom, 9:16) now use all CPU cores",
    "“Export done” shows how fast it went (e.g. 2.4× real time · 142 fps)",
    "New Performance panel on the Recording page: the clipper's CPU, memory and dropped frames, live",
  ]],
  ["0.1.78", [
    "Faster exports: heavy effects (zoom blur, glitch, VHS, colour pop) now run on your graphics card",
    "Everything else in an export uses all your CPU cores instead of one",
    "Choose how effects are drawn: Auto / GPU / CPU (export window, or Settings → App)",
    "Smoother Studio preview: glitch, VHS and colour pop are drawn on the GPU",
  ]],
  ["0.1.75", [
    "Right-click clips in the library: play, edit, star, rename, copy, show in folder, delete",
    "Double-click a clip's name to rename it · move the mouse across a thumbnail to skim the clip",
    "Player: Delete key, and Shift+← / → (or Page Up/Down) for the previous / next clip",
    "Studio: right-click any block on the timeline (split, duplicate, copy / paste effects, freeze, reverse…)",
    "Studio: copy and paste effects between clips and FX blocks (Ctrl+Shift+C / V)",
    "Studio: new Effects tab: drag an effect straight onto the FX track",
    "Studio: ⤢ Fit (Shift+Z), 🧲 snapping on/off, ⚡ smooth preview for heavy edits",
    "“Export done” and “Clip saved” messages with Play / Edit / Copy buttons",
    "Exports keep your inputs: the ⌨ Inputs button now also decides what goes into exports and Discord copies",
  ]],
  ["0.1.70", [
    "Exports page: exported videos have their own place (and an Exports folder)",
    "One-click match recording setup on the Matches page",
    "Kill effects for any game: your Mark key (F7) works as a kill",
    "Nicer delete / confirm dialogs · FX blocks show what's in them",
    "First-run setup, “Not a game?” button, Send logs",
  ]],
];
const verNum = (v) => String(v).split(".").reduce((a, x) => a * 1000 + (parseInt(x) || 0), 0);
async function showWhatsNew(force) {
  let v = "";
  try { v = await invoke("app_version"); } catch { return; }
  const last = S.ui?.lastVersion;
  const remember = () => { set("ui.lastVersion", v); changed("ui.lastVersion"); };
  if (!force && last === v) return;
  if (!force && !S.ui?.welcomed && !last) return remember();  // brand-new install: the setup is enough
  const items = WHATS_NEW.filter(([ver]) => force ? true : verNum(ver) > verNum(last || "0.1.69") && verNum(ver) <= verNum(v));
  if (!items.length) return remember();
  const previousFocus = document.activeElement;
  const notes = h("div", { class: "wn-notes", tabindex: 0, role: "region", "aria-label": "Release notes" },
    items.map(([ver, list]) => h("div", { class: "wn-sec" },
      items.length > 1 ? h("h4", { class: "wn-ver" }, "v" + ver) : null,
      h("ul", {}, list.map((x) => h("li", {}, x))))));
  const done = h("button", { class: "btn", onclick: close }, "Nice!");
  const bg = h("div", { class: "cf-bg", onclick: (e) => { if (e.target === bg) close(); } },
    h("div", { class: "cf-box wn-box", role: "dialog", "aria-modal": "true", "aria-labelledby": "wnTitle",
      onkeydown: (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
        else if (e.key === "Tab") { e.preventDefault(); (document.activeElement === notes ? done : notes).focus(); }
      } },
      h("div", { class: "wn-top" }, h("img", { src: "assets/ezgg-logo.png", alt: "EZGG", height: 22 }),
        h("span", { class: "wl-tag", id: "wnTitle" }, "WHAT'S NEW · v" + v)),
      notes, h("div", { class: "cf-btns" }, done)));
  function close() {
    bg.remove();
    remember();
    if (previousFocus?.isConnected) previousFocus.focus();
  }
  document.body.append(bg);
  notes.focus();
}

// ---------------- light mode while minimized ----------------
// The recorder doesn't need this window. After 5 s minimized, let go of the heavy parts (video decoders, the GPU
// preview, the page itself) so a game gets the memory; rebuild the page when the window comes back.
let lightTimer = 0, wentLight = false, resumeStudio = false;
function goLight() {
  if (!document.hidden) return;
  wentLight = true;
  resetClipThumbnails();
  try { if (playerOpening || ($("#player") && !$("#player").classList.contains("hidden"))) closePlayer(); } catch {}
  document.querySelectorAll("video, audio").forEach((v) => { try { v.pause(); v.removeAttribute("src"); v.load(); } catch {} });
  $("#view").innerHTML = "";
  invoke("low_memory", { on: true }).catch(() => {});  // and WebView2's own low-memory mode
}
document.addEventListener("visibilitychange", () => {
  clearTimeout(lightTimer);
  if (document.hidden) {
    resumeStudio = typeof stSuspend === "function" && stSuspend();
    lightTimer = setTimeout(goLight, 5000);
  } else {
    const rebuild = wentLight || resumeStudio || (page === "editor" && !!$("#stStage") && !stSession);
    if (wentLight && !clipsMemoryMode) invoke("low_memory", { on: false }).catch(() => {});
    wentLight = resumeStudio = false;
    if (rebuild) renderPage();
  }
});
