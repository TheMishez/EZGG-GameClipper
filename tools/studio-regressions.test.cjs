const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const studio = readFileSync(join(__dirname, "../app/src/studio.js"), "utf8");

function loadStudio({ clips = [], markers = [], viewport = 800 } = {}) {
  let drawCount = 0;
  const timeline = { clientWidth: viewport, scrollLeft: 0 };
  const slider = {};
  const context = vm.createContext({
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    $: (selector) => ({ "#stTl": timeline, "#stZoom": slider })[selector],
    clips: [],
    fixture: { clips, markers },
    S: {},
    exportsDir: () => "Exports/",
    inputsPlacement: () => ({}),
    get: () => undefined,
    onDraw: () => { drawCount++; },
  });
  vm.runInContext(studio, context, { filename: "studio.js" });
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
