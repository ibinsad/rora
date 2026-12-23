import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { ParamAutoTuner } from "../src/evolution/param-tuner";

function withEnv(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  const backup: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    backup[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const BASE_ENV = {
  SEMANTIC_ROUTER_URL: "",
  RORA_TUNER_STATE_FILE: "",
  RORA_CLOUD_FALLBACK: "",
  RORA_CLOUD_FALLBACK_ORDER: "",
  OPENAI_API_KEY: "",
  OPENROUTER_API_KEY: "",
  DEEPSEEK_API_KEY: "",
  GROQ_API_KEY: "",
  GEMINI_API_KEY: "",
  LOCAL_LLM_API_KEY: "",
  LMSTUDIO_API_KEY: "",
  SEPPIA_API_KEY: "",
  STRATA_API_KEY: "",
  BASALT_API_KEY: "",
  VLLM_API_KEY: "",
  OLLAMA_API_KEY: "",
};

async function startMockServer(handler: (req: Request) => Promise<Response>) {
  const srv = Bun.serve({ port: 0, fetch: handler });
  return { url: `http://127.0.0.1:${srv.port}`, stop: () => srv.stop(true) };
}

describe("v0.3 reversible PII unmasking + atomic ParamAutoTuner", () => {
  test("end-to-end PII unmasking on JSON chat completion", async () => {
    let localBody: unknown;
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      const body = localBody as { messages: { content: string }[] };
      return Response.json({ choices: [{ message: { role: "assistant", content: body.messages[0].content }, finish_reason: "stop" }] });
    });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OLLAMA_MODEL: "qwen2.5:7b" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "email alice@example.com" }] }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-rora-privacy-unmasked")).toBe("true");
      const body = (await res.json()) as { choices: { message: { content: string } }[] };
      expect(body.choices[0].message.content).toContain("alice@example.com");
      const up = localBody as { messages: { content: string }[] };
      expect(up.messages[0].content).toContain("[REDACTED_EMAIL]");
      expect(up.messages[0].content).not.toContain("alice@example.com");
    });
    await localMock.stop();
  });

  test("opt-out keeps the redacted placeholder and no unmask header", async () => {
    const localMock = await startMockServer(async (req) => {
      const body = (await req.json()) as { messages: { content: string }[] };
      return Response.json({ choices: [{ message: { role: "assistant", content: body.messages[0].content }, finish_reason: "stop" }] });
    });
    await withEnv({ ...BASE_ENV, OLLAMA_URL: localMock.url, OLLAMA_MODEL: "qwen2.5:7b", RORA_PRIVACY_UNMASK: "false" }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "email alice@example.com" }] }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-rora-privacy-unmasked")).toBeNull();
      const body = (await res.json()) as { choices: { message: { content: string } }[] };
      expect(body.choices[0].message.content).toContain("[REDACTED_EMAIL]");
      expect(body.choices[0].message.content).not.toContain("alice@example.com");
    });
    await localMock.stop();
  });

  test("zero cloud leak with unmasking active (privacy hard-guard)", async () => {
    let cloudCalls = 0;
    let localBody: unknown;
    const cloudMock = await startMockServer(async () => { cloudCalls++; return Response.json({}); });
    const localMock = await startMockServer(async (req) => {
      localBody = await req.json();
      return Response.json({ choices: [{ message: { role: "assistant", content: "x" }, finish_reason: "stop" }] });
    });
    await withEnv({ ...BASE_ENV, LOCAL_LLM_API_KEY: "Bearer local-sec", OLLAMA_URL: localMock.url, OPENAI_BASE_URL: cloudMock.url }, async () => {
      const app = createApp({});
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "password: SuperSecret99!" }] }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-rora-privacy-fallback")).toBe("local");
      const body = await res.text();
      expect(body).not.toContain("SuperSecret99!");
      const up = localBody as { messages: { content: string }[] };
      expect(up.messages[0].content).not.toContain("SuperSecret99!");
    });
    expect(cloudCalls).toBe(0);
    await cloudMock.stop();
    await localMock.stop();
  });

  test("ParamAutoTuner atomic persistence round-trip", async () => {
    const file = join(tmpdir(), `rora-tuner-${Date.now()}.json`);
    try {
      const params = { temperature: 0.3, top_p: 0.9, min_p: 0.05, repeat_penalty: 1.1, num_ctx: 4096, max_tokens: 512, lora_adapter: null };
      const tuner = new ParamAutoTuner(params, { variantId: "champion-v1" });
      tuner.recordOutcome("champion", { verifierPassed: true, latencyMs: 120 });
      tuner.saveState(file);
      const raw = await Bun.file(file).text();
      const snap = JSON.parse(raw) as { champion: { variantId: string; samples: number; totalLatencyMs: number } };
      expect(snap.champion.variantId).toBe("champion-v1");
      expect(snap.champion.samples).toBe(1);
      expect(snap.champion.totalLatencyMs).toBe(120);
      const leftovers = (await Array.fromAsync(new Bun.Glob("rora-tuner-*.tmp").scan(tmpdir())));
      expect(leftovers).toEqual([]);
      const reloaded = ParamAutoTuner.loadState(file);
      expect(reloaded.getChampion().samples).toBe(1);
      expect(reloaded.getChampion().totalLatencyMs).toBe(120);
      expect(reloaded.getChampion().variantId).toBe("champion-v1");
    } finally {
      await Bun.file(file).delete();
    }
  });

  test("recordOutcome with stale variantId does not contaminate champion", async () => {
    const params = { temperature: 0.3, top_p: 0.9, min_p: 0.05, repeat_penalty: 1.1, num_ctx: 4096, max_tokens: 512, lora_adapter: null };
    const tuner = new ParamAutoTuner(params, { variantId: "champion-v1", minSamples: 20, minImprovementDelta: 0.05 });
    tuner.proposeChallenger("challenger-x", { temperature: 0.9 });
    for (let i = 0; i < 20; i++) tuner.recordOutcome("champion", { verifierPassed: true, latencyMs: 5000 });
    for (let i = 0; i < 20; i++) tuner.recordOutcome("challenger", { verifierPassed: true, latencyMs: 100 }, "challenger-x");
    const decision = tuner.evaluateAndPromote();
    expect(decision.promoted).toBe(true);
    expect(tuner.getChampion().variantId).toBe("challenger-x");
    expect(tuner.getChallenger()).toBeNull();
    tuner.recordOutcome("challenger", { verifierPassed: true, latencyMs: 999 }, "ghost-x"); // stale/unknown variantId
    expect(tuner.getChampion().samples).toBe(20);
    expect(tuner.getChampion().totalLatencyMs).toBe(2000);
  });
});