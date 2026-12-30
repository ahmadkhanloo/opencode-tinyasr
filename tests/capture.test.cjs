const assert = require("node:assert/strict");
const { test } = require("node:test");
const createCapture = require("../capture.js");

function controlledHelper() {
  const workers = [], errors = [], timers = new Map();
  const module = {};
  require("node:vm").runInNewContext(require("node:fs").readFileSync(require.resolve("../capture.js"), "utf8"), {
    module, setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const capture = module.exports({ async RunAsync({args}) {
    assert.equal(args[0], "devices");
    return {ok:true,stdout:'[{"id":"test","name":"Mic"}]'};
  }, Spawn() {
    const w = {
      writes: [], Output: { Connect(fn) { w.emit = line => fn("stdout", line + "\n"); } },
      Exited: { Connect(fn) { w.exit = fn; } }, Kill() { w.killed = true; },
      WriteBytes(bytes) { w.writes.push(JSON.parse(Buffer.from(bytes)).op); return true; },
    };
    workers.push(w);
    return w;
  } }, "engine.exe", error => errors.push(error));
  return { capture, workers, errors, tick(delay) {
    for (const [fn, ms] of [...timers]) if (ms === delay) { timers.delete(fn); fn(); }
  } };
}

test("missing READY uses device probe, never duplicates start or opens a cancelled mic", async () => {
  const { capture, workers, errors, tick } = controlledHelper();
  const listing = capture.list();
  assert.equal(workers.length, 0);
  const cancelled = capture.start("");
  capture.cancel();
  await assert.rejects(cancelled, /cancelled/);
  tick(350);
  const [worker] = workers;
  assert.deepEqual(worker.writes, ["list"]);
  const start = capture.start("");
  worker.emit('{"event":"devices","devices":[]}');
  worker.emit("READY");
  worker.emit('{"event":"started","id":2}');
  await Promise.all([listing, start]);
  tick(1500);
  assert.deepEqual(worker.writes, ["list", "start"]);
  assert.deepEqual(errors, []);
  capture.close();
});

test("a timed-out helper is replaced on the next click and late events are ignored", async () => {
  const { capture, workers, errors, tick } = controlledHelper();
  const stalled = capture.start("");
  tick(1500);
  await assert.rejects(stalled, error => error.beforeStart === true);
  assert.ok(workers[0].killed);
  const start = capture.start("");
  workers[0].exit();
  workers[0].emit("READY");
  workers[1].emit("READY");
  workers[1].emit('{"event":"started","id":1}');
  await start;
  assert.equal(errors.length, 1);
  assert.deepEqual(workers[1].writes, ["start"]);
  capture.close();
});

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
  app.emit(JSON.stringify({ id: 1, event: "pcm", data: "01000200" }));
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


test("a launch failure is safe for host fallback", () => {
  const capture = createCapture({ Spawn() { throw new Error("unavailable"); } }, "engine.exe");
  assert.throws(() => capture.start(""), error => error.beforeStart === true);
});

test("startup enumeration never spawns the recorder", async () => {
  const { capture, workers, errors, tick } = controlledHelper();
  assert.equal((await capture.list())[0].id, "test");
  tick(1500);
  assert.equal(workers.length, 0);
  assert.deepEqual(errors, []);
});

test("an exit after start was sent cannot trigger a second recorder", async () => {
  const {capture,workers} = controlledHelper();
  const start = capture.start("");
  workers[0].emit("READY");
  workers[0].exit();
  await assert.rejects(start, error => error.beforeStart === false);
});
