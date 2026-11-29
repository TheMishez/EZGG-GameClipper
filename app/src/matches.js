// EZGG Game Clipper - whole-match recordings (CS2): list + viewer.
// Data comes from the recorder's match JSON (built from CS2 Game State Integration).

let matches = [];
let mFilter = { map: "", result: "", q: "" };
let curMatch = null;

const MODE_NAME = { competitive: "Competitive", premier: "Premier", scrimcomp2v2: "Wingman", casual: "Casual", deathmatch: "Deathmatch" };
const mapName = (m) => { const n = (m || "").replace(/^(de|cs|ar)_/, ""); return n ? n[0].toUpperCase() + n.slice(1) : "Unknown"; };
const ago = (sec) => {
  const d = Date.now() / 1000 - sec;
  if (d < 3600) return Math.max(1, Math.round(d / 60)) + " min ago";
  if (d < 86400) return Math.round(d / 3600) + " hours ago";
  return Math.round(d / 86400) + " days ago";
};
const kd = (m) => (m.kills / Math.max(1, m.deaths)).toFixed(2);
const hsPct = (m) => Math.round((100 * m.hs) / Math.max(1, m.kills)) + "%";
const kpr = (m) => (m.kills / Math.max(1, m.myScore + m.theirScore)).toFixed(2);

function ratingRing(r, size = 40) {
  const pct = Math.max(0, Math.min(1, r / 2));
  const col = r >= 1.1 ? "var(--ok)" : r >= 0.9 ? "var(--accent)" : "var(--danger)";
  const R = size / 2 - 3, C = 2 * Math.PI * R;
  const svg = `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${R}" fill="none" stroke="#2a2c32" stroke-width="3"/>` +
    `<circle cx="${size / 2}" cy="${size / 2}" r="${R}" fill="none" stroke="${col}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${C * pct} ${C}" transform="rotate(-90 ${size / 2} ${size / 2})"/>` +
    `<text x="50%" y="54%" text-anchor="middle" dominant-baseline="middle" fill="#eceef3" font-size="${size * 0.3}" font-weight="700">${r.toFixed(2)}</text></svg>`;
  const el = h("span", { class: "ring", title: "Rating (HLTV 1.0 style)" });
  el.innerHTML = svg;
  return el;
}
const mapBadge = (m) => h("span", { class: "mapbadge" }, mapName(m.map).slice(0, 2).toUpperCase());

