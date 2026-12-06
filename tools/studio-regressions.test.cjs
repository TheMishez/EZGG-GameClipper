const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const studioEffects = readFileSync(join(__dirname, "../app/src/studio-effects.js"), "utf8");
const studio = readFileSync(join(__dirname, "../app/src/studio.js"), "utf8");
const studioVoice = readFileSync(join(__dirname, "../app/src/studio-voice.js"), "utf8");

function loadStudio({ clips = [], markers = [], viewport = 800 } = {}) {
  let drawCount = 0;
  const timeline = { clientWidth: viewport, scrollLeft: 0 };
  const slider = {};
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    $: (selector) => ({ "#stTl": timeline, "#stZoom": slider })[selector],
    clips: [],
    structuredClone,
    fixture: { clips, markers, Controller: AbortController },
    S: {},
    exportsDir: () => "Exports/",
    inputsPlacement: () => ({}),
    get: () => undefined,
    onDraw: () => { drawCount++; },
  });
  vm.runInContext(studioEffects, context, { filename: "studio-effects.js" });
  vm.runInContext(studio, context, { filename: "studio.js" });
  vm.runInContext(studioVoice, context, { filename: "studio-voice.js" });
  const run = (code) => vm.runInContext(code, context);
  run("st = stMigrate(Object.assign(newStudio(), fixture)); stDrawTimeline = onDraw;");
  return { run, timeline, slider, draws: () => drawCount };
}

const clip = (id, seconds, tr) => ({ id, src: id + ".mp4", in: 0, out: seconds, speed: 1, tr });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, "expected " + a + " to equal " + b);

test("transition duration respects both clips and ignores a trailing transition", () => {
  const { run } = loadStudio({ clips: [
    clip("first", 4, { type: "dissolve", dur: 5 }),
    clip("second", 2, { type: "dip_black", dur: 1 }),
  ] });
  const layout = run("stTimes()");
  near(layout.tr[0], 0.9);
  near(layout.start[1], 3.1);
  near(layout.tr[1], 0);
  near(layout.total, 5.1);
});

test("transition preview honors the recorder's duration limits for imported projects", () => {
  for (const [duration, expected] of [[0.03, 0], [0.04, 0.04], [8, 5]]) {
    const { run } = loadStudio({ clips: [
      clip("first", 20, { type: "dissolve", dur: duration }),
      clip("second", 20),
    ] });
    near(run("stTimes().tr[0]"), expected);
    const raw = run("stBuildSpec('QA', 'yt1080').segments[0].transition.dur");
    near(raw, duration); // The recorder applies the same limits to the requested duration.
  }
});

test("transition audio modes match what Studio sends to the exporter", () => {
  const { run } = loadStudio({ clips: [
    clip("first", 4, { type: "dip_black", dur: 1, ease: "inout" }),
    clip("second", 4, { type: "dissolve", dur: 1, audio: "cut" }),
    clip("third", 4),
  ] });
  const spec = run("stBuildSpec('QA', 'yt1080')");
  assert.equal(spec.segments[0].transition.audio, "dip");
  assert.equal(spec.segments[0].transition.ease, "inout");
  assert.equal(spec.segments[1].transition.audio, "cut");
  assert.equal(spec.segments[2].transition, undefined);
  assert.equal(spec.maxFps, 60);
  near(run("stTrAudio(st.clips[0].tr, 0.5, true)"), 0);
  near(run("stTrAudio(st.clips[1].tr, 0.5, true)"), 1);
  near(run("stTrAudio(st.clips[1].tr, 0.5, false)"), 0);
  near(run("stTrAudio({type:'dissolve'}, 0.5, true)"), Math.SQRT1_2);
  near(run("stTrAudio({type:'dissolve'}, 0.5, false)"), Math.SQRT1_2);
});

test("Fit Timeline includes late material and can go below four pixels per second", () => {
  const { run, slider, timeline } = loadStudio({ clips: [clip("a", 8)], markers: [{ t: 300 }] });
  run("stZoomFit()");
  near(slider.value, (timeline.clientWidth - 120 - 40) / 300);
  assert.equal(timeline.scrollLeft, 0);
});

test("Zoom to Selection keeps a later block clear of the pinned track labels", () => {
  const { run, slider, timeline, draws } = loadStudio({ clips: [clip("a", 150), clip("b", 8)] });
  run("stUi.sel = { kind: 'clip', id: 'b' }; stZoomSelection();");
  const left = 120 + 150 * slider.value - timeline.scrollLeft;
  const right = left + 8 * slider.value;
  assert.ok(left > 120 && right < timeline.clientWidth);
  assert.equal(draws(), 1);
});

test("marker navigation uses time order and stops at the ends", () => {
  const { run } = loadStudio({ markers: [{t: 5}, {t: 1}, {t: 3}] });
  run("stStop = () => {}; stFollow = () => {}; stSeek = (t) => { stUi.t = t; }; stUi.t = 1;");
  near(run("stJumpMarker(1); stUi.t"), 3);
  near(run("stJumpMarker(1); stUi.t"), 5);
  near(run("stJumpMarker(1); stUi.t"), 5);
  near(run("stJumpMarker(-1); stUi.t"), 3);
  near(run("stJumpMarker(-1); stUi.t"), 1);
});

test("old FX blocks default to full strength and camera shake affects preview motion", () => {
  const { run } = loadStudio({ clips: [clip("a", 10)] });
  run(`st.fxr = [{ at: 1, dur: 3, shake: 0.7 }]; stMigrate(st);
    stPulseAt = () => ({ z: 1, ox: 0, oy: 0, flash: 0 });`);
  const motion = run("stMotion(stEffClip(st.clips[0], 2).c, 2, 2)");
  assert.ok(motion.z > 1);
  assert.ok(Math.abs(motion.ox) + Math.abs(motion.oy) > 0);
  near(run("stEffClip(st.clips[0], 4).c.fx.shake"), 0);
  near(run("stBuildSpec('QA', 'yt1080').fxRegions[0].shake"), 0.7);
});

test("overlapping FX blend animated strength, zoom and flash using block-local time", () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`st.fxr = [
    { at: 2, dur: 6, shake: 0.8, zoom: 2, panX: 1, lightFlash: 0.4, rampIn: 0, rampOut: 0,
      kfEase: "linear", kf: { strength: [[0, 0], [4, 1]], zoom: [[0, 1], [4, 3]] } },
    { at: 3, dur: 3, shake: 0.8, zoom: 2, panX: -0.5, lightFlash: 0.8, strength: 0.75, rampIn: 0, rampOut: 0 }
  ]; stMigrate(st);`);
  const result = run("stEffClip(st.clips[0], 4)");
  near(result.c.fx.shake, 1);
  near(result.c.fx.lightFlash, 0.6);
  near(result.zoom, 1.5 * 1.75);
  near(result.panX, 0.125);
  near(run("stEffClip(st.clips[0], 2).zoom"), 1);
});

test("export preserves FX keyframes, unclipped envelope length, position and split tone", () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`st.fxr = [{ at: 6, dur: 4, strength: 0.7, panX: -0.3, panY: 0.2, splitAmt: 0.4,
    splitSh: "#167e92", splitHi: "#f4b179", rampOut: 2, kfEase: "linear", kf: { lightFlash: [[0, 0], [2, 0.8]] } }];
    stMigrate(st);`);
  const region = run("JSON.stringify(stBuildSpec('QA', 'yt1080').fxRegions[0])");
  const fx = JSON.parse(region);
  assert.equal(fx.end, 8);
  assert.equal(fx.duration, 4);
  assert.equal(fx.rampOut, 2);
  assert.equal(fx.strength, 0.7);
  assert.equal(fx.panX, -0.3);
  assert.equal(fx.panY, 0.2);
  assert.equal(fx.splitAmount, 0.4);
  assert.equal(fx.splitShadows, "#167e92");
  assert.equal(fx.splitHighlights, "#f4b179");
  assert.equal(fx.kfEase, "linear");
  assert.deepEqual(fx.kf.lightFlash, [[0, 0], [2, 0.8]]);
});

