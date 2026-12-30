const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const createEngine = require("./engine.js");
const createCapture = require("./capture.js");
const catalog = require("./catalog.js");

module.exports = plugin.defineWindow((ctx) => {
  const app = ctx.GetService("App");
  const audio = ctx.GetService("Audio");
  const composer = ctx.GetService("Composer");
  const process = ctx.GetService("Process");
  const toast = ctx.GetService("Toast");
  const store = ctx.GetService("Store");
  const preference = store.Value("language", "fa");
  const microphone = store.Value("microphone", "");
  const autoLanguage = store.Value("autoLanguage", false);
  const paragraphs = store.Value("paragraphs", false);
  const glossary = store.Value("glossary", "");
  const programming = store.Value("persianProgramming", false);
  const glossaryEditor = ctx.CreateEditor(glossary.Get());
  const program = app.PluginDataDir() + "/opencode-tinyasr.exe";
  const languages = [];
  for (const pack of catalog) {
    for (const code of Object.keys(pack.languages)) {
      languages.push({ value: code, label: pack.languages[code], pack: pack.pack, size: pack.size });
    }
  }
  languages.sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  const selected = () => languages.find(item => item.value === preference.Get()) ||
    languages.find(item => item.value === "fa");
  let choice = selected();
  const installed = new Set();
  async function listInstalled() {
    try {
      const result = await process.RunAsync({ program, args: ["installed"], timeout: 10 });
      if (disposed || !result.ok) return;
      for (const pack of JSON.parse(result.stdout)) installed.add(pack);
      settings.Refresh();
    } catch { /* Older helpers still support Install and use. */ }
  }

  function languageOptions() {
    const ranked = [...languages].sort((a, b) => Number(installed.has(b.pack)) - Number(installed.has(a.pack)));
    return ranked.map(({ value, label, pack }) => ({
      value, label: installed.has(pack) ? label + " (installed)" : label,
    }));
  }
  let active = null;
  let engine = null;
  let engineKey = null;
  let installing = false;
  let disposed = false;
  const nativeCapture = process && typeof process.Spawn === "function" ? createCapture(process, program) : null;
  let captureBusy = false;
  const pendingResults = new Map();
  const recordings = new Map();
  const deliveryTimers = new Map();
  let devices = [];
  let listingDevices = false;
  let deviceListFailed = false;

  function glossaryPhrases(text) {
    return [...new Set(text.split(/\r?\n/).map(line => line.trim())
      .filter(line => line && [...line].length <= 100))].slice(0, 32);
  }

  glossaryEditor.Changed.Connect(() => {
    const saved = glossaryPhrases(glossaryEditor.Text()).join("\n");
    if (saved !== glossary.Get()) glossary.Set(saved);
  });

  async function listDevices() {
    if (listingDevices) return;
    listingDevices = true;
    settings.Refresh();
    try {
      devices = nativeCapture ? await nativeCapture.list() : await audio.ListInputDevicesAsync();
      deviceListFailed = false;
    } catch {
      deviceListFailed = true;
    } finally {
      listingDevices = false;
      if (!disposed) settings.Refresh();
    }
  }

  function selectedLabel() {
    return autoLanguage.Get() ? "Auto · " + selected().label + " fallback" : selected().label;
  }

  function clearEngine() {
    if (engine) engine.close();
    engine = null;
  }

  function routeKey() {
    const route = app.Route();
    return JSON.stringify([route.kind, route.server, route.directory, route.sessionId]);
  }

  function cancel() {
    const task = active;
    active = null;
    if (task?.opening) clearTimeout(task.opening);
    if (task?.limit) clearTimeout(task.limit);
    if (task?.warmup) clearTimeout(task.warmup);
    if (task?.capture) nativeCapture.cancel();
    else if (task?.mic) task.mic.Cancel();

    if (!disposed) toolbar.Refresh();
  }

  function fail(message) {
    if (disposed) return;
    cancel();
    toast.Error("OpenCode TinyASR", message);
  }

  function getEngine(task) {
    if (engine && engineKey === task.engineKey) return engine;
    clearEngine();
    engineKey = task.engineKey;
    engine = createEngine(process, program, task.language, message => {
      engine = null;
      for (const entry of recordings.values()) entry.failed = true;
      if (!disposed) {
        toolbar.Refresh();
        settings.Refresh();
        toast.Error("OpenCode TinyASR", message);
      }
    }, task);
    return engine;
  }

  async function start() {
    if (active || captureBusy || installing || disposed || !composer.Active()) return;
    const task = { phase: "starting", route: routeKey(), capture: Boolean(nativeCapture) };
    active = task;
    toolbar.Refresh();
    Object.assign(task, {
      language: selected().value,
      auto: autoLanguage.Get(), paragraphs: paragraphs.Get(),
      options: { glossary: glossaryPhrases(glossary.Get()), programming: programming.Get() },
    });
    task.engineKey = JSON.stringify([task.language, task.auto, task.paragraphs]);
    task.opening = setTimeout(() => {
      if (active !== task || task.phase !== "starting") return;
      active = null;
      nativeCapture?.reset();
      toolbar.Refresh();
      toast.Error("OpenCode TinyASR", "Microphone did not open. Click Dictate to reconnect.");
    }, 10000);
    try {
      const device = microphone.Get();
      if (nativeCapture) {
        try {
          await nativeCapture.start(device, {
            failed() {
              if (active === task) fail("Check microphone access and the selected input in Settings.");
            },
            ended(bytes) {
              if (active === task) void stop(bytes);
            },
          });
        } catch (error) {
          if (disposed || active !== task) return;
          // Never substitute a different microphone or reopen after capture began.
          if (!error?.beforeStart || device || !audio?.StartCaptureAsync) throw error;
          task.capture = false;
        }
      }
      if (!task.capture) {
        const mic = await audio.StartCaptureAsync({
          deviceId: device || undefined, sampleRate: 16000,
          channels: 1, format: "pcm16", maxSeconds: 180,
        });
        if (active !== task) return mic?.Cancel();
        if (!mic) throw new Error("Microphone unavailable");
        task.mic = mic;
        task.limit = setTimeout(stop, 180000);
      }
    } catch {
      if (active === task) fail("Could not start recording. Check the microphone in Settings.");
      return;
    }
    if (active !== task) return;
    clearTimeout(task.opening);
    task.phase = "recording";
    toolbar.Refresh();
    // Load weights after the first microphone frame. No audio goes to the model before Stop.
    if (!engine) task.warmup = setTimeout(() => {
      if (active !== task || engine) return;
      try { getEngine(task); } catch { /* Stop retries with the complete recording. */ }
    }, 50);
  }

  function deliver(task, result, attempt = 0) {
    if (disposed) return;
    let inserted = false;
    try {
      if (task.route === routeKey() && composer.Active()) {
        composer.Focus();
        inserted = composer.InsertText(result.text) !== false;
      }
    } catch {}
    if (!inserted) {
      const list = pendingResults.get(task.route) || [];
      list.push({ task, result, attempt: attempt + 1 });
      pendingResults.set(task.route, list);
      if (task.route === routeKey() && attempt < 5 && !deliveryTimers.has(task.route)) {
        deliveryTimers.set(task.route, setTimeout(() => {
          deliveryTimers.delete(task.route);
          if (!disposed && routeKey() === task.route) flushPending();
        }, 400));
      }
      return;
    }
  }

  function transcribe(task, bytes) {
    const entry = { bytes, failed: false };
    recordings.set(task, entry);
    try {
      if (engine?.busy?.() && engineKey !== task.engineKey) throw new Error("Another model is busy");
      getEngine(task).submit(bytes, result => {
        if (disposed || recordings.get(task) !== entry) return;
        if (!result.text.trim()) {
          entry.failed = true;
          toast.Info("OpenCode TinyASR", "No speech detected. Retry or discard this recording.");
        } else {
          recordings.delete(task);
          deliver(task, result);
        }
        settings.Refresh();
        toolbar.Refresh();
      }, task.options);
    } catch {
      entry.failed = true;
      toast.Error("OpenCode TinyASR", "Transcription failed. Retry while this window is open.");
    }
    toolbar.Refresh();
  }

  async function stop(completed) {
    const task = active;
    if (!task || task.phase !== "recording") return;
    active = null;
    captureBusy = true;
    clearTimeout(task.warmup);
    clearTimeout(task.limit);
    toolbar.Refresh();
    try {
      const bytes = completed instanceof Uint8Array ? completed :
        task.capture ? await nativeCapture.stop() : await task.mic.StopAsync();
      task.mic = null;
      if (disposed) return;
      captureBusy = false;
      if (!bytes.length) {
        toolbar.Refresh();
        return toast.Error("OpenCode TinyASR", "No audio was captured. Check the input device.");
      }
      transcribe(task, bytes);
    } catch { captureBusy = false; toolbar.Refresh(); toast.Error("OpenCode TinyASR", "Could not read the recording."); }
  }

  function flushPending() {
    if (disposed) return;
    const list = pendingResults.get(routeKey());
    if (!list) return;
    pendingResults.delete(routeKey());
    for (const item of list) deliver(item.task, item.result, item.attempt);
    toolbar.Refresh();
  }

  async function install() {
    if (installing || active || captureBusy || engine?.busy?.()) return;
    installing = true;
    const requested = choice;
    settings.Refresh();
    toolbar.Refresh();
    try {
      if (!installed.has(requested.pack)) {
        const result = await process.RunAsync({
          program, args: ["install", requested.value], timeout: 240,
        });
        if (disposed) return;
        if (!result.ok) throw new Error("Install failed");
      }
      clearEngine();
      installed.add(requested.pack);
      preference.Set(requested.value);
      toast.Success("OpenCode TinyASR", requested.label + " is ready.");
    } catch {
      if (!disposed) toast.Error("OpenCode TinyASR", "Model installation failed. Check your connection and try again.");
    } finally {
      installing = false;
      if (!disposed) {
        settings.Refresh();
        toolbar.Refresh();
      }
    }
  }

  function setOption(option, checked) {
    if ((option === autoLanguage || option === paragraphs) && (active || captureBusy || engine?.busy?.())) {
      toast.Info("OpenCode TinyASR", "Finish dictation before changing model options.");
      settings.Refresh();
      return;
    }
    option.Set(Boolean(checked));
    settings.Refresh();
    toolbar.Refresh();
  }

  const settings = ctx.AddSettingsPage({
    id: "language", title: "OpenCode TinyASR", icon: "waveform",
    description: "Choose your microphone, languages and transcript options.",
    entries: [
      { id: "language", title: "Dictation language", keywords: "speech model Persian English auto" },
      { id: "microphone", title: "Microphone", keywords: "audio device recording" },
      { id: "glossary", title: "Transcript options", keywords: "glossary paragraphs programming" },
    ],
    render: () => ui.col({ w: "full", gap: 12, pad: 16 }, [
      ui.text("Dictation language", { size: 16, weight: "semibold" }),
      ui.text("Active: " + selectedLabel(), { size: 13 }),
      ui.select({
        w: "full", value: choice.value, options: languageOptions(),
        disabled: installing || captureBusy || Boolean(active) || Boolean(engine?.busy?.()),
        onChange: event => {
          const option = languages.find(item => item.value === event.value);
          if (option) choice = option;
          settings.Refresh();
        },
      }),
      ui.text(installed.has(choice.pack) ? "Available offline" : "Download: " + Math.round(choice.size / 1000000) + " MB",
        { size: 12, wrap: true, color: "text-weak" }),
      ui.button({ text: installing ? "Preparing…" : installed.has(choice.pack) ? "Set default" : "Install and use", variant: "primary",
        disabled: installing || captureBusy || Boolean(active) || Boolean(engine?.busy?.()), loading: installing, onPress: install }),
      ui.checkbox({
        text: "Automatically detect the language",
        description: "One language per recording. Short or uncertain speech uses " + selected().label + ".",
        checked: autoLanguage.Get(), onChange: event => setOption(autoLanguage, event.checked),
      }),
      ui.text("Microphone", { size: 16, weight: "semibold" }),
      ui.row({ gap: 8, align: "center" }, [
        ui.select({
          w: "full", value: microphone.Get(),
          options: [
            { value: "", label: "System default" },
            ...devices.map(device => ({ value: device.id, label: device.name })),
            ...(microphone.Get() && !devices.some(device => device.id === microphone.Get())
              ? [{ value: microphone.Get(), label: "Previously selected microphone" }] : []),
          ],
          onChange: event => { microphone.Set(event.value); settings.Refresh(); },
        }),
        ui.button({ text: "Refresh", disabled: listingDevices, loading: listingDevices, onPress: listDevices }),
      ]),
      deviceListFailed ? ui.text("Could not list microphone devices.", { size: 12 }) : null,
      ui.text("Glossary", { size: 16, weight: "semibold" }),
      ui.checkbox({
        text: "Persian programming terms",
        description: "Prioritize technical terms in Persian and use English spellings. Custom aliases take priority.",
        checked: programming.Get(), onChange: event => setOption(programming, event.checked),
      }),
      ui.text("One hint or spoken => written alias per line. Up to 32 lines, 100 characters each.", { size: 12, wrap: true }),
      ui.field({ editor: glossaryEditor, w: "full", h: 84, multiline: true, dir: "auto",
        placeholder: "e.g. OpenCode" }),
      ui.checkbox({ text: "Format longer transcripts into paragraphs", checked: paragraphs.Get(),
        onChange: event => setOption(paragraphs, event.checked) }),
    ]),
  });

  // Some compact hosts omit the native spinner. Animate the label too, only while waiting.
  let pulse, frame = 0;
  function waitingLabel(title) {
    if (!pulse) pulse = setTimeout(() => {
      pulse = null;
      frame = (frame + 1) % 3;
      if (!disposed) toolbar.Refresh();
    }, 250);
    return title.replace(/…$/, ["…", ".", ".."][frame]);
  }

  const toolbar = ctx.AddSlot({
    id: "dictation", at: "composer.toolbar",
    render: (view, props) => {
      const starting = active?.phase === "starting";
      const recording = active?.phase === "recording";
      const busy = installing || captureBusy || Boolean(active && !recording && !starting);
      // Loading disables the main button. A separate action can start another recording.
      if (!active && !busy) {
        const route = routeKey();
        const pending = pendingResults.get(route);
        const waiting = pending?.some(item => item.attempt <= 5);
        const decoding = Array.from(recordings).some(([task, entry]) => !entry.failed && task.route === route);
        if (waiting || decoding) {
          const text = waiting ? "Inserting…" : "Transcribing…";
          return ui.row({ gap: 4, align: "center" }, [
            ui.button({ text: waitingLabel(text), label: text, loading: true, disabled: true, size: "small", variant: "ghost" }),
            ui.button({ icon: "waveform", label: "Dictate", help: "Start another recording",
              size: "small", variant: "ghost", onPress: start }),
          ]);
        }
      }
      const title = recording ? "Stop" : captureBusy ? "Stopping…" : active?.phase === "decoding" ? "Transcribing…" :
        starting ? "Opening mic…" : installing ? "Installing…" : "Dictate";
      const button = ui.button({
        icon: recording ? "stop" : starting || busy ? undefined : "waveform",
        text: starting || busy ? waitingLabel(title) : props.compact && !active ? undefined : title,
        label: title, help: recording ? "Stop and insert text" : "OpenCode TinyASR · " + selectedLabel(),
        size: "small", variant: recording ? "danger" : "ghost",
        disabled: busy || starting, loading: starting || busy, onPress: recording ? stop : start,
      });
      if (!active) {
        if (busy) return button;
        const route = routeKey();
        if (pendingResults.has(route)) return ui.row({ gap: 4 }, [button,
          ui.button({ text: "Insert transcript", size: "small", onPress: flushPending })]);
        for (const [task, entry] of recordings) {
          if (!entry.failed || task.route !== route) continue;
          return ui.row({ gap: 4 }, [button,
            ui.button({ text: "Retry", size: "small", onPress: () => {
              if (recordings.get(task) === entry && !engine?.busy?.()) transcribe(task, entry.bytes);
            } }),
            ui.button({ text: "Discard", size: "small", onPress: () => {
              if (recordings.get(task) === entry) recordings.delete(task);
              toolbar.Refresh();
            } })]);
        }
        return button;
      }
      return ui.row({ gap: 4, align: "center" }, [
        button,
        ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: cancel }),
      ]);
    },
  });
  app.RouteChanged.Connect(() => {
    if (active && active.route !== routeKey()) {
      if (active.phase === "recording") void stop();
      else cancel();
    }
    flushPending();
    toolbar.Refresh();
    setTimeout(() => { if (!disposed) flushPending(); }, 150);
  });
  ctx.Disposing.Connect(() => {
    disposed = true;
    clearTimeout(pulse);
    for (const timer of deliveryTimers.values()) clearTimeout(timer);
    deliveryTimers.clear();
    recordings.clear();
    pendingResults.clear();
    cancel();
    clearEngine();
    nativeCapture?.close();
  });
  void listDevices();
  void listInstalled();
});
