import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const CHAT = "/v1/chat/completions";
const savedRouterUrl = process.env.SEMANTIC_ROUTER_URL;
delete process.env.SEMANTIC_ROUTER_URL;

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} chaos ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures += 1;
}

async function main() {
  // Upstream 503.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response("boom", { status: 503 }) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    check("upstream 503 -> 503", res.status === 503, String(res.status));
    server.stop();
  }

  // Upstream slow -> 504.
  {
    const server = Bun.serve({
      port: 0,
      fetch: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [] });
      },
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, upstreamTimeoutMs: 100 }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    check("upstream slow -> 504", res.status === 504, String(res.status));
    server.stop();
  }

  // Vault missing -> graceful 200.
  {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: join(tmpdir(), "rora-missing-vault") }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "@vault project rora" }] }),
    });
    check("vault missing -> 200", res.status === 200, String(res.status));
    server.stop();
  }

  // Vault corrupt (note file that is a directory) -> graceful 200.
  {
    const vault = await mkdtemp(join(tmpdir(), "rora-corrupt-vault-"));
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ id: "x", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
    });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const res = await createApp({ ollama: ollamaEngine, obsidianVaultPath: vault }).request(CHAT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "@vault project rora" }] }),
    });
    check("vault corrupt -> 200", res.status === 200, String(res.status));
    server.stop();
  }

  // Circuit breaker opens after 3 consecutive failures.
  {
    const server = Bun.serve({ port: 0, fetch: () => new Response("boom", { status: 500 }) });
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.port}`;
    const app = createApp({ ollama: ollamaEngine });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await app.request(CHAT, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
      });
      statuses.push(res.status);
    }
    check("breaker opens after 3 failures", statuses.slice(0, 3).every((s) => s === 500) && statuses[3] === 503, statuses.join(","));
    server.stop();
  }

  console.log(`chaos-resilience: ${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
  if (savedRouterUrl !== undefined) process.env.SEMANTIC_ROUTER_URL = savedRouterUrl;
  process.exit(failures === 0 ? 0 : 1);
}

await main();