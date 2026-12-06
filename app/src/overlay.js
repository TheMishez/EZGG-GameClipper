// EZGG Game Clipper - input overlay (keys + mouse + spray trail).
// Data: sidecar "inputs" {"keys":[[t,"W",1],...],"mouse":[[t,dx,dy],...]} (t in seconds).
// Shared layout with the C++ burn-in renderer (Exporter.cpp) - keep them in sync.

const OV_KEYS = [
  ["Tab", 0, 0, 1.5], ["Q", 1.6, 0], ["W", 2.6, 0], ["E", 3.6, 0], ["R", 4.6, 0],
  ["A", 1.85, 1], ["S", 2.85, 1], ["D", 3.85, 1], ["F", 4.85, 1], ["G", 5.85, 1],
  ["Shift", 0, 2, 1.75], ["C", 3.35, 2], ["1", 4.35, 2], ["2", 5.35, 2], ["3", 6.35, 2],
  ["Ctrl", 0, 3, 1.5], ["Space", 1.6, 3, 4.2],
];
const OV_TRAIL_SEC = 0.6;

function inputModel(inputs) {
  const tl = {};  // key -> [[t, down], ...]
  for (const [t, k, d] of inputs?.keys || []) (tl[k] ??= []).push([t, !!d]);
  const mouse = inputs?.mouse || [];
  // derived: counter-strafes and shots fired while moving (CS-style movement checks)
  const flags = [];
  const lastUp = {}, isDown = {};
  const opp = { A: "D", D: "A", W: "S", S: "W" };
  for (const [t, k, d] of inputs?.keys || []) {
    if (opp[k]) {
      if (d && (isDown[opp[k]] || (lastUp[opp[k]] != null && t - lastUp[opp[k]] < 0.1))) flags.push([t, "strafe"]);
      if (!d) lastUp[k] = t;
    }
    if (k === "LMB" && d && ["W", "A", "S", "D"].some((m) => isDown[m])) flags.push([t, "moving"]);
    isDown[k] = !!d;
  }
  return { tl, mouse, flags };
}
function heldAt(list, t) {
  if (!list) return false;
  let lo = 0, hi = list.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (list[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  if (ans < 0) return false;
  return list[ans][1];
}
function wheelAt(list, t) { return !!list && list.some(([t0]) => t >= t0 && t - t0 < 0.15); }

// host: positioned element laid exactly over the video; getTime(): current time in the inputs' timeline
// where the overlay sits and how big: x / y = its bottom-left corner as a share of the video, s = size
const IOV_POS0 = { x: 0.015, y: 0.027, s: 1 };
const iovPos = () => ({ ...IOV_POS0, ...(S.ui?.inputsPos || {}) });
// the export spec fields for the same placement
function inputsPlacement(p = iovPos()) { return { inputsX: p.x, inputsY: p.y, inputsScale: p.s }; }

function createInputOverlay(host, getTime, position = null) {
  const readPosition = position?.read || iovPos;
  const root = h("div", { class: "iov hidden", title: "Drag to move · scroll to resize · double-click to put it back" });
  const kb = h("div", { class: "iov-kb" });
  const keyEls = {};
  for (const [k, x, y, w = 1] of OV_KEYS) {
    keyEls[k] = h("span", { class: "iov-k", style: `left:${x * 2.2}em;top:${y * 2.2}em;width:${w * 2.2 - 0.25}em` }, k);
    kb.append(keyEls[k]);
  }
  const mL = h("span", { class: "iov-mb l" }), mR = h("span", { class: "iov-mb r" }), mW = h("span", { class: "iov-wheel" });
  const m45 = h("span", { class: "iov-side" }, "4·5");
  const mouseEl = h("div", { class: "iov-mouse" }, mL, mR, mW, m45);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "-50 -50 100 100");
  svg.innerHTML = `<circle cx="0" cy="0" r="2.5" fill="#fcc800"/><polyline fill="none" stroke="#fcc800" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" points=""/><circle class="tip" r="3.2" fill="#ff3b3b"/>`;
  const trail = h("div", { class: "iov-trail", title: "Mouse movement over the last 0.6 s: your spray pull" }, svg);
  const badge = h("div", { class: "iov-badge" });
  root.append(kb, mouseEl, trail, badge);
  host.append(root);

  let model = null, on = true, raf = 0, finishDrag = null;
  let lastT = NaN, lastW = -1; // skip redrawing while the video is paused and nothing moved
  const fit = () => {
    const p = readPosition();
    // exactly in proportion to the picture (like the export), so what you size here is what you get
    root.style.fontSize = (host.clientWidth / 80) * p.s + "px";
    root.style.left = p.x * 100 + "%";
    root.style.bottom = p.y * 100 + "%";
  };
  // move: drag it; size: mouse wheel over it; double-click: back to the corner. Saved for every clip and export.
  const save = (p) => {
    if (position) position.save(p);
    else { set("ui.inputsPos", p); changed("ui.inputsPos"); }
    fit();
  };
  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    finishDrag?.();
    position?.begin();
    const W = host.clientWidth, H = host.clientHeight, p0 = readPosition(), x0 = e.clientX, y0 = e.clientY;
    const rw = root.offsetWidth / W, rh = root.offsetHeight / H;
    root.classList.add("drag");
    const mv = (ev) => {
      const p = { ...p0, x: clamp(p0.x + (ev.clientX - x0) / W, 0, Math.max(0, 1 - rw)), y: clamp(p0.y - (ev.clientY - y0) / H, 0, Math.max(0, 1 - rh)) };
      if (position) position.preview(p);
      else S.ui.inputsPos = p;
      fit();
    };
    const up = finishDrag = () => {
      removeEventListener("pointermove", mv);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      root.classList.remove("drag");
      finishDrag = null;
      save(readPosition());
    };
    addEventListener("pointermove", mv);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  });
  root.addEventListener("wheel", (e) => {
    e.preventDefault(); e.stopPropagation();
    const p = readPosition();
    position?.begin();
    save({ ...p, s: clamp(Math.round((p.s * (e.deltaY < 0 ? 1.08 : 1 / 1.08)) * 100) / 100, 0.5, 2.5) });
  }, { passive: false });
  root.addEventListener("dblclick", (e) => { e.stopPropagation(); position?.begin(); save({ ...IOV_POS0 }); });
  root.addEventListener("click", (e) => e.stopPropagation());
  const draw = () => {
    if (!root.isConnected) return cancelAnimationFrame(raf);
    raf = requestAnimationFrame(draw);
    if (!model || !on) return;
    const t = getTime(), w = host.clientWidth;
    if (t === lastT && w === lastW) return;
    lastT = t; lastW = w;
    fit();
    for (const k in keyEls) keyEls[k].classList.toggle("on", heldAt(model.tl[k], t));
    mL.classList.toggle("on", heldAt(model.tl.LMB, t));
    mR.classList.toggle("on", heldAt(model.tl.RMB, t));
    mW.classList.toggle("on", heldAt(model.tl.MMB, t) || wheelAt(model.tl.WheelUp, t) || wheelAt(model.tl.WheelDown, t));
    m45.classList.toggle("on", heldAt(model.tl.M4, t) || heldAt(model.tl.M5, t));
    // spray trail: where the mouse went in the last 0.6 s (newest point = red dot)
    let x = 0, y = 0;
    const pts = [[0, 0]];
    const ms = model.mouse;
    let i = ms.length - 1;
    while (i >= 0 && ms[i][0] > t) i--;
    const seg = [];
    for (; i >= 0 && ms[i][0] >= t - OV_TRAIL_SEC; i--) seg.push(ms[i]);
    seg.reverse();
    for (const [, dx, dy] of seg) { x += dx; y += dy; pts.push([x, y]); }
    const ext = Math.max(160, ...pts.map(([a, b]) => Math.max(Math.abs(a), Math.abs(b))));
    const sc = 44 / ext;
    // anchor the newest point at the center so the path shows how you got here
    const [ex, ey] = pts[pts.length - 1];
    svg.querySelector("polyline").setAttribute("points", pts.map(([a, b]) => `${((a - ex) * sc).toFixed(1)},${((b - ey) * sc).toFixed(1)}`).join(" "));
    const tip = svg.querySelector(".tip");
    tip.setAttribute("cx", 0); tip.setAttribute("cy", 0);
    // movement checks
    const f = model.flags.findLast?.((x) => x[0] <= t && t - x[0] < 0.6) ?? [...model.flags].reverse().find((x) => x[0] <= t && t - x[0] < 0.6);
    badge.className = "iov-badge" + (f ? " " + f[1] : "");
    badge.textContent = f ? (f[1] === "strafe" ? "Counter-strafe ✓" : "Shot while moving") : "";
  };
  draw();
  return {
    setData(inputs) { lastT = NaN; model = inputs && (inputs.keys?.length || inputs.mouse?.length) ? inputModel(inputs) : null; root.classList.toggle("hidden", !model || !on); },
    setVisible(v) { lastT = NaN; on = v; root.classList.toggle("hidden", !model || !on); },
    hasData: () => !!model,
    dispose() { finishDrag?.(); cancelAnimationFrame(raf); model = null; root.remove(); },
  };
}

