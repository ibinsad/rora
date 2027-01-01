export const TRANSLATED_DONE = Symbol("translated_done");

/** Translation only: never rewrite the raw gateway stream. */
export async function* sseFrames(reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  const frame = new Uint8Array(64 * 1024);
  let length = 0;
  let pendingCR = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        // A final CR is a line ending, not part of the JSON payload.
        if (length) yield decoder.decode(frame.subarray(0, length));
        return;
      }
      for (const byte of value) {
        if (pendingCR) {
          pendingCR = false;
          if (byte !== 10) {
            if (length === frame.length) throw new Error("SSE frame exceeds 64 KiB");
            frame[length++] = 13;
          }
        }
        if (byte === 13) {
          pendingCR = true;
        } else if (byte === 10 && length && frame[length - 1] === 10) {
          yield decoder.decode(frame.subarray(0, length - 1));
          length = 0;
        } else {
          if (length === frame.length) throw new Error("SSE frame exceeds 64 KiB");
          frame[length++] = byte;
        }
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}
