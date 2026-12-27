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
  const engine = createEngine({ Spawn: () => worker }, "engine.exe", "fa", assert.fail);
  try {
    engine.submit(new Uint8Array([0, 0]), text => results.push(text));
    assert.deepEqual(writes, []);

    writable = true;
    output("stdout", "REA");
    output("stdout", "DY\n");
    assert.deepEqual(writes, [[2, 0, 0, 0], [0, 0]]);
    output("stdout", '"hello');
    output("stdout", '"\r\n');

    engine.submit(new Uint8Array([1, 0]), text => results.push(text));
    output("stdout", '""\n');
    assert.deepEqual(writes.slice(2), [[2, 0, 0, 0], [1, 0]]);
    assert.deepEqual(results, ["hello", ""]);
  } finally {
    engine.close();
  }
});