// ---------------- list ----------------
async function loadMatches() {
  if (!outDir) outDir = await invoke("output_dir");
  matches = await invoke("list_matches", { dir: outDir });
}
async function renderMatches() {
  const view = $("#view");
  const list = h("div", { class: "mlist", id: "mlist" });
  const maps = () => [...new Set(matches.map((m) => m.map))];
  const mapSel = h("select", { onchange: (e) => { mFilter.map = e.target.value; drawList(); } });
  view.append(h("div", { class: "libpage" },
    h("div", { class: "page", style: "max-width:none" }, h("h1", {}, "Matches"), h("p", { class: "sub", id: "mSub" }, "Counter-Strike 2")),
    h("div", { id: "mSetup" }),
    h("div", { class: "toolbar" },
      h("input", { type: "text", placeholder: "Search matches", value: mFilter.q, oninput: (e) => { mFilter.q = e.target.value.toLowerCase(); drawList(); } }),
      mapSel,
      h("select", { onchange: (e) => { mFilter.result = e.target.value; drawList(); } },
        [["", "All results"], ["win", "Wins"], ["loss", "Losses"], ["tie", "Ties"]].map(([v, l]) => h("option", { value: v, selected: v === mFilter.result }, l))),
      h("span", { class: "spacer" }),
      h("button", { class: "btn ghost small", onclick: () => invoke("open_path", { path: outDir + "\\Matches" }) }, "Open folder")),
    list));
  drawMatchSetup();
  await loadMatches();
  mapSel.innerHTML = "";
  mapSel.append(h("option", { value: "" }, "All maps"), ...maps().map((m) => h("option", { value: m, selected: m === mFilter.map }, mapName(m))));
  drawList();
}
function drawList() {
  const list = $("#mlist");
  if (!list) return;
  const shown = matches.filter((m) => (!mFilter.map || m.map === mFilter.map) && (!mFilter.result || m.result === mFilter.result) &&
    (!mFilter.q || `${m.map} ${m.mode} ${m.player}`.toLowerCase().includes(mFilter.q)));
  $("#mSub").textContent = `Counter-Strike 2 · ${matches.length} match${matches.length === 1 ? "" : "es"} recorded`;
  list.innerHTML = "";
  if (!matches.length) {
    list.append(h("div", { class: "empty" }, h("img", { src: "assets/app-icon.png", width: 96 }), h("h2", {}, "No matches yet"),
      h("p", {}, "Play a CS2 match and it's recorded from warmup to the final scoreboard."),
      h("p", { class: "muted small" }, "Matches are saved once match recording is set up (above).")));
    return;
  }
  for (const m of shown) {
    list.append(h("div", { class: "mrow " + m.result, onclick: () => openMatch(m) },
      h("div", { class: "mres" }, h("b", {}, `${m.result === "win" ? "WIN" : m.result === "loss" ? "LOSS" : "TIE"} ${m.myScore}–${m.theirScore}`),
        h("span", {}, MODE_NAME[m.mode] || m.mode || "Match"), h("small", {}, `${ago(m.recordedAt)} · ${fmtTime(m.duration)}`)),
      h("div", { class: "mplayer" }, m.player || ""),
      h("div", { class: "mmap" }, mapBadge(m), h("div", {}, h("b", {}, mapName(m.map)), h("small", {}, m.startSide ? `${m.startSide} start` : ""))),
      h("div", { class: "mkda" }, h("b", {}, `${m.kills} / ${m.deaths} / ${m.assists}`), h("small", {}, `${kd(m)} K/D · ${hsPct(m)} HS`)),
      h("div", { class: "mstat" }, h("b", {}, Math.round(m.adr)), h("small", {}, "ADR")),
      h("div", { class: "mstat" }, h("b", {}, m.mvps), h("small", {}, "MVPs")),
      m.starred ? h("span", { class: "mstar" }, "★") : h("span", { class: "mstar" }),
      ratingRing(m.rating)));
  }
  if (!shown.length) list.append(h("p", { class: "muted" }, "No matches match those filters."));
}

// ---------------- viewer ----------------
function openMatch(m) {
  curMatch = m;
  go("match");
}
function renderMatchView() {
  const m = curMatch;
  const view = $("#view");
  if (!m) return go("matches");
  const video = h("video", { id: "mVideo", controls: false, src: convertFileSrc(m.path), preload: "auto" });
  const roundLbl = h("span", { class: "muted", id: "mRound" }, "Warmup");
  view.append(h("div", { class: "mview" },
    h("div", { class: "mv-main" },
      h("div", { class: "mv-head" },
        h("button", { class: "btn ghost small", onclick: () => go("matches") }, "←"),
        h("div", {}, h("h2", {}, MODE_NAME[m.mode] || "Match"),
          h("span", { class: "muted" }, `${m.result === "win" ? "Win" : m.result === "loss" ? "Defeat" : "Tie"} ${m.myScore}–${m.theirScore} · ${mapName(m.map)} · ${m.kills} / ${m.deaths} / ${m.assists} · ${fmtTime(m.duration)} · ${ago(m.recordedAt)}`)),
        h("span", { class: "spacer" }),
        h("button", { class: "star" + (m.starred ? " on" : ""), title: "Starred matches are never auto-deleted",
          onclick: async (e) => { m.starred = !m.starred; await invoke("star_clip", { path: m.path, starred: m.starred }); e.target.classList.toggle("on", m.starred); e.target.textContent = m.starred ? "★" : "☆"; } }, m.starred ? "★" : "☆"),
        h("button", { class: "btn ghost small", onclick: () => invoke("show_in_folder", { path: m.path }) }, "Show in folder")),
      h("div", { class: "mv-video", onclick: () => (video.paused ? video.play() : video.pause()) }, video),
      h("div", { class: "mv-lanes", id: "mLanes" }),
      h("div", { class: "mv-controls" },
        h("button", { class: "btn ghost small", id: "mPlay", onclick: () => (video.paused ? video.play() : video.pause()) }, "▶"),
        h("button", { class: "btn ghost small", title: "Next round", onclick: () => jumpRound(1) }, "⏭"),
        h("span", { class: "ed-time", id: "mTime" }, "0:00"),
        h("button", { class: "btn ghost small", onclick: () => jumpRound(-1) }, "‹"), roundLbl, h("button", { class: "btn ghost small", onclick: () => jumpRound(1) }, "›"),
        h("span", { class: "spacer" }),
        h("span", { id: "mInputsBtn" }),
        h("select", { title: "Speed", onchange: (e) => (video.playbackRate = Number(e.target.value)) }, [0.5, 1, 1.5, 2, 4].map((r) => h("option", { value: r, selected: r === 1 }, r + "×"))),
        h("button", { class: "btn ghost small", title: "Clip the last 20 s around the playhead in the editor", onclick: clipHere }, "✂ Clip"),
        h("button", { class: "btn small", title: "A montage of every kill, ready to export", onclick: highlights }, "★ Highlights"))),
    h("div", { class: "mv-side" }, statsPanel(m))));
  video.addEventListener("timeupdate", updateMatchHead);
  video.addEventListener("play", () => ($("#mPlay").textContent = "⏸"));
  video.addEventListener("pause", () => ($("#mPlay").textContent = "▶"));
  video.addEventListener("loadedmetadata", drawLanes);
  const host = video.parentElement;
  host.classList.add("ovhost");
  const ov = createInputOverlay(host, () => video.currentTime);
  $("#mInputsBtn").append(inputsToggle(ov));
  ov.setVisible(S.ui?.showInputs !== false);
  loadInputs(m.path).then((inp) => ov.setData(inp));
  drawLanes();
}

