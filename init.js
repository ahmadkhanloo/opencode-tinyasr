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
  const timings = store.Value("timings", false);
  const glossary = store.Value("glossary", "");
  const programming = store.Value("persianProgramming", false);
  const glossaryEditor = ctx.CreateEditor(glossary.Get());
  const timingEditor = ctx.CreateEditor("");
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
  let active = null;
  let engine = null;
  let engineKey = null;
  let installing = false;
  let disposed = false;
  const nativeCapture = process && typeof process.Spawn === "function" ? createCapture(process, program, message => {
    if (!disposed) toast.Error("OpenCode TinyASR", message);
  }) : null;
  let captureBusy = false;
  const pendingResults = new Map();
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

  function clearPreview(task) {
    task?.chunkConnection?.Disconnect();
    if (task?.chunkConnection || task?.preview) composer.ClearGhostText?.();
    if (task) task.chunkConnection = null;
  }

  function cancel() {
    const task = active;
    active = null;
    if (task?.opening) clearTimeout(task.opening);
    if (task?.limit) clearTimeout(task.limit);
    if (task?.warmup) clearTimeout(task.warmup);
    if (task?.weakInput) clearTimeout(task.weakInput);
    task?.levelConnection?.Disconnect();
    const streaming = Boolean(task?.chunkConnection);
    if (task?.capture) nativeCapture.cancel();
    else if (task?.mic) task.mic.Cancel();
    clearPreview(task);
    if (streaming || task?.phase === "decoding") clearEngine();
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
      if (nativeCapture) {
        if (active) { clearPreview(active); active.preview = null; }
        if (!disposed) {
          toolbar.Refresh();
          settings.Refresh();
          toast.Error("OpenCode TinyASR", message);
        }
      } else fail(message);
    }, task);
    return engine;
  }

  async function hostStart() {
    if (active || installing || !composer.Active()) return;
    const task = {
      phase: "starting", route: routeKey(), language: selected().value,
      auto: autoLanguage.Get(), paragraphs: paragraphs.Get(),
      options: { glossary: glossaryPhrases(glossary.Get()), timings: timings.Get(),
        programming: programming.Get() },
      level: 0,
    };
    task.engineKey = JSON.stringify([task.language, task.auto, task.paragraphs]);
    active = task;
    task.opening = setTimeout(() => {
      if (active === task && task.phase === "starting") {
        fail("The microphone did not open. Check the input device in Settings and try again.");
      }
    }, 10000);
    toolbar.Refresh();
    try {
      const mic = await audio.StartCaptureAsync({
        deviceId: microphone.Get() || undefined,
        sampleRate: 16000, channels: 1, format: "pcm16", maxSeconds: 180,
      });
      clearTimeout(task.opening);
      task.opening = null;
      if (active !== task) {
        if (mic) mic.Cancel();
        return;
      }
      if (!mic) throw new Error("Microphone unavailable");
      task.mic = mic;
      task.phase = "recording";
      task.peak = 0;
      task.weakInput = setTimeout(() => {
        if (active !== task || task.phase !== "recording" || task.peak >= 0.008 || task.hasPreview) return;
        task.quiet = true;
        toolbar.Refresh();
      }, 3000);
      task.levelConnection = mic.Level.Connect(level => {
        if (active !== task || task.phase !== "recording" || !Number.isFinite(level)) return;
        task.peak = Math.max(task.peak, level);
        if (task.quiet && task.peak >= 0.008) {
          task.quiet = false;
          toolbar.Refresh();
        }
        const step = Math.round(Math.sqrt(Math.max(0, Math.min(1, level))) * 12);
        if (task.level === step) return;
        task.level = step;
        toolbar.Refresh();
      });
      task.limit = setTimeout(stop, 180000);
      toolbar.Refresh();
      // Give the host a frame to show the recording state before starting the model.
      if (!task.auto && typeof composer.SetGhostText === "function" && mic.Chunks?.Connect) {
        const worker = getEngine(task);
        worker.startPreview(task.options, text => {
          if (active !== task || task.phase !== "recording" || task.route !== routeKey()) return;
          if (text) {
            task.hasPreview = true;
            if (task.quiet) {
              task.quiet = false;
              toolbar.Refresh();
            }
            composer.SetGhostText(text, { kind: "status" });
          }
          else composer.ClearGhostText();
        });
        task.chunkConnection = mic.Chunks.Connect(bytes => {
          if (active === task && task.phase === "recording") worker.pushPreview(bytes);
        });
      } else if (!engine || engineKey !== task.engineKey) {
        task.warmup = setTimeout(() => {
          if (active !== task || task.phase !== "recording") return;
          try { getEngine(task); }
          catch { fail("Could not start the speech engine. Check the selected model in Settings."); }
        }, 50);
      }
    } catch {
      if (active === task) fail("Could not start recording. Check the input device in Settings and microphone access.");
    }
  }

  async function nativeStart() {
    if (active || captureBusy || installing || !composer.Active() || !nativeCapture) return;
    const task = {
      phase: "starting", route: routeKey(), language: selected().value,
      auto: autoLanguage.Get(), paragraphs: paragraphs.Get(),
      options: { glossary: glossaryPhrases(glossary.Get()), timings: timings.Get(), programming: programming.Get() },
      level: 0, capture: true,
    };
    task.engineKey = JSON.stringify([task.language, task.auto, task.paragraphs]);
    active = task; toolbar.Refresh();
    task.opening = setTimeout(() => {
      if (active === task && task.phase === "starting") { nativeCapture.cancel(); active = null; toolbar.Refresh(); }
    }, 10000);
    try {
      await nativeCapture.start(microphone.Get(), {
        chunk(bytes) {
          if (active !== task || !task.preview) return;
          try { task.preview.pushPreview(bytes); }
          catch { clearPreview(task); task.preview = null; }
        },
        level(value) {
          if (active !== task) return;
          const level = Math.round(Math.sqrt(Math.max(0, Math.min(1, value))) * 12);
          task.peak = Math.max(task.peak || 0, value);
          if (task.level === level && !task.quiet) return;
          if (task.peak >= 0.008) task.quiet = false;
          task.level = level;
          toolbar.Refresh();
        },
        failed() {
          if (active !== task) return;
          active = null;
          clearTimeout(task.opening);
          clearTimeout(task.weakInput);
          clearPreview(task);
          toolbar.Refresh();
          toast.Error("OpenCode TinyASR", "Check microphone access and reselect the input in Settings.");
        },
        ended(bytes) {
          if (active === task) void nativeStop(bytes);
        },
      });
    } catch {
      if (active === task) {
        active = null;
        clearTimeout(task.opening);
        toolbar.Refresh();
        toast.Error("OpenCode TinyASR", "Could not start recording.");
      }
      return;
    }
    if (active !== task) return;
    clearTimeout(task.opening);
    task.phase = "recording";
    task.weakInput = setTimeout(() => {
      if (active === task && !task.hasPreview && !(task.peak >= 0.008)) {
        task.quiet = true;
        toolbar.Refresh();
      }
    }, 3000);
    toolbar.Refresh();
    if (typeof composer.SetGhostText !== "function") return;
    try {
      task.preview = getEngine(task);
      task.preview.startPreview(task.options, text => {
        if (active !== task || task.route !== routeKey()) return;
        task.hasPreview = Boolean(text);
        if (text) {
          if (task.quiet) { task.quiet = false; toolbar.Refresh(); }
          composer.SetGhostText(text, { kind: "status" });
        } else composer.ClearGhostText();
      });
    } catch { task.preview = null; }
  }

  function deliver(task, result) {
    if (disposed) return;
    settings.Refresh();
    toolbar.Refresh();
    const target = task.route === routeKey() && composer.Active();
    if (!target) { const list = pendingResults.get(task.route) || []; list.push({ task, result }); pendingResults.set(task.route, list); return; }
    if (!result.text.trim()) return toast.Info("OpenCode TinyASR", "No speech detected.");
    composer.Focus(); composer.InsertText(result.text);
    if (task.options.timings && timings.Get()) {
      timingEditor.SetText((result.words || []).map(word => word.start.toFixed(2) + "–" + word.end.toFixed(2) + " s  " + word.text).join("\n"));
      settings.Refresh();
    }
  }

  async function nativeStop(completed) {
    const task = active;
    if (!task || task.phase !== "recording" || !nativeCapture) return;
    const stopped = completed instanceof Uint8Array ? completed : nativeCapture.stop();
    active = null;
    captureBusy = true;
    clearTimeout(task.weakInput);
    clearPreview(task);
    toolbar.Refresh();
    try {
      const bytes = await stopped;
      if (disposed) return;
      captureBusy = false; toolbar.Refresh();
      if (!bytes.length) return toast.Error("OpenCode TinyASR", "No audio was captured. Check the input device.");
      getEngine(task).submit(bytes, result => deliver(task, result), task.options);
      toolbar.Refresh();
    } catch { captureBusy = false; toolbar.Refresh(); toast.Error("OpenCode TinyASR", "Could not read the recording."); }
  }

  async function hostStop() {
    const task = active;
    if (!task || task.phase !== "recording") return;
    clearTimeout(task.limit);
    if (task.warmup) clearTimeout(task.warmup);
    if (task.weakInput) clearTimeout(task.weakInput);
    clearPreview(task);
    task.levelConnection?.Disconnect();
    task.levelConnection = null;
    task.phase = "decoding";
    toolbar.Refresh();
    try {
      const bytes = await task.mic.StopAsync();
      task.mic = null;
      if (active !== task) return;
      if (!bytes?.length) return fail("No audio was captured. Check the input device.");
      getEngine(task).submit(bytes, result => {
        if (active !== task) return;
        active = null;
        toolbar.Refresh();
        if (task.route !== routeKey() || !composer.Active()) return;
        if (!result.text.trim()) return toast.Info("OpenCode TinyASR", "No speech detected.");
        if (task.options.timings && timings.Get()) {
          timingEditor.SetText((result.words || []).map(word =>
            word.start.toFixed(2) + "–" + word.end.toFixed(2) + " s  " + word.text).join("\n"));
          settings.Refresh();
        }
        composer.Focus();
        composer.InsertText(result.text);
        if (task.auto) {
          const used = languages.find(item => item.value === result.language);
          if (used) toast.Info("OpenCode TinyASR", "Transcribed in " + used.label + ".");
        }
      }, task.options);
    } catch {
      if (active === task) fail("Could not read the recording. Try again.");
    }
  }

  const start = nativeCapture ? nativeStart : hostStart;
  const stop = nativeCapture ? nativeStop : hostStop;

  function flushPending() {
    const list = pendingResults.get(routeKey());
    if (!list) return;
    pendingResults.delete(routeKey());
    for (const item of list) deliver(item.task, item.result);
  }

  async function install() {
    if (installing || active || captureBusy || engine?.busy?.()) return;
    installing = true;
    const requested = choice;
    settings.Refresh();
    toolbar.Refresh();
    try {
      const result = await process.RunAsync({
        program, args: ["install", requested.value], timeout: 240,
      });
      if (disposed) return;
      if (!result.ok) throw new Error("Install failed");
      clearEngine();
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
    if (option === timings && !checked) timingEditor.SetText("");
    settings.Refresh();
    toolbar.Refresh();
  }

  const settings = ctx.AddSettingsPage({
    id: "language", title: "OpenCode TinyASR", icon: "waveform",
    description: "Choose your microphone, languages and transcript options.",
    entries: [
      { id: "language", title: "Dictation language", keywords: "speech model Persian English auto" },
      { id: "microphone", title: "Microphone", keywords: "audio device recording" },
      { id: "glossary", title: "Transcript options", keywords: "glossary paragraphs timestamps" },
    ],
    render: () => ui.col({ w: "full", gap: 12, pad: 16 }, [
      ui.text("Dictation language", { size: 16, weight: "semibold" }),
      ui.text("Active: " + selectedLabel(), { size: 13 }),
      ui.select({
        w: "full", value: choice.value, options: languages.map(item => ({value: item.value, label: item.label})),
        disabled: installing || captureBusy || Boolean(active) || Boolean(engine?.busy?.()),
        onChange: event => {
          const option = languages.find(item => item.value === event.value);
          if (option) choice = option;
          settings.Refresh();
        },
      }),
      ui.text("Model size: " + Math.round(choice.size / 1000000) + " MB. Installed models work offline.",
        { size: 12, wrap: true, color: "text-weak" }),
      ui.button({ text: installing ? "Installing…" : "Install and use", variant: "primary",
        disabled: installing || captureBusy || Boolean(active) || Boolean(engine?.busy?.()), loading: installing, onPress: install }),
      ui.checkbox({
        text: "Automatically detect the language",
        description: "Use installed model packs. Short or uncertain recordings use the selected language.",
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
        description: "Use common English spellings for Persian dictation. Custom aliases take priority.",
        checked: programming.Get(), onChange: event => setOption(programming, event.checked),
      }),
      ui.text("One hint or spoken => written alias per line. Up to 32 lines, 100 characters each.", { size: 12, wrap: true }),
      ui.field({ editor: glossaryEditor, w: "full", h: 84, multiline: true, dir: "auto",
        placeholder: "e.g. OpenCode" }),
      ui.checkbox({ text: "Format longer transcripts into paragraphs", checked: paragraphs.Get(),
        onChange: event => setOption(paragraphs, event.checked) }),
      ui.checkbox({ text: "Show word timings for the last transcript", checked: timings.Get(),
        onChange: event => setOption(timings, event.checked) }),
      timings.Get() && timingEditor.Text()
        ? ui.field({ editor: timingEditor, w: "full", h: 150, multiline: true, readOnly: true, dir: "ltr" })
        : null,
    ]),
  });

  const toolbar = ctx.AddSlot({
    id: "dictation", at: "composer.toolbar",
    render: (view, props) => {
      const starting = active?.phase === "starting";
      const recording = active?.phase === "recording";
      const busy = installing || captureBusy || Boolean(active && !recording && !starting);
      // OpenCode disables loading buttons. Keep the primary action clickable.
      const withSpinner = (action, text) => ui.row({ gap: 4, align: "center" }, [
        action,
        ui.button({ text, label: text, size: "small", variant: "ghost", loading: true, disabled: true }),
      ]);
      if (starting && nativeCapture) return withSpinner(ui.button({
        text: "Cancel", label: "Cancel microphone startup", size: "small", variant: "ghost",
        disabled: false, loading: false, onPress: cancel,
      }), "Opening mic…");
      const title = recording ? "Stop" : captureBusy ? "Stopping…" : active?.phase === "decoding" ? "Transcribing…" :
        starting ? "Opening mic…" : installing ? "Installing…" : "Dictate";
      const button = ui.button({
        icon: recording ? "stop" : "waveform", text: props.compact && !starting && !busy ? undefined : title,
        label: title, help: recording ? "Stop and insert text" : "OpenCode TinyASR · " + selectedLabel(),
        size: "small", variant: recording ? "danger" : "ghost",
        disabled: busy, loading: starting || busy, onPress: recording ? stop : starting ? cancel : start,
      });
      if (!active) return !busy && engine?.busy?.() ? withSpinner(button, "Transcribing…") : button;
      return ui.row({ gap: 4, align: "center" }, [
        button,
        ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: cancel }),
        ...(recording ? [ui.progressBar({ w: 42, h: 4, value: active.level, max: 12, help: "Microphone level" })] : []),
        ...(recording && active.quiet ? [ui.text("Low input", { size: 12, color: "text-weak" })] : []),
      ]);
    },
  });
  app.RouteChanged.Connect(() => {
    if (active && active.route !== routeKey()) {
      if (active.capture && active.phase === "recording") void nativeStop();
      else cancel();
    }
    flushPending();
    setTimeout(() => { if (!disposed) flushPending(); }, 150);
    if (timingEditor.Text()) {
      timingEditor.SetText("");
      settings.Refresh();
    }
  });
  ctx.Disposing.Connect(() => {
    disposed = true;
    cancel();
    clearEngine();
    nativeCapture?.close();
  });
  void listDevices();
});
