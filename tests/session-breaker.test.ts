import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server";
import { SessionBreaker, trailingLoop } from "../src/core/3-router/session-breaker";
import { ConfigSnapshotStore } from "../src/core/3-router/config-snapshot";
import { defaultRoutingConfig } from "../src/core/3-router/model-inventory";
import { idleGpu } from "./idle-gpu";

const user = { role: "user", content: "fix the SECRET-PROMPT build" };
const call = (id: string, args = '{"cmd":"make"}', result = "error: boom") => [
  { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "shell", arguments: args } }] },
  { role: "tool", tool_call_id: id, content: result },
];
const looping = (...ids: string[]) => [user, ...ids.flatMap(id => call(id))];

async function gateway(run: (g: {
  post: (messages: unknown[], session?: string) => Promise<{ status: number; body: string; retryAfter: string | null }>;
  app: ReturnType<typeof createApp>;
  hits: () => number;
  save: (session_breaker: unknown) => Promise<void>;
  telemetry: () => Promise<any>;
}) => Promise<void>) {
  const saved = { ...process.env };
  let hits = 0;
  const mock = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    hits++;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  } });
  const dir = mkdtempSync(join(tmpdir(), "breaker-"));
  const routingPath = join(dir, "routing.yaml");
  const write = (session_breaker: unknown) => writeFileSync(routingPath, JSON.stringify({ ...defaultRoutingConfig(), session_breaker }));
  try {
    Object.assign(process.env, { OLLAMA_URL: `http://127.0.0.1:${mock.port}`, OLLAMA_MODEL: "mock", SEMANTIC_ROUTER_URL: "",
      RORA_CLOUD_FALLBACK: "false", RORA_INFERENCE_METRICS: "true" });
    write(undefined);
    const app = createApp({ gpuGuard: idleGpu(), configSnapshotStore: new ConfigSnapshotStore({ routingPath, profilesPath: null }) });
    await run({
      app, hits: () => hits,
      save: async config => { write(config); await app.request("/v1/contract"); },
      telemetry: async () => (await app.request("/v1/telemetry")).json(),
      post: async (messages, session) => {
        const res = await app.request("/v1/chat/completions", { method: "POST",
          headers: { "content-type": "application/json", ...(session ? { "x-rora-session-id": session } : {}) },
          body: JSON.stringify({ model: "mock", messages }) });
        return { status: res.status, body: await res.text(), retryAfter: res.headers.get("retry-after") };
      },
    });
  } finally {
    mock.stop(true);
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("three identical tool cycles open the breaker of that session only, without dispatch", async () => {
  await gateway(async ({ post, save, hits, telemetry }) => {
    await save({ window_ms: 60000 });
    expect((await post(looping("a"), "SECRET-SESSION-A")).status).toBe(200);
    expect((await post(looping("a", "b"), "SECRET-SESSION-A")).status).toBe(200);
    const before = hits();
    const tripped = await post(looping("a", "b", "c"), "SECRET-SESSION-A");
    expect(tripped.status).toBe(429);
    expect(tripped.body).toContain("session_loop_detected");
    expect(Number(tripped.retryAfter)).toBeGreaterThanOrEqual(1);
    // Open: even a clean request of the same session is refused.
    expect((await post([user], "SECRET-SESSION-A")).body).toContain("session_loop_detected");
    expect(hits()).toBe(before);
    // Another session, and a request with no session, are untouched.
    expect((await post(looping("a", "b"), "session-b")).status).toBe(200);
    expect((await post(looping("a", "b", "c", "d"))).status).toBe(200);
    const snapshot = await telemetry();
    expect(snapshot.session_breaker).toEqual({ open: 1, trips: 1, rejected: 2 });
    expect(JSON.stringify(snapshot)).not.toContain("SECRET");
  });
});

test("identical retries, progressing tools and user turns never trip it", async () => {
  await gateway(async ({ post, save }) => {
    await save({ window_ms: 60000 });
    for (let i = 0; i < 6; i++) expect((await post(looping("a", "b"), "retry")).status).toBe(200);
    for (let i = 0; i < 6; i++) expect((await post([user], "plain")).status).toBe(200);
    const progressing = [user, ...call("1", "{}", "3 errors"), ...call("2", "{}", "2 errors"), ...call("3", "{}", "1 error"), ...call("4", "{}", "ok")];
    expect((await post(progressing, "progress")).status).toBe(200);
    const interrupted = [...looping("a", "b"), { role: "user", content: "try again" }, ...call("c")];
    expect((await post(interrupted, "interrupted")).status).toBe(200);
    // A finished loop followed by a different step is no longer a loop.
    expect((await post([...looping("a", "b", "c"), ...call("d", '{"cmd":"ls"}', "Makefile")], "moved-on")).status).toBe(200);
  });
});

test("it recovers after the window, reopens on a new loop, and peek or disabled config stay inert", async () => {
  await gateway(async ({ post, save, app, telemetry, hits }) => {
    // Disabled by default.
    expect((await post(looping("a", "b", "c"), "s")).status).toBe(200);
    expect((await telemetry()).session_breaker).toBeUndefined();

    await save({ window_ms: 150 });
    expect((await post(looping("a", "b", "c"), "s")).status).toBe(429);
    const before = JSON.stringify((await telemetry()).session_breaker);
    const peek = await app.request("/v1/plan?peek=true", { method: "POST", headers: { "content-type": "application/json", "x-rora-session-id": "s" },
      body: JSON.stringify({ prompt: "hi", messages: looping("a", "b", "c") }) });
    expect(peek.status).toBe(200);
    expect(JSON.stringify((await telemetry()).session_breaker)).toBe(before);

    await Bun.sleep(180);
    const dispatched = hits();
    // The same history is old evidence now.
    expect((await post(looping("a", "b", "c"), "s")).status).toBe(200);
    expect((await post(looping("a", "b", "c", "d"), "s")).status).toBe(200);
    expect(hits()).toBe(dispatched + 2);
    expect((await post(looping("a", "b", "c", "d", "e", "f"), "s")).status).toBe(429);

    await save(undefined);
    expect((await post([user], "s")).status).toBe(200);
  });
});

test("loop detection covers multi-step cycles and ignores unfinished calls", () => {
  const alternating = ["1", "2", "3"].flatMap(n => [...call(`a${n}`, "A", "x"), ...call(`b${n}`, "B", "y")]);
  expect(trailingLoop([user, ...alternating]).length).toBe(3);
  expect(trailingLoop(looping("a", "b", "c")).length).toBe(3);
  expect(trailingLoop([...looping("a", "b"), call("c")[0]!]).length).toBe(2);
  // Key order and repeated ids do not matter.
  expect(trailingLoop(looping("same", "same", "same")).length).toBe(3);
  expect(new Set(trailingLoop(looping("same", "same", "same"))).size).toBe(3);

  const breaker = new SessionBreaker(2);
  const config = { threshold: 3, window_ms: 1000 };
  for (const session of ["a", "b", "c"]) expect(breaker.check(session, looping("1", "2"), config, 0)).toBe(0);
  expect(breaker.size()).toBe(2);
});
