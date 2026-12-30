// The host starts the process asynchronously. Only READY guarantees that stdin is writable.
module.exports = function createEngine(process, program, language, onError, options = {}) {
  const args = ["dictate", language];
  if (options.auto) args.push("--auto");
  if (options.paragraphs) args.push("--paragraphs");
  const worker = process.Spawn({
    program, args, keepStdin: true, encoding: "utf8",
  });
  let ready = false;
  let closed = false;
  let buffer = "";
  let pending = null;
  const queue = [];
  let deadline = setTimeout(() => fail("The speech engine did not finish loading."), 15000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    pending = null;
    queue.length = 0;
    try { worker.Kill(); } catch {}
  }

  function fail(message) {
    if (closed) return;
    close();
    onError(message);
  }

  function encodeOptions(options) {
    // Encode quotes and non-ASCII characters the same way on every supported host.
    const json = JSON.stringify(options).replace(/[^\x00-\x7f]/g,
      ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
    return Uint8Array.from(json, ch => ch.charCodeAt(0));
  }

  function write(bytes) {
    try {
      if (worker.WriteBytes(bytes, false)) return true;
    } catch {}
    fail("The speech engine could not receive the recording.");
    return false;
  }

  function send() {
    if (!pending && queue.length) pending = queue.shift();
    if (!ready || !pending || !pending.bytes) return;
    const bytes = pending.bytes;
    pending.bytes = null;
    deadline = setTimeout(() => fail("Transcription took too long. Try a shorter recording."), 60000);
    const json = encodeOptions(pending.options);
    const request = new Uint8Array(json.length + 8);
    const view = new DataView(request.buffer);
    view.setUint32(0, json.length, true);
    request.set(json, 4);
    view.setUint32(json.length + 4, bytes.length, true);
    if (write(request)) {
      write(bytes);
    }
  }

  worker.Output.Connect((stream, chunk) => {
    if (closed || stream !== "stdout") return;
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!ready && line === "READY") {
        ready = true;
        clearTimeout(deadline);
        send();
      } else if (ready && line) {
        let result;
        try { result = JSON.parse(line); }
        catch { return fail("Invalid response from the speech engine."); }
        if (!pending) continue;
        if (typeof result?.text !== "string" || typeof result.language !== "string") {
          return fail("Invalid transcript from the speech engine.");
        }
        const callback = pending.done;
        pending = null;
        clearTimeout(deadline);
        callback(result);
        send();
      }
    }
  });
  worker.Exited.Connect(() => fail("The speech engine stopped. Check the selected model in Settings."));
  return {
    close,
    busy: () => Boolean(pending || queue.length),
    submit(bytes, done, options = {}) {
      if (closed) throw new Error("Engine unavailable");
      queue.push({ bytes, done, options });
      if (!pending) pending = queue.shift();
      send();
    },
  };
};