test("saved FX presets round-trip motion keys without copying timing or aliasing other blocks", () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`localStorage = { data: new Map(), getItem(k) { return this.data.get(k); }, setItem(k, v) { this.data.set(k, v); } };
    stRenderBin = stRenderInspector = stPush = stChanged = () => {};
    structuredClone = (o) => JSON.parse(JSON.stringify(o));
    stUpdateFxPreset("Custom", { at: 10, dur: 20, layer: 2, zoom: 2, kf: { zoom: [[0, 1], [1, 2]] } });
    stDropPreset("Custom", 1, 1, "My presets");
    stDropPreset("Custom", 4, 2, "My presets");
    st.fxr[0].kf.zoom[0][1] = 3;`);
  near(run("st.fxr[0].at"), 1);
  near(run("st.fxr[0].dur"), 2);
  near(run("st.fxr[1].layer"), 2);
  near(run("st.fxr[1].kf.zoom[0][1]"), 1);
  assert.equal(run("stUpdateFxPreset('Custom'); stReadFxPresets().length"), 0);
});

test("the amber light leak keeps dip audio and survives export serialization", () => {
  const { run } = loadStudio({ clips: [clip("a", 8, { type: "dip_amber", dur: 1 }), clip("b", 8)] });
  assert.equal(run("trName('dip_amber')"), "Amber light leak");
  const { transition } = run("stBuildSpec('QA', 'yt1080').segments[0]");
  assert.equal(transition.type, "dip_amber");
  assert.equal(transition.audio, "dip");
});

test("FX mix interpolates active filters and leaves unrelated filters alone", () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`Object.assign(st.clips[0].fx, { glow: 0.9, blur: 0.4 });
    st.fxr = [{ at: 1, dur: 4, blend: "mix", glow: 0.3, strength: 0.5 }]; stMigrate(st);`);
  const { fx } = run("stEffClip(st.clips[0], 3).c");
  near(fx.glow, 0.6);
  near(fx.blur, 0.4);
  assert.equal(run("stBuildSpec('QA', 'yt1080').fxRegions[0].blend"), "mix");
});

test("suspending Studio releases preview resources and keeps the project and export queue", async () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`
    AbortController = fixture.Controller;
    cancelled = [];
    cancelAnimationFrame = (id) => cancelled.push(id);
    clearTimeout = () => {};
    const released = [];
    const media = (name) => ({
      dataset: { src: name }, pause() {}, removeAttribute(attr) { if (attr === "src") released.push(name); }, load() {},
    });
    const video = media("video"), audio = media("audio"), canvas = { width: 30, height: 20 };
    const controller = new AbortController();
    stSession = { controller, stage: { querySelectorAll: (tag) => tag === "canvas" ? [canvas] : [video] } };
    stUi.audio.set("music", audio);
    stUi.ovEls.set("overlay", { querySelector: () => video });
    stUi.ov = { dispose: () => released.push("overlay") };
    stUi.glx = { gl: { getExtension: () => ({ loseContext: () => released.push("gpu") }) } };
    stUi.refreshFrame = 2;
    stDragFrame = 3;
    stUi.playing = true;
    stUi.t = 4;
    stQueue.push({ status: "running" });
  `);
  assert.equal(run("stSuspend()"), true);
  assert.equal(run("stSuspend()"), false);
  assert.equal(run("JSON.stringify(released)"), '["video","audio","overlay","gpu"]');
  assert.equal(run("controller.signal.aborted && cancelled.includes(2) && cancelled.includes(3)"), true);
  assert.equal(run("stUi.audio.size + stUi.ovEls.size + canvas.width + canvas.height"), 0);
  assert.equal(run("stUi.playing"), false);
  assert.equal(run("stUi.t"), 4);
  assert.equal(run("st.clips[0].id"), "a");
  assert.equal(run("stQueue[0].status"), "running");
});

test("analysis drains stale requests and cancels the native queue before restarting", async () => {
  const { run } = loadStudio();
  const flush = () => new Promise(setImmediate);
  run(`
    AbortController = fixture.Controller;
    clearTimeout = () => {};
    cancelAnimationFrame = () => {};
    const calls = [];
    const newSession = () => ({
      controller: new AbortController(), stage: { querySelectorAll: () => [] }, analysisRequests: new Set(),
    });
    let reply;
    rec = (cmd) => { calls.push(cmd); return new Promise((resolve) => { reply = resolve; }); };
    invoke = (_, { cmd }) => { calls.push(cmd); return Promise.resolve(); };
    stSession = newSession();
    stPeaks("old.mp4");
  `);
  await flush();
  run('stSuspend(); stSession = newSession(); stSpectrum("new.mp4");');
  await flush();
  assert.equal(run("calls.length"), 1);
  run("reply({ pending: true });");
  await flush();
  assert.deepEqual(JSON.parse(run("JSON.stringify(calls)")), ["peaks\told.mp4", "cancel_analysis", "spectrum\tnew.mp4"]);
  run("reply({ pending: false });");
});

test("leaving Studio for Clips tears down preview before clearing the editor", () => {
  const main = readFileSync(join(__dirname, "../app/src/main.js"), "utf8");
  const renderPage = main.slice(main.indexOf("function renderPage()"), main.indexOf("// search across every page"));
  const calls = [];
  vm.runInNewContext(renderPage + "\nrenderPage();", {
    page: "library", clipsMemoryMode: false,
    $: () => ({ set innerHTML(_) { calls.push("clear"); } }),
    stSuspend: () => { calls.push("suspend"); return true; },
    invoke: (command, { on }) => { calls.push([command, on]); return Promise.resolve(); },
    stopMeter() {}, resetClipThumbnails() {},
    renderLibrary: () => calls.push("clips"),
  });
  assert.deepEqual(calls, ["suspend", "clear", ["low_memory", true], "clips"]);
});

test("returning to Editor restores the normal WebView memory target", () => {
  const main = readFileSync(join(__dirname, "../app/src/main.js"), "utf8");
  const renderPage = main.slice(main.indexOf("function renderPage()"), main.indexOf("// search across every page"));
  const calls = [];
  const context = {
    page: "editor", clipsMemoryMode: true, document: { hidden: false },
    $: () => ({ innerHTML: "" }),
    stSuspend: () => false,
    invoke: (command, { on }) => { calls.push([command, on]); return Promise.resolve(); },
    stopMeter() {}, resetClipThumbnails() {},
    renderEditor: () => calls.push("editor"),
  };
  vm.runInNewContext(renderPage + "\nrenderPage(); renderPage();", context);
  assert.deepEqual(calls, [["low_memory", false], "editor", "editor"]);
  assert.equal(context.clipsMemoryMode, false);
});

test("minimizing Studio stops immediately and a quick restore rebuilds the editor once", () => {
  const main = readFileSync(join(__dirname, "../app/src/main.js"), "utf8");
  const lightMode = main.slice(main.indexOf("let lightTimer ="));
  const calls = [];
  let visibilityChange;
  const document = {
    hidden: true,
    addEventListener(event, callback) { if (event === "visibilitychange") visibilityChange = callback; },
  };
  vm.runInNewContext(lightMode, {
    document, page: "editor",
    $: () => null,
    stSuspend: () => { calls.push("suspend"); return true; },
    renderPage: () => calls.push("rebuild"),
    setTimeout: () => { calls.push("schedule light mode"); return 1; },
    clearTimeout() {},
  });
  visibilityChange();
  assert.deepEqual(calls, ["suspend", "schedule light mode"]);
  document.hidden = false;
  visibilityChange();
  visibilityChange();
  assert.deepEqual(calls, ["suspend", "schedule light mode", "rebuild"]);
});

test("an unresponsive export fails promptly and the next queued job still runs", async () => {
  const { run } = loadStudio();
  await run(`
    setTimeout = (resume) => resume();
    stDrawQueue = exportDoneToast = () => {};
    const commands = [];
    let current;
    stExportCommand = async (command) => {
      commands.push(command);
      if (command.startsWith("export\\t")) {
        current = JSON.parse(command.slice(7)).out;
        return { ok: true };
      }
      if (current === "first.mp4") throw "The Studio export worker stopped responding.";
      return { running: false, error: "", out: current };
    };
    stQueue.push(
      { status: "waiting", spec: { out: "first.mp4" } },
      { status: "waiting", spec: { out: "second.mp4" } },
    );
    stQueueRun();
  `);
  assert.equal(run("stQueue[0].status"), "failed");
  assert.match(run("stQueue[0].error"), /stopped responding/);
  assert.equal(run("stQueue[1].out"), "second.mp4");
  assert.equal(run("commands.length"), 4);
  assert.equal(run("stQueueRunning"), false);
});

