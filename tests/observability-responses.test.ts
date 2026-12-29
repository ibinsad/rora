import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TelemetryExporter, newSpan } from "../src/adapters/observability/otel";
import { createApp } from "../src/server";
import { createAdminRoutes } from "../src/admin-api/routes";
import { FileHitlStore } from "../src/core/5-verification/hitl-store";
import { LocalDirectorSupervisor } from "../src/core/5-verification/director";
import { AppRegistry } from "../src/core/0-gateway/auth-budget";

const ADMIN_TOKEN = "***";

test("telemetry ring buffer keeps last N spans", () => {
  const exp = new TelemetryExporter(3);
  for (let i = 0; i < 5; i++) exp.record(newSpan(`span-${i}`));
  expect(exp.recent(10).length).toBe(3);
  expect(exp.recent(10)[0].name).toBe("span-2");
});

test("telemetry exports to OTLP mock collector", async () => {
  const seen: unknown[] = [];
  const collector = Bun.serve({ port: 0, fetch: async (req) => { seen.push(await req.json()); return new Response("ok"); } });
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
  const exp = new TelemetryExporter();
  exp.record(newSpan("test"));
  await Bun.sleep(50);
  expect(seen.length).toBe(1);
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  collector.stop();
});

test("telemetry graceful when collector offline", async () => {
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:9";
  const exp = new TelemetryExporter();
  exp.record(newSpan("test"));
  await Bun.sleep(200);
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  expect(exp.recent(10).length).toBe(1);
});

test("GET /v1/models returns openai list", async () => {
  const app = createApp({ ollama: { name: "ollama", chat: async () => ({ choices: [{ message: { content: "ok" } }] }) } });
  const res = await app.request("/v1/models");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { object: string; data: unknown[] };
  expect(body.object).toBe("list");
  // 3 legacy aliases + 6 rora:* profiles published side by side.
    expect(body.data.length).toBe(9);
});

test("POST /v1/responses returns response object and output_text", async () => {
  const app = createApp({ ollama: { name: "ollama", run: async () => ({ step_id: "mock", ok: true }), chat: async () => ({ choices: [{ message: { content: "hello" } }] }) }, semanticRouter: { name: "semantic-router", run: async () => ({ step_id: "mock", ok: true }), chat: async () => ({ choices: [{ message: { content: "hello" } }] }), chatStream: async () => new Response("data: hello\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }) } });
  const res = await app.request("/v1/responses", { method: "POST", body: JSON.stringify({ input: "hi" }) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { object: string; output_text: string };
  expect(body.object).toBe("response");
  expect(body.output_text).toBe("hello");
});

test("POST /v1/responses array input and PII redaction", async () => {
  let received = "";
  const app = createApp({ ollama: { name: "ollama", chat: async (req) => { received = req.messages[0].content; return { choices: [{ message: { content: "ok" } }] }; } } });
  const res = await app.request("/v1/responses", { method: "POST", body: JSON.stringify({ input: [{ role: "user", content: "email me@example.com" }] }) });
  expect(res.status).toBe(200);
  expect(received).toContain("[REDACTED_EMAIL]");
});

test("POST /v1/responses invalid body 400", async () => {
  const app = createApp({ ollama: { name: "ollama", chat: async () => ({ choices: [{ message: { content: "ok" } }] }) } });
  const res = await app.request("/v1/responses", { method: "POST", body: JSON.stringify({}) });
  expect(res.status).toBe(400);
});

test("GET /admin/traces returns recent spans", async () => {
  const vault = mkdtempSync(join(tmpdir(), "vault-"));
  const telemetry = new TelemetryExporter();
  telemetry.record(newSpan("span-a"));
  const store = new FileHitlStore(vault);
  const director = new LocalDirectorSupervisor("learning");
  director.loadLessons(join("config", "director-lessons.yaml"));
  const app = createApp({ director, store, telemetry });
  const res = await app.request("/admin/traces?limit=5", { headers: { "x-admin-token": ADMIN_TOKEN } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as unknown[];
  expect(body.length).toBe(1);
});