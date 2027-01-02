import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { QuotaGuard } from "../src/core/quota/quota-guard";
import { createApp } from "../src/server";
import type { QuotaLimits } from "../src/core/quota/quota-guard";
import { ollamaEngine } from "../src/adapters/routers/ollama";

const dirs: string[] = [];
const quotaFlag = process.env.RORA_QUOTA_GUARD_ENABLED;
const quotaDaily = process.env.RORA_QUOTA_DAILY_MICROUSD;
const quotaWeekly = process.env.RORA_QUOTA_WEEKLY_MICROUSD;
process.env.RORA_QUOTA_GUARD_ENABLED = "true";
process.env.RORA_QUOTA_DAILY_MICROUSD = "1000000";
process.env.RORA_QUOTA_WEEKLY_MICROUSD = "1000000";
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); process.env.RORA_QUOTA_GUARD_ENABLED = "true"; process.env.RORA_QUOTA_DAILY_MICROUSD = "1000000"; process.env.RORA_QUOTA_WEEKLY_MICROUSD = "1000000"; });
afterAll(() => { if (quotaFlag === undefined) delete process.env.RORA_QUOTA_GUARD_ENABLED; else process.env.RORA_QUOTA_GUARD_ENABLED = quotaFlag; if (quotaDaily === undefined) delete process.env.RORA_QUOTA_DAILY_MICROUSD; else process.env.RORA_QUOTA_DAILY_MICROUSD = quotaDaily; if (quotaWeekly === undefined) delete process.env.RORA_QUOTA_WEEKLY_MICROUSD; else process.env.RORA_QUOTA_WEEKLY_MICROUSD = quotaWeekly; });

const LIMITS: QuotaLimits = { dailyCapMicrousd: 1000, weeklyCapMicrousd: 5000, ratelimitRemainingMicrousd: null, cooldownUntilMs: null };
const mk = () => { const dir = mkdtempSync(join(tmpdir(), "rora-quota-scopes-")); dirs.push(dir); return new QuotaGuard(join(dir, "quota.sqlite")); };
const frame = "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}\n\ndata: [DONE]\n\n";

describe("scoped quota (3c)", () => {
  test("scoped cap enforced atomically — global untouched on scoped block", () => {
    const q = mk();
    const scoped = [{ window: "project:p1", dailyCap: 100, weeklyCap: 1000 }];
    expect(q.reserve("op-1", "global", 60, LIMITS, scoped).allowed).toBe(true);
    const blocked = q.reserve("op-2", "global", 60, LIMITS, scoped);
    expect(blocked.allowed).toBe(false);
    const snap = q.peek("global", LIMITS);
    expect(snap.dailyRemaining).toBe(940);
    q.close();
  });

  test("zero cap stops; job cap cannot override project or global", () => {
    const q = mk();
    expect(q.reserve("op-z", "global", 1, LIMITS, [{ window: "project:pz", dailyCap: 0, weeklyCap: 10 }]).allowed).toBe(false);
    expect(q.reserve("op-j", "global", 150, LIMITS, [{ window: "project:p1", dailyCap: 100, weeklyCap: 1000 }, { window: "job:j1", dailyCap: 200, weeklyCap: 500 }]).allowed).toBe(false);
    expect(q.reserve("op-j2", "global", 250, LIMITS, [{ window: "project:p1", dailyCap: 100, weeklyCap: 1000 }, { window: "job:j1", dailyCap: 200, weeklyCap: 500 }]).allowed).toBe(false);
    expect(q.reserve("op-ok", "global", 90, LIMITS, [{ window: "project:p1", dailyCap: 100, weeklyCap: 1000 }, { window: "job:j1", dailyCap: 200, weeklyCap: 500 }]).allowed).toBe(true);
    q.close();
  });

  test("settle updates global and scoped rows after restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-quota-scopes-")); dirs.push(dir);
    const q = new QuotaGuard(join(dir, "quota.sqlite"));
    const scoped = [{ window: "project:p1", dailyCap: 100, weeklyCap: 1000 }];
    expect(q.reserve("op-1", "global", 40, LIMITS, scoped).allowed).toBe(true);
    q.markDispatchPossible("op-1");
    const q2 = new QuotaGuard(join(dir, "quota.sqlite"));
    q2.settle("op-1", 40);
    const snap = q2.peek("global", LIMITS);
    expect(snap.dailyRemaining).toBe(960);
    const ro = new Database(join(dir, "quota.sqlite"));
    const row = ro.query("SELECT spent_microusd FROM quota_windows WHERE window='project:p1:daily'").get() as { spent_microusd: number };
    ro.close();
    expect(row.spent_microusd).toBe(40);
    q2.close(); q.close();
  });
});

describe("gateway scope validation (3c)", () => {
  const scopes = { projects: { "app-x": ["p1", "p2"] }, jobs: { "app-x": ["j1"] }, caps: { "project:p1": { daily: 100, weekly: 1000 }, "project:p2": { daily: 0, weekly: 10 }, "job:j1": { daily: 50, weekly: 500 } } };
  const requests: unknown[] = [];
  const engine = { ...ollamaEngine, async chatStream(req: unknown) { requests.push(req); return new Response(frame); } };
  const app = createApp({ ollama: engine, apps: [{ id: "app-x", grants: ["chat"], virtual_key: "key-x", max_requests_per_day: 100 }], quotaScopes: scopes });
  const send = (headers: Record<string, string> = {}) => app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "hi" }], stream: true, app_id: "app-x" }), headers: { "x-rora-key": "key-x", ...headers } });

  test("unverified identity cannot omit into global when policy active", async () => {
    const res = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "hi" }] }), headers: { "X-Rora-Project": "p1" } });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("scope_unverified");
  });

  test("unknown selector rejected; duplicate header rejected deterministically", async () => {
    const bad = await send({ "X-Rora-Project": "nope" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.code).toBe("invalid_project");
    const dup = await app.request("/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "rora-auto", messages: [{ role: "user", content: "hi" }], app_id: "app-x" }), headers: new Headers([["x-rora-key", "key-x"], ["X-Rora-Project", "p1"], ["X-Rora-Project", "nope"]]) });
    expect(dup.status).toBe(400);
  });

  test("verified scope applies cap; zero cap yields stable 429", async () => {
    const ok = await send({ "X-Rora-Project": "p1" });
    expect(ok.status).toBe(200);
    const zero = await send({ "X-Rora-Project": "p2" });
    expect(zero.status).toBe(429);
  });

  test("bridge propagates scope headers without leaking them to provider", async () => {
    const res = await app.request("/v1/responses", { method: "POST", body: JSON.stringify({ model: "rora-auto", input: "hi", stream: true }), headers: { "x-rora-key": "key-x", "X-Rora-Project": "p1" } });
    expect(res.status).toBe(200);
    await res.text();
    const last = requests[requests.length - 1] as Record<string, unknown>;
    expect(JSON.stringify(last)).not.toContain("x-rora-project");
  });
});