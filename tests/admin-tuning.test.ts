import { describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { ParamAutoTuner } from "../src/evolution/param-tuner";

describe("Admin tuning & QLoRA flywheel", () => {
  test("GET /admin/tuning and /admin/tuning/flywheel return champion and plan", async () => {
    const app = createApp();
    const tuning = await app.request("/admin/tuning");
    expect(tuning.status).toBe(200);
    const tuningBody = await tuning.json();
    expect(tuningBody.state).toBeDefined();

    const flywheel = await app.request("/admin/tuning/flywheel");
    expect(flywheel.status).toBe(200);
    const flywheelBody = await flywheel.json();
    expect(flywheelBody.hyperparams).toBeDefined();
    expect(flywheelBody.ready).toBeDefined();
  });

  test("POST /admin/tuning/challenger clamps temperature and keeps lora_adapter", async () => {
    const app = createApp({ paramTuner: new ParamAutoTuner({ temperature: 0.5, top_p: 0.9, min_p: 0, repeat_penalty: 1.1, num_ctx: 4096, max_tokens: 2048, lora_adapter: null }) });
    const res = await app.request("/admin/tuning/challenger", {
      method: "POST",
      body: JSON.stringify({ variantId: "test-lora-v2", temperature: 9.5, lora_adapter: "coder-lora" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.challenger.params.temperature).toBe(1.2);
    expect(body.challenger.params.lora_adapter).toBe("coder-lora");
  });

  test("POST /admin/tuning/evaluate and /admin/tuning/rollback return 200 with decision fields", async () => {
    const app = createApp({ paramTuner: new ParamAutoTuner({ temperature: 0.5, top_p: 0.9, min_p: 0, repeat_penalty: 1.1, num_ctx: 4096, max_tokens: 2048, lora_adapter: null }) });
    const evalRes = await app.request("/admin/tuning/evaluate", { method: "POST", body: JSON.stringify({}) });
    expect(evalRes.status).toBe(200);
    const evalBody = await evalRes.json();
    expect(evalBody.promoted).toBeDefined();
    expect(evalBody.rolledBack).toBeDefined();
    expect(evalBody.championId).toBeDefined();

    const rollRes = await app.request("/admin/tuning/rollback", { method: "POST", body: JSON.stringify({}) });
    expect(rollRes.status).toBe(200);
    const rollBody = await rollRes.json();
    expect(rollBody.promoted).toBeDefined();
    expect(rollBody.rolledBack).toBeDefined();
    expect(rollBody.championId).toBeDefined();
  });

  test("POST /v1/chat/completions exposes X-Rora-Variant and increments champion samples", async () => {
    const tuner = new ParamAutoTuner({ temperature: 0.5, top_p: 0.9, min_p: 0, repeat_penalty: 1.1, num_ctx: 4096, max_tokens: 2048, lora_adapter: null });
    const mock = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { headers: { "content-type": "application/json" } }) });
    process.env.SEMANTIC_ROUTER_URL = "";
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.port}`;
    const app = createApp({ paramTuner: tuner });
    try {
      const res = await app.request("/v1/chat/completions", {
        method: "POST",
        headers: { "X-ControlPlane-Explain": "true" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Rora-Variant")).toBe("champion-v1");
      const tuning = await app.request("/admin/tuning");
      const tuningBody = await tuning.json();
      expect(tuningBody.state.samples).toBe(1);
    } finally {
      mock.stop();
      delete process.env.SEMANTIC_ROUTER_URL;
      delete process.env.OLLAMA_URL;
    }
  });
});