function statsPanel(m) {
  const rounds = m.rounds || [];
  const moments = rounds.filter((r) => r.kills >= 2).map((r) => ({ t: r.start, n: r.n, k: r.kills }));
  const KNAME = { 2: "Double kill", 3: "Triple kill", 4: "Quad kill", 5: "ACE" };
  const stat = (l, v) => h("div", { class: "mv-stat" }, h("small", {}, l), h("b", {}, v));
  return h("div", {},
    h("div", { class: "ed-panel" },
      h("div", { class: "mv-who" }, mapBadge(m), h("div", { class: "grow" }, h("b", {}, m.player || "You"),
        h("small", {}, `${mapName(m.map)} · ${m.startSide || "?"} start · ${MODE_NAME[m.mode] || m.mode}`)), ratingRing(m.rating, 48)),
      h("div", { class: "mv-stats" }, stat("K/D", kd(m)), stat("HS%", hsPct(m)), stat("KPR", kpr(m)), stat("ADR", Math.round(m.adr)), stat("MVPs", m.mvps)),
      h("div", { class: "mv-rounds-h" }, h("small", { class: "muted" }, "Rounds"), h("small", {}, `${m.myScore} – ${m.theirScore}`)),
      h("div", { class: "mv-rounds" }, rounds.map((r) => h("span", { class: "rnd " + (r.won ? "won" : "lost"), title: `Round ${r.n}: ${r.won ? "won" : "lost"}, ${r.kills} kill${r.kills === 1 ? "" : "s"}`,
        onclick: () => seekMatch(r.start) }, r.kills ? h("i", {}, r.kills) : null))),
      h("small", { class: "muted" }, "Number = your kills that round. Click a round to jump to it.")),
    h("div", { class: "ed-panel" },
      h("div", { class: "mv-rounds-h" }, h("b", {}, "Key moments"), h("small", { class: "muted" }, moments.length)),
      moments.length ? moments.map((x) => h("div", { class: "mv-moment", onclick: () => seekMatch(x.t) },
        h("span", { class: "muted" }, fmtTime(x.t)), h("b", {}, KNAME[Math.min(5, x.k)]), h("span", { class: "muted" }, `Round ${x.n}`)))
        : h("small", { class: "muted" }, "No multi-kills this time.")),
    h("div", { class: "ed-panel" },
      h("div", { class: "mv-rounds-h" }, h("b", { style: `color:${m.result === "win" ? "var(--ok)" : m.result === "loss" ? "var(--danger)" : "var(--muted)"}` },
        m.result === "win" ? "Victory" : m.result === "loss" ? "Defeat" : "Tie"), h("small", { class: "muted" }, `${m.startSide || ""} start · ${rounds.length} rounds`)),
      h("div", { class: "mv-moment" }, h("span", { class: "muted" }, "Player"), h("span", { class: "muted" }, "K / D / A")),
      h("div", { class: "mv-moment" }, h("b", {}, m.player || "You"), h("b", {}, `${m.kills} / ${m.deaths} / ${m.assists}`))));
}

