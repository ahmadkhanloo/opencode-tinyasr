// The host starts the process asynchronously. Only READY guarantees that stdin is writable.
const MAX_PREVIEW_BYTES = 96000; // Three seconds of 16 kHz, mono PCM16.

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
  let preview = null;
  let previewOwner = null;
  let deadline = setTimeout(() => fail("The speech engine did not finish loading."), 15000);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    pending = null;
    queue.length = 0;
    preview = null;
    worker.Kill();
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
    if (worker.WriteBytes(bytes, false)) return true;
    fail("The speech engine could not receive the recording.");
    return false;
  }

  function previewFrame(kind, chunks, size) {
    const frame = new Uint8Array(size + 8);
    const header = new DataView(frame.buffer);
    header.setUint32(0, kind, true);
    header.setUint32(4, size, true);
    let offset = 8;
    for (const chunk of chunks) {
      frame.set(chunk, offset);
      offset += chunk.length;
    }
    return write(frame);
  }

  function sendPreview() {
    if (!ready || !preview || previewOwner || !preview.size) return;
    if (!preview.started) {
      preview.started = true;
      const options = encodeOptions(preview.options);
      if (!previewFrame(0xffffffff, [options], options.length)) return;
    }
    const { chunks, size } = preview;
    preview.chunks = [];
    preview.size = 0;
    previewOwner = preview;
    previewFrame(0xfffffffe, chunks, size);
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
        sendPreview();
      } else if (ready && line) {
        let result;
        try { result = JSON.parse(line); }
        catch { return fail("Invalid response from the speech engine."); }
        if (result && Object.prototype.hasOwnProperty.call(result, "preview")) {
          const owner = previewOwner;
          previewOwner = null;
          if (preview && owner === preview) {
            if (preview.started && typeof result.preview === "string") preview.show(result.preview);
          }
          sendPreview();
          continue;
        }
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
    startPreview(options, show) {
      preview = { options, show, chunks: [], size: 0, started: false };
    },
    pushPreview(bytes) {
      if (!preview) return;
      if (bytes.length > MAX_PREVIEW_BYTES) bytes = bytes.subarray(bytes.length - MAX_PREVIEW_BYTES);
      preview.chunks.push(bytes);
      preview.size += bytes.length;
      if (preview.size > MAX_PREVIEW_BYTES) {
        while (preview.size > MAX_PREVIEW_BYTES) preview.size -= preview.chunks.shift().length;
        if (preview.started) preview.show("");
        // Resume with a fresh decoder at the next acknowledgement. Stop still has the full PCM.
        preview.started = false;
      }
      sendPreview();
    },
    submit(bytes, done, options = {}) {
      if (closed) throw new Error("Engine unavailable");
      preview = null;
      queue.push({ bytes, done, options });
      if (!pending) pending = queue.shift();
      send();
    },
  };
};