test("cancelling during startup waits for the worker before sending cancel", async () => {
  const { run } = loadStudio();
  run(`
    setTimeout = (resume) => resume();
    stDrawQueue = exportDoneToast = toast = () => {};
    const commands = [];
    let start, cancel;
    stExportCommand = async (command) => {
      commands.push(command);
      if (commands.length === 1) return new Promise((resolve) => { start = resolve; });
      if (command === "export_cancel") return new Promise((resolve) => { cancel = resolve; });
      if (command === "export_status") return { running: false, error: "cancelled" };
      return { ok: false };
    };
    stQueue.push({ status: "waiting", spec: {} }, { status: "waiting", spec: {} });
    const runQueue = stQueueRun();
    stCancelExport(stQueue[0]);
    stCancelExport(stQueue[0]);
  `);
  assert.equal(run("commands.length"), 1);
  run("start({ ok: true });");
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(run("JSON.stringify(commands)")), ["export\t{}", "export_cancel", "export_status"]);
  assert.equal(run("stQueue[1].status"), "waiting");
  await run("cancel({ ok: true }); runQueue;");
  assert.equal(run("stQueue[0].status"), "cancelled");
  assert.equal(run("stQueue[1].status"), "failed");
});

test("legacy Studio effects survive a version 5 save and reopen with identical preview and export settings", async () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  await run(`
    st = stMigrate({
      ...newStudio(), v: 4, name: "Legacy",
      clips: [{ ...st.clips[0], fx: { shake: 0.5, blur: 0.35, glitch: 0.2, mirror: "h", flash: true, marksAsKills: false } }],
      fxr: [
        { id: "first", layer: 2, at: 1, dur: 4, shake: 0.4, blur: 0.2, exposure: -0.4, splitAmt: 0.5,
          splitSh: "#163043", splitHi: "#f5c089", kfEase: "linear", kf: { strength: [[0, 0], [2, 1]] } },
        { id: "second", layer: 1, at: 1, dur: 4, blend: "mix", blur: 0.1, glitch: 0.7, zoom: 1.2 },
        { id: "mask", at: 1, dur: 2, censor: "blur", box: { x: 0, y: 0.1, w: 0.2, h: 0.3 }, camt: 0.5, round: true },
        { id: "visualizer", at: 8, dur: 1, viz: { bars: 20 }, box: { x: 0, y: 0, w: 0.5, h: 0.4 } },
      ],
    });
    const preview = () => JSON.stringify(stEffClip(st.clips[0], 3));
    const exported = () => JSON.stringify(stBuildSpec("test", "yt1080"));
    const beforePreview = preview(), beforeExport = exported();
    let saved;
    invoke = async (command, args) => {
      if (command === "studio_save") { saved = args.project; return; }
      if (command === "studio_load") return JSON.parse(JSON.stringify(saved));
      throw new Error(command);
    };
    go = () => {};
    (async () => {
      await stSave();
      st = null;
      await stOpenProject("Legacy");
    })();
  `);
  const saved = JSON.parse(run("JSON.stringify(saved)"));
  assert.equal(saved.v, 5);
  assert.equal(saved.clips[0].effect.type, "clip-adjustment");
  assert.equal(saved.clips[0].effect.parameters.marksAsKills, false);
  assert.equal(saved.clips[0].fx, undefined);
  assert.deepEqual(saved.fxr.map((region) => region.id), ["first", "second", "mask", "visualizer"]);
  assert.equal(saved.fxr[0].effect.type, "adjustment");
  assert.deepEqual(saved.fxr[0].effect.animation, { keys: { strength: [[0, 0], [2, 1]] }, easing: "linear" });
  assert.equal(saved.fxr[1].effect.parameters.blend, "mix");
  assert.equal(saved.fxr[2].censor, "blur");
  assert.equal(saved.fxr[3].viz.bars, 20);
  assert.deepEqual(JSON.parse(run("preview()")), JSON.parse(run("beforePreview")));
  assert.deepEqual(JSON.parse(run("exported()")), JSON.parse(run("beforeExport")));
  assert.deepEqual(JSON.parse(run("JSON.stringify(stWriteProject(st))")), saved);
});

test("projects without a version keep legacy effect settings and fill missing defaults", () => {
  const { run } = loadStudio({ clips: [clip("a", 8)] });
  run(`
    const old = { clips: [{ ...st.clips[0], fx: { shake: 0.5, glow: 0 } }], fxr: [{ at: 0, dur: 2, rampIn: 0 }] };
    st = stMigrate(Object.assign(newStudio(), stReadProjectEffects(old)));
  `);
  near(run("st.clips[0].fx.shake"), 0.5);
  near(run("st.clips[0].fx.glow"), 0);
  near(run("st.fxr[0].strength"), 1);
  near(run("st.fxr[0].rampIn"), 0);
});

test("opening a future project or unsupported effect preserves the active project", async () => {
  const { run } = loadStudio();
  await run(`
    const active = st;
    const messages = [];
    toast = (message) => messages.push(message);
    go = () => { throw new Error("Opened an unsupported project"); };
    invoke = async (_, { name }) => name === "Future"
      ? { v: ST_PROJECT_VERSION + 1 }
      : { v: 5, clips: [{ effect: { type: "unknown", parameters: {} } }] };
    (async () => {
      await stOpenProject("Future");
      await stOpenProject("Unknown");
    })();
  `);
  assert.equal(run("st === active"), true);
  assert.equal(run("messages.length"), 2);
  assert.match(run("messages[0]"), /format isn't supported/);
  assert.match(run("messages[1]"), /unsupported effect settings/);
});

test("webcam presets and keyframes apply to the overlay in preview and export after reopening", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", layer: 2,
      at: 2, dur: 4, x: 0.8, y: 0.8, w: 0.25, opacity: 1, kfEase: "linear",
      kf: { shake: [[0, 0], [2, 0]], blur: [[0, 0], [2, 10]], x: [[0, 0.8], [2, 0.7]] } }];
    const cam = st.overlays[0];
    stToggleOverlayPreset(cam, "cameraShake");
    stToggleOverlayPreset(cam, "monochrome");
    const stored = JSON.parse(JSON.stringify(stWriteProject(st)));
    st = stMigrate(stReadProjectEffects(stored));
  `);
  assert.equal(run("stored.overlays[0].effect.type"), "overlay-adjustment");
  assert.equal(run("stored.v"), 7);
  assert.equal(run("stored.overlays[0].activePresets.join(',')"), "cameraShake,monochrome");
  assert.equal(run("stored.overlays[0].webcamOf"), "game");
  assert.equal(run("st.clips[0].fx.shake"), 0);
  assert.equal(run("st.clips[0].fx.blur"), 0);
  const preview = JSON.parse(run("JSON.stringify(stOvFxNow(st.overlays[0], 1, 1080, 480))"));
  assert.match(preview.filter, /blur\(2\.5px\).*contrast\(1\.2\).*saturate\(0\)/);
  const [, x, y] = preview.transform.match(/^translate\(([-\d.]+)px, ([-\d.]+)px\)/);
  near(Number(x), 0.8 * 480 * 0.035 * (Math.sin(31) + 0.5 * Math.sin(53)));
  near(Number(y), 0.8 * 480 * 0.035 * (Math.sin(27) + 0.5 * Math.sin(47)));
  const overlay = JSON.parse(run("JSON.stringify(stBuildSpec('QA', 'yt1080').overlays[0])"));
  assert.equal(overlay.sat, 0);
  assert.equal(overlay.contrast, 1.2);
  assert.equal(overlay.kfEase, "linear");
  assert.equal(overlay.shake, 0.8);
  assert.equal(overlay.kf.shake, undefined);
  assert.equal(run("st.overlays[0].kf.shake[1][1]"), 0);
  assert.deepEqual(overlay.kf.blur, [[0, 0], [2, 10]]);
  assert.deepEqual(overlay.kf.x, [[0, 0.8], [2, 0.7]]);
});

test("clipped webcam exports retain the authored fade and opacity keyframes", () => {
  const { run } = loadStudio({ clips: [clip("game", 7)] });
  run(`
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", layer: 2,
      at: 1, dur: 8, fadeOut: 4, opacity: 0, kf: { opacity: [[0, 0], [4, 1]] } }];
  `);
  near(run("kfAt(st.overlays[0], 'opacity', 1)"), 0.0625);
  const overlay = JSON.parse(run("JSON.stringify(stBuildSpec('QA', 'yt1080').overlays[0])"));
  assert.equal(overlay.dur, 6);
  assert.equal(overlay.duration, 8);
  assert.equal(overlay.fadeOut, 4);
  assert.equal(overlay.opacity, 0);
  assert.deepEqual(overlay.kf.opacity, [[0, 0], [4, 1]]);
});

test("clip zoom follows the requested source time while the preview decoder is seeking", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  const crop = run(`
    const el = () => ({ style: {}, classList: { add() {} } });
    const nodes = {
      "#stStage": { clientWidth: 1920, clientHeight: 1080 },
      "#stSplit0": el(), "#stGrain0": el(), "#stBarT0": el(), "#stBarB0": el(),
      "#stPix0": el(), "#stVig0": el(),
    };
    $ = (key) => nodes[key];
    stFilterFor = () => "none";
    stFxCanvas = () => {};
    const slot = { k: 0, v: { ...el(), videoWidth: 1920, videoHeight: 1080, currentTime: 0 }, box: el() };
    const sourceClip = stClipDefaults(st.clips[0]);
    sourceClip.kf = { zoom: [[0, 1], [4, 2]] };
    stFrame(slot, sourceClip, 4, { z: 1.5, ox: 0, oy: 0 });
    slot.map.cw;
  `);
  near(crop, 640);
});

test("webcam FX blocks stack independently and survive project save and export", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.overlays = [{ id: "facecam", webcamOf: "game", src: "cam.mp4", kind: "video", layer: 2, at: 0, dur: 8 }];
    st.fxr = [
      { ...ST_FXR0, at: 1, dur: 4, rampIn: 0, rampOut: 0, blur: 0.2, shake: 0.4 },
      { ...ST_FXR0, targetOverlay: "facecam", at: 1, dur: 4, rampIn: 0, rampOut: 0, blur: 0.4, vhs: 0.6, zoom: 1.5 },
      { ...ST_FXR0, targetOverlay: "facecam", at: 1, dur: 4, rampIn: 0, rampOut: 0, blend: "mix", blur: 1,
        kf: { strength: [[0, 0], [2, 1]], lightFlash: [[0, 0], [2, 1]] }, kfEase: "linear" },
    ];
    const webcamProject = JSON.parse(JSON.stringify(stWriteProject(st)));
    st = stMigrate(stReadProjectEffects(webcamProject));
    const baseClip = st.clips[0];
    const gameplay = stEffClip(baseClip, 2);
    const webcam = stEffClip(baseClip, 2, "facecam");
  `);
  assert.equal(run("webcamProject.v"), 6);
  near(run("gameplay.c.fx.blur"), 0.2);
  near(run("gameplay.c.fx.vhs"), 0);
  near(run("webcam.c.fx.blur"), 0.7);
  near(run("webcam.c.fx.vhs"), 0.6);
  near(run("webcam.c.fx.shake"), 0);
  near(run("webcam.c.fx.lightFlash"), 0.25);
  near(run("webcam.zoom"), 1.5);
  near(run("stEffClip(baseClip, 5, 'facecam').zoom"), 1);
  const spec = JSON.parse(run("JSON.stringify(stBuildSpec('QA', 'yt1080'))"));
  assert.equal(spec.overlays[0].id, "facecam");
  assert.deepEqual(spec.fxRegions.map((r) => r.targetOverlay), [undefined, "facecam", "facecam"]);
  assert.deepEqual(spec.fxRegions[2].kf.strength, [[0, 0], [2, 1]]);
});

