/** C3a: fragmented tool_call accumulation across SSE chunks — names split
 * across chunks (id only on the first), arguments split across chunks without
 * id on later chunks, parallel calls resolved by index, CRLF framing.
 * Pure translator level, no server, no live traffic. */

import { expect, test } from "bun:test";
import { openAiSseToAnthropicSse } from "../src/adapters/anthropic-translate";
import { openAiSseToResponsesSse } from "../src/adapters/responses-translate";

const streamOf = (text: string): ReadableStream<Uint8Array> => new Response(text).body!;

async function collect(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = "";
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  return out;
}

const feedChunked = (text: string, size: number): ReadableStream<Uint8Array> => {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.subarray(i, i + size));
      c.close();
    },
  });
};

const SPLIT_NAME_ANTHROPIC = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"weather","arguments":"{\\"city\\":\\"ROME\\"}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

const SPLIT_ARGS_ANTHROPIC = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"ci"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\\":\\"ROME\\"}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

const PARALLEL_ANTHROPIC = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"al","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"be","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"pha"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"ta","arguments":"{\\"x\\":1}"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"y\\":2}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

const SPLIT_NAME_RESPONSES = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"weather","arguments":"{\\"city\\":\\"ROME\\"}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

const SPLIT_ARGS_RESPONSES = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"get_weather","arguments":"{\\"ci"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ty\\":\\"ROME\\"}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

const PARALLEL_RESPONSES = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"al","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"be","arguments":""}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"pha"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"name":"ta","arguments":"{\\"x\\":1}"}}]}}]}',
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"y\\":2}"}}]}}]}',
  "data: [DONE]",
].join("\n\n") + "\n\n";

test("anthropic: tool name split across chunks with id only on first merges into one tool_use block", async () => {
  const text = await collect(openAiSseToAnthropicSse(streamOf(SPLIT_NAME_ANTHROPIC), "claude"));
  expect(text).toContain('"content_block":{"type":"tool_use","id":"call_1","name":"get_weather","input":{}}');
  expect(text).toContain('"partial_json":"{\\"city\\":\\"ROME\\"}"');
});

test("anthropic: tool arguments split across chunks without id on later chunks all arrive", async () => {
  const text = await collect(openAiSseToAnthropicSse(streamOf(SPLIT_ARGS_ANTHROPIC), "claude"));
  expect(text).toContain('"partial_json":"{\\"ci');
  expect(text).toContain('"partial_json":"ty\\":\\"ROME\\"}"');
});

test("anthropic: parallel calls with id-less continuation chunks resolve by index", async () => {
  const text = await collect(openAiSseToAnthropicSse(streamOf(PARALLEL_ANTHROPIC), "claude"));
  expect(text).toContain('"id":"call_a","name":"alpha"');
  expect(text).toContain('"id":"call_b","name":"beta"');
  expect(text).toContain('"partial_json":"{\\"y\\":2}"');
  expect(text).toContain('"partial_json":"{\\"x\\":1}"');
});

test("anthropic: split-name stream survives CRLF framing and byte-split reads", async () => {
  const crlf = SPLIT_NAME_ANTHROPIC.replaceAll("\n", "\r\n");
  const norm = (s: string) => s.replace(/msg_\d+/g, "msg_X");
  const whole = await collect(openAiSseToAnthropicSse(streamOf(crlf), "claude"));
  const chunked = await collect(openAiSseToAnthropicSse(feedChunked(crlf, 7), "claude"));
  expect(norm(whole)).toBe(norm(chunked));
  expect(whole).toContain('"name":"get_weather"');
});

test("responses: tool name split across chunks with id only on first lands in output_item.done", async () => {
  const text = await collect(openAiSseToResponsesSse(streamOf(SPLIT_NAME_RESPONSES), "rora-fast"));
  expect(text).toContain('"type":"function_call","call_id":"call_1","name":"get_weather","arguments":"{\\"city\\":\\"ROME\\"}"');
});

test("responses: tool arguments split across chunks without id on later chunks are accumulated", async () => {
  const text = await collect(openAiSseToResponsesSse(streamOf(SPLIT_ARGS_RESPONSES), "rora-fast"));
  expect(text).toContain('"delta":"{\\"ci"');
  expect(text).toContain('"delta":"ty\\":\\"ROME\\"}"');
  expect(text).toContain('"arguments":"{\\"city\\":\\"ROME\\"}"');
});

test("responses: parallel calls with id-less continuation chunks resolve by index", async () => {
  const text = await collect(openAiSseToResponsesSse(streamOf(PARALLEL_RESPONSES), "rora-fast"));
  expect(text).toContain('"call_id":"call_a","name":"alpha","arguments":"{\\"y\\":2}"');
  expect(text).toContain('"call_id":"call_b","name":"beta","arguments":"{\\"x\\":1}"');
});

test("responses: split-name stream survives CRLF framing and byte-split reads", async () => {
  const crlf = SPLIT_NAME_RESPONSES.replaceAll("\n", "\r\n");
  const norm = (s: string) => s.replace(/resp_[0-9a-f-]+/g, "resp_X").replace(/fc_[0-9a-f-]+/g, "fc_X");
  const whole = await collect(openAiSseToResponsesSse(streamOf(crlf), "rora-fast"));
  const chunked = await collect(openAiSseToResponsesSse(feedChunked(crlf, 7), "rora-fast"));
  expect(norm(whole)).toBe(norm(chunked));
  expect(whole).toContain('"name":"get_weather"');
});
