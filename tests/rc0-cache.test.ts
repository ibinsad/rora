import { idleGpu } from "./idle-gpu";
import {test,expect} from "bun:test";
import {createApp} from "../src/server";
import {ollamaEngine} from "../src/adapters/routers/ollama";
import {getTraces} from "../src/core/4-telemetry/store";

for (const cancel of [false, true]) {
  test(`rc0: one SSE trace on ${cancel ? "cancel" : "completion"}`, async () => {
    let cancelled = false;
    const app = createApp({ollama: {...ollamaEngine, async chatStream() {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
          if (!cancel) controller.close();
        },
        cancel() { cancelled = true; },
      }), {headers: {"content-type": "text/event-stream"}});
    }}});
    const res = await app.request("/v1/chat/completions", {
      method: "POST", headers: {"content-type": "application/json"},
      body: JSON.stringify({stream: true, messages: [{role: "user", content: "Say hello world"}]}),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Rora-Cache")).toBe("BYPASS");
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: hello\n\n");
    if (cancel) await reader.cancel();
    else expect((await reader.read()).done).toBe(true);
    expect(cancelled).toBe(cancel);
    const traces = getTraces().filter(t => t.trace_id === res.headers.get("X-Rora-Trace-Id"));
    expect(traces).toHaveLength(1);
    if (cancel) expect(traces[0]!.stream_complete_ms).toBeNull();
    else expect(traces[0]!.stream_complete_ms).toBeGreaterThanOrEqual(0);
  });
}

test("rc0: reject unknown tool result before streaming upstream", async () => {
  let calls = 0;
  const unexpected = async (): Promise<never> => { calls++; throw new Error("unexpected upstream"); };
  const app = createApp({ollama: {...ollamaEngine, chat: unexpected, chatStream: unexpected}});
  const res = await app.request("/v1/chat/completions", {
    method: "POST", headers: {"content-type": "application/json"},
    body: JSON.stringify({stream: true, messages: [
      {role: "assistant", content: null, tool_calls: [{id: "known", type: "function", function: {name: "lookup", arguments: "{}"}}]},
      {role: "tool", tool_call_id: "wrong", content: "result"},
    ]}),
  });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({error: {code: "tool_call_id_mismatch"}});
  expect(calls).toBe(0);
});

