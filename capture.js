// Keep device access and model processing in separate child processes.
module.exports = function createCapture(process, program, onError) {
  const worker = process.Spawn({ program, args: ["capture"], keepStdin: true, encoding: "utf8" });
  let ready = false, closed = false, buffer = "", nextId = 1, current, listing;
  const commands = [];
  const deadline = setTimeout(() => abort("The microphone helper did not start."), 10000);

  function write(command) {
    if (closed) return;
    if (!ready) return commands.push(command);
    // The desktop JS runtime may not expose browser encoding APIs.
    const line = JSON.stringify(command).replace(/[^\x00-\x7f]/g,
      c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) + "\n";
    try {
      if (worker.WriteBytes(Uint8Array.from(line, c => c.charCodeAt(0)), false)) return;
    } catch {}
    abort("Could not reach the microphone helper.");
  }

  function finish(error) {
    const task = current;
    current = null;
    if (!task) return;
    clearTimeout(task.timer);
    if (!error && task.expected !== task.size) error = new Error("Incomplete recording");
    if (error) {
      (task.reject || task.rejectStart)(error);
      if (error.message !== "cancelled") task.failed?.();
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
    listing?.reject(new Error("Closed"));
    finish(new Error("cancelled"));
    worker.Kill();
  }

  function abort(message) {
    if (closed) return;
    finish(new Error(message));
    close();
    onError(message);
  }

  function receive(line) {
    if (!ready && line === "READY") {
      ready = true;
      clearTimeout(deadline);
      for (const command of commands.splice(0)) write(command);
      return;
    }
    let event;
    try { event = JSON.parse(line); }
    catch { return abort("Invalid microphone response."); }
    if (event.event === "devices") {
      if (Array.isArray(event.devices)) listing?.resolve(event.devices);
      else listing?.reject(new Error("Device listing failed"));
      listing = null;
      return;
    }
    const task = current;
    if (!task || task.id !== event.id) return;
    switch (event.event) {
      case "started": task.started(); break;
      case "pcm": {
        if (!/^(?:[0-9a-f]{4})+$/i.test(event.data) ||
            task.size + event.data.length / 2 > 5760000) return abort("Invalid audio frame.");
        const bytes = new Uint8Array(event.data.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(event.data.slice(i*2, i*2+2), 16);
        task.parts.push(bytes);
        task.size += bytes.length;
        task.chunk?.(bytes);
        task.level?.(event.level);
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
    list() {
      if (closed || listing) return Promise.reject(new Error("Device listing unavailable"));
      return new Promise((resolve, reject) => {
        listing = { resolve, reject };
        write({ op: "list", id: 0 });
      });
    },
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
      else commands.splice(commands.findIndex(c => c.id === id), 1);
    },
  };
};
