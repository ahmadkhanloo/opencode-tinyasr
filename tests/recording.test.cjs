const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

function setup(native = false) {
  let ready, rejectOpen, stopCount = 0, resets = 0;
  let slot;
  let page;
  let microphone;
  let captureOptions;
  let onRouteChange;
  let route = "first";
  let submit;
  let writable = true;
  const submissions = [], failures = [];
  let settingsRefreshes = 0;
  let toolbarRefreshes = 0;
  let spawned = 0;
  let cancelled = 0;
  const inserted = [];
  const preferences = new Map();
  const scheduled = new Map();
  const services = {
    Process: native ? { Spawn() {}, async RunAsync({args}) {
      if (args[0] === "installed") return {ok:true, stdout:'["fa","en-ru-uk"]'};
      return {ok:args[0] === "install" && args[1] === "en"};
    } } : undefined,
    App: {
      PluginDataDir: () => "local", Route: () => ({ kind: "session", sessionId: route }),
      RouteChanged: { Connect(fn) { onRouteChange = fn; } },
    },
    Audio: {
      StartCaptureAsync: opts => new Promise(resolve => { captureOptions = opts; microphone = resolve; }),
      ListInputDevicesAsync: async () => [{ id: "mic1", name: "USB microphone" }],
    },
    Composer: { Active: () => true, Focus() {}, InsertText(text) { if (!writable) return false; inserted.push(text); },
    },
    Store: { Value: (key, fallback) => ({ Get: () => preferences.get(key) ?? fallback,
      Set: value => preferences.set(key, value) }) },
    Toast: { Error: (_, message) => errors.push(message), Info() {}, Success() {} },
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
      text: text => text, field: props => props,
      select: props => props, checkbox: props => props,
    },
    "./capture.js": () => ({
      list: async () => [{ id: "wasapi:1", name: "Native" }],
      start(device) {
        captureOptions = { deviceId: device };
        return new Promise((resolve, reject) => { ready = resolve; rejectOpen = reject; });
      },
      cancel() { cancelled++; },
      reset() { resets++; },
      stop() { stopCount++; return Promise.resolve(new Uint8Array([1, 0])); },
    }),
    "./engine.js": (_, program, language, fail) => {
      failures.push(fail);
      spawned++;
      return { close() {}, busy: () => Boolean(submit), submit(bytes, done) { submissions.push(Array.from(bytes)); submit = done; },
      };
    },
    "./catalog.js": require("../catalog.js"),
  };
  vm.runInNewContext(readFileSync(require.resolve("../init.js"), "utf8"), {
    module: {}, require: name => modules[name],
    setTimeout: (callback, delay) => { scheduled.set(delay, callback); return delay; },
    clearTimeout: delay => scheduled.delete(delay),
  });
  return {
    resets: () => resets,
    submissions, failures, writable: value => { writable = value; },
    timeout: () => rejectOpen({beforeStart:true}), ready: () => ready(), stops: () => stopCount,
    render: () => slot.render(null, { compact: true }),
    openMic: () => microphone({
      Cancel: () => { cancelled++; },
      StopAsync: async () => new Uint8Array([0, 0]),
    }),
    device: () => captureOptions.deviceId,
    renderSettings: () => page.render(),
    settingsRefreshes: () => settingsRefreshes,
    toolbarRefreshes: () => toolbarRefreshes,
    route: value => { route = value; onRouteChange(); },
    result: value => { const done = submit; submit = undefined; done(value); },
    inserted,
    errors,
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

test("host capture does not insert results in another chat", async () => {
  const app = setup();
  await new Promise(resolve => setImmediate(resolve));
  const device = app.renderSettings().flat().find(control =>
    control?.options?.some(option => option.value === "mic1"));
  device.onChange({ value: "mic1" });
  const start = app.render().onPress();
  assert.equal(app.device(), "mic1");
  app.openMic();
  await start;
  assert.equal(app.render().length, 2);
  await app.render()[0].onPress();
  app.route("another");
  app.result({ text: "Should not be inserted", language: "fa" });
  assert.deepEqual(app.inserted, []);
});

test("installed packs are grouped first and setting the fallback preserves auto mode", async () => {
  const app = setup(true);
  await new Promise(resolve => setImmediate(resolve));
  const settings = () => app.renderSettings().flat();
  const languages = settings().find(item => item?.options?.some(o => o.value === "fa"));
  assert.deepEqual(Array.from(languages.options.slice(0,4), o => o.value).sort(), ["en","fa","ru","uk"]);
  assert.ok(languages.options.slice(0,4).every(o => o.label.includes("(installed)")));
  assert.ok(!settings().some(item => item?.text?.includes("timings")));
  settings().find(item => item?.text === "Automatically detect the language").onChange({checked:true});
  languages.onChange({value:"en"});
  await settings().find(item => item?.text === "Set default").onPress();
  assert.ok(settings().includes("Active: Auto · English fallback"));
});

async function record(app) {
  const opening = app.render().onPress();
  app.ready();
  await opening;
  await app.render()[0].onPress();
}

test("native dictation retries the original audio after failure", async () => {
  const app = setup(true);
  await record(app);
  app.failures[0]("worker exited");
  app.route("other");
  assert.equal(app.render().label, "Dictate");
  app.route("first");
  assert.equal(app.render()[1].text, "Retry");
  app.render()[1].onPress();
  app.result({text: "", language: "fa"});
  app.render()[1].onPress();
  assert.deepEqual(app.submissions, [[1,0],[1,0],[1,0]]);
  app.result({text: "سلام", language: "fa"});
  assert.deepEqual(app.inserted, ["سلام"]);
  assert.equal(app.render().label, "Dictate");
});

test("failed insertion stays in its chat and recovers once without re-transcribing", async () => {
  const app = setup(true);
  await record(app);
  app.writable(false);
  app.result({text: "test", language: "fa"});
  assert.equal(app.render()[0].text, "Inserting…");
  assert.equal(app.render()[0].loading, true);
  app.route("other");
  app.writable(true);
  app.scheduled.get(400)();
  assert.deepEqual(app.inserted, []);
  app.route("first");
  app.scheduled.get(150)();
  assert.deepEqual(app.inserted, ["test"]);
  assert.equal(app.submissions.length, 1);
});

test("native recording stops on navigation, keeps the result", async () => {
  const app = setup(true);
  await new Promise(resolve => setImmediate(resolve));
  app.renderSettings().flat().find(x => x?.options?.some(o => o.value === "wasapi:1"))
    .onChange({ value: "wasapi:1" });
  const opening = app.render().onPress();
  assert.equal(app.device(), "wasapi:1");
  app.ready();
  await opening;
  app.route("other");
  assert.equal(app.spawned(), 0);
  assert.equal(app.stops(), 1);
  await new Promise(resolve => setImmediate(resolve));
  const next = app.render().onPress();
  assert.equal(app.spawned(), 1);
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
  assert.equal(app.render()[0].text, "Opening mic…");
  assert.equal(app.render()[0].loading, true);
  app.ready();
  await opening;
  assert.equal(app.render()[0].label, "Stop");
  assert.equal(app.render()[0].loading, false);
  assert.equal(app.render().length, 2);
  assert.equal(app.render()[1].text, "Cancel");
  assert.equal(app.spawned(), 0);
  app.scheduled.get(50)();
  assert.equal(app.spawned(), 1);
  assert.deepEqual(app.submissions, []);
  assert.deepEqual(app.inserted, []);
  const stopping = app.render()[0].onPress();
  assert.equal(app.render().text, "Stopping…");
  assert.equal(app.render().loading, true);
  await stopping;
  const [status, button] = app.render();
  assert.equal(button.label, "Dictate");
  assert.ok(!button.disabled && !button.loading);
  assert.equal(status.text, "Transcribing…");
  assert.equal(status.loading, true);
  app.result({ text: "سلام", language: "fa" });
  assert.equal(app.render().label, "Dictate");
});

test("compact labels animate during startup and after stop, and stay still during capture", async () => {
  const app = setup(true);
  const opening = app.render().onPress();
  const before = app.render()[0].text;
  app.scheduled.get(250)();
  assert.notEqual(app.render()[0].text, before);
  app.ready();
  await opening;
  assert.equal(app.render()[0].text, "Stop");
  await app.render()[0].onPress();
  const after = app.render()[0].text;
  app.scheduled.get(250)();
  assert.notEqual(app.render()[0].text, after);
  app.result({text:"done",language:"fa"});
  assert.equal(app.render().loading, false);
});

test("native timeout resets a stalled device and the next click records", async () => {
  const app = setup(true);
  const stalled = app.render().onPress();
  app.scheduled.get(10000)();
  assert.equal(app.resets(), 1);
  assert.match(app.errors[0], /reconnect/);
  app.ready();
  await stalled;
  assert.equal(app.render().label, "Dictate");
  const retry = app.render().onPress();
  app.ready();
  await retry;
  assert.equal(app.render()[0].label, "Stop");
  app.render()[1].onPress();
});

test("native cancel button cancels a pending open without cancelling its successor", async () => {
  const app = setup(true);
  for (let i = 0; i < 100; i++) {
    const opening = app.render().onPress();
    const [spinner, cancel] = app.render();
    assert.equal(spinner.loading, true);
    assert.equal(cancel.text, "Cancel");
    cancel.onPress();
    app.ready();
    await opening;
    assert.equal(app.render().label, "Dictate");
  }
  assert.equal(app.cancelled(), 100);
  assert.equal(app.spawned(), 0);
});

test("repeat recording works while the main button is loading", async () => {
  const app = setup(true);
  await record(app);
  const next = app.render()[1].onPress();
  assert.equal(app.render()[0].loading, true);
  app.ready();
  await next;
  app.result({text:"first",language:"fa"});
  assert.equal(app.render()[0].label,"Stop");
  await app.render()[0].onPress();
  app.result({text:"second",language:"fa"});
  assert.deepEqual(app.inserted, ["first","second"]);
});

test("a blocked composer offers manual recovery after bounded automatic retries", async () => {
  const app = setup(true);
  await record(app);
  app.writable(false);
  app.result({text:"ready",language:"fa"});
  for(let i=0;i<5;i++) app.scheduled.get(400)();
  assert.equal(app.render()[1].text, "Insert transcript");
  app.writable(true);
  app.render()[1].onPress();
  assert.deepEqual(app.inserted, ["ready"]);
});

test("missing handshake falls back on the same click and keeps the original chat", async () => {
  const app = setup(true);
  const opening = app.render().onPress();
  app.timeout();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.render()[0].loading,true);
  app.openMic();
  await opening;
  assert.equal(app.render()[0].label,"Stop");
  app.route("other");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.stops(),0);
  assert.deepEqual(app.submissions,[[0,0]]);
  app.result({text:"recovered",language:"fa"});
  assert.deepEqual(app.inserted,[]);
  app.route("first");
  assert.deepEqual(app.inserted,["recovered"]);
  assert.deepEqual(app.errors,[]);
});

test("cancel during fallback releases a late host microphone", async () => {
  const app = setup(true);
  const opening = app.render().onPress();
  app.timeout();
  await new Promise(resolve => setImmediate(resolve));
  app.render()[1].onPress();
  app.openMic();
  await opening;
  assert.equal(app.cancelled(),1);
  assert.equal(app.render().label,"Dictate");
  assert.deepEqual(app.submissions,[]);
});

test("a chosen device never silently switches to default", async () => {
  const app = setup(true);
  await new Promise(resolve => setImmediate(resolve));
  app.renderSettings().flat().find(x => x?.options?.some(o => o.value === "wasapi:1"))
    .onChange({ value: "wasapi:1" });
  const opening = app.render().onPress();
  app.timeout();
  await opening;
  assert.equal(app.render().label,"Dictate");
  assert.equal(app.errors.length,1);
});
