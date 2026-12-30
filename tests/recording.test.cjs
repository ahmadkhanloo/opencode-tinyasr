const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

function setup(native = false) {
  let callbacks, ready, stopCount = 0;
  let slot;
  let page;
  let microphone;
  let captureOptions;
  let levelListener;
  let onRouteChange;
  let route = "first";
  let submit;
  let settingsRefreshes = 0;
  let toolbarRefreshes = 0;
  let spawned = 0;
  let cancelled = 0;
  let disconnected = 0;
  const inserted = [];
  const ghost = [];
  let showPreview;
  let captureChunk;
  const chunks = [];
  let previewOptions;
  const preferences = new Map();
  const scheduled = new Map();
  const services = {
    Process: native ? { Spawn() {} } : undefined,
    App: {
      PluginDataDir: () => "local", Route: () => ({ kind: "session", sessionId: route }),
      RouteChanged: { Connect(fn) { onRouteChange = fn; } },
    },
    Audio: {
      StartCaptureAsync: opts => new Promise(resolve => { captureOptions = opts; microphone = resolve; }),
      ListInputDevicesAsync: async () => [{ id: "mic1", name: "USB microphone" }],
    },
    Composer: { Active: () => true, Focus() {}, InsertText(text) { inserted.push(text); },
      SetGhostText(text) { ghost.push(text); }, ClearGhostText() { ghost.push(""); } },
    Store: { Value: (key, fallback) => ({ Get: () => preferences.get(key) ?? fallback,
      Set: value => preferences.set(key, value) }) },
    Toast: { Error: (_, message) => errors.push(message), Info() {} },
  };
  const ctx = {
    GetService: name => services[name],
    AddSlot(value) { slot = value; return { Refresh() { toolbarRefreshes++; } }; },
    AddSettingsPage(value) { page = value; return { Refresh() { settingsRefreshes++; } }; },
    CreateEditor(value) {
      let changed;
      return { Text: () => value, SetText(text) { value = text; changed?.(); },
        Changed: { Connect(fn) { changed = fn; } } };
    },
    Disposing: { Connect() {} },
  };
  const errors = [];
  const modules = {
    "@opencode/plugin": { defineWindow: fn => fn(ctx) },
    "@opencode/ui": {
      button: props => props, row: (_, children) => children, col: (_, children) => children,
      progressBar: props => props, text: text => text, field: props => props,
      select: props => props, checkbox: props => props,
    },
    "./capture.js": () => ({
      list: async () => [{ id: "wasapi:1", name: "Native" }],
      start(device, handlers) {
        callbacks = handlers;
        captureOptions = { deviceId: device };
        return new Promise(resolve => { ready = resolve; });
      },
      cancel() { cancelled++; },
      stop() { stopCount++; return Promise.resolve(new Uint8Array([1, 0])); },
    }),
    "./engine.js": () => {
      spawned++;
      return { close() {}, busy: () => Boolean(submit), submit(bytes, done) { submit = done; },
        startPreview(options, show) { previewOptions = options; showPreview = show; },
        pushPreview(bytes) { chunks.push(Array.from(bytes)); } };
    },
    "./catalog.js": require("../catalog.js"),
  };
  vm.runInNewContext(readFileSync(require.resolve("../init.js"), "utf8"), {
    module: {}, require: name => modules[name],
    setTimeout: (callback, delay) => { scheduled.set(delay, callback); return delay; },
    clearTimeout: delay => scheduled.delete(delay),
  });
  return {
    ready: () => ready(), nativeChunk: () => callbacks.chunk(new Uint8Array([1,0])), stops: () => stopCount,
    render: () => slot.render(null, { compact: true }),
    openMic: (streaming = false) => microphone({
      Cancel: () => { cancelled++; },
      StopAsync: async () => new Uint8Array([0, 0]),
      Level: { Connect(fn) { levelListener = fn; return { Disconnect() { disconnected++; } }; } },
      Chunks: streaming ? { Connect(fn) { captureChunk = fn; return { Disconnect() {} }; } } : undefined,
    }),
    device: () => captureOptions.deviceId,
    level: value => levelListener(value),
    renderSettings: () => page.render(),
    settingsRefreshes: () => settingsRefreshes,
    toolbarRefreshes: () => toolbarRefreshes,
    route: value => { route = value; onRouteChange(); },
    result: value => { const done = submit; submit = undefined; done(value); },
    inserted,
    ghost,
    chunks,
    chunk: bytes => captureChunk(new Uint8Array(bytes)),
    preview: text => showPreview(text),
    previewOptions: () => previewOptions,
    errors,
    disconnected: () => disconnected,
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

test("a stalled microphone returns the toolbar to Dictate and discards a late capture", async () => {
  const app = setup();
  const start = app.render().onPress();
  app.scheduled.get(10000)();
  assert.equal(app.render().label, "Dictate");
  assert.match(app.errors[0], /did not open/);
  app.openMic();
  await start;
  assert.equal(app.cancelled(), 1);
});

test("legacy host fallback discards results on navigation", async () => {
  const app = setup();
  await new Promise(resolve => setImmediate(resolve));
  const device = app.renderSettings().flat().find(control =>
    control?.options?.some(option => option.value === "mic1"));
  device.onChange({ value: "mic1" });
  const start = app.render().onPress();
  assert.equal(app.device(), "mic1");
  app.openMic();
  await start;
  assert.equal(app.render()[2].value, 0);
  app.level(0.25);
  assert.equal(app.render()[2].value, 6);
  const count = app.toolbarRefreshes();
  app.level(0.251);
  assert.equal(app.toolbarRefreshes(), count);

  await app.render()[0].onPress();
  assert.equal(app.disconnected(), 1);
  app.route("another");
  app.result({ text: "Should not be inserted", language: "fa" });
  assert.deepEqual(app.inserted, []);
});

test("word timings remain in settings and the composer receives only the transcript", async () => {
  const app = setup();
  app.renderSettings().find(control => control?.text?.startsWith("Show word timings"))
    .onChange({ checked: true });
  const start = app.render().onPress();
  app.openMic();
  await start;
  await app.render()[0].onPress();
  app.result({ text: "درود", language: "fa", words: [{ text: "درود", start: 0.1, end: 0.9 }] });
  assert.deepEqual(app.inserted, ["درود"]);
  const timings = () => app.renderSettings().find(control => control?.readOnly);
  assert.equal(timings().editor.Text(), "0.10–0.90 s  درود");
  app.route("another");
  assert.equal(timings(), undefined);
});

test("live text stays outside the draft and is cleared by Stop or Cancel", async () => {
  const app = setup();
  for (const action of ["cancel", "stop"]) {
    const opening = app.render().onPress();
    app.openMic(true);
    await opening;
    app.chunk([1, 0, 2, 0]);
    app.preview("موقت");
    assert.equal(app.ghost.at(-1), "موقت");
    assert.deepEqual(app.inserted, []);
    await app.render()[action === "stop" ? 0 : 1].onPress();
    assert.equal(app.ghost.at(-1), "");
    app.preview("نتیجهٔ قدیمی");
    assert.equal(app.ghost.at(-1), "");
  }
  app.result({ text: "متن نهایی", language: "fa" });
  assert.deepEqual(app.chunks, [[1, 0, 2, 0], [1, 0, 2, 0]]);
  assert.deepEqual(app.inserted, ["متن نهایی"]);
});

test("the Persian preset is opt-in and weak input clears on speech", async () => {
  const app = setup();
  const preset = app.renderSettings().find(control => control?.text === "Persian programming terms");
  assert.equal(preset.checked, false);
  preset.onChange({ checked: true });
  const opening = app.render().onPress();
  app.openMic(true);
  await opening;
  assert.equal(app.previewOptions().programming, true);
  app.level(0.001);
  app.scheduled.get(3000)();
  assert.ok(app.render().includes("Low input"));
  app.preview("سلام");
  assert.ok(!app.render().includes("Low input"));
  app.render()[1].onPress();
  assert.equal(app.scheduled.has(3000), false);
});

test("native recording stops on navigation, keeps the result and clears preview", async () => {
  const app = setup(true);
  await new Promise(resolve => setImmediate(resolve));
  app.renderSettings().flat().find(x => x?.options?.some(o => o.value === "wasapi:1"))
    .onChange({ value: "wasapi:1" });
  const opening = app.render().onPress();
  assert.equal(app.device(), "wasapi:1");
  app.ready();
  await opening;
  app.nativeChunk();
  app.preview("موقت");
  assert.equal(app.ghost.at(-1), "موقت");
  app.route("other");
  assert.equal(app.stops(), 1);
  assert.equal(app.ghost.at(-1), "");
  await new Promise(resolve => setImmediate(resolve));
  const next = app.render()[0].onPress();
  app.ready();
  await next;
  app.result({ text: "اول", language: "fa" });
  assert.deepEqual(app.inserted, []);
  app.render()[1].onPress();
  assert.equal(app.cancelled(), 1);
  app.route("first");
  app.route("first");
  assert.deepEqual(app.inserted, ["اول"]);
});

test("native spinner follows microphone and transcription without blocking the next recording", async () => {
  const app = setup(true);
  const opening = app.render().onPress();
  assert.equal(app.render()[1].text, "Opening mic…");
  assert.equal(app.render()[1].loading, true);
  app.ready();
  await opening;
  assert.equal(app.render()[0].label, "Stop");
  assert.equal(app.render()[0].loading, false);
  const stopping = app.render()[0].onPress();
  assert.equal(app.render().text, "Stopping…");
  assert.equal(app.render().loading, true);
  await stopping;
  const [button, status] = app.render();
  assert.equal(button.label, "Dictate");
  assert.equal(button.disabled, false);
  assert.equal(button.loading, false);
  assert.equal(status.text, "Transcribing…");
  assert.equal(status.loading, true);
  app.result({ text: "سلام", language: "fa" });
  assert.equal(app.render().label, "Dictate");
});

test("native main button cancels a pending open without cancelling its successor", async () => {
  const app = setup(true);
  for (let i = 0; i < 100; i++) {
    const opening = app.render().onPress();
    const button = app.render()[0];
    assert.equal(button.disabled, false);
    assert.equal(button.loading, false);
    button.onPress();
    app.ready();
    await opening;
    assert.equal(app.render().label, "Dictate");
  }
  assert.equal(app.cancelled(), 100);
  assert.equal(app.spawned(), 0);
});
