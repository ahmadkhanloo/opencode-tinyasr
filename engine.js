// The host starts the process asynchronously. Only READY guarantees that stdin is writable.
module.exports = function createEngine(process, program, language, onError) {
  const worker = process.Spawn({
    program, args: ["serve", language], keepStdin: true, encoding: "utf8",
  });
  let ready = false;
  let closed = false;
  let buffer = "";
  let pending = null;
  let deadline = setTimeout(() => fail("The speech engine did not finish loading."), 15000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    pending = null;
    worker.Kill();
  }

  function fail(message) {
    if (closed) return;
    close();
    onError(message);
  }

  function send() {
    if (!ready || !pending || !pending.bytes) return;
    const bytes = pending.bytes;
    pending.bytes = null;
    deadline = setTimeout(() => fail("Transcription took too long. Try a shorter recording."), 60000);
    const count = bytes.length;
    const header = new Uint8Array([count & 255, (count >>> 8) & 255, (count >>> 16) & 255, count >>> 24]);
    if (!worker.WriteBytes(header, false) || !worker.WriteBytes(bytes, false)) {
      fail("The speech engine could not receive the recording.");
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
      } else if (pending && ready) {
        const callback = pending.done;
        pending = null;
        clearTimeout(deadline);
        let text;
        try { text = JSON.parse(line); }
        catch { return fail("Invalid response from the speech engine."); }
        if (typeof text !== "string") return fail("Invalid transcript from the speech engine.");
        callback(text);
      }
    }
  });
  worker.Exited.Connect(() => fail("The speech engine stopped. Check the selected model in Settings."));
  return {
    close,
    submit(bytes, done) {
      if (closed || pending) throw new Error("Engine unavailable");
      pending = { bytes, done };
      send();
    },
  };
};
