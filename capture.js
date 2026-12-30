// Persistent microphone helper. It never opens the device until start().
module.exports = function createCapture(process, program, onError) {
  const worker = process.Spawn({ program, args: ["capture"], keepStdin: true, encoding: "utf8" });
  let ready = false, closed = false, buffer = "", nextId = 1, current = null, commandQueue = [];
  const deadline = setTimeout(() => { if (!ready) onError("The microphone helper did not start."); }, 10000);
  const write = value => {
    if (!ready) { commandQueue.push(value); return true; }
    return worker.WriteBytes(new TextEncoder().encode(JSON.stringify(value) + "\n"));
  };
  function close() { if (closed) return; closed = true; clearTimeout(deadline); worker.Kill(); current = null; }
  function finish(error) {
    const task = current; current = null; if (!task) return;
    const reject = task.reject || task.rejectStart;
    const resolve = task.resolve;
    if (error) reject?.(error); else if (resolve) resolve(new Uint8Array(task.bytes));
  }
  worker.Output.Connect((stream, chunk) => {
    if (closed || stream !== "stdout") return;
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim(); buffer = buffer.slice(at + 1); if (!line) continue;
      if (!ready && line === "READY") { ready = true; clearTimeout(deadline); for (const command of commandQueue.splice(0)) write(command); continue; }
      let event; try { event = JSON.parse(line); } catch { onError("The microphone helper returned invalid data."); return; }
      if (!current || event.id !== current.id) continue;
      if (event.event === "started") current.started?.();
      else if (event.event === "level") current.level?.(event.level);
      else if (event.event === "pcm") { const bytes = new Uint8Array(event.data.length / 2); for (let i=0;i<bytes.length;i++) bytes[i]=parseInt(event.data.slice(i*2,i*2+2),16); current.bytes.push(...bytes); current.chunk?.(bytes); current.level?.(event.level); }
      else if (event.event === "error" || event.event === "fault") { current.failed?.(); finish(new Error("The microphone stopped unexpectedly.")); }
      else if (event.event === "end") { current.expected = event.bytes; if (current.released) finish(); }
      else if (event.event === "released") { current.released = true; if (current.expected !== undefined) finish(); }
    }
  });
  worker.Exited.Connect(() => { if (!closed) { finish(new Error("The microphone helper stopped.")); onError("The microphone helper stopped."); } });
  return {
    close,
    start(device, callbacks = {}) {
      if (closed || current) return Promise.reject(new Error("Microphone busy"));
      const task = { id: nextId++, bytes: [], ...callbacks };
      current = task; write({ op: "start", id: task.id, device: device || "" });
      return new Promise((resolve, reject) => { task.resolveStart = resolve; task.rejectStart = reject; task.started = () => resolve(task); });
    },
    stop() {
      if (!current) return Promise.resolve(new Uint8Array());
      const task = current;
      return new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; write({ op: "stop", id: task.id }); });
    },
    cancel() { if (current) { const id = current.id; write({ op: "cancel", id }); finish(new Error("cancelled")); } },
  };
};
