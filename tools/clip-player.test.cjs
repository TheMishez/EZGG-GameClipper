const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("library playback waits for the auto-clip guard and clears it after releasing media", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../app/src/main.js"), "utf8");
  const start = source.indexOf("let playerGuard =");
  const end = source.indexOf("function drawTrim()", start);
  const calls = [];
  let ready;
  const element = {
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    pause() {},
    removeAttribute() {},
    load() {},
  };
  const video = {
    ...element,
    play() { calls.push("play"); return Promise.resolve(); },
    load() { calls.push("release"); },
  };
  const context = vm.createContext({
    video, camPip: element, clipsMemoryMode: false, current: null,
    $: () => element, attachPlayerOverlay() {}, convertFileSrc: (file) => file,
    invoke(name, { open }) {
      assert.equal(name, "clip_player_open");
      calls.push(open ? "suppress" : "resume");
      if (open) return new Promise((resolve) => { ready = resolve; });
    },
  });
  vm.runInContext(source.slice(start, end), context);

  const playback = context.openPlayer({ path: "clip.mp4" });
  await Promise.resolve();
  assert.deepEqual(calls, ["suppress"]);
  ready();
  await playback;
  assert.deepEqual(calls, ["suppress", "play"]);
  context.closePlayer();
  await vm.runInContext("playerGuard", context);
  assert.deepEqual(calls, ["suppress", "play", "release", "resume"]);

  const interrupted = context.openPlayer({ path: "clip.mp4" });
  await Promise.resolve();
  context.closePlayer();
  ready();
  await interrupted;
  await vm.runInContext("playerGuard", context);
  assert.deepEqual(calls.slice(4), ["suppress", "release", "resume"]);
});
