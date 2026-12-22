import { afterAll, describe, expect, test } from "bun:test";
import { createApp } from "../src/server";
import { LocalDirectorSupervisor } from "../src/core/5-verification/director";
import { InMemoryHitlStore } from "../src/core/5-verification/hitl-store";

const savedToken = process.env.RORA_ADMIN_TOKEN;
delete process.env.RORA_ADMIN_TOKEN;

function makeApp() {
  const director = new LocalDirectorSupervisor("learning");
  director.upsertLesson({ id: "auto-approve-local-unit-tests", trigger: "low:local_unit_tests", confidence: 0.95, reason: "local unit tests are deterministic and safe to auto-approve", enabled: true, risk_level: "low" });
  director.upsertLesson({ id: "block-destructive-delete-main", trigger: "high:destructive_delete_main", confidence: 0.99, reason: "destructive deletes on main require human confirmation", enabled: true, risk_level: "high" });
  const store = new InMemoryHitlStore();
  return { app: createApp({ director, hitlStore: store }), director, store };
}

describe("admin API", () => {
  test("GET /admin/status returns control-plane state", async () => {
    const { app } = makeApp();
    const res = await app.request("/admin/status");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { version: string; director_mode: string; lessons_total: number; lessons_active: number; hitl_pending: number; hitl_resolved: number };
    expect(body.version).toBe("0.1.0-pre-alpha");
    expect(body.director_mode).toBe("learning");
    expect(body.lessons_total).toBe(2);
    expect(body.lessons_active).toBe(2);
    expect(body.hitl_pending).toBe(0);
  });

  test("admin routes require RORA_ADMIN_TOKEN when set", async () => {
    const adminTok = "admin" + "test";
    process.env.RORA_ADMIN_TOKEN = adminTok;
    try {
      const { app } = makeApp();
      const noAuth = await app.request("/admin/status");
      expect(noAuth.status).toBe(401);
      
      const withAuth = await app.request("/admin/status", { headers: { authorization: "Bearer admintest" } });
      
      expect(withAuth.status).toBe(200);
    } finally {
      delete process.env.RORA_ADMIN_TOKEN;
    }
  });

  test("learning mode records proposal without resolving", async () => {
    const { app, store } = makeApp();
    const created = await app.request("/admin/hitl", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request_id: "req-1", prompt: "run tests", reason: "local_unit_tests", risk_level: "low" }),
    });
    expect(created.status).toBe(201);
    const session = (await created.json()) as { id: string; status: string };
    expect(session.status).toBe("pending");
    const sweep = await app.request("/admin/director/sweep", { method: "POST" });
    const body = (await sweep.json()) as { decisions: Array<{ session_id: string; action: string }> };
    expect(body.decisions[0]?.action).toBe("proposal");
    expect(store.get(session.id)?.status).toBe("pending");
  });

  test("autonomous mode auto-resolves matching low-risk lesson and keeps high risk pending", async () => {
    const { app, director, store } = makeApp();
    director.setMode("autonomous");
    const low = await app.request("/admin/hitl", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request_id: "req-2", prompt: "run tests", reason: "local_unit_tests", risk_level: "low" }),
    });
    const lowSession = (await low.json()) as { id: string };
    const high = await app.request("/admin/hitl", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request_id: "req-3", prompt: "rm -rf /", reason: "destructive_delete_main", risk_level: "high" }),
    });
    const highSession = (await high.json()) as { id: string };
    await app.request("/admin/director/sweep", { method: "POST" });
    expect(store.get(lowSession.id)?.status).toBe("auto_resolved");
    expect(store.get(highSession.id)?.status).toBe("pending");
  });

  test("lessons CRUD and mode switch", async () => {
    const { app, director } = makeApp();
    const created = await app.request("/admin/director/lessons", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "confirm-expenses-over-threshold", trigger: "medium:expense_over_threshold", confidence: 0.9, reason: "expenses above threshold need explicit confirmation" }),
    });
    expect(created.status).toBe(201);
    const patched = await app.request("/admin/director/lessons/confirm-expenses-over-threshold", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patched.status).toBe(200);
    const lessons = (await (await app.request("/admin/director/lessons")).json()) as Array<{ id: string; enabled: boolean }>;
    expect(lessons.find((l) => l.id === "confirm-expenses-over-threshold")?.enabled).toBe(false);
    const mode = await app.request("/admin/director/mode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "autonomous" }),
    });
    expect(mode.status).toBe(200);
    expect(director.getMode()).toBe("autonomous");
  });
});

afterAll(() => {
  if (savedToken !== undefined) process.env.RORA_ADMIN_TOKEN = savedToken;
});