test("Soft focus toggles off after reopening and restores base adjustments and keys", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", at: 0, dur: 8,
      bright: 0.85, contrast: 1.12, blur: 1, sat: 0.8, kf: { blur: [[0, 1], [2, 3]], x: [[0, 0.5]] } }];
    stToggleOverlayPreset(st.overlays[0], "monochrome");
    stToggleOverlayPreset(st.overlays[0], "softFocus");
    st = stMigrate(stReadProjectEffects(stWriteProject(st)));
  `);
  assert.equal(run("stOvFxNow(st.overlays[0], 1, 1080, 400).filter"), "blur(2.5px) brightness(1.08) contrast(0.92) saturate(0)");
  assert.equal(run("stBuildSpec('QA', 'yt1080').overlays[0].kf.blur"), undefined);

  run("stToggleOverlayPreset(st.overlays[0], 'softFocus')");
  assert.equal(run("stOvFxNow(st.overlays[0], 1, 1080, 400).filter"), "blur(1px) brightness(0.85) contrast(1.2) saturate(0)");
  run("stToggleOverlayPreset(st.overlays[0], 'monochrome')");
  const restored = JSON.parse(run("JSON.stringify(stBuildSpec('QA', 'yt1080').overlays[0])"));
  assert.equal(restored.contrast, 1.12);
  assert.equal(restored.sat, 0.8);
  assert.deepEqual(restored.kf, { blur: [[0, 1], [2, 3]], x: [[0, 0.5]] });
});

test("a legacy Soft focus match can be switched off without touching other adjustments", () => {
  const { run } = loadStudio();
  run(`
    const oldCam = { blur: 5, bright: 1.08, contrast: 0.92, sat: 0.8, borderW: 0.03 };
    stToggleOverlayPreset(oldCam, "softFocus");
  `);
  assert.equal(run("stOvFxNow(oldCam, 0, 1080, 400).filter"), "saturate(0.8)");
  assert.equal(run("oldCam.borderW"), 0.03);
});

test("webcam masks use the overlay bounds, stay local, and retain timeline timing on export", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", at: 2, dur: 3 }];
    stChanged = () => {};
    stSeek = (t) => { stUi.t = t; };
    toast = () => {};
    stAddCensor("pixel", 0, st.overlays[0]);
    const local = st.fxr[0];
    local.kf = { x: [[0, 0.4], [2, 0.5]] };
    stAddCensor("black", 1);
    const saved = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(saved));
    const paints = [];
    const overlay = {
      clientWidth: 320, clientHeight: 180, hidden: false,
      classList: { contains: () => overlay.hidden },
      querySelector: (selector) => selector === "video" ? { videoWidth: 1920, videoHeight: 1080 } : null,
      append() {},
    };
    stUi.ovEls.set("cam", overlay);
    $ = (name) => name === "#stStage" ? { clientWidth: 1920, clientHeight: 1080 } : {};
    h = () => ({});
    stPaintCensorLayer = (_, masks, t, w, h) => paints.push([masks.map((mask) => mask.censor), w, h]);
    stDrawCensors(2.5);
    overlay.hidden = true;
    stDrawCensors(2.5);
  `);
  assert.equal(run("saved.v"), 8);
  assert.deepEqual(JSON.parse(run("JSON.stringify(paints)")), [
    [["black"], 1920, 1080], [["pixel"], 320, 180], [["black"], 1920, 1080],
  ]);
  const spec = JSON.parse(run("JSON.stringify(stBuildSpec('QA', 'yt1080'))"));
  assert.equal(spec.censors[0].targetOverlay, "cam");
  assert.equal(spec.censors[0].start, 2);
  assert.equal(spec.censors[0].end, 5);
  assert.deepEqual(spec.censors[0].kf.x, [[0, 0.4], [2, 0.5]]);
  assert.equal(spec.censors[1].targetOverlay, undefined);
});

test("clip Smoothness is visible only on the Speed tab", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  const visible = run(`
    let bar;
    const panel = (textContent) => ({
      hidden: false,
      querySelector: () => ({ textContent }),
      classList: { contains: () => false, toggle(_, hidden) { this.owner.hidden = hidden; } },
      after: (node) => { bar = node; },
    });
    const panels = ["Clip", "Speed", "Smoothness", "Color"].map(panel);
    for (const p of panels) p.classList.owner = p;
    h = (tag, attrs, ...kids) => tag === "button"
      ? { dataset: { t: attrs["data-t"] }, click: attrs.onclick, classList: { toggle() {} } }
      : { querySelectorAll: () => kids.flat() };
    stClipTabs({ children: panels });
    JSON.stringify(bar.querySelectorAll("button").map((button) => {
      button.click();
      return [button.dataset.t, !panels[2].hidden];
    }));
  `);
  assert.deepEqual(JSON.parse(visible), [["clip", false], ["speed", true], ["color", false], ["fx", false]]);
});

