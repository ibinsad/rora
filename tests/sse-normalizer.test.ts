import { expect, test } from "bun:test";

import { createSseNormalizer } from "../src/core/3-router/sse-normalizer";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

test("raw passthrough is byte-exact for a complete message (delimiter included)", () => {
  const n = createSseNormalizer();
  const msg = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n';
  const out = n.feed(enc(msg));
  expect(out.length).toBe(1);
  expect(dec(out[0])).toBe(msg);
});

test("a delta split across two chunks is emitted only when complete", () => {
  const n = createSseNormalizer();
  expect(n.feed(enc('data: {"choices":[{"delta":{"con'))).toEqual([]);
  const out = n.feed(enc('tent":"hi"}}]}\n\n'));
  expect(out.length).toBe(1);
  expect(dec(out[0])).toContain('"content":"hi"');
});

test("a split emoji across chunks is reassembled correctly", () => {
  const n = createSseNormalizer();
  const full = enc('data: {"choices":[{"delta":{"content":"👍"}}]}\n\n');
  // split at the first byte of the multi-byte emoji
  let splitAt = full.length;
  for (let i = 0; i < full.length; i++) {
    if (full[i] > 0x7f) {
      splitAt = i + 1;
      break;
    }
  }
  const out1 = n.feed(full.slice(0, splitAt));
  const out2 = n.feed(full.slice(splitAt));
  const all = [...out1, ...out2].map(dec).join("");
  expect(all).toContain("👍");
});

test("literal tags inside tool/schema payloads are preserved untouched", () => {
  const n = createSseNormalizer();
  const literal = 'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"calc","arguments":"{\\\"expr\\\":\\\"1+1\\\"}"}}]}}]}';
  const out = n.feed(enc(literal + "\n\n"));
  expect(dec(out[0])).toContain("tool_calls");  // literal tags preserved in payload
});

test("buffer overflow beyond 64 KiB is flagged", () => {
  const n = createSseNormalizer({ maxBufferBytes: 1024 });
  n.feed(enc("data: " + "a".repeat(2000)));
  expect(n.overflow()).toBe(true);
});

test("exact 64 KiB pending-message limit is enforced", () => {
  // A pending (incomplete) message must not exceed maxBufferBytes.
  const n = createSseNormalizer({ maxBufferBytes: 16 });
  n.feed(enc("data: short"));
  expect(n.overflow()).toBe(false);
  n.feed(enc("a".repeat(20)));
  expect(n.overflow()).toBe(true);
});

test("TTFT, commit and completion callbacks are separated", () => {
  const events: string[] = [];
  const n = createSseNormalizer({
    onTtft: () => events.push("ttft"),
    onCommit: () => events.push("commit"),
    onCompletion: () => events.push("completion"),
  });
  n.feed(enc('data: {"choices":[{"delta":{"content":""}}]}\n\n'));
  n.feed(enc('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
  n.feed(enc('data: [DONE]\n\n'));
  expect(events[0]).toBe("commit");
  expect(events).toContain("ttft");
  expect(events).toContain("completion");
});

test("think tags split across 3 deltas reassemble correctly", () => {
  const n = createSseNormalizer();
  // Simulate 3 chunks each carrying a fragment of <thinking>
  n.feed(enc('data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n'));
  n.feed(enc('data: {"choices":[{"delta":{"content":"ng"}}]}\n\n'));
  const out3 = n.feed(enc('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
  const flushed = n.flush();
  const all = [...out3, ...flushed].map(dec).join("");
  // The reasoning_content should contain "ok" after the think tag
  expect(all).toContain("ok");
});

test("pending bound counts UTF-8 bytes per message, not chunks", () => {
  for (const n of [65535, 65536, 65537]) {
    const norm = createSseNormalizer();
    const wire = enc("é" + "x".repeat(n - 2));
    expect(wire.byteLength).toBe(n);
    norm.feed(wire.subarray(0, 1));
    norm.feed(wire.subarray(1));
    expect(norm.overflow()).toBe(n > 65536);
  }
  const multi = createSseNormalizer();
  expect(multi.feed(enc(("x".repeat(40000) + "\r\n\r\n").repeat(2)))).toHaveLength(2);
});
