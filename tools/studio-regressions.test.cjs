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
