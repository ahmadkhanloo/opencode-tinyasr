const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

function setup() {
  let slot;
  let microphone;
  let spawned = 0;
  let cancelled = 0;
  const scheduled = new Map();
  const services = {
    App: { PluginDataDir: () => "local", Route: () => ({ kind: "session" }), RouteChanged: { Connect() {} } },
    Audio: { StartCaptureAsync: () => new Promise(resolve => { microphone = resolve; }) },
    Composer: { Active: () => true },
    Store: { Value: () => ({ Get: () => "fa" }) },
    Toast: { Error: assert.fail },
  };
  const ctx = {
    GetService: name => services[name],
    AddSlot(value) { slot = value; return { Refresh() {} }; },
    AddSettingsPage: () => ({ Refresh() {} }),
    Disposing: { Connect() {} },
  };
  const modules = {
    "@opencode/plugin": { defineWindow: fn => fn(ctx) },
    "@opencode/ui": { button: props => props, row: (_, children) => children },
    "./engine.js": () => { spawned++; return { close() {} }; },
    "./catalog.js": require("../catalog.js"),
  };
  vm.runInNewContext(readFileSync(require.resolve("../init.js"), "utf8"), {
    module: {}, require: name => modules[name],
    setTimeout: (callback, delay) => { scheduled.set(delay, callback); return delay; },
    clearTimeout: delay => scheduled.delete(delay),
  });
  return {
    render: () => slot.render(null, { compact: true }),
    openMic: () => microphone({ Cancel: () => { cancelled++; } }),
    spawned: () => spawned,
    cancelled: () => cancelled,
    scheduled,
  };
}

test("compact toolbar acknowledges the click and starts recording before loading the engine", async () => {
  const app = setup();
  const start = app.render().onPress();
  assert.equal(app.render()[0].text, "Opening mic…");
  assert.equal(app.render()[0].loading, true);
  assert.equal(app.spawned(), 0);

  app.openMic();
  await start;
  assert.equal(app.render()[0].label, "Stop");
  assert.equal(app.spawned(), 0);
  app.scheduled.get(50)();
  assert.equal(app.spawned(), 1);
});

test("cancel while opening the microphone prevents delayed recording or model startup", async () => {
  const app = setup();
  const start = app.render().onPress();
  app.render()[1].onPress();
  app.openMic();
  await start;
  assert.equal(app.cancelled(), 1);
  assert.equal(app.spawned(), 0);
  assert.equal(app.render().label, "Dictate");
});
