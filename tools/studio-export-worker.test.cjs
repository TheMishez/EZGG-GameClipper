const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");

const executable = join(__dirname, "../recorder/build/Release/ezgg-recorder.exe");

test("Studio export worker replies over private streams and exits on EOF", {
  skip: process.platform !== "win32" && "requires a Windows recorder build",
  timeout: 15000,
}, async (t) => {
  const child = spawn(executable, ["--studio-export-worker"], { windowsHide: true });
  const exited = once(child, "exit");
  // Observe spawn failures even if the first reply fails before we await exit.
  exited.catch(() => {});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const command = async (text) => {
    child.stdin.write(text + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, "worker closed its output before replying");
    return JSON.parse(line.value);
  };

  assert.equal((await command("export_status")).running, false);
  assert.equal((await command("export\t{}")).ok, false);
  assert.equal((await command("export_cancel")).ok, true);
  assert.equal((await command("export_status")).running, false);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});
