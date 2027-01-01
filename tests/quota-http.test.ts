import { expect, test } from "bun:test";
import { createApp } from "../src/server";

test("HTTP: quota and counters opt in; peek is free and Responses delegates once", async () => {
  const saved = { ...process.env };
  let calls = 0;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    calls++;
    if ((await req.json() as { stream?: boolean }).stream) {
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ id: "chatcmpl-test", model: "mock", created: 1,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  } });
  const settings = { RORA_QUOTA_DB: ":memory:", RORA_QUOTA_DAILY_MICROUSD: "1", RORA_QUOTA_WEEKLY_MICROUSD: "2",
    RORA_QUOTA_REQUEST_MICROUSD: "1", OLLAMA_URL: `http://127.0.0.1:${mock.port}`, OLLAMA_MODEL: "mock",
    RORA_QUOTA_GUARD_ENABLED: "false", RORA_INFERENCE_METRICS: "false", SEMANTIC_ROUTER_URL: "" };
  try {
    for (const enabled of [false, true]) for (const stream of [false, true]) {
      Object.assign(process.env, settings, { RORA_QUOTA_GUARD_ENABLED: String(enabled), RORA_INFERENCE_METRICS: String(enabled) });
      const app = createApp();
      const post = (path: string, body: object) => app.request(`/v1/${path}`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const telemetry = async () => (await app.request("/v1/telemetry")).json() as Promise<any>;
      try {
        const before = calls;
        expect((await post("plan?peek=true", { prompt: "hello" })).status).toBe(200);
        expect((await telemetry()).inferences?.client_requests).toBe(enabled ? 0 : undefined);
        const translated = await post("responses", { model: "rora-auto", input: "hi", stream });
        expect(translated.status).toBe(200);
        if (stream) expect(await translated.text()).toContain("response.completed");
        const res = await post("chat/completions", { model: "rora-auto", messages: [{ role: "user", content: "another" }] });
        expect(res.status).toBe(enabled ? 429 : 200);
        expect(calls - before).toBe(enabled ? 1 : 2);
        const snapshot = await telemetry();
        if (!enabled) expect(snapshot.lifecycle).toBeUndefined();
        else expect(snapshot.lifecycle).toMatchObject({ active_leases: 0, waiting: 0, open_streams: 0,
          pending_reservations: 0, unreconciled_reservations: 0, oldest_request_ms: 0,
          lease_expirations: 0, duplicate_finalizations: 0 });
        if (enabled) {
          expect(await res.json()).toMatchObject({ error: { code: "quota_guard_blocked" } });
          expect(snapshot.inferences).toMatchObject({ client_requests: 2, upstream_attempts: 1, completed: 1,
            by_endpoint: { responses: 1, chat_completions: 1 }, rejected: { "429": 1 } });
          expect(snapshot.quota.dailyRemaining).toBe(0);
          expect(await (await post("plan?peek=true", { prompt: "hello" })).json()).toMatchObject({ quota: { blocked: true } });
          expect((await telemetry()).inferences).toEqual(snapshot.inferences);
        } else expect(snapshot.quota).toBeUndefined();
      } finally { app.closeQuota(); }
    }
  } finally {
    mock.stop(true);
    for (const key of Object.keys(settings)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
