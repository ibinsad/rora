import {test, expect} from "bun:test";
import {createApp} from "../src/server";
import {ToolRegistry} from "../src/tool-registry";
import {ollamaEngine} from "../src/adapters/routers/ollama";
import {getTraces} from "../src/core/4-telemetry/store";

const user = {role:"user",content:"Say hello world"};
const assistant = (...ids:string[]) => ({role:"assistant",content:null,tool_calls:ids.map(id =>
  ({id,type:"function",function:{name:"read",arguments:"{}"}}))});
const result = (tool_call_id:string,content="receipt-value") => ({role:"tool",tool_call_id,content});
const pair = [user,assistant("a"),result("a")];
const next = [{role:"assistant",content:"done"},{role:"user",content:"again"}];
function fixture(registry = new ToolRegistry(), hook = async () => {}) {
  let calls = 0;
  const app = createApp({toolRegistry:registry,ollama:{...ollamaEngine,async chat(req) {
    calls++;
    await hook();
    const issue = req.messages.length === 1 && req.messages[0]?.role === "user";
    return {id:"response",object:"chat.completion",created:1,model:req.model!,choices:[{index:0,
      finish_reason:issue ? "tool_calls":"stop",message:issue ? assistant("a"):next[0]!}]};
  }}});
  async function send(messages:object[]=pair,model="local") {
    return app.request("/v1/chat/completions",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({model,messages})});
  }
  return {send,registry,count:()=>calls};
}
function trace(res:Response) {
  return getTraces().find(t=>t.trace_id===res.headers.get("X-Rora-Trace-Id"))!;
}
async function blocked(res:Response,code="tool_call_replay") {
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({error:{code,message:expect.any(String),trace_id:res.headers.get("X-Rora-Trace-Id")}});
  expect(trace(res).error).toBe(code);
  expect(trace(res).steps).toContainEqual(expect.objectContaining({name:"router",status:"fail",detail:code}));
}
test("issued context, model and resolved history are bound without raw payloads",async()=>{
  const {send,registry,count}=fixture();
  expect((await send([user])).status).toBe(200);
  await blocked(await send(pair,"other"),"tool_call_model_mismatch");
  await blocked(await send([...pair.slice(0,2),result("a"),result("a")]));
  await blocked(await send([next[1]!,assistant("a"),result("a")]));
  expect((await send()).status).toBe(200);
  await blocked(await send());
  expect((await send([...pair,...next])).status).toBe(200);
  await blocked(await send([user,assistant("a"),result("a","changed"),...next]));
  await blocked(await send([next[1]!,assistant("a"),result("a"),...next]));
  expect(count()).toBe(3);
  expect(JSON.stringify(registry.get("a"))).not.toMatch(/receipt-value|Say hello/);
});
for (const mode of ["restart","ttl","lru"]) test(`untracked warning: ${mode}`,async()=>{
  let now=0;
  const {send,registry,count}=fixture(new ToolRegistry(1,10,()=>now));
  if(mode!=="restart") registry.publish(["a"],"local");
  if(mode==="ttl") now=10;
  if(mode==="lru") registry.publish(["b"],"local");
  await blocked(await send([user,assistant("b"),result("a")]),"tool_call_id_mismatch");
  expect(count()).toBe(0);
  const res=await send();
  expect(res.status).toBe(200);
  expect(trace(res).steps).toContainEqual(expect.objectContaining({name:"router",detail:"tool_call_untracked_fail_open"}));
  expect((await send([result("a")])).status).toBe(200);
});

test("batch conflict does not reserve the first ID",async()=>{
  const {registry,send}=fixture();
  registry.publish(["a"],"local");
  registry.publish(["b"],"other");
  await blocked(await send([user,assistant("a","b"),result("a"),result("b")]),"tool_call_model_mismatch");
  expect((await send()).status).toBe(200);
});


test("reservation survives TTL and LRU pressure until settlement",async()=>{
  let now=0;
  let start!:()=>void, release!:()=>void;
  const started=new Promise<void>(resolve=>{start=resolve;});
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const {send,registry,count}=fixture(new ToolRegistry(2,10,()=>now),async()=>{start();await wait;});
  registry.publish(["a"],"local");
  const first=send();
  await started;
  try {
    now=11;
    registry.publish(["b"],"local");
    registry.publish(["c"],"local");
    expect(registry.get("a")).toBeDefined();
    await blocked(await send());
  } finally { release(); }
  expect((await first).status).toBe(200);
  expect(count()).toBe(1);
});
for(const failure of ["upstream 503","timed out","connection dropped"]) test(`failure policy: ${failure}`,async()=>{
  let once=true;
  const {send,registry,count}=fixture(new ToolRegistry(),async()=>{if(once){once=false;throw new Error(failure);}});
  registry.publish(["a"],"local");
  expect((await send()).status).toBe(failure==="upstream 503"?503:failure==="timed out"?504:502);
  await blocked(await send([user,assistant("a"),result("a","changed")]));
  if(failure==="upstream 503") expect((await send()).status).toBe(200);
  else await blocked(await send([...pair,...next]));
  await blocked(await send());
  expect(count()).toBe(failure==="upstream 503"?2:1);
});

test("full registry pins a pending receipt beyond TTL and refuses replacement",()=>{
  let now=0;
  const registry=new ToolRegistry(1,10,()=>now);
  registry.publish(["a"],"local");
  const ticket=registry.reserve(pair,"local");
  expect(ticket.finish).toBeDefined();
  now=11;
  expect(()=>registry.publish(["b"],"local")).toThrow("registry_busy");
  expect(()=>registry.publish(["a"],"local")).toThrow("invalid_tool_call_id");
  expect(registry.reserve(pair,"local").error).toBe("tool_call_replay");
  ticket.finish?.("resolved");
  expect(registry.get("a")?.phase).toBe("resolved");
});
test("resolved history permits chained tools but not a bare assistant suffix",async()=>{
  const {send,registry,count}=fixture();
  registry.publish(["a"],"local");
  expect((await send()).status).toBe(200);
  registry.publish(["b"],"local",pair);
  expect((await send([...pair,assistant("b"),result("b")])).status).toBe(200);
  await blocked(await send([...pair,next[0]!]));
  expect(count()).toBe(2);
});
