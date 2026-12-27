const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const createEngine = require("./engine.js");
const catalog = require("./catalog.js");

module.exports = plugin.defineWindow((ctx) => {
  const app = ctx.GetService("App");
  const audio = ctx.GetService("Audio");
  const composer = ctx.GetService("Composer");
  const process = ctx.GetService("Process");
  const toast = ctx.GetService("Toast");
  const preference = ctx.GetService("Store").Value("language", "fa");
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
  let engineLanguage = null;
  let installing = false;
  let disposed = false;

  function routeKey() {
    const route = app.Route();
    return JSON.stringify([route.kind, route.server, route.directory, route.sessionId]);
  }

  function cancel() {
    const task = active;
    active = null;
    if (task?.limit) clearTimeout(task.limit);
    if (task?.warmup) clearTimeout(task.warmup);
    if (task?.mic) task.mic.Cancel();
    if (task?.phase === "decoding" && engine) {
      engine.close();
      engine = null;
    }
    if (!disposed) toolbar.Refresh();
  }

  function fail(message) {
    if (disposed) return;
    cancel();
    toast.Error("OpenCode TinyASR", message);
  }

  function getEngine(language) {
    if (engine && engineLanguage === language) return engine;
    if (engine) engine.close();
    engine = null;
    engineLanguage = language;
    engine = createEngine(process, program, language, message => {
      engine = null;
      fail(message);
    });
    return engine;
  }

  async function start() {
    if (active || installing || !composer.Active()) return;
    const task = { phase: "starting", route: routeKey(), language: selected().value };
    active = task;
    toolbar.Refresh();
    try {
      const mic = await audio.StartCaptureAsync({
        sampleRate: 16000, channels: 1, format: "pcm16", maxSeconds: 180,
      });
      if (active !== task) {
        if (mic) mic.Cancel();
        return;
      }
      if (!mic) throw new Error("Microphone unavailable");
      task.mic = mic;
      task.phase = "recording";
      task.limit = setTimeout(stop, 180000);
      toolbar.Refresh();
      // Give the host a frame to show the recording state before starting the model.
      if (!engine || engineLanguage !== task.language) {
        task.warmup = setTimeout(() => {
          if (active !== task || task.phase !== "recording") return;
          try { getEngine(task.language); }
          catch { fail("Could not start the speech engine. Check the selected model in Settings."); }
        }, 50);
      }
    } catch {
      if (active === task) fail("Could not start recording. Check the default input device and microphone access.");
    }
  }

  async function stop() {
    const task = active;
    if (!task || task.phase !== "recording") return;
    clearTimeout(task.limit);
    if (task.warmup) clearTimeout(task.warmup);
    task.phase = "decoding";
    toolbar.Refresh();
    try {
      const bytes = await task.mic.StopAsync();
      task.mic = null;
      if (active !== task) return;
      if (!bytes?.length) return fail("No audio was captured. Check the default input device.");
      getEngine(task.language).submit(bytes, text => {
        if (active !== task) return;
        active = null;
        toolbar.Refresh();
        if (task.route !== routeKey() || !composer.Active()) return;
        if (!text.trim()) return toast.Info("OpenCode TinyASR", "No speech detected.");
        composer.Focus();
        composer.InsertText(text);
      });
    } catch {
      if (active === task) fail("Could not read the recording. Try again.");
    }
  }

  async function install() {
    if (installing || active) return;
    installing = true;
    settings.Refresh();
    toolbar.Refresh();
    try {
      const result = await process.RunAsync({
        program, args: ["install", choice.value], timeout: 240,
      });
      if (disposed) return;
      if (!result.ok) throw new Error("Install failed");
      if (engine) engine.close();
      engine = null;
      preference.Set(choice.value);
      toast.Success("OpenCode TinyASR", choice.label + " is ready.");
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

  const settings = ctx.AddSettingsPage({
    id: "language", title: "OpenCode TinyASR", icon: "waveform",
    description: "Install a language for local voice dictation.",
    entries: [{ id: "language", title: "Dictation language", keywords: "speech voice model Persian English" }],
    render: () => ui.col({ w: "full", gap: 12, pad: 16 }, [
      ui.text("Dictation language", { size: 16, weight: "semibold" }),
      ui.text("Active: " + selected().label, { size: 13 }),
      ui.select({
        w: "full", value: choice.value, options: languages.map(item => ({value: item.value, label: item.label})),
        disabled: installing,
        onChange: event => {
          const option = languages.find(item => item.value === event.value);
          if (option) choice = option;
          settings.Refresh();
        },
      }),
      ui.text("Model size: " + Math.round(choice.size / 1000000) + " MB. Installed models work offline.",
        { size: 12, wrap: true, color: "text-weak" }),
      ui.button({ text: installing ? "Installing…" : "Install and use", variant: "primary",
        disabled: installing, loading: installing, onPress: install }),
    ]),
  });

  const toolbar = ctx.AddSlot({
    id: "dictation", at: "composer.toolbar",
    render: (view, props) => {
      const starting = active?.phase === "starting";
      const recording = active?.phase === "recording";
      const busy = installing || Boolean(active && !recording);
      const title = recording ? "Stop" : active?.phase === "decoding" ? "Transcribing…" :
        starting ? "Opening mic…" : installing ? "Installing…" : "Dictate";
      const button = ui.button({
        icon: recording ? "stop" : "waveform", text: props.compact && !starting ? undefined : title,
        label: title, help: recording ? "Stop and insert text" : "OpenCode TinyASR · " + selected().label,
        size: "small", variant: recording ? "danger" : "ghost",
        disabled: busy, loading: starting, onPress: recording ? stop : start,
      });
      if (!active) return button;
      return ui.row({ gap: 4, align: "center" }, [
        button, ui.button({ text: "Cancel", size: "small", variant: "ghost", onPress: cancel }),
      ]);
    },
  });
  app.RouteChanged.Connect(() => {
    if (active && active.route !== routeKey()) cancel();
  });
  ctx.Disposing.Connect(() => {
    disposed = true;
    cancel();
    if (engine) engine.close();
  });
});