test("animated presets fit the webcam's timeline interval and can be bypassed without losing keys", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", at: 2, dur: 1 }];
    stPush = () => {};
    stChanged = () => {};
    stDropPreset("Impact punch", 0, null, "Animated", "cam");
    const effect = st.fxr[0];
    const camPeak = stEffClip(st.clips[0], 2.12, "cam").zoom;
    const gamePeak = stEffClip(st.clips[0], 2.12).zoom;
  `);
  near(run("camPeak"), 1.28);
  near(run("gamePeak"), 1);
  near(run("effect.at"), 2);
  near(run("effect.dur"), 1);
  assert.equal(run("stBuildSpec('QA', 'yt1080').fxRegions[0].targetOverlay"), "cam");
  run(`
    effect.bypassed = true;
    const saved = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(saved));
  `);
  assert.equal(run("saved.v"), 9);
  near(run("stEffClip(st.clips[0], 2.12, 'cam').zoom"), 1);
  assert.equal(run("stBuildSpec('QA', 'yt1080').fxRegions.length"), 0);
  run("st.fxr[0].bypassed = false");
  near(run("stEffClip(st.clips[0], 2.12, 'cam').zoom"), 1.28);
  assert.deepEqual(JSON.parse(run("JSON.stringify(st.fxr[0].kf.zoom)")), [[0, 1], [0.12, 1.28], [0.65, 1]]);
});

test("range export retains original timeline offsets and looping wraps at the range end", () => {
  const { run } = loadStudio({ clips: [clip("game", 10)] });
  run(`
    stUi.rangeProject = st;
    stUi.reviewRange = { start: 5, end: 3 };
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", at: 2, dur: 5 }];
    st.fxr = [{ ...ST_FXR0, at: 2, dur: 5, shake: 0.4 }];
    const range = stSelectedRange();
    const spec = stBuildSpec("QA", "yt1080", range);
    const full = stBuildSpec("QA", "yt1080");
    stPlace = () => {};
    stFollow = () => {};
    stSession = {};
    stUi.playing = stUi.loopRange = true;
    stUi.t0 = 3;
    stUi.clock0 = 0;
    globalThis.performance = { now: () => 2250 };
    globalThis.requestAnimationFrame = () => 123;
    stTick();
  `);
  assert.equal(run("spec.rangeStart"), 3);
  assert.equal(run("spec.rangeEnd"), 5);
  assert.equal(run("spec.overlays[0].at"), 2);
  assert.equal(run("spec.fxRegions[0].start"), 2);
  assert.equal(run("full.rangeStart"), undefined);
  near(run("stUi.t"), 3.25);
  assert.equal(run("stUi.clock0"), 2250);
});

test("vertical crop follows a source point and reverse corrections use the displayed source time", () => {
  const { run } = loadStudio({ clips: [{ ...clip("game", 10), reverse: true }] });
  near(run("stReframePan(0.5, 0.5, 1920, 1080, 1)[0]"), 0.5);
  near(run("stReframePan(0.8, 0.5, 1920, 1080, 1)[0]"), (0.8 * 1920 - 303.75) / (1920 - 607.5));
  near(run("stReframePan(0.01, 0.99, 1920, 1080, 1)[0]"), 0);
  near(run("stUi.t = 2; stItemLt('clip', st.clips[0])"), 8);
  near(run("kfTimes('clip', { ...st.clips[0], kf: { panX: [[8, 0.4]] } })[0]"), 2);
});

test("per-effect keys independently animate a stack and export without collapsing its channels", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.fxr = [
      { ...ST_FXR0, at: 0, dur: 4, rampIn: 0, rampOut: 0, glitch: 0.8 },
      { ...ST_FXR0, at: 0, dur: 4, rampIn: 0, rampOut: 0, blend: "mix",
        strength: 0.5, kfEase: "linear", kf: { glitch: [[0, 1], [2, 0]], glow: [[0, 0], [2, 0.8]] } },
    ];
    const animated = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(animated));
    const middle = stEffClip(st.clips[0], 1).c.fx;
    const end = stEffClip(st.clips[0], 2).c.fx;
    const spec = stBuildSpec("QA", "yt1080");
  `);
  assert.equal(run("animated.v"), 10);
  near(run("middle.glitch"), 0.65);
  near(run("middle.glow"), 0.2);
  near(run("end.glitch"), 0.4);
  near(run("end.glow"), 0.4);
  assert.deepEqual(JSON.parse(run("JSON.stringify(spec.fxRegions[1].kf.glitch)")), [[0, 1], [2, 0]]);
});

test("the monitored stereo mix respects the limiter ceiling and reports input clipping", () => {
  const file = readFileSync(join(__dirname, "../app/src/studio-audio-worklet.js"), "utf8");
  let processor;
  const messages = [];
  vm.runInNewContext(file, {
    sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage: (peaks) => messages.push([...peaks]) }; },
    registerProcessor: (_, implementation) => { processor = implementation; },
  });
  const monitor = new processor();
  const length = 4096;
  const inputs = [
    [new Float32Array(length).fill(0.8), new Float32Array(length).fill(0.4)],
    [new Float32Array(length).fill(0.7)],
    [],
  ];
  const [left, right] = [new Float32Array(length), new Float32Array(length)];
  monitor.process(inputs, [[left, right]], { ceiling: [0.75] });
  near(left[0], 0.75);
  assert.ok(Math.abs(right[0] - 0.55) < 1e-6);
  assert.ok(messages[0][3] > 1);
  near(messages[0][4], 0.75);

  monitor.process(inputs, [[left, right]], { ceiling: [0] });
  near(left[0], 1.5);
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  assert.equal(run("stBuildSpec('QA', 'yt1080').limiterDb"), undefined);
  run("st.masterLimiter = true; st.limiterDb = -2.5;");
  assert.equal(run("stBuildSpec('QA', 'yt1080').limiterDb"), -2.5);
  assert.equal(run("stWriteProject(st).v"), 11);
});

test("mic ducking shares a time-based gain curve with range exports and ignores game peaks", () => {
  const { run } = loadStudio({ clips: [{ ...clip("voice", 3), vol: 100 }] });
  run(`
    stSession = {};
    st.duck = true;
    st.music.push({ id: "song", src: "song.wav", at: 0, from: 0, dur: 3, vol: 100, track: "music" });
    stUi.peaks.set("voice.mp4", { done: true, data: { rate: 50, streams: [
      new Uint8Array(150).fill(255),
      new Uint8Array(150).fill(255, 50, 65),
    ] } });
  `);
  near(run("stMicDuckGain(stMicDuckCurve(), 0.9)"), 1);
  assert.ok(run("stMicDuckGain(stMicDuckCurve(), 1.04)") > 0.3);
  assert.ok(run("stMicDuckGain(stMicDuckCurve(), 1.2)") < 0.31);
  assert.ok(run("stMicDuckGain(stMicDuckCurve(), 1.6)") < 1);
  near(run("stMicDuckGain(stMicDuckCurve(), 2)"), 1);
  const exported = run('stBuildSpec("duck", "yt1080", { start: 1.2, end: 2 })');
  assert.equal(exported.duck, false);
  near(exported.micDuckStep, 0.02);
  near(exported.micDuckGains[60] / 255, run("stMicDuckGain(stMicDuckCurve(), 1.2)"));
  run("st.mix.mic.mute = true; stUi.revision++;");
  assert.equal(run("stMicDuckCurve()"), null);
});

test("older projects retain game and voice ducking and no-mic media plays at full level", () => {
  const { run } = loadStudio({ clips: [{ ...clip("game", 2), vol: 100 }] });
  assert.equal(run('stMigrate(Object.assign(newStudio(), { duck: true })).duckSource'), "mix");
  run(`
    stSession = {};
    st.duck = true;
    st.music.push({ track: "music" });
    stUi.peaks.set("game.mp4", { done: true, data: { rate: 50, streams: [new Uint8Array(100).fill(255)] } });
  `);
  near(run("stMicDuckGain(stMicDuckCurve(), 1)"), 1);
  assert.equal(run("Object.keys(stMicDuckExport()).length"), 0);
});

test("custom keyframe easing survives project reload and applies to gameplay, webcam and effects", () => {
  const { run } = loadStudio({ clips: [clip("game", 4)] });
  run(`
    const curve = [0.42, 0, 0.58, 1];
    const keys = [[0, 0], [4, 1]];
    Object.assign(st.clips[0], { opacity: 0.8, kfEase: curve, kf: { opacity: keys } });
    st.overlays = [{ id: "cam", src: "cam.mp4", kind: "video", layer: 2, at: 0, dur: 4,
      kfEase: curve, kf: { opacity: keys } }];
    st.fxr = [{ id: "fx", at: 0, dur: 4, kfEase: curve, kf: { strength: keys } }];
    const saved = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(saved));
  `);
  assert.equal(run("saved.v"), 12);
  const progress = run("kfAt(st.clips[0], 'opacity', 1)");
  assert.ok(Math.abs(progress - 0.1291619) < 1e-6);
  near(run("kfAt(st.overlays[0], 'opacity', 1)"), progress);
  near(run("kfAt(st.fxr[0], 'strength', 1)"), progress);
  near(run("kfProgress(0.25, 'smooth')"), 0.0625);
  near(run("kfProgress(0.25, 'linear')"), 0.25);
  const spec = run('stBuildSpec("curves", "yt1080")');
  for (const item of [spec.segments[0], spec.overlays[0], spec.fxRegions[0]]) {
    assert.deepEqual(Array.from(item.kfEase), [0.42, 0, 0.58, 1]);
  }
  near(spec.segments[0].opacity, 0.8);
});

