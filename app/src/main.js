// EZGG Game Clipper UI. Plain JS on purpose: no framework, tiny footprint.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

let settings = null;
let outDir = "";
let clips = [];
let current = null; // clip open in player
let trim = { start: 0, end: 0 };

// Presets only fill values; the recorder just reads the final numbers.
const PRESETS = {
  low:  { video: { codec: "hevc", rateControl: "vbr", bitrateKbps: 20000, maxBitrateKbps: 30000, fps: 60, outputHeight: 1080, speedQuality: 20 }, bufferSeconds: 30, audio: { bitrateKbps: 128 } },
  high: { video: { codec: "hevc", rateControl: "vbr", bitrateKbps: 45000, maxBitrateKbps: 60000, fps: 60, outputHeight: 0, speedQuality: 50 }, bufferSeconds: 60, audio: { bitrateKbps: 160 } },
  max:  { video: { codec: "hevc", rateControl: "vbr", bitrateKbps: 90000, maxBitrateKbps: 120000, fps: 120, outputHeight: 0, speedQuality: 80 }, bufferSeconds: 120, audio: { bitrateKbps: 192 } },
};

// ---------- helpers ----------
const get = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
function set(obj, path, val) {
  const ks = path.split(".");
  let o = obj;
  ks.slice(0, -1).forEach((k) => (o = o[k] ??= {}));
  o[ks.at(-1)] = val;
}
function deepMerge(a, b) {
  for (const [k, v] of Object.entries(b)) {
    if (v && typeof v === "object" && !Array.isArray(v)) deepMerge((a[k] ??= {}), v);
    else a[k] = v;
  }
  return a;
}
function toast(msg, ms = 2500) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add("hidden"), ms);
}
const fmtSize = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : (b / 1e6).toFixed(1) + " MB");
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const fmtDate = (sec) => new Date(sec * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// ---------- tabs ----------
$$(".tab").forEach((b) =>
  b.addEventListener("click", () => {
    $$(".tab").forEach((x) => x.classList.toggle("active", x === b));
    $$(".page").forEach((p) => p.classList.toggle("hidden", p.id !== "tab-" + b.dataset.tab));
    if (b.dataset.tab === "clips") loadClips();
  })
);

// ---------- recorder status ----------
async function pollStatus() {
  try {
    const s = JSON.parse(await invoke("recorder", { cmd: "status" }));
    const dot = $("#statusDot");
    dot.className = "dot " + (s.running ? "on" : "err");
    const waiting = !s.running && s.mode === "games" && !s.error;
    dot.className = "dot " + (s.running ? "on" : waiting ? "" : "err");
    $("#statusText").textContent = s.running
      ? `Recording${s.game ? " " + s.game.replace(/\.exe$/, "") : ""} · ${s.width}×${s.height}@${s.fps} · ${s.bufferSec}s / ${s.bufferMB} MB in buffer${s.error ? " · ⚠ " + s.error : ""}`
      : waiting ? "Waiting for a game…" : `Not recording${s.error ? ": " + s.error : ""}`;
    $("#status").title = `Encoder: ${s.encoder || "?"}\nDropped frames: ${s.dropped}`;
    if (s.outputDir && s.outputDir !== outDir) { outDir = s.outputDir; loadClips(); }
    if (s.clipsSaved !== pollStatus.lastSaved) {
      if (pollStatus.lastSaved !== undefined) loadClips();
      pollStatus.lastSaved = s.clipsSaved;
    }
  } catch {
    $("#statusDot").className = "dot err";
    $("#statusText").innerHTML = 'Recorder stopped <button class="btn small" id="startRec">Start</button>';
    $("#startRec").onclick = async () => {
      try { await invoke("start_recorder"); toast("Recorder starting…"); } catch (e) { toast(String(e), 5000); }
    };
  }
}
$("#saveNow").onclick = async () => {
  try { await invoke("recorder", { cmd: "save" }); toast("Clip saved"); setTimeout(loadClips, 1500); }
  catch (e) { toast(String(e)); }
};

// ---------- clips ----------
async function loadClips() {
  if (!outDir) outDir = await invoke("output_dir");
  clips = await invoke("list_clips", { dir: outDir });
  renderClips();
}
function renderClips() {
  const q = $("#search").value.toLowerCase();
  const f = $("#filter").value;
  const shown = clips.filter((c) => {
    if (q && !c.name.toLowerCase().includes(q)) return false;
    if (f === "CS2" && !c.name.includes("_CS2_")) return false;
    if (f === "manual" && c.name.includes("_CS2_")) return false;
    return true;
  });
  $("#clipCount").textContent = `${shown.length} clip${shown.length === 1 ? "" : "s"}`;
  $("#empty").classList.toggle("hidden", clips.length > 0);
  const grid = $("#grid");
  grid.innerHTML = "";
  for (const c of shown) {
    const el = document.createElement("div");
    el.className = "clip";
    const kills = c.name.match(/_CS2_.*?(\d+K)$/);
    el.innerHTML = `
      <video preload="metadata" muted src="${convertFileSrc(c.path)}#t=0.5"></video>
      <div class="meta">
        <div class="name"></div>
        <div class="sub"><span>${fmtDate(c.modified)}</span><span>${kills ? `<span class="tag">${kills[1]}</span> ` : ""}${fmtSize(c.size)}</span></div>
      </div>`;
    el.querySelector(".name").textContent = c.name;
    const v = el.querySelector("video");
    el.addEventListener("mouseenter", () => v.play().catch(() => {}));
    el.addEventListener("mouseleave", () => { v.pause(); v.currentTime = 0.5; });
    el.addEventListener("click", () => openPlayer(c));
    grid.appendChild(el);
  }
}
$("#search").oninput = renderClips;
$("#filter").onchange = renderClips;
$("#refresh").onclick = loadClips;
$("#openFolder").onclick = () => clips[0] ? invoke("show_in_folder", { path: clips[0].path }) : toast(outDir);

// ---------- player + trim ----------
const video = $("#video");
function openPlayer(c) {
  current = c;
  $("#clipName").value = c.name;
  video.src = convertFileSrc(c.path);
  $("#player").classList.remove("hidden");
  video.onloadedmetadata = () => { trim = { start: 0, end: video.duration }; drawTrim(); };
  video.play().catch(() => {});
}
function closePlayer() {
  video.pause();
  video.removeAttribute("src");
  video.load(); // release the file so it can be renamed/deleted
  $("#player").classList.add("hidden");
  current = null;
}
function drawTrim() {
  const d = video.duration || 1;
  $("#trimSel").style.left = (trim.start / d) * 100 + "%";
  $("#trimSel").style.width = ((trim.end - trim.start) / d) * 100 + "%";
  $("#trimLabel").textContent = `${fmtTime(trim.start)} → ${fmtTime(trim.end)} (${(trim.end - trim.start).toFixed(1)}s)`;
}
$("#closePlayer").onclick = closePlayer;
$("#player").onclick = (e) => { if (e.target.id === "player") closePlayer(); };
$("#setStart").onclick = () => { trim.start = Math.min(video.currentTime, trim.end - 0.5); drawTrim(); };
$("#setEnd").onclick = () => { trim.end = Math.max(video.currentTime, trim.start + 0.5); drawTrim(); };
$("#exportTrim").onclick = async () => {
  if (!current) return;
  const out = current.path.replace(/\.mp4$/i, `_trim_${Date.now() % 100000}.mp4`);
  const r = JSON.parse(await invoke("recorder", { cmd: `trim\t${current.path}\t${out}\t${trim.start}\t${trim.end}` }));
  toast(r.ok ? "Trimmed copy saved (lossless)" : "Trim failed: " + r.error);
  if (r.ok) loadClips();
};
$("#showFile").onclick = () => current && invoke("show_in_folder", { path: current.path });
$("#deleteClip").onclick = async () => {
  if (!current) return;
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
  if ($("#player").classList.contains("hidden")) return;
  if (e.key === "Escape") closePlayer();
  if (e.key === "[") $("#setStart").click();
  if (e.key === "]") $("#setEnd").click();
});