// cache of inputs per clip (loaded on demand from the sidecar)
const inputCache = new Map();
async function loadInputs(path) {
  if (inputCache.has(path)) return inputCache.get(path);
  let v = null;
  try { v = await invoke("clip_inputs", { path }); } catch {}
  inputCache.set(path, v);
  return v;
}
// checkbox version of the same setting (export panels); keeps every ⌨ Inputs button in step
function inputsCheck(label, sub, after) {
  return h("label", { class: "ed-check" }, h("input", { type: "checkbox", class: "inputs-check", checked: S.ui?.showInputs !== false, onchange: (e) => {
      set("ui.showInputs", e.target.checked);
      changed("ui.showInputs");
      document.querySelectorAll(".iov-toggle").forEach((b) => { b.classList.toggle("on", e.target.checked); b._ov?.setVisible(e.target.checked); });
      after?.();
    } }),
    h("span", {}, label, sub ? h("small", {}, sub) : null));
}
function inputsToggle(ov) {
  const on = () => S.ui?.showInputs !== false;
  const b = h("button", { class: "btn ghost small iov-toggle" + (on() ? " on" : ""), title: "Show your keys and mouse on the video (and in exports)" }, "⌨ Inputs");
  b._ov = ov;
  b.onclick = (e) => {
    e.stopPropagation();
    set("ui.showInputs", !on());
    changed("ui.showInputs");
    b.classList.toggle("on", on());
    ov.setVisible(on());
    document.querySelectorAll(".iov-toggle").forEach((x) => x.classList.toggle("on", on()));
    document.querySelectorAll("input.inputs-check").forEach((x) => (x.checked = on()));
    if (!ov.hasData() && on()) toast("This clip has no input data (Settings → Recording → Record keys & mouse)");
  };
  return b;
}
