// Keep device access and model processing in separate child processes.
module.exports = function createCapture(process, program, onError = () => {}) {
  let connection, disposed = false;
  function connect() {
    if (disposed) throw new Error("Capture closed");
    if (!connection) connection = openHelper(process, program, message => {
      connection = null;
      onError(message);
    });
    return connection;
  }
  return {
    async list() {
      const result = await process.RunAsync({ program, args: ["devices"], timeout: 5 });
      if (!result.ok) throw new Error("Device listing failed");
      const devices = JSON.parse(result.stdout);
      if (!Array.isArray(devices)) throw new Error("Invalid device list");
      return devices;
    },
    start: (device, callbacks) => connect().start(device, callbacks),
    stop: () => connection?.stop() ?? Promise.resolve(new Uint8Array()),
    cancel: () => connection?.cancel(),
    reset() { connection?.close(); connection = null; },
    close() { disposed = true; connection?.close(); connection = null; },
  };
};

function openHelper(process, program, onError) {
  let worker;
  try {
    worker = process.Spawn({ program, args: ["capture"], keepStdin: true, encoding: "utf8" });
  } catch {
    const error = new Error("Recorder could not launch.");
    error.beforeStart = true;
    throw error;
  }
  let ready = false, closed = false, buffer = "", nextId = 1, current;
  let queuedStart;
  const deadline = setTimeout(() => abort("Recorder startup timed out."), 1500);
  // A fast child can print READY before the host connects Output. Probe with
  // a device query only. Never replay a microphone start on an uncertain write.
  let probe = setTimeout(checkReady, 350);

  function checkReady() {
    if (ready || closed) return;
    if (!send({ op: "list", id: 0 })) probe = setTimeout(checkReady, 250);
  }

  function markReady() {
    ready = true;
    clearTimeout(deadline);
    clearTimeout(probe);
    if (queuedStart) write(queuedStart);
    queuedStart = null;
  }

  function write(command) {
    if (closed) return;
    if (!ready) { queuedStart = command; return; }
    if (!send(command)) abort("Could not reach the microphone helper.");
  }

  function send(command) {
    // The desktop JS runtime may not expose browser encoding APIs.
    const line = JSON.stringify(command).replace(/[^\x00-\x7f]/g,
      c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) + "\n";
    try {
      return worker.WriteBytes(Uint8Array.from(line, c => c.charCodeAt(0)), false);
    } catch {}
    return false;
  }

  function finish(error) {
    const task = current;
    current = null;
    if (!task) return;
    clearTimeout(task.timer);
    if (!error && task.expected !== task.size) error = new Error("Incomplete recording");
    if (error) {
      (task.reject || task.rejectStart)(error);
      if (task.recording && !task.reject && error.message !== "cancelled") task.failed?.();
      return;
    }
    const bytes = new Uint8Array(task.size);
    let offset = 0;
    for (const part of task.parts) { bytes.set(part, offset); offset += part.length; }
    if (task.resolve) task.resolve(bytes);
    else task.ended?.(bytes);
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    clearTimeout(probe);
    queuedStart = null;
    finish(new Error("cancelled"));
    try { worker.Kill(); } catch {}
  }

  function abort(message) {
    if (closed) return;
    const error = new Error(message);
    // Before READY no start command was sent, so another recorder can safely open.
    error.beforeStart = !ready;
    finish(error);
    close();
    onError(message);
  }

  function receive(line) {
    if (closed) return;
    if (line === "READY") {
      if (!ready) markReady();
      return;
    }
    let event;
    try { event = JSON.parse(line); }
    catch { return abort("Invalid microphone response."); }
    if (event.event === "devices") {
      if (!ready) markReady();
      return;
    }
    const task = current;
    if (!task || task.id !== event.id) return;
    switch (event.event) {
      case "started": task.recording = true; task.started(); break;
      case "pcm": {
        if (!/^(?:[0-9a-f]{4})+$/i.test(event.data) ||
            task.size + event.data.length / 2 > 5760000) return abort("Invalid audio frame.");
        const bytes = new Uint8Array(event.data.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(event.data.slice(i*2, i*2+2), 16);
        task.parts.push(bytes);
        task.size += bytes.length;
        break;
      }
      case "error":
      case "fault": return finish(new Error("Microphone unavailable"));
      case "end": task.expected = event.bytes; break;
      case "released": task.released = true; break;
    }
    if (task.released && task.expected !== undefined) finish();
  }

  worker.Output.Connect((stream, chunk) => {
    if (closed || stream !== "stdout") return;
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (line) receive(line);
    }
  });
  worker.Exited.Connect(() => abort("The microphone helper stopped."));
  return {
    close,
    start(device, callbacks = {}) {
      if (closed || current) return Promise.reject(new Error("Microphone busy"));
      return new Promise((resolve, reject) => {
        current = { ...callbacks, id: nextId++, parts: [], size: 0, started: resolve, rejectStart: reject };
        write({ op: "start", id: current.id, device: device || "" });
      });
    },
    stop() {
      if (!current) return Promise.resolve(new Uint8Array());
      return new Promise((resolve, reject) => {
        current.resolve = resolve;
        current.reject = reject;
        current.timer = setTimeout(() => abort("Microphone stop timed out."), 5000);
        write({ op: "stop", id: current.id });
      });
    },
    cancel() {
      if (!current) return;
      const id = current.id;
      finish(new Error("cancelled"));
      if (ready) write({ op: "cancel", id });
      else queuedStart = null;
    },
  };
}