function drawLanes() {
  const m = curMatch, lanes = $("#mLanes");
  if (!lanes || !m) return;
  const v = $("#mVideo");
  const D = v?.duration && isFinite(v.duration) ? v.duration : m.duration || 1;
  const P = (t) => (Math.min(D, Math.max(0, t)) / D) * 100 + "%";
  lanes.innerHTML = "";
  const icons = h("div", { class: "lane-icons" });
  const stack = {};
  for (const e of m.events || []) {
    if (!["kill", "death", "mvp", "plant", "defuse", "mark"].includes(e.type)) continue;
    const key = Math.floor(e.t / (D / 55)) + e.type;  // stack nearby same-type events (multi-kills)
    if (stack[key]) { stack[key].n++; stack[key].el.dataset.n = stack[key].n; continue; }
    const el = h("span", { class: "lev " + e.type, style: `left:${P(e.t)}`, title: `${e.type} at ${fmtTime(e.t)}`, onclick: () => seekMatch(Math.max(0, e.t - 3)) }, EV_ICON[e.type] || "•");
    stack[key] = { n: 1, el };
    icons.append(el);
  }
  const bar = h("div", { class: "lane-rounds", onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); seekMatch(((e.clientX - r.left) / r.width) * D); } });
  for (const r of m.rounds || []) bar.append(h("span", { class: "lr " + (r.won ? "won" : "lost"), style: `left:${P(r.start)};width:calc(${P(r.end)} - ${P(r.start)})`, title: `Round ${r.n}` }));
  bar.append(h("span", { class: "lane-head", id: "mHead" }));
  lanes.append(icons, bar);
  updateMatchHead();
}
function updateMatchHead() {
  const v = $("#mVideo"), m = curMatch;
  if (!v || !m) return;
  const D = v.duration && isFinite(v.duration) ? v.duration : m.duration || 1;
  if ($("#mHead")) $("#mHead").style.left = (v.currentTime / D) * 100 + "%";
  $("#mTime").textContent = `${fmtTime(v.currentTime)} / ${fmtTime(D)}`;
  const r = [...(m.rounds || [])].reverse().find((x) => v.currentTime >= x.start - 0.5);
  $("#mRound").textContent = r ? `Round ${r.n}` : "Warmup";
}
function seekMatch(t) { const v = $("#mVideo"); if (v) { v.currentTime = Math.max(0, t); updateMatchHead(); } }
function jumpRound(dir) {
  const v = $("#mVideo"), rs = curMatch?.rounds || [];
  if (!v || !rs.length) return;
  const t = v.currentTime;
  const r = dir > 0 ? rs.find((x) => x.start > t + 1) : [...rs].reverse().find((x) => x.start < t - 2);
  if (r) seekMatch(r.start);
}

// hand off to the editor
function editorWith(name, ranges) {
  const m = curMatch;
  const v = $("#mVideo");
  const full = v?.duration && isFinite(v.duration) ? v.duration : m.duration;
  v?.pause();
  ed = newProject([{ path: m.path, name, events: m.events || [] }]);
  ed.segs = ranges.map(([a, b]) => ({ src: m.path, name, start: Math.max(0, a), end: Math.min(full, b), speed: 1, events: m.events || [], full }));
  ed.name = name;
  go("editor");
}
function clipHere() {
  const t = $("#mVideo").currentTime;
  editorWith(`${curMatch.name}_clip_${Math.round(t)}`, [[t - 15, t + 5]]);
}
function highlights() {
  const kills = (curMatch.events || []).filter((e) => e.type === "kill").map((e) => e.t).sort((a, b) => a - b);
  if (!kills.length) return toast("No kills recorded in this match");
  const ranges = [];
  for (const t of kills) {
    const a = t - 4, b = t + 2;
    if (ranges.length && a <= ranges.at(-1)[1] + 1) ranges.at(-1)[1] = b;  // merge close kills (multi-kills)
    else ranges.push([a, b]);
  }
  toast(`${kills.length} kills → ${ranges.length} highlight${ranges.length === 1 ? "" : "s"}`);
  editorWith(`${curMatch.name}_highlights`, ranges);
}

