import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/server";
import { TelemetryExporter } from "../src/adapters/observability/otel";
import type { ChatEngine } from "../src/adapters/routers/openai-compat";

const ADMIN_TOKEN = "***";

const engine = {
  name: "mock-ollama",
  run: async () => ({ step_id: "mock", ok: true }),
  chat: async () => ({ id: "chatcmpl-mock", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "rora-fast", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
  chatStream: async () => new Response("data: hello\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
} as unknown as ChatEngine;

const results: string[] = [];
const vault = mkdtempSync(join(tmpdir(), "smoke-vault-"));
let upstreamSeen = "";

const upstream = Bun.serve({ port: 0, fetch: async (req) => { upstreamSeen = await req.text(); return new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), { headers: { "content-type": "application/json" } }); } });
const bifrost = Bun.serve({ port: 0, fetch: async () => new Response(JSON.stringify({ tools: [{ name: "tool-a" }] }), { headers: { "content-type": "application/json" } }) });
const otlp = Bun.serve({ port: 0, fetch: async () => new Response("ok") });
process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${otlp.port}`;
process.env.OBSIDIAN_VAULT_PATH = vault;
process.env.BIFROST_URL = `http://127.0.0.1:${bifrost.port}`;

const app = createApp({ ollama: engine, semanticRouter: engine, obsidianVaultPath: vault });

try {
  const health = await app.request("/health");
  const healthBody = (await health.json()) as { version: string };
  results.push(`health ${healthBody.version}`);

  const models = await app.request("/v1/models");
  const modelsBody = (await models.json()) as { data: unknown[] };
  results.push(`models ${modelsBody.data.length}`);

  const plan = await app.request("/v1/plan", { method: "POST", body: JSON.stringify({ prompt: "hello", app_id: "app-a" }) });
  results.push(`plan ${(await plan.json()).path}`);

  const chat1 = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
  results.push(`chat_miss ${chat1.headers.get("X-Rora-Cache")}`);
  const chat2 = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
  results.push(`chat_hit ${chat2.headers.get("X-Rora-Cache")}`);

  const stream = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true }) });
  results.push(`stream ${stream.headers.get("content-type")}`);

  const pii = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "email john@example.com" }] }) });
  results.push(`pii ${upstreamSeen.includes("[REDACTED_EMAIL]")}`);

  const vaultRes = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "@vault hello" }] }) });
  results.push(`vault ${(await vaultRes.json()).choices[0].message.content}`);

  const idemRes = await app.request("/v1/chat/completions", { method: "POST", headers: { "Idempotency-Key": "k1", "X-Rora-Session-Id": "s1", "X-ControlPlane-Explain": "true" }, body: JSON.stringify({ messages: [{ role: "user", content: "idem" }] }) });
  results.push(`idem ${idemRes.headers.get("X-Rora-Session-Pin")}`);

  const resp = await app.request("/v1/responses", { method: "POST", body: JSON.stringify({ input: "resp" }) });
  const respBody = (await resp.json()) as { object: string; output_text: string };
  results.push(`responses ${respBody.object} ${respBody.output_text}`);

  const admin = await app.request("/admin/status", { headers: { "x-admin-token": ADMIN_TOKEN } });
  results.push(`admin ${admin.status}`);
  const tuning = await app.request("/admin/tuning", { headers: { "x-admin-token": ADMIN_TOKEN } });
  results.push(`tuning ${tuning.status}`);
  const tuningPost = await app.request("/admin/tuning/challenger", { method: "POST", headers: { "x-admin-token": ADMIN_TOKEN }, body: JSON.stringify({ variantId: "smoke", temperature: 0.4 }) });
  results.push(`tuning_post ${tuningPost.status}`);
  const rollback = await app.request("/admin/tuning/rollback", { method: "POST", headers: { "x-admin-token": ADMIN_TOKEN }, body: JSON.stringify({ reason: "smoke" }) });
  results.push(`rollback ${rollback.status}`);
  const hitl = await app.request("/admin/hitl", { method: "POST", headers: { "x-admin-token": ADMIN_TOKEN }, body: JSON.stringify({ request_id: "smoke-1", prompt: "test", reason: "test", risk_level: "low" }) });
  const hitlBody = await hitl.json();
  results.push(`hitl ${hitl.status} ${JSON.stringify(hitlBody)}`);
  await app.request("/admin/director/sweep", { method: "POST", headers: { "x-admin-token": ADMIN_TOKEN } });
  const radar = await app.request("/admin/radar/audit", { headers: { "x-admin-token": ADMIN_TOKEN } });
  results.push(`radar ${radar.status}`);
  const traces = await app.request("/admin/traces?limit=20", { headers: { "x-admin-token": ADMIN_TOKEN } });
  results.push(`traces ${((await traces.json()) as unknown[]).length}`);

  console.log(results.join("\n"));
} finally {
  upstream.stop();
  bifrost.stop();
  otlp.stop();
  rmSync(vault, { recursive: true, force: true });
}