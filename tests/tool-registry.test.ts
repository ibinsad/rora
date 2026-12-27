import {test,expect} from "bun:test";
import {createApp} from "../src/server";
import {ollamaEngine} from "../src/adapters/routers/ollama";
import {getTraces} from "../src/core/4-telemetry/store";

import { ToolRegistry } from "../src/tool-registry";

test("bounded LRU; reads do not extend absolute TTL", () => {
  let now = 0;
  const registry = new ToolRegistry(2, 10, () => now);
  registry.publish(["a", "b"], "local");
  now = 9;
  expect(registry.get("a")?.model).toBe("local");
  registry.publish(["c"], "local");
  expect(registry.get("b")).toBeUndefined();
  expect(registry.get("a")).toBeDefined();
  now = 10;
  expect(registry.get("a")).toBeUndefined();
  expect(registry.get("c")).toBeDefined();
  expect(() => registry.publish(["x", "x"], "local")).toThrow();
  expect(registry.get("x")).toBeUndefined();
});

function request(app: ReturnType<typeof createApp>, stream = true) {
  return app.request("/v1/chat/completions", {method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({stream, messages:[{role:"user",content:"Say hello world"}]})});
}

test("register all JSON choices, never cache unexpected tool calls", async () => {
  const toolRegistry = new ToolRegistry();
  let calls = 0;
  const app = createApp({toolRegistry, ollama:{...ollamaEngine, async chat(req) {
    calls++;
    return {id:"response", object:"chat.completion", created:1, model:req.model,
      choices:[0,1].map(index => ({index, finish_reason:"tool_calls", message:{role:"assistant" as const,content:"",
        tool_calls:[{id:`${calls}-${index}`,type:"function" as const,function:{name:"read",arguments:"{}"}}]}}))};
  }}});
  for (const n of [1,2]) {
    const res = await request(app,false);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`${n}-1`);
    expect(toolRegistry.get(`${n}-0`)).toBeDefined();
    expect(toolRegistry.get(`${n}-1`)).toBeDefined();
  }
  expect(calls).toBe(2);
});

const encode = (s: string) => new TextEncoder().encode(s);
function frame(id:string, choice=0, index=0) {
  return `data: ${JSON.stringify({choices:[{index:choice,delta:{tool_calls:[{index,id}]}}]})}\r\n\r\n`;
}
const end = "data: [DONE]\n\n";
async function fixture() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = 0;
  const toolRegistry = new ToolRegistry();
  const app = createApp({toolRegistry,ollama:{...ollamaEngine,async chatStream() {
    return new Response(new ReadableStream<Uint8Array>({
      start(c) { source = c; }, cancel() { cancelled++; },
    }));
  }}});
  const res = await request(app);
  expect(res.status).toBe(200);
  const trace = () => {
    const matches = getTraces().filter(t => t.trace_id === res.headers.get("X-Rora-Trace-Id"));
    expect(matches).toHaveLength(1);
    return matches[0]!;
  };
  return {source, toolRegistry, trace, reader:res.body!.getReader(), cancellations:()=>cancelled};
}

test("stream fragments pass immediately, publish only on clean completion", async () => {
  const {reader,source,toolRegistry,trace} = await fixture();
  const bytes = encode(frame("é") + frame("b",1) + frame("c",0,1) + frame("tail") + end);
  const cut = bytes.indexOf(195)+1;
  for (const chunk of [bytes.slice(0,cut),bytes.slice(cut,cut+5),bytes.slice(cut+5)]) {
    source.enqueue(chunk);
    expect((await reader.read()).value).toEqual(chunk);
    expect(toolRegistry.get("b")).toBeUndefined();
  }
  source.close();
  expect((await reader.read()).done).toBe(true);
  for (const id of ["étail","b","c"]) expect(toolRegistry.get(id)).toBeDefined();
  expect(trace().stream_complete_ms).not.toBeNull();
});

for (const bad of ["", "a"]) test(`invalid id '${bad}' closes immediately without publication`, async () => {
  const {source,reader,trace,toolRegistry,cancellations} = await fixture();
  source.enqueue(encode(frame("a")));
  expect((await reader.read()).done).toBe(false);
  // A duplicate is definitive at the terminal marker, before transport EOF.
  source.enqueue(encode(frame(bad,0,1) + (bad ? end : "")));
  expect((await reader.read()).done).toBe(true);
  expect(trace().error).toBe("invalid_tool_call_id");
  expect(trace().stream_complete_ms).toBeNull();
  expect(toolRegistry.get("a")).toBeUndefined();
  expect(cancellations()).toBe(1);
});

for (const mode of ["before", "after", "drop", "truncated"]) test(`stream termination: ${mode}`, async () => {
  const {source,reader,trace,toolRegistry,cancellations} = await fixture();
  if (mode !== "before") {
    source.enqueue(encode(frame("partial")));
    expect((await reader.read()).done).toBe(false);
  }
  const pending = reader.read();
  if (mode === "drop") {
    source.error(new Error("disconnect"));
    await expect(pending).rejects.toThrow("disconnect");
    expect(trace().error).toBe("upstream_stream_error");
  } else if (mode === "truncated") {
    source.close();
    expect((await pending).done).toBe(true);
    expect(trace().error).toBe("truncated_stream");
  } else {
    await reader.cancel();
    expect((await pending).done).toBe(true);
    expect(cancellations()).toBe(1);
    expect(trace().error).toBe("client_cancelled");
  }
  expect(trace().stream_complete_ms).toBeNull();
  expect(toolRegistry.get("partial")).toBeUndefined();
});

test("shared prefixes across chunks are not complete duplicate IDs", async () => {
  const {source,reader,toolRegistry,trace} = await fixture();
  for (const part of [frame("call_"),frame("call_",0,1),frame("A"),frame("B",0,1),end]) {
    source.enqueue(encode(part));
    expect((await reader.read()).value).toEqual(encode(part));
  }
  source.close();
  expect((await reader.read()).done).toBe(true);
  expect(trace().stream_complete_ms).not.toBeNull();
  for (const id of ["call_A","call_B"]) expect(toolRegistry.get(id)).toBeDefined();
});

test("EOF inside the first event is not a successful stream", async () => {
  const {source,reader,trace,toolRegistry} = await fixture();
  source.enqueue(encode(frame("partial").slice(0,-6)));
  expect((await reader.read()).done).toBe(false);
  source.close();
  expect((await reader.read()).done).toBe(true);
  expect(trace().stream_complete_ms).toBeNull();
  expect(trace().error).toBe("truncated_stream");
  expect(toolRegistry.get("partial")).toBeUndefined();
});
