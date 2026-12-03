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

test("thumbnails drain one at a time only while the library is focused", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../app/src/main.js"), "utf8");
  const start = source.indexOf("const thumbQueue =");
  const end = source.indexOf("function renderGrid()", start);
  const handlers = {};
  const pending = [];
  let focused = false;
  const document = {
    hidden: false,
    hasFocus: () => focused,
    addEventListener(name, handler) { handlers[name] = handler; },
  };
  const context = vm.createContext({
    document, window: document, convertFileSrc: (file) => file,
    rec(cmd) { return new Promise((resolve) => pending.push({ cmd, resolve })); },
  });
  vm.runInContext(source.slice(start, end), context);

  const image = () => ({ isConnected: true, classList: { remove() {} } });
  const stale = image();
  stale.isConnected = false;
  const first = image();
  const second = image();
  context.queueThumb({ path: "stale.mp4" }, stale);
  context.queueThumb({ path: "first.mp4" }, first);
  context.queueThumb({ path: "second.mp4" }, second);
  await context.nextThumb();
  assert.equal(pending.length, 0);

  focused = true;
  const firstDecode = handlers.focus();
  await context.nextThumb();
  assert.deepEqual(pending.map(({ cmd }) => cmd), ["thumb\tfirst.mp4"]);
  document.hidden = true;
  pending[0].resolve({ ok: true, thumb: "first.jpg" });
  await firstDecode;
  assert.equal(first.src, "first.jpg");
  assert.equal(pending.length, 1);

  document.hidden = false;
  const secondDecode = handlers.visibilitychange();
  assert.equal(pending[1].cmd, "thumb\tsecond.mp4");
  pending[1].resolve({ ok: true, thumb: "second.jpg" });
  await secondDecode;
  assert.equal(second.src, "second.jpg");
});

test("Refresh rescans the active folder and prunes stale selections", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../app/src/main.js"), "utf8");
  const from = source.indexOf("let clipLoadId =");
  const to = source.indexOf("function renderLibrary()", from);
  const calls = [];
  const button = { isConnected: true };
  const messages = [];
  let fail = false;
  const context = vm.createContext({
    page: "library", outDir: "old", clips: [{ path: "removed" }], libSel: new Set(["removed", "kept"]),
    invoke(name, args) {
      calls.push([name, args?.dir]);
      if (name === "output_dir") return "active";
      if (fail) throw new Error("Folder unavailable");
      return [{ path: "kept" }, { path: "new" }];
    },
    renderGrid() { calls.push(["grid"]); },
    libStorageBar() { calls.push(["storage"]); },
    toast(message) { messages.push(message); },
  });
  vm.runInContext(source.slice(from, to), context);

  const refresh = context.refreshLibrary({ currentTarget: button });
  assert.equal(button.disabled, true);
  await refresh;
  assert.deepEqual(calls, [["output_dir", undefined], ["storage"], ["list_clips", "active"], ["grid"]]);
  assert.equal(context.outDir, "active");
  assert.deepEqual([...context.clips].map((c) => c.path), ["kept", "new"]);
  assert.deepEqual([...context.libSel], ["kept"]);
  assert.equal(button.disabled, false);

  fail = true;
  await context.refreshLibrary({ currentTarget: button });
  assert.match(messages.at(-1), /Folder unavailable/);
  assert.deepEqual([...context.clips].map((c) => c.path), ["kept", "new"]);
});
