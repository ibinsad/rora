export const TRANSLATED_DONE = Symbol("translated_done");

export function sseLimit(value: unknown = 65536): number {
  if ((typeof value !== "number" && typeof value !== "string") || !/^[1-9]\d*$/.test(String(value)) || Number(value) > 262144) {
    throw new RangeError("RORA_SSE_MAX_EVENT_BYTES must be 1..262144 decimal bytes");
  }
  return Number(value);
}

export class SseOverflowError extends Error {
  constructor(readonly limit: number, prefix = "") {
    super(`${prefix}SSE frame exceeds ${limit / 1024} KiB`);
    this.name = "SseOverflowError";
  }
}

/** Count wire bytes, excluding only the two terminating line endings. */
export class EventBuffer {
  private data = new Uint8Array(0);
  private size = 0;
  private lineEnd = 0;
  readonly limit: number;
  constructor(limit?: number) { this.limit = sseLimit(limit); }

  *feed(chunk: Uint8Array) {
    for (const byte of chunk) {
      if (this.size === this.data.length) {
        const next = new Uint8Array(Math.min(this.limit + 4, Math.max(1024, 2 * this.size)));
        next.set(this.data);
        this.data = next;
      }
      this.data[this.size++] = byte;
      const cr = byte === 13;
      if (byte === 10) {
        const width = this.data[this.size - 2] === 13 ? 2 : 1;
        if (this.lineEnd) {
          const body = this.size - width - this.lineEnd;
          const raw = this.data.slice(0, this.size);
          this.size = this.lineEnd = 0;
          yield { raw, body };
          continue;
        }
        this.lineEnd = width;
      } else if (!cr || this.data[this.size - 2] === 13) {
        this.lineEnd = 0;
      }
      if (this.size - this.lineEnd - Number(cr) > this.limit) throw new SseOverflowError(this.limit);
    }
  }

  flush() {
    if (this.size > this.limit) throw new SseOverflowError(this.limit);
    const tail = this.data.slice(0, this.size);
    this.size = this.lineEnd = 0;
    return tail;
  }
}

export async function* sseFrames(reader: import("node:stream/web").ReadableStreamDefaultReader<Uint8Array>, limit?: number) {
  const decoder = new TextDecoder();
  const frames = new EventBuffer(limit);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = frames.flush();
        if (tail.length) yield decoder.decode(tail);
        return;
      }
      for (const { raw, body } of frames.feed(value)) yield decoder.decode(raw.subarray(0, body));
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  }
}
