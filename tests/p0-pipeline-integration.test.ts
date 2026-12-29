import { idleGpu } from "./idle-gpu";
import { test, expect } from "bun:test";
import { createApp, resolveUpstreamModel } from "../src/server";
import { redactSensitiveData } from "../src/core/1-ingress/privacy";
import { join } from "node:path";

function mockUpstream() {
  const seen: any[] = [];
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = await req.json();
      seen.push(body);
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    },
  });
  return { srv, seen };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("alias rora-auto/fast/slow resolve to OLLAMA_MODEL / RORA_SLOW_MODEL", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b", RORA_SLOW_MODEL: "slow-coder:32b" }, async () => {
      await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "/code fix" }] }) });
      await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "custom:3b", messages: [{ role: "user", content: "hi" }] }) });
    });
    expect(seen.map((b) => b.model)).toEqual(["fast-model:7b", "slow-coder:32b", "custom:3b"]);
    expect(resolveUpstreamModel(undefined, "fast", { OLLAMA_MODEL: "x" })).toBe("x");
    expect(resolveUpstreamModel("rora-auto", "slow", { RORA_SLOW_MODEL: "y", OLLAMA_MODEL: "z" })).toBe("y");
  } finally {
    srv.stop(true);
  }
});

test("auto routing preserves the slow path for coding requests with long context", async () => {
  const { srv, seen } = mockUpstream();
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b", RORA_SLOW_MODEL: "slow-coder:32b", DIRECTOR_MODE: "off" }, async () => {
      const app = createApp({ gpuGuard: idleGpu() });
      const context = "Context. ".repeat(480);
      for (const prompt of ["Say hello.", `Summarize this: ${context}`, `/code implement the feature. ${context}`]) {
        const response = await app.request("/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "rora-auto", local_only: true, messages: [{ role: "user", content: prompt }] }),
        });
        expect(response.status).toBe(200);
      }
      expect(seen.map((body) => body.model)).toEqual(["fast-model:7b", "fast-model:7b", "slow-coder:32b"]);
    });
  } finally {
    srv.stop(true);
  }
});

test("privacy redacts phone/secret/token/key/email across all turns", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b" }, async () => {
      await app.request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [
          { role: "user", content: "call +39 347 9876543 password: SuperSecret99! token=tok_live_123456 alice@example.com sk-1234567890abcdef1234567890abcdef" },
          { role: "user", content: "follow up" },
        ] }),
      });
    });
    const sent = JSON.stringify(seen[0]);
    for (const s of ["+39 347 9876543", "SuperSecret99!", "tok_live_123456", "alice@example.com", "sk-1234567890abcdef1234567890abcdef"]) {
      expect(sent).not.toContain(s);
    }
    expect(sent).toContain("[REDACTED_PHONE]");
    expect(sent).toContain("[REDACTED_SECRET]");
    expect(sent).toContain("[REDACTED_EMAIL]");
    expect(sent).toContain("[REDACTED_API_KEY]");
  } finally {
    srv.stop(true);
  }
});

test("anti-false-positive: IP, date, version, bare port stay intact", () => {
  const r = redactSensitiveData("127.0.0.1:4000 2026-12-23 v0.2.1 port 8080");
  expect(r.redactedText).toBe("127.0.0.1:4000 2026-12-23 v0.2.1 port 8080");
  expect(r.redactions).toEqual([]);
});

test("cache is context-aware: multi-turn distinct, same model HIT, model change MISS", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b", RORA_SLOW_MODEL: "slow-coder:32b" }, async () => {
      const req = (model: string | undefined) => app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model, messages: [{ role: "system", content: model === "fast-model:7b" ? "cucina" : "Rust" }, { role: "user", content: "continua" }] }) });
      await req(undefined);
      await req("Rust");
      expect(seen.length).toBe(2);
      const r1 = await req(undefined);
      expect(r1.headers.get("X-Rora-Cache")).toBe("HIT");
      expect(seen.length).toBe(2);
      const r2 = await req("slow-coder:32b");
      expect(r2.headers.get("X-Rora-Cache")).toBe("MISS");
      expect(seen.length).toBe(3);
    });
  } finally {
    srv.stop(true);
  }
});