document.addEventListener("keydown", (e) => {
  if (page !== "match" || document.activeElement.tagName === "INPUT") return;
  const v = $("#mVideo");
  if (!v) return;
  if (e.key === " ") { e.preventDefault(); v.paused ? v.play() : v.pause(); }
  else if (e.key === "ArrowLeft") seekMatch(v.currentTime - (S.ui?.seekSec || 5));
  else if (e.key === "ArrowRight") seekMatch(v.currentTime + (S.ui?.seekSec || 5));
  else if (e.key === "n") jumpRound(1);
  else if (e.key === "p") jumpRound(-1);
});

// ---------------- one-click match recording setup ----------------
// three things have to be true: CS2 has our integration file, "save whole matches" is on, and CS2 has been restarted since.
async function drawMatchSetup() {
  const box = $("#mSetup");
  if (!box) return;
  const port = Number(get("cs2.port")) || 37123;
  let cs = { found: false, installed: false, portOk: false, running: false };
  try { cs = await invoke("cs2_status", { port }); } catch {}
  const on = !!get("cs2.recordMatches");
  const linked = cs.installed && cs.portOk;
  const seen = status.cs2Seen >= 0 && status.cs2Seen < 30;   // CS2 talked to us in the last 30 s
  const ready = linked && on;
  box.innerHTML = "";
  if (ready && matches.length && !cs.running) return;   // all set and in use: no card
  const step = (ok, text, sub) => h("div", { class: "ms-step" + (ok ? " ok" : "") }, h("i", {}, ok ? "✓" : ""), h("div", {}, h("b", {}, text), sub ? h("small", { class: "muted" }, sub) : null));
  const restartNote = linked && cs.running && !seen;
  const card = h("div", { class: "ms-card" + (ready ? " ready" : "") },
    h("div", { class: "ms-text" },
      h("h3", {}, ready ? (seen ? "✓ Match recording is ready" : restartNote ? "Almost there: restart CS2" : "✓ Match recording is set up") : "Record your CS2 matches"),
      h("p", { class: "muted" }, ready
        ? (seen ? "CS2 is connected. Your next Competitive or Premier match is saved from warmup to the final scoreboard, with every kill marked."
           : restartNote ? "CS2 was already open, so it hasn't loaded the new setting yet. Close CS2 and open it again."
           : "Open CS2 and play a Competitive or Premier match. It's saved automatically, with every kill marked.")
        : "Saves whole matches from warmup to the final scoreboard, with a round-by-round timeline. Valve's official game-state feature: nothing is injected into CS2, it's anti-cheat safe."),
      h("div", { class: "ms-steps" },
        step(cs.found, cs.found ? "CS2 found" : "CS2 not found", cs.found ? null : "Install CS2 through Steam first"),
        step(linked, "CS2 connected to the clipper", linked && !cs.running ? null : linked ? (seen ? "Talking to the clipper right now" : "Restart CS2 once") : null),
        step(on, "Save whole matches"))),
    ready ? h("div", { class: "ms-act" },
        h("button", { class: "btn ghost small", onclick: drawMatchSetup }, "Check again"),
        h("label", { class: "ms-casual" }, h("input", { type: "checkbox", checked: !!get("cs2.matchCasual"), onchange: (e) => { set("cs2.matchCasual", e.target.checked); changed("cs2.matchCasual"); } }), h("span", {}, "Also Casual & other modes")))
      : h("div", { class: "ms-act" },
        h("button", { class: "btn ms-go", disabled: !cs.found, onclick: async (e) => {
          e.target.disabled = true; e.target.textContent = "Setting up…";
          try {
            await invoke("install_cs2", { port });
            set("cs2.recordMatches", true);
            changed("cs2.recordMatches");
            toast(cs.running ? "Done! Restart CS2 once so it picks this up." : "Done! Your next CS2 match will be recorded.", 5000);
          } catch (err) { toast("Couldn't set it up: " + err, 6000); }
          setTimeout(drawMatchSetup, 600);
        } }, "⚡ Set up match recording"),
        h("small", { class: "muted" }, "One click. Turns on the CS2 integration and whole-match saving.")));
  box.append(card);
  // keep the card live while you're looking at it (CS2 starting, connecting...)
  clearTimeout(drawMatchSetup.t);
  drawMatchSetup.t = setTimeout(() => { if (page === "matches" && $("#mSetup")) drawMatchSetup(); }, 5000);
}