test("motion tracking stops at cuts and skips transition overlaps", () => {
  const { run } = loadStudio({ clips: [clip("first", 4, { type: "dissolve", dur: 0.5 }), clip("second", 4)] });
  run("const item = { at: 1, dur: 5 };");
  near(run("stTrackingWindow(item, 2, stTimes(), 1).stopAt"), 3.499);
  assert.equal(run("stTrackingWindow(item, 3.75, stTimes(), 1)"), null);
  near(run("stTrackingWindow(item, 5, stTimes(), -1).stopAt"), 4);
});

test("a tracked callout follows a moving patch, stores its keys and exports at the same positions", async () => {
  const { run } = loadStudio({ clips: [clip("game", 2)] });
  await run(`
    const stage = { clientWidth: 80, clientHeight: 50, append() {} };
    const title = { id: "callout", text: "Player", pos: "bottom", at: 0, dur: 0.5, size: 4, style: "box" };
    const h = (_, attrs, firstChild) => ({ firstChild, remove() {} });
    $ = (selector) => selector === "#stStage" ? stage : null;
    document.createElement = () => ({});
    stSession = { controller: new fixture.Controller() };
    stSlots = () => [{ v: { _map: {}, readyState: 2, removeEventListener() {} } }];
    stStop = stPush = toast = () => {};
    stSeek = (t) => { stUi.t = t; };
    stChanged = () => { stUi.revision++; };
    requestAnimationFrame = (callback) => { queueMicrotask(callback); return 0; };
    queueMicrotask = (callback) => Promise.resolve().then(callback);
    cancelAnimationFrame = clearTimeout = () => {};
    stGrab = () => {
      const W = 80, H = 50, px = new Float32Array(W * H);
      const offset = Math.round(stUi.t * 30);
      for (let y = 15; y < 25; y++) for (let x = 16; x < 26; x++)
        px[y * W + x + offset] = 120 + ((x * 97 + y * 31) % 136);
      return { W, H, px };
    };
    stTrack(title, 1, "title", { x: 0.2, y: 0.3, w: 0.125, h: 0.2 }, true);
  `);
  assert.equal(run("st.titles.length"), 1);
  assert.equal(run("stUi.tracking"), null);
  assert.equal(run("title.pos"), "custom");
  near(run('kfAt(title, "x", 0)'), 0.2625);
  assert.ok(run('kfAt(title, "x", 0.4)') > 0.39);
  const spec = run('stBuildSpec("track", "yt1080")');
  assert.equal(spec.titles[0].kfEase, "linear");
  assert.equal(spec.titles[0].pos, "custom");
  assert.equal(spec.titles[0].kf.x.length, run("title.kf.x.length"));
});

test("retracking a blur range replaces its position keys while retaining keys outside the range", () => {
  const { run } = loadStudio();
  const mask = run(`
    const mask = { box: { x: 0.2, y: 0.3, w: 0.2, h: 0.2 },
      kf: { x: [[0, 0.2], [1, 0.3], [3, 0.45]], y: [[0, 0.3], [3, 0.3]] } };
    stWriteTrackedPath(mask, "fxr", [[2, 0.55, 0.2], [1, 0.5, 0.1]], { w: 0.08, h: 0.1 });
    mask;
  `);
  assert.deepEqual(JSON.parse(JSON.stringify(mask.kf.x)), [[0, 0.2], [1, 0.5], [2, 0.55], [3, 0.45]]);
  near(mask.box.w, 0.08);
  near(mask.box.h, 0.1);
});

test("Instant Replay keeps its source moment and shifts downstream edits by the added timeline time", () => {
  const { run } = loadStudio({ clips: [clip("game", 8, { type: "dissolve", dur: 0.5 }), clip("next", 4)] });
  run(`
    let undoCount = 0;
    stPush = () => { undoCount++; };
    stChanged = stFollow = toast = () => {};
    st.titles = [{ id: "later", at: 7.5, dur: 1, text: "Next" }];
    st.markers = [{ t: 3 }, { t: 9 }];
    st.subWords = [{ T0: 8, T1: 8.5, w: "voice" }];
    const oldTime = stTimes().total;
    const inserted = stInsertReplay(st.clips[0], 3, 3, 0.5);
    const replay = st.clips[1];
  `);
  assert.equal(run("inserted"), true);
  assert.equal(run("undoCount"), 1);
  near(run("replay.in"), 1.2);
  near(run("replay.out"), 4.2);
  near(run("cMap(replay).v(3)"), 0.5);
  near(run("cMap(replay).v(2)"), 1);
  near(run("stTimes().start[1]"), 8);
  near(run("stTimes().tr[1]"), 0.5);
  near(run("stTimes().total - oldTime"), run("cMap(replay).dur"));
  near(run("st.titles[0].at"), run("stTimes().start[2]"));
  near(run("st.markers[0].t"), 3);
  near(run("st.markers[1].t"), run("9 + cMap(replay).dur"));
  near(run("st.subWords[0].T1"), run("8.5 + cMap(replay).dur"));
  assert.equal(run("st.titles[1].text"), "REPLAY");
  const spec = run('stBuildSpec("replay", "yt1080")');
  assert.ok(spec.titles.some((title) => title.text === "REPLAY"));
  assert.equal(spec.segments[1].ramp.length, 6);
});

test("reverse replay slows at the visible moment and locked downstream tracks prevent insertion", () => {
  const { run } = loadStudio({ clips: [{ ...clip("game", 8), reverse: true }, clip("next", 3)] });
  const replay = run("stReplayWindow(st.clips[0], 6, 3, 0.5)");
  near(replay.start + replay.end - 6, replay.ramp[2][0] + 0.18);
  near(run("stReplaySource(2).source"), 6);
  run('toast = () => {}; stPush = () => { throw Error("unexpected edit"); }; st.trackLocks.title = true;');
  assert.equal(run("stInsertReplay(st.clips[0], 6, 3, 0.5)"), false);
  assert.equal(run("st.clips.length"), 2);
});

test("saved layouts use the destination webcam and preserve separate project inputs and caption words", () => {
  const { run } = loadStudio({ clips: [clip("old-game", 6)] });
  run(`
    const legacy = st;
    S.ui = { showInputs: true, inputsPos: { x: 0.01, y: 0.02, s: 1 } };
    iovPos = () => S.ui.inputsPos;
    inputsPlacement = (p = iovPos()) => ({ inputsX: p.x, inputsY: p.y, inputsScale: p.s });
    stPush = stChanged = stSyncCanvasControls = stAttachWebcams = () => {};
    st.overlays = [{ id: "old-cam", src: "old-camera.mp4", webcamOf: "old-game",
      x: 0.7, y: 0.2, w: 0.3, at: 0, dur: 6, layer: 2 }];
    st.inputsPos = { x: 0.2, y: 0.05, s: 0.85 };
    st.subStyle.y = 0.62;
    const saved = stCaptureLayout();
    st = stMigrate(newStudio());
    st.clips = [stClipDefaults({ id: "new-game", src: "new-game.mp4", in: 0, out: 4, speed: 1 })];
    st.overlays = [{ id: "new-cam", kind: "video", src: "new-camera.mp4", webcamOf: "new-game", at: 1, dur: 3, layer: 2 },
      { id: "logo", kind: "image", src: "logo.png", at: 0, dur: 4, layer: 3 }];
    st.subs = [{ id: "line", at: 1, dur: 2, words: [{ a: 0, b: 1, w: "New words" }] }];
    stApplyLayout(saved);
    const restored = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(restored));
  `);
  assert.doesNotMatch(run("JSON.stringify(saved)"), /old-camera|old-game/);
  assert.equal(run("restored.v"), 13);
  const spec = run('stBuildSpec("new", "yt1080")');
  assert.equal(spec.overlays[0].src, "new-camera.mp4");
  near(spec.overlays[0].x, 0.7);
  near(spec.overlays[0].at, 1);
  near(spec.inputsX, 0.2);
  near(run("S.ui.inputsPos.x"), 0.01);
  near(run("st.subStyle.y"), 0.62);
  assert.equal(run("st.subs[0].words[0].w"), "New words");
  run("stApplyLayout(ST_LAYOUT_PRESETS[2].data)");
  assert.deepEqual(Array.from(run('stBuildSpec("clean", "yt1080").overlays'), (o) => o.id), ["logo"]);
  assert.equal(run('stBuildSpec("clean", "yt1080").inputs'), false);
  assert.equal(run("st.overlays.length"), 2);
  run("stApplyLayout(ST_LAYOUT_PRESETS[1].data)");
  assert.equal(run("st.preset"), "shorts");
  assert.equal(run('stBuildSpec("vertical", st.preset).aspect'), "9:16");
  assert.equal(run("stVisibleOverlays().length"), 2);
});