test("rc0: limits, exact replay, privacy and application isolation", async () => {
  let calls = 0;
  const mock = Bun.serve({hostname:"127.0.0.1",port:0,fetch() {
    return Response.json({id:`response-${++calls}`,object:"chat.completion",model:"fixture",choices:[{index:0,message:{role:"assistant",content:"Hello world"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}});
  }});
  const previous = process.env.OLLAMA_URL;
  try {
    const url = `http://127.0.0.1:${mock.port}`;
    process.env.OLLAMA_URL = url;
    const app = createApp({ gpuGuard: idleGpu() });
    const ids = new Set<string>();
    const request = async (extra:Record<string,unknown>) => {
      const res = await app.request("/v1/chat/completions",{method:"POST",
        headers:{"content-type":"application/json","idempotency-key":"same"},
        body: JSON.stringify({model:"rora-auto",temperature:0,top_p:1,app_id:"first",messages:[{role:"user",content:"Say hello world"}],max_completion_tokens:128,...extra})});
      expect(res.status).toBe(200);
      const id = res.headers.get("X-Rora-Trace-Id");
      expect(id).toBeTruthy();
      ids.add(id!);
      await res.text();
      return res.headers.get("X-Rora-Cache");
    };
    const states = [];
    for (const extra of [{max_completion_tokens:222},{},{},{local_only:true},{local_only:true},{app_id:"second"}]) states.push(await request(extra));
    expect(states).toEqual(["MISS","MISS","HIT","BYPASS_PRIVACY","BYPASS_PRIVACY","MISS"]);
    expect(calls).toBe(5);
    expect(ids.size).toBe(6);
    for (let i=0;i<20;i++) expect(await request({messages:[{role:"user",content:`Compute this sum carefully and answer only the number: 12 + ${i}`}]})).toBe("MISS");
    for (const change of [{seed:42},{temperature:0.3},{top_p:0.5},{stop:"END"}]) expect(await request(change)).toBe("MISS");
    expect(await request({messages:[{role:"user",content:"Contact alice@example.org"}]})).toBe("BYPASS_PRIVACY");
  } finally { if (previous === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = previous; mock.stop(true); }
});

test("rc0: reordered JSON keys hit the exact cache and array order stays significant", async () => {
  let calls = 0;
  const mock = Bun.serve({hostname:"127.0.0.1",port:0,fetch() {
    return Response.json({id:`response-${++calls}`,object:"chat.completion",model:"fixture",choices:[{index:0,message:{role:"assistant",content:"Hello world"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}});
  }});
  const previous = process.env.OLLAMA_URL;
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({});
    const post = (body: object) => app.request("/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const base = {model:"rora-auto",temperature:0,top_p:1,max_tokens:128,messages:[{role:"user",content:"Say hello world"}]};
    const reordered = {messages:[{role:"user",content:"Say hello world"}],max_tokens:128,top_p:1,temperature:0,model:"rora-auto"};
    expect((await post(base)).headers.get("X-Rora-Cache")).toBe("MISS");
    expect((await post(reordered)).headers.get("X-Rora-Cache")).toBe("HIT");
    expect(calls).toBe(1);
    const swapped = {...base,messages:[{role:"user",content:"First"},{role:"user",content:"Second"}]};
    const reversed = {...base,messages:[{role:"user",content:"Second"},{role:"user",content:"First"}]};
    expect((await post(swapped)).headers.get("X-Rora-Cache")).toBe("MISS");
    expect((await post(reversed)).headers.get("X-Rora-Cache")).toBe("MISS");
    expect(calls).toBe(3);
  } finally { if (previous === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = previous; mock.stop(true); }
});

test("rc0: each generation parameter changes the exact cache key", async () => {
  let calls = 0;
  const mock = Bun.serve({hostname:"127.0.0.1",port:0,fetch() {
    return Response.json({id:`response-${++calls}`,object:"chat.completion",model:"fixture",choices:[{index:0,message:{role:"assistant",content:"Hello world"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}});
  }});
  const previous = process.env.OLLAMA_URL;
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({});
    const post = (body: object) => app.request("/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const base = {model:"rora-auto",temperature:0,top_p:1,max_tokens:128,messages:[{role:"user",content:"Say hello world"}]};
    for (const change of [{model:"qwen2.5:7b"},{reasoning_effort:"low"},{temperature:0.3},{max_tokens:256},{top_p:0.5},{stop:"END"},{response_format:{type:"json_object"}}]) {
      expect((await post({...base,...change})).headers.get("X-Rora-Cache")).toBe("MISS");
    }
    expect(calls).toBe(7);
  } finally { if (previous === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = previous; mock.stop(true); }
});

test("rc0: SSE and tool requests stay BYPASS and are never served from cache", async () => {
  let calls = 0;
  const mock = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req) {
    const body = await req.json() as {stream?:boolean};
    calls++;
    if (body.stream) return new Response(`data: {"id":"r-${calls}","object":"chat.completion.chunk","model":"fixture","choices":[{"index":0,"delta":{"content":"Hello world"},"finish_reason":null}]}\\n\\ndata: [DONE]\\n\\n`,{headers:{"content-type":"text/event-stream"}});
    return Response.json({id:`r-${calls}`,object:"chat.completion",model:"fixture",choices:[{index:0,message:{role:"assistant",content:null,tool_calls:[{id:`call_${calls}`,type:"function",function:{name:"read",arguments:"{}"}}]},finish_reason:"tool_calls"}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}});
  }});
  const previous = process.env.OLLAMA_URL;
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({});
    const post = async (body: object) => {
      const res = await app.request("/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
      expect(res.status).toBe(200);
      const text = await res.text();
      return {cache: res.headers.get("X-Rora-Cache"), text};
    };
    const req = (body: object) => app.request("/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    const base = {model:"rora-auto",temperature:0,top_p:1,max_tokens:128,messages:[{role:"user",content:"Say hello world"}]};
    const streamReq = {...base,stream:true};
    expect((await req(streamReq)).headers.get("X-Rora-Cache")).toBe("BYPASS");
    expect((await req(streamReq)).headers.get("X-Rora-Cache")).toBe("BYPASS");
    const toolReq = {...base,tools:[{type:"function",function:{name:"read",parameters:{}}}]};
    const first = await post(toolReq);
    const second = await post(toolReq);
    expect(first.cache).toBe("BYPASS");
    expect(second.cache).toBe("BYPASS");
    const firstId = JSON.parse(first.text).choices[0].message.tool_calls[0].id;
    const secondId = JSON.parse(second.text).choices[0].message.tool_calls[0].id;
    expect(firstId).not.toBe(secondId);
    expect(JSON.parse(first.text).choices[0].message.tool_calls[0].id).not.toBe(JSON.parse(second.text).choices[0].message.tool_calls[0].id);
    expect(calls).toBe(4);
  } finally { if (previous === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = previous; mock.stop(true); }
});
