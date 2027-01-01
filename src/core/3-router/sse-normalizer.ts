import { EventBuffer, SseOverflowError } from "../../adapters/sse-frames";

/**
 * Incremental SSE normalizer + reasoning translator (Commit 5, Milestone B).
 *
 * Dual-mode contract:
 *  - Raw passthrough: byte-exact relay of complete SSE messages (delimiter
 *    included). Used when the upstream protocol is already what the client
 *    wants and no reasoning rewrite is active (see `needsReasoningRewrite`).
 *  - Normalized/Translated: the same incremental state machine buffers chunks
 *    until complete SSE messages arrive (max 64 KiB per pending message, the
 *    pre-TTFT bound), reassembles reasoning tags split across multiple data
 *    deltas, and translates ` Maduro` spans into a separate
 *    `reasoning_content` delta field. Only the JSON body is rewritten; the
 *    framing delimiters are preserved byte-exact.
 *
 * Hard rules:
 *  - No regex is ever applied to JSON payloads or to
 *    `tool_calls[].function.arguments`: translation only touches the parsed
 *    `choices[].delta.content` string of a complete, successfully JSON-parsed
 *    data line. Everything else is relayed byte-exact.
 *  - A literal ` Maduro` inside tool-call arguments or any other JSON field is
 *    never removed: those fields are never inspected.
 *  - `local_runtime_defaults` (`apply: "startup_only"`) never enters an HTTP
 *    payload; the normalizer is pure stream logic with zero I/O.
 */

export interface SseNormalizerOptions {
  /** Max bytes for one pending SSE message (default 64 KiB). */
  maxBufferBytes?: number;
  onTtft?: (payload: string) => void;
  onCommit?: (payload: string) => void;
  onCompletion?: (payload: string) => void;
}

export interface SseNormalizer {
  feed(chunk: Uint8Array): Uint8Array[];
  flush(): Uint8Array[];
  overflow(): boolean;
}

const REASONING_OPEN = "<" + "think" + ">";
const REASONING_CLOSE = "</" + "think" + ">";