test("content array privacy: text block redacted, image_url intact", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b" }, async () => {
      await app.request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: [
          { type: "text", text: "Chiama +39 333 1112222 con password: MiaPassword1" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA1234567890" } },
        ] }] }),
      });
    });
    const sent = JSON.stringify(seen[0]);
    expect(sent).not.toContain("+39 333 1112222");
    expect(sent).not.toContain("MiaPassword1");
    expect(sent).toContain("data:image/png;base64,AAAA1234567890");
  } finally {
    srv.stop(true);
  }
});

test("tools passthrough + role:tool + max_completion_tokens + cache bypass", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b" }, async () => {
      const req = () => app.request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "tool", tool_call_id: "call_1", content: "ok" }], tools: [{ type: "function", function: { name: "get_weather" } }], tool_choice: "auto", response_format: { type: "json_object" }, max_completion_tokens: 333 }),
      });
      await req();
      await req();
      expect(seen.length).toBe(2);
      expect(seen[0].tools).toEqual([{ type: "function", function: { name: "get_weather" } }]);
      expect(seen[0].tool_choice).toBe("auto");
      expect(seen[0].response_format).toEqual({ type: "json_object" });
      expect(seen[0].max_completion_tokens).toBe(333);
      expect(seen[0].max_tokens).toBeUndefined();
      expect(seen[0].messages[0].tool_call_id).toBe("call_1");
      expect(seen[0].messages[0].role).toBe("tool");
    });
  } finally {
    srv.stop(true);
  }
});

test("ParamAutoTuner live injection + challenger + client override", async () => {
  const { srv, seen } = mockUpstream();
  let app: ReturnType<typeof createApp> | undefined;
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b", RORA_TUNER_STATE_FILE: "", RORA_LLM_TEMPERATURE: "0.33", RORA_LLM_TOP_P: "0.88", RORA_LLM_MAX_TOKENS: "512" }, async () => {
      app = createApp({});
      await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
      expect(seen[0].temperature).toBe(0.33);
      expect(seen[0].top_p).toBe(0.88);
      expect(seen[0].max_tokens).toBe(512);
      await app.request("/admin/tuning/challenger", { method: "POST", body: JSON.stringify({ variantId: "chall-v2", temperature: 0.77 }) });
      const r = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }), headers: { "X-ControlPlane-Explain": "true" } });
      expect(r.headers.get("X-Rora-Variant")).toBe("chall-v2");
      expect(seen[1].temperature).toBe(0.77);
      await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ temperature: 0.05, messages: [{ role: "user", content: "hi" }] }) });
      expect(seen[2].temperature).toBe(0.05);
    });
  } finally {
    srv.stop(true);
  }
});

test("streaming SSE + tools + redaction", async () => {
  const { srv, seen } = mockUpstream();
  const app = createApp({});
  try {
    await withEnv({ OLLAMA_URL: `http://127.0.0.1:${srv.port}`, SEMANTIC_ROUTER_URL: "", OLLAMA_MODEL: "fast-model:7b" }, async () => {
      const r = await app.request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages: [{ role: "user", content: "password: StreamPass99" }], stream: true, tools: [{ type: "function", function: { name: "get_weather" } }] }),
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("text/event-stream");
      const sent = JSON.stringify(seen[0]);
      expect(seen[0].stream).toBe(true);
      expect(seen[0].tools).toEqual([{ type: "function", function: { name: "get_weather" } }]);
      expect(sent).not.toContain("StreamPass99");
      expect(sent).toContain("[REDACTED_SECRET]");
    });
  } finally {
    srv.stop(true);
  }
});