// ---------- audio devices ----------
async function loadDevices() {
  let devs = { outputs: [], inputs: [] };
  try { devs = JSON.parse(await invoke("recorder", { cmd: "devices" })); } catch {}
  for (const sel of $$(".devsel")) {
    const list = devs[sel.dataset.flow] || [];
    const def = list.find((d) => d.default);
    const want = get(settings, sel.dataset.k) || "";
    sel.innerHTML = "";
    const o = new Option(`Windows default${def ? " (" + def.name + ")" : ""}`, "");
    sel.add(o);
    for (const d of list) sel.add(new Option(d.name, d.id));
    // keep a saved device that's currently unplugged so the choice isn't lost
    if (want && !list.some((d) => d.id === want)) sel.add(new Option("Saved device (not connected)", want));
    sel.value = want;
  }
}
$("#refreshDevices").onclick = loadDevices;

function syncAudioSource() {
  const v = $("#gameAudioSource").value;
  $$(".src-exclude").forEach((r) => r.classList.toggle("hidden", v !== "exclude"));
  $$(".src-game").forEach((r) => r.classList.toggle("hidden", v !== "game"));
  $$(".src-all").forEach((r) => r.classList.toggle("hidden", v !== "all"));
}
$("#gameAudioSource").addEventListener("change", syncAudioSource);