/** Longest partial-tag prefix of `tag` that `s` ends with (0 = none). */
function endsWithPartialTag(s: string, tag: string): number {
  const max = Math.min(tag.length - 1, s.length);
  for (let len = max; len > 0; len--) {
    if (s.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

const encoder = new TextEncoder();

interface FramedMessage {
  /** Complete message including its framing delimiter(s). */
  raw: string;
  /** Message body without the trailing delimiter(s). */
  body: string;
}

/** Byte-exact framing: yields complete SSE messages, delimiters included. */
function extractCompleteMessages(buffer: string): { msgs: FramedMessage[]; rest: string } {
  const msgs: FramedMessage[] = [];
  let rest = buffer;
  while (true) {
    const idx = rest.indexOf("\n\n");
    const crIdx = rest.indexOf("\r\n\r\n");
    let cut = -1;
    if (idx !== -1 && (crIdx === -1 || idx < crIdx)) cut = idx + 2;
    else if (crIdx !== -1) cut = crIdx + 4;
    else break;
    const raw = rest.slice(0, cut);
    const body = raw.endsWith("\r\n\r\n") ? raw.slice(0, -4) : raw.slice(0, -2);
    rest = rest.slice(cut);
    msgs.push({ raw, body });
  }
  return { msgs, rest };
}

function delimiterOf(raw: string): string {
  return raw.endsWith("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
}

function decodeDataPayload(body: string): string | null {
  // Only "data: ..." lines are considered for translation; anything else
  // (comments, event:, id:) is passed through byte-exact.
  const lines = body.split("\n");
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    else return null;
  }
  if (dataLines.length === 0) return null;
  return dataLines.join("\n");
}

interface DeltaShape {
  choices?: { delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown }; message?: unknown }[];
}

/**
 * Translate one complete SSE message body. Returns the translated body string
 * or null for byte-exact passthrough. Only `choices[].delta.content` is touched.
 */
export function translateSseMessage(body: string, state: TranslateState): string | null {
  if (!body.includes("data:")) return null;
  const data = decodeDataPayload(body);
  if (data === null) return null;
  if (data.includes("[DONE]")) return null;
  let parsed: DeltaShape;
  try {
    parsed = JSON.parse(data) as DeltaShape;
  } catch {
    return null;
  }
  const choice = parsed.choices?.[0];
  const delta = choice?.delta;
  if (!delta || typeof delta.content !== "string") return null;

  const out = consumeReasoning(delta.content, state);
  if (!out.changed) return null;
  const translated = JSON.parse(data) as Record<string, any>;
  const tChoice = translated.choices?.[0];
  if (!tChoice) return null;
  if (out.reasoning.length > 0) tChoice.delta.reasoning_content = (typeof tChoice.delta.reasoning_content === "string" ? tChoice.delta.reasoning_content : "") + out.reasoning;
  tChoice.delta.content = out.content;
  return `data: ${JSON.stringify(translated)}`;
}

export interface TranslateState {
  inReasoning: boolean;
  /** Held-back tail that may be a partial tag split across deltas. */
  held: string;
}

export function createTranslateState(): TranslateState {
  return { inReasoning: false, held: "" };
}

export function consumeReasoning(content: string, state: TranslateState): { content: string; reasoning: string; changed: boolean } {
  let working = state.held + content;
  state.held = "";
  let reasoning = "";
  let rest = "";
  let i = 0;
  let changed = false;
  while (i < working.length) {
    if (!state.inReasoning) {
      const openIdx = working.indexOf(REASONING_OPEN, i);
      if (openIdx === -1) {
        // Hold back a trailing partial open-tag so "<thi" + "nk>" reassembles.
        const partial = endsWithPartialTag(working.slice(i), REASONING_OPEN);
        if (partial > 0) {
          state.held = working.slice(working.length - partial);
          rest += working.slice(i, working.length - partial);
        } else {
          rest += working.slice(i);
        }
        changed = true;
        i = working.length;
        break;
      }
      rest += working.slice(i, openIdx);
      state.inReasoning = true;
      changed = true;
      i = openIdx + REASONING_OPEN.length;
    } else {
      const closeIdx = working.indexOf(REASONING_CLOSE, i);
      if (closeIdx === -1) {
        const partial = endsWithPartialTag(working.slice(i), REASONING_CLOSE);
        if (partial > 0) {
          reasoning += working.slice(i, working.length - partial);
          state.held = working.slice(working.length - partial);
        } else {
          reasoning += working.slice(i);
        }
        changed = true;
        i = working.length;
        break;
      }
      reasoning += working.slice(i, closeIdx);
      changed = true;
      state.inReasoning = false;
      i = closeIdx + REASONING_CLOSE.length;
    }
  }
  // A held tail that never completes stays literal on flush.
  return { content: rest, reasoning, changed: changed || reasoning.length > 0 };
}

/**
 * Raw-passthrough normalizer: byte-exact framing of complete messages with a
 * 64 KiB pending-message cap. Used when no reasoning rewrite is active.
 */
export function createSseNormalizer(opts: SseNormalizerOptions = {}): SseNormalizer {
  const frames = new EventBuffer(opts.maxBufferBytes);
  let overflowed = false;
  let committed = false;
  let ttftFired = false;
  let completionFired = false;
  const decoder = new TextDecoder("utf-8", { fatal: false });

  function scan(body: string) {
    if (!committed) {
      opts.onCommit?.(body);
      committed = true;
    }
    if (!ttftFired && body.includes("content")) {
      opts.onTtft?.(body);
      ttftFired = true;
    }
    if (body.includes("[DONE]") && !completionFired) {
      opts.onCompletion?.(body);
      completionFired = true;
    }
  }

  return {
    feed(chunk) {
      if (overflowed) return [];
      const result: Uint8Array[] = [];
      try {
        for (const { raw, body } of frames.feed(chunk)) {
          scan(decoder.decode(raw.subarray(0, body)));
          result.push(raw);
        }
      } catch (error) {
        if (!(error instanceof SseOverflowError)) throw error;
        overflowed = true;
        return [];
      }
      return result;
    },
    flush() {
      if (overflowed) return [];
      const tail = frames.flush();
      if (!tail.length) return [];
      scan(decoder.decode(tail));
      return [tail];
    },
    overflow() {
      return overflowed;
    },
  };
}

/**
 * Whether the target/model contract requires reasoning-tag translation.
 * Enabled by model family contract (tag-emitting local families with an
 * active reasoning effort), never by a client-supplied custom header.
 */
export function needsReasoningRewrite(input: { model: string; provider?: string; effort?: string | null }): boolean {
  if (!input.effort) return false;
  const m = input.model.toLowerCase();
  // Reasoning-tag emitters only. Deliberately narrow: "qwen" alone would
  // match qwen2.5 (non-reasoning, no tags). Add families as contracts land.
  const tagEmitters = ["qwen3", "qwq", "deepseek-r1", "r1-distill", "r1", "ornith"];
  return tagEmitters.some((f) => m.includes(f));
}

type WebReadableStreamDefaultReader = {
  read(): Promise<{ done?: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
};

/**
 * Reader wrapper for normalized/translated mode: pulls upstream chunks, frames
 * complete SSE messages, translates reasoning spans, and exposes the same
 * reader interface the raw relay already consumes. Framing delimiters are
 * preserved so the pre-TTFT prefix logic sees a well-formed byte stream.
 */
export function createNormalizingReader(
  reader: WebReadableStreamDefaultReader,
  opts: SseNormalizerOptions = {},
): WebReadableStreamDefaultReader {
  const inner = createSseNormalizer(opts);
  let cancellation: Promise<void> | undefined;
  const cancel = (reason?: unknown) => cancellation ??= Promise.resolve(reader.cancel?.(reason)).then(() => {});
  const state = createTranslateState();
  let queue: Uint8Array[] = [];
  let done = false;
  let overflowed = false;
  const decoder = new TextDecoder("utf-8", { fatal: false });

  function frame(raw: Uint8Array) {
    const msg = decoder.decode(raw);
    const framed = extractCompleteMessages(msg);
    const list: Uint8Array[] = [];
    for (const m of framed.msgs) {
      const translated = translateSseMessage(m.body, state);
      list.push(encoder.encode(translated !== null ? translated + delimiterOf(m.raw) : m.raw));
    }
    // Held-back partial tag never completed: relay it literally at stream end.
    if (framed.rest.length > 0) list.push(encoder.encode(framed.rest));
    return list;
  }

  async function pump(): Promise<void> {
    while (queue.length === 0 && !done && !overflowed) {
      const { done: d, value } = await reader.read();
      if (d) {
        done = true;
        const tail = decoder.decode();
        if (tail.length > 0) queue.push(encoder.encode(tail));
        const flushed = inner.flush();
        for (const raw of flushed) queue.push(...frame(raw));
        const heldRaw = state.held;
        state.held = "";
        if (heldRaw.length > 0) queue.push(encoder.encode(heldRaw));
        break;
      }
      const framedRaw = inner.feed(value!);
      for (const raw of framedRaw) queue.push(...frame(raw));
      if (inner.overflow()) overflowed = true;
    }
  }

  return {
    async read() {
      await pump();
      if (overflowed) {
        const error = new SseOverflowError(opts.maxBufferBytes ?? 65536, "sse_normalizer_overflow: ");
        void cancel(error).catch(() => {});
        throw error;
      }
      const value = queue.shift();
      if (value === undefined && done) return { done: true } as const;
      return { done: false, value } as const;
    },
    cancel,
    releaseLock() {
      reader.releaseLock?.();
    },
  };
}

/**
 * Non-stream reasoning separation. Splits a full `` span at
 * the start of `choices[0].message.content` into `reasoning_content` + content.
 * Never touches `tool_calls`, `tool_calls[].function.arguments` or any
 * `json_schema`/`response_format` field; unparsed or partial payloads are
 * returned unchanged.
 */
export function separateNonStreamReasoning<T extends Record<string, any>>(completion: T): T {
  let parsed: any;
  try {
    parsed = JSON.parse(JSON.stringify(completion));
  } catch {
    return completion;
  }
  const choice = parsed?.choices?.[0];
  const message = choice?.message;
  if (!message || typeof message.content !== "string") return completion;
  const c = message.content;
  if (!c.startsWith(REASONING_OPEN)) return completion;
  const closeIdx = c.indexOf(REASONING_CLOSE);
  if (closeIdx === -1) return completion; // partial tag: leave untouched
  const reasoning = c.slice(REASONING_OPEN.length, closeIdx);
  const content = c.slice(closeIdx + REASONING_CLOSE.length).replace(/^\n+/, "");
  message.reasoning_content = reasoning;
  message.content = content;
  return parsed as T;
}
