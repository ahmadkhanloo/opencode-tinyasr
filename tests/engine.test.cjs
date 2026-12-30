const assert = require("node:assert/strict");
const { test } = require("node:test");
const createEngine = require("../engine.js");

test("queues audio until the host publishes stdin and reuses the loaded model", () => {
  let output;
  let writable = false;
  const writes = [];
  const results = [];
  const worker = {
    Output: { Connect(listener) { output = listener; } },
    Exited: { Connect() {} },
    WriteBytes(bytes) {
      assert.equal(writable, true);
      writes.push(Array.from(bytes));
      return true;
    },
    Kill() {},
  };
  const engine = createEngine({ Spawn: options => {
    assert.deepEqual(options.args, ["dictate", "fa", "--auto", "--paragraphs"]);
    return worker;
  } }, "engine.exe", "fa", assert.fail, { auto: true, paragraphs: true });
  try {
    const options = { glossary: ["تهران 🚀"], timings: true };
    engine.submit(new Uint8Array([0, 0]), result => results.push(result), options);
    assert.deepEqual(writes, []);

    writable = true;
    output("stdout", "REA");
    output("stdout", "DY\n");
    const request = Buffer.from(writes[0]);
    const size = request.readUInt32LE(0);
    assert.deepEqual(JSON.parse(request.subarray(4, size + 4).toString("ascii")), options);
    assert.equal(request.readUInt32LE(size + 4), 2);
    assert.deepEqual(writes[1], [0, 0]);
    output("stdout", '{"text":"hello');
    output("stdout", '","language":"en"}\r\n');

    engine.submit(new Uint8Array([1, 0]), result => results.push(result));
    output("stdout", '{"text":"","language":"fa"}\n');
    assert.deepEqual(writes.slice(2), [[2, 0, 0, 0, 123, 125, 2, 0, 0, 0], [1, 0]]);
    assert.deepEqual(results, [{ text: "hello", language: "en" }, { text: "", language: "fa" }]);
  } finally {
    engine.close();
  }
});

test("resumes preview with recent audio after worker backpressure", () => {
  let output;
  const writes = [];
  const shown = [];
  const process = { Spawn: () => ({
    Output: { Connect(listener) { output = listener; } },
    Exited: { Connect() {} },
    WriteBytes(bytes) { writes.push(Buffer.from(bytes)); return true; },
    Kill() {},
  }) };
  const engine = createEngine(process, "engine.exe", "fa", assert.fail);
  try {
    output("stdout", "READY\n");
    engine.startPreview({}, text => shown.push(text));
    engine.pushPreview(new Uint8Array(1600));
    engine.pushPreview(new Uint8Array(64000).fill(1));
    engine.pushPreview(new Uint8Array(64000).fill(2));
    assert.equal(writes.length, 2);
    output("stdout", '{"preview":"stale"}\n');
    assert.deepEqual(shown, [""]);
    assert.equal(writes[2].readUInt32LE(0), 0xffffffff);
    assert.equal(writes[3].readUInt32LE(0), 0xfffffffe);
    assert.equal(writes[3].readUInt32LE(4), 64000);
    assert.ok(writes[3].subarray(8).every(byte => byte === 2));
    output("stdout", '{"preview":"current"}\n');
    assert.deepEqual(shown, ["", "current"]);
    engine.submit(new Uint8Array([5, 0, 6, 0]), () => {});
    assert.deepEqual([...writes.at(-1)], [5, 0, 6, 0]);
  } finally {
    engine.close();
  }
});

test("queues a second recording while the first is transcribing", () => {
  let output; const writes = []; const done = [];
  const worker = { Output: { Connect(fn) { output = fn; } }, Exited: { Connect() {} }, WriteBytes(bytes) { writes.push(Buffer.from(bytes)); return true; }, Kill() {} };
  const engine = createEngine({ Spawn: () => worker }, "engine.exe", "fa", assert.fail);
  try {
    output("stdout", "READY\n");
    engine.submit(new Uint8Array([1, 0]), result => done.push(result));
    engine.submit(new Uint8Array([2, 0]), result => done.push(result));
    assert.equal(writes.length, 2);
    output("stdout", '{"text":"one","language":"fa"}\n');
    assert.deepEqual([...writes.at(-1)], [2, 0]);
    output("stdout", '{"text":"two","language":"fa"}\n');
    assert.deepEqual(done.map(item => item.text), ["one", "two"]);
  } finally { engine.close(); }
});
