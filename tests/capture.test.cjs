const assert = require("node:assert/strict");
const { test } = require("node:test");
const createCapture = require("../capture.js");

function fake() {
  let output, killed = false;
  const writes = [];
  const worker = { Output: { Connect(fn) { output = fn; } }, Exited: { Connect() {} }, WriteBytes(bytes) { writes.push(new TextDecoder().decode(bytes)); return true; }, Kill() { killed = true; } };
  const capture = createCapture({ Spawn() { return worker; } }, "engine.exe", assert.fail);
  return { capture, writes, emit(line) { output("stdout", line + "\n"); }, killed: () => killed };
}

test("capture resolves PCM only after release and end", async () => {
  const app = fake();
  const start = app.capture.start("mic", { started() {} });
  app.emit("READY");
  app.emit(JSON.stringify({ id: 1, event: "started" }));
  await start;
  const stop = app.capture.stop();
  app.emit(JSON.stringify({ id: 1, event: "pcm", data: "01000200", level: 0.2 }));
  app.emit(JSON.stringify({ id: 1, event: "released" }));
  let done = false; stop.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  app.emit(JSON.stringify({ id: 1, event: "end", bytes: 4 }));
  assert.deepEqual(Array.from(await stop), [1, 0, 2, 0]);
  assert.match(app.writes[0], /"op":"start"/);
});

test("cancel prevents a late started event from reopening a capture", async () => {
  const app = fake();
  const start = app.capture.start("");
  app.emit("READY");
  app.capture.cancel();
  await assert.rejects(start, /cancelled/);
  app.emit(JSON.stringify({ id: 1, event: "started" }));
  assert.equal(app.killed(), false);
});