// ---------- settings ----------
function fillForm() {
  for (const el of $$("[data-k]")) {
    const v = get(settings, el.dataset.k);
    if (el.type === "checkbox") el.checked = !!v;
    else el.value = v ?? "";
  }
  $$("output[data-for]").forEach((o) => (o.textContent = get(settings, o.dataset.for)));
  markPreset(settings.preset || "custom");
  syncAudioSource();
  updateEstimate();
}
function readForm() {
  for (const el of $$("[data-k]")) {
    let v;
    if (el.type === "checkbox") v = el.checked;
    else if (el.type === "number" || el.type === "range" || el.hasAttribute("data-num")) v = Number(el.value);
    else v = el.value;
    set(settings, el.dataset.k, v);
  }
}
function markPreset(p) {
  settings.preset = p;
  $$(".preset").forEach((b) => b.classList.toggle("active", b.dataset.preset === p));
}
function updateEstimate() {
  readForm();
  const v = settings.video;
  const kbps = (v.rateControl === "cbr" ? v.bitrateKbps : v.maxBitrateKbps) +
    (settings.audio.desktop ? settings.audio.bitrateKbps : 0) + (settings.audio.mic ? settings.audio.bitrateKbps : 0);
  const mb = Math.round((kbps * settings.bufferSeconds) / 8 / 1000);
  const clipMb = Math.round((kbps * settings.clipSeconds) / 8 / 1000);
  $("#estimate").textContent =
    `≈ ${mb} MB RAM for the replay buffer (max ${settings.maxBufferMB} MB) · ≈ ${clipMb} MB per ${settings.clipSeconds}s clip · ~0% CPU (GPU encoder)`;
}
$$(".preset").forEach((b) =>
  b.addEventListener("click", () => {
    const p = b.dataset.preset;
    if (PRESETS[p]) { readForm(); deepMerge(settings, structuredClone(PRESETS[p])); fillForm(); }
    markPreset(p);
  })
);
$("#settings").addEventListener("input", (e) => {
  if (e.target.closest(".advanced")) markPreset("custom");
  const o = $(`output[data-for="${e.target.dataset.k}"]`);
  if (o) o.textContent = e.target.value;
  updateEstimate();
});
$("#settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  readForm();
  if (settings.clipSeconds > settings.bufferSeconds) settings.bufferSeconds = settings.clipSeconds;
  try {
    await invoke("save_settings", { settings });
    $("#saveMsg").textContent = "Saved. Recorder restarted with new settings.";
    $("#emptyHotkey").textContent = settings.hotkey;
    $("#emptySecs").textContent = settings.clipSeconds;
    outDir = "";
    setTimeout(() => ($("#saveMsg").textContent = ""), 4000);
  } catch (err) { $("#saveMsg").textContent = "Error: " + err; }
});

// hotkey capture: click the box, press a combo
const hk = $("#hotkey");
hk.addEventListener("click", () => { hk.classList.add("listening"); hk.value = "Press keys…"; });
hk.addEventListener("keydown", (e) => {
  if (!hk.classList.contains("listening")) return;
  e.preventDefault();
  if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  let key = e.code.replace(/^Key/, "").replace(/^Digit/, "").replace(/^Numpad(\d)$/, "Num$1");
  if (key === "Escape") { hk.value = get(settings, "hotkey"); hk.classList.remove("listening"); return; }
  parts.push(key);
  hk.value = parts.join("+");
  hk.classList.remove("listening");
});
hk.addEventListener("blur", () => { if (hk.classList.contains("listening")) { hk.value = settings.hotkey; hk.classList.remove("listening"); } });

$("#installCs2").onclick = async () => {
  try {
    const p = await invoke("install_cs2", { port: Number(get(settings, "cs2.port")) });
    $("#cs2Result").textContent = "Installed: " + p + ". Restart CS2 once and kills will auto-clip.";
  } catch (e) { $("#cs2Result").textContent = "Couldn't install: " + e; }
};

// ---------- boot ----------
(async () => {
  settings = await invoke("get_settings");
  fillForm();
  loadDevices();
  $("#emptyHotkey").textContent = settings.hotkey;
  $("#emptySecs").textContent = settings.clipSeconds;
  await pollStatus();
  setInterval(pollStatus, 2000);
  loadClips();
})();