test("a camera attached after layout application inherits that layout and keeps its recorded offset", async () => {
  const { run } = loadStudio({ clips: [clip("next", 5)] });
  await run(`
    clips.push({ path: "next.mp4", webcam: { path: "next-cam.mp4", offset: 0.4 } });
    stSession = { controller: new fixture.Controller() };
    stPush = stChanged = stScheduleSave = toast = () => {};
    probeMedia = async () => ({ dur: 4, w: 1920, h: 1080 });
    st.layoutWebcam = false;
    (async () => {
      await stAttachWebcams();
      if (st.overlays.length) throw new Error("Clean layout attached a camera");
      st.layoutWebcam = ST_LAYOUT_PRESETS[1].data.webcam;
      await stAttachWebcams();
    })();
  `);
  assert.equal(run("st.overlays.length"), 1);
  assert.equal(run("st.overlays[0].src"), "next-cam.mp4");
  near(run("st.overlays[0].at"), 0.4);
  near(run("st.overlays[0].w"), 0.42);
  near(run("st.overlays[0].y"), 0.16);
});

test("SRT parsing retains Unicode and line breaks while reporting malformed cues", () => {
  const { run } = loadStudio();
  const input = "\uFEFF1\r\n00:00:00,500 --> 00:00:02,000\r\n<i>こんにちは</i>\r\nSecond line\r\n\r\n2\r\n00:00:07,000 --> 00:00:06,000\r\nInvalid";
  const result = JSON.parse(run(`JSON.stringify(stParseSrt(${JSON.stringify(input)}))`));
  assert.deepEqual(result, { cues: [{ start: 0.5, end: 2, text: "こんにちは\nSecond line" }], skipped: 1 });
});

test("selected-range SRT export clips both edges, starts at zero and only omits subtitle titles", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.subs = [
      { at: 1, dur: 2, plain: true, words: [{ w: "First\\nline", a: 0, b: 1 }] },
      { at: 4, dur: 2, plain: true, words: [{ w: "Last line", a: 0, b: 1 }] },
      { at: 7, dur: 1, plain: true, words: [{ w: "Outside", a: 0, b: 1 }] },
    ];
    st.titles = [{ at: 2, dur: 2, text: "REPLAY" }];
    const range = { start: 2, end: 5 };
  `);
  const spec = run("stBuildSpec('range', 'yt1080', range, 'srt')");
  assert.equal(spec.subtitleSrt, "1\n00:00:00,000 --> 00:00:01,000\nFirst\nline\n\n2\n00:00:02,000 --> 00:00:03,000\nLast line\n");
  assert.deepEqual(Array.from(spec.titles, (title) => title.text), ["REPLAY"]);
  const both = run("stBuildSpec('range', 'yt1080', range, 'both')");
  assert.equal(both.subtitleSrt, spec.subtitleSrt);
  assert.equal(both.titles[0].text, "First\nline");
  assert.equal(both.titles[0].hlStart, undefined);
  assert.equal(run("stBuildSpec('range', 'yt1080', range).subtitleSrt"), undefined);
});

test("multicam switches stay editable during playback and export with project-relative timing", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    stPush = stScheduleSave = stPlace = () => {};
    stUi.playing = true;
    st.overlays = [{ id: "cam", webcamOf: "game", src: "cam.mp4", kind: "video", at: 1, dur: 5, layer: 2 }];
    stWriteCameraCut(1.2504, 1);
    stUi.t = 2.5;
    stSwitchCamera(2);
    stWriteCameraCut(4, 3);
    stWriteCameraCut(4, 3);
    const cut = st.cameraCuts[1];
    stWriteCameraCut(2.75, 2, cut);
    const savedCameraProject = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(savedCameraProject));
  `);
  assert.equal(run("savedCameraProject.v"), 14);
  assert.equal(run("stUi.playing"), true);
  assert.equal(run("st.cameraCuts.length"), 3);
  assert.equal(run("stCameraModeAt(0.9)"), 3);
  assert.equal(run("stCameraModeAt(2.5)"), 1);
  assert.equal(run("stCameraModeAt(2.75)"), 2);
  assert.equal(run("stCameraModeAt(4)"), 3);
  assert.equal(run("stCameraAt(stVisibleOverlays(), 7)"), null);
  const spec = run("stBuildSpec('multi', 'yt1080', { start: 3, end: 5 })");
  assert.equal(spec.cameraCuts[1].t, 2.75);
  assert.equal(spec.overlays[0].webcam, true);
});

test("a linked webcam follows the source through reorder and trims without showing out-of-range footage", () => {
  const { run } = loadStudio({ clips: [clip("game", 8), clip("other", 4)] });
  run(`
    const game = st.clips[0];
    const cam = { id: "camera", webcamOf: "game", srcDur: 5, camOff: 1, at: 1, from: 0, dur: 5,
      kf: { x: [[2, 0.7]] }, layer: 2 };
    st.overlays = [cam];
    st.clips.reverse();
    stSyncWebcams();
  `);
  near(run("cam.at"), 5);
  run("game.in = 2; stSyncWebcams();");
  near(run("cam.at"), 4);
  near(run("cam.from"), 1);
  near(run("cam.kf.x[0][0]"), 1);
  run("game.in = 7; stSyncWebcams();");
  near(run("cam.dur"), 0);
  run("game.in = 0; stSyncWebcams();");
  near(run("cam.dur"), 5);
  near(run("cam.kf.x[0][0]"), 2);
});

test("webcam splits stay linked, while an unlinked webcam survives independent edits and relinks to its recorded offset", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    stPush = () => {};
    stChanged = () => stSyncWebcams();
    const cam = { id: "camera", webcamOf: "game", srcDur: 8, camOff: 0, at: 0, from: 0, dur: 8, layer: 2 };
    st.overlays = [cam];
    stSplitAt("clip", "game", 3);
    const right = st.overlays[1];
    stToggleWebcamLink(right);
    right.at = 2;
    st.clips[0].out = 2;
    stSyncWebcams();
    const independent = stWriteProject(st);
  `);
  near(run("cam.dur"), 2);
  near(run("right.from"), 3);
  near(run("right.at"), 2);
  assert.equal(run("independent.v"), 15);
  run("stToggleWebcamLink(right);");
  assert.equal(run("stWebcamLinked(right)"), true);
  near(run("right.at"), 2);
  near(run("right.dur"), 5);
  run("st.clips[0].out = 1; stSyncWebcams();");
  near(run("right.at"), 1);
});

test("audio censors stack per bus and export independently of visual effects", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    stPush = stChanged = toast = () => {};
    stUi.reviewRange = { start: 1, end: 3 };
    stUi.rangeProject = st;
    stAddAudioCensor("bleep");
    st.fxr.push({ at: 2, dur: 0.5, audioCensor: { mode: "mute", bus: "music", level: 50 } });
    st.fxr.push({ at: 2, dur: 1, bypassed: true, audioCensor: { mode: "mute", bus: "game", level: 0 } });
    const saved = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(saved));
  `);
  near(run("stAudioCensorAt(0.99).mask"), 0);
  near(run("stAudioCensorAt(2.25).mask"), 6);
  near(run("stAudioCensorAt(2.25).tone"), 0.18);
  near(run("stAudioCensorAt(3).mask"), 0);
  assert.equal(run("saved.v"), 17);
  const spec = run("stBuildSpec('censor', 'yt1080', { start: 2, end: 5 })");
  assert.equal(spec.fxRegions.length, 0);
  assert.equal(spec.audioCensors.length, 2);
  assert.equal(spec.audioCensors[0].bus, "mic");
  near(spec.audioCensors[0].start, 1);
  near(spec.audioCensors[0].end, 3);
});

test("track volume automation is independent of the master and keeps project time in range exports", () => {
  const { run } = loadStudio({ clips: [clip("game", 8)] });
  run(`
    st.mix.game.vol = 80;
    st.mix.game.points = [[2, 0.5], [4, 1.5]];
    st.mix.mic.points = [[1, 0.25]];
    st.masterVolume = 60;
    const saved = stWriteProject(st);
    st = stMigrate(stReadProjectEffects(saved));
  `);
  near(run("stBusAt('game', 1)"), 0.6);
  near(run("stBusAt('game', 3)"), 0.8);
  near(run("stBusAt('game', 5)"), 1.2);
  near(run("stBusAt('mic', 3)"), 0.25);
  near(run("stMasterGain()"), 0.6);
  assert.equal(run("saved.v"), 18);
  const spec = run("stBuildSpec('volume', 'yt1080', { start: 3, end: 6 })");
  assert.equal(spec.masterVolume, 60);
  assert.equal(spec.gameVolume, 80);
  assert.equal(spec.audioAutomation.game[0][0], 2);
  assert.equal(spec.audioAutomation.mic[0][1], 0.25);
});

test("mic preview follows its own gain and source time, and pauses with the source video", () => {
  const { run } = loadStudio();
  run(`
    stSession = {};
    stMicPreviewFile = (source) => source === 'two.mp4' ? 'mic.mp4' : null;
    globalThis.convertFileSrc = (src) => src;
    globalThis.Audio = class {
      dataset = {};
      readyState = 1;
      paused = true;
      duration = 9;
      play() { this.paused = false; return Promise.resolve(); }
      pause() { this.paused = true; }
      load() {}
      removeAttribute() {}
    };
    const videoSlot = { k: 0, v: { playbackRate: 0.5, preservesPitch: true } };
    st.masterVolume = 50;
    stSyncMicPreview(videoSlot, 'two.mp4', 2, 0.6, true);
    const micPlayer = stSession.micPlayers[0];
  `);
  near(run("micPlayer.currentTime"), 2);
  near(run("micPlayer.playbackRate"), 0.5);
  near(run("micPlayer.volume"), 0.3);
  assert.equal(run("micPlayer.paused"), false);
  run("stSyncMicPreview(videoSlot, 'two.mp4', 4, 0, false)");
  assert.equal(run("micPlayer.paused"), true);
  run("stSyncMicPreview(videoSlot, 'game-only.mp4', 0, 1, true)");
  assert.equal(run("stSession.micPlayers[0]"), null);
});

test("audio scrub bursts stop at the latest requested pointer position", () => {
  const { run } = loadStudio({ clips: [clip("voice", 8)] });
  run(`
    let now = 1000;
    globalThis.performance = { now: () => now };
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    stSession = {};
    stPlace = stKfRefresh = () => {};
    stUi.scrubAudioEnabled = true;
    stScrubTo(2);
    now = 1020;
    stScrubTo(3);
  `);
  assert.equal(run("stUi.playing"), true);
  near(run("stUi.audioScrub.at"), 3);
  run("now = 1140; stTick()");
  assert.equal(run("stUi.playing"), false);
  near(run("stUi.t"), 3);
});

test("a voiceover take follows the Mic bus and lowers game and music under it in preview and export", () => {
  const { run } = loadStudio({ clips: [clip("first", 6), clip("second", 6)] });
  run(`st.music.push({ id: "song", src: "song.mp3", name: "Song", track: "music", at: 0, from: 0, srcDur: 60, dur: 12, vol: 80, fadeIn: 0, fadeOut: 0 });
       st.music.push({ id: "vo", src: "vo.wav", name: "Take 1", track: "voice", at: 3, from: 0, srcDur: 4, dur: 4, vol: 100, fadeIn: 0, fadeOut: 0 });
       st.voiceDuck = 35; stUi.revision++;`);
  const spec = run("stBuildSpec('QA', 'yt1080')");
  const take = spec.audio.find((a) => a.track === "voice");
  assert.ok(take, "the take is exported on its own track");
  assert.ok(spec.voiceDuckGains.length > 10 && spec.voiceDuckStep >= 0.02);
  // no waveform yet (no recorder in the test): the whole take lowers the game and music
  near(run("stVoiceDuckGain(0)"), 1);
  assert.ok(Math.abs(run("stVoiceDuckGain(5)") - 0.35) < 0.01);
  assert.ok(run("stVoiceDuckGain(11.9)") > 0.99, "back to full level after the take");
  // the preview curve is the same one the export gets
  const i = Math.round(5 / spec.voiceDuckStep);
  assert.ok(Math.abs(spec.voiceDuckGains[i] / 255 - run("stVoiceDuckGain(5)")) < 0.01);
  // turning it off (100%) sends nothing
  run("st.voiceDuck = 100; stUi.revision++;");
  assert.equal(run("stBuildSpec('QA', 'yt1080')").voiceDuckGains, undefined);
});

test("music ducking under the clip mic ignores voiceover takes, and takes stay on the Voice track", () => {
  const { run } = loadStudio({ clips: [clip("first", 6)] });
  run(`st.duck = true; st.duckSource = "mic";
       st.music.push({ id: "vo", src: "vo.wav", name: "Take 1", track: "voice", at: 0, from: 0, srcDur: 4, dur: 4, vol: 100, fadeIn: 0, fadeOut: 0 });`);
  assert.equal(run("stMicDuckCurve()"), null);
  assert.equal(run("stTrackFits({ track: 'voice' }, 'music')"), false);
  assert.equal(run("stTrackFits({ track: 'music' }, 'voice')"), false);
  assert.equal(run("stTrackFits({ track: 'music' }, 'sfx')"), true);
  assert.equal(run("stTrackFits({ track: 'voice' }, 'voice')"), true);
});

test("montage moments merge nearby kills and score multi-kills higher", async () => {
  const { run } = loadStudio();
  run(`probeMedia = async () => ({ dur: 30, w: 16, h: 9 });
       clips.push({ path: "a.mp4", name: "a", events: [{ t: 5, type: "kill" }, { t: 6.5, type: "kill" }, { t: 20, type: "kill" }, { t: 25, type: "mark" }] });`);
  const parts = await run(`stHighlightParts([{ path: "a.mp4", name: "a" }], { kills: true, marks: false, before: 2, after: 1 })`);
  assert.equal(parts.length, 2);
  assert.deepEqual([parts[0].a, parts[0].b, parts[0].score], [3, 7.5, 2]);
  assert.deepEqual([parts[1].a, parts[1].b, parts[1].score], [18, 21, 1]);
  const withMarks = await run(`stHighlightParts([{ path: "a.mp4", name: "a" }], { kills: true, marks: true, before: 2, after: 1 })`);
  assert.equal(withMarks.length, 3);
});

test("a montage builds up to the best moment, cuts on the song's beat and fits the song", async () => {
  const { run } = loadStudio();
  // a 20 s song at 120 BPM: a sharp hit every half second in a 50-per-second waveform
  run(`probeMedia = async () => ({ dur: 30, w: 16, h: 9 });
       probeDur = async () => 20;
       const wave = new Uint8Array(1000).map((_, i) => (i % 25 === 0 ? 255 : 20));
       stPeaks = () => ({ rate: 50, streams: [wave] });
       stChanged = () => { stUi.revision++; }; stAttachWebcams = () => {}; toast = () => {}; stStop = () => {}; globalThis.performance ??= { now: () => Date.now() };
       for (const [path, kills] of [["one.mp4", [5]], ["three.mp4", [5, 6, 7]], ["two.mp4", [5, 6]], ["one-b.mp4", [9]], ["one-c.mp4", [12]], ["two-b.mp4", [4, 5]]])
         clips.push({ path, name: path, modified: clips.length, events: kills.map((t) => ({ t, type: "kill" })) });`);
  const made = await run(`stBuildMontage({ from: "all", marks: false, before: 2, after: 1.2, order: "build", every: 2, style: "hype", fit: true,
    song: { src: "song.mp3", name: "Song" } }, clips.map((c) => ({ path: c.path, name: c.name })), () => {})`);
  assert.equal(made, true);
  const total = run("stTotal()");
  assert.ok(total <= 20 + 0.05, "fits the song: " + total);
  assert.equal(run("st.clips[st.clips.length - 1].src"), "three.mp4", "the triple kill comes last");
  // every switch between clips lands on a 2-beat (1 s) grid
  const cuts = run("(() => { const L = stTimes(); return st.clips.slice(0, -1).map((c, i) => L.start[i] + L.dur[i] - L.tr[i]); })()");
  for (const t of cuts) assert.ok(Math.abs(t - Math.round(t)) < 0.03, "cut at " + t + " is on the beat");
  const song = run("st.music.find((m) => m.track === 'music')");
  assert.ok(song.pulse > 0 && song.pulseEvery === 2);
  near(song.dur, Math.min(20, total));
  assert.equal(run("stUi.undo.length"), 1, "one undo step takes the whole montage back");
});
