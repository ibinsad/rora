import { Hono } from "hono";
import { z } from "zod";
import type { DirectorMode } from "../core/contracts";
import type { LocalDirectorSupervisor } from "../core/5-verification/director";
import { runDirectorSweepOnce } from "../core/5-verification/director";
import type { HitlSessionStore, HitlStatus } from "../core/5-verification/hitl-store";
import { auditStackRegistry } from "../radar/auditor";
import { ConfigSnapshotStore } from "../radar/rollback";
import type { TelemetryExporter } from "../adapters/observability/otel";
import { join } from "node:path";
import { ParamAutoTuner, buildQloraFlywheelPlan, type InferenceParams } from "../evolution/param-tuner";

const CreateHitlSchema = z.object({
  request_id: z.string().min(1),
  prompt: z.string().min(1),
  reason: z.string().min(1),
  risk_level: z.enum(["low", "medium", "high"]),
});

const ResolveSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().optional(),
  save_as_lesson: z.boolean().optional(),
});

const ModeSchema = z.object({ mode: z.enum(["off", "learning", "autonomous"]) });

const LessonSchema = z.object({
  id: z.string().min(1),
  trigger: z.string().min(1),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
  enabled: z.boolean().optional(),
  risk_level: z.enum(["low", "medium", "high"]).optional(),
});

const LessonPatchSchema = z.object({
  enabled: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
  reason: z.string().optional(),
});

export interface AdminDeps {
  director: LocalDirectorSupervisor;
  store: HitlSessionStore;
  breakerStates?: () => Array<{ name: string; state: string }>;
  snapshotsDir?: string;
  telemetry?: TelemetryExporter;
  paramTuner?: ParamAutoTuner;
  routing?: { recommendations(): Promise<unknown[]>; apply(id: string): Promise<unknown | null>; dismiss(id: string): void };
}

export function createAdminRoutes(deps: AdminDeps): Hono {
  const app = new Hono();

  app.use("*", async (c, next) => {
    const token = process.env.RORA_ADMIN_TOKEN;
    if (!token) return next();
    const auth = c.req.header("authorization");
    if (auth !== `Bearer ${token}`) {
      return c.json({ error: { message: "unauthorized", type: "authentication_error", code: "admin_unauthorized" } }, 401);
    }
    await next();
  });

  app.get("/status", (c) => {
    const lessons = deps.director.getLessons();
    const all = deps.store.list();
    return c.json({
      version: "0.1.0-pre-alpha",
      director_mode: deps.director.getMode(),
      lessons_total: lessons.length,
      lessons_active: lessons.filter((l) => l.enabled !== false).length,
      hitl_pending: all.filter((s) => s.status === "pending").length,
      hitl_resolved: all.filter((s) => s.status !== "pending").length,
      circuit_breakers: deps.breakerStates?.() ?? [],
    });
  });

  app.get("/hitl", (c) => {
    const status = c.req.query("status") as HitlStatus | undefined;
    return c.json(deps.store.list(status ? { status } : undefined));
  });

  app.post("/hitl", async (c) => {
    const parsed = CreateHitlSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: parsed.error.issues[0]?.message ?? "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    return c.json(deps.store.create(parsed.data), 201);
  });

  app.post("/hitl/:id/resolve", async (c) => {
    const parsed = ResolveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: parsed.error.issues[0]?.message ?? "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    const session = deps.store.resolve(c.req.param("id"), {
      status: parsed.data.decision,
      resolution: parsed.data.note,
      resolved_by: "admin",
    });
    if (!session) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    if (parsed.data.save_as_lesson) {
      deps.director.upsertLesson({
        id: `lesson-${session.id}`,
        trigger: `${session.risk_level}:${session.reason}`,
        confidence: 0.9,
        reason: session.reason,
        enabled: true,
        risk_level: session.risk_level,
      });
    }
    return c.json(session);
  });

  app.get("/director/lessons", (c) => c.json(deps.director.getLessons()));

  app.post("/director/lessons", async (c) => {
    const parsed = LessonSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: parsed.error.issues[0]?.message ?? "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    const lesson = deps.director.upsertLesson({ ...parsed.data, enabled: parsed.data.enabled ?? true, risk_level: parsed.data.risk_level ?? "medium" });
    return c.json(lesson, 201);
  });

  app.patch("/director/lessons/:id", async (c) => {
    const parsed = LessonPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: parsed.error.issues[0]?.message ?? "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    const lessons = deps.director.getLessons();
    const idx = lessons.findIndex((l) => l.id === c.req.param("id"));
    if (idx < 0) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    const updated = { ...lessons[idx], ...parsed.data };
    deps.director.setLessons(lessons.map((l, i) => (i === idx ? updated : l)));
    return c.json(updated);
  });

  app.post("/director/mode", async (c) => {
    const parsed = ModeSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { message: parsed.error.issues[0]?.message ?? "invalid_body", type: "invalid_request_error", code: "invalid_body" } }, 400);
    deps.director.setMode(parsed.data.mode as DirectorMode);
    return c.json({ director_mode: parsed.data.mode });
  });

  app.post("/director/sweep", (c) => {
    const decisions = runDirectorSweepOnce({ store: deps.store, director: deps.director });
    return c.json({ decisions });
  });

  app.get("/radar/audit", (c) => c.json(auditStackRegistry()));

  app.get("/traces", (c) => {
    const limit = Number(c.req.query("limit") ?? 20);
    return c.json(deps.telemetry?.recent(limit) ?? []);
  });

  app.get("/snapshots", (c) => {
    const snapStore = new ConfigSnapshotStore({ snapshotsDir: deps.snapshotsDir });
    return c.json({ snapshots: snapStore.list() });
  });

  app.post("/snapshots", (c) => {
    const snapStore = new ConfigSnapshotStore({ snapshotsDir: deps.snapshotsDir });
    const state = snapStore.create(join(process.cwd(), "config"));
    return c.json(state, 201);
  });

  app.get("/tuning", (c) => c.json({ state: deps.paramTuner?.getChampion() ?? { temperature: 0.5, top_p: 0.9, last_score: 0, history: [], updated_at: new Date().toISOString() } }));

  app.post("/tuning/challenger", async (c) => {
    const body = await c.req.json();
    const variantId = body.variantId || "challenger-" + Date.now();
    const patch = {} as Partial<InferenceParams>;
    if (body.temperature !== undefined) patch.temperature = body.temperature;
    if (body.top_p !== undefined) patch.top_p = body.top_p;
    if (body.min_p !== undefined) patch.min_p = body.min_p;
    if (body.repeat_penalty !== undefined) patch.repeat_penalty = body.repeat_penalty;
    if (body.num_ctx !== undefined) patch.num_ctx = body.num_ctx;
    if (body.max_tokens !== undefined) patch.max_tokens = body.max_tokens;
    if (body.lora_adapter !== undefined) patch.lora_adapter = body.lora_adapter;
    const challenger = deps.paramTuner ? deps.paramTuner.proposeChallenger(variantId, patch) : null;
    return c.json({ ok: true, challenger });
  });

  app.post("/tuning/evaluate", async (c) => {
    const body = await c.req.json();
    const decision = deps.paramTuner ? deps.paramTuner.evaluateAndPromote() : { promoted: false, rolledBack: false, reason: "no tuner", championId: "", championScore: 0, challengerScore: null };
    return c.json(decision);
  });

  app.post("/tuning/rollback", async (c) => {
    const decision = deps.paramTuner ? deps.paramTuner.rollbackToPreviousChampion() : { promoted: false, rolledBack: false, reason: "no tuner", championId: "", championScore: 0, challengerScore: null };
    return c.json(decision);
  });

  app.get("/tuning/flywheel", (c) => {
    const plan = buildQloraFlywheelPlan({ datasetPath: process.env.RORA_FLYWHEEL_DATASET ?? "./data/flywheel-dataset.jsonl", baseModel: process.env.OLLAMA_MODEL ?? "qwen2.5:7b", outputDir: process.env.RORA_LORA_DIR ?? ".loras", vramGb: Number(process.env.RORA_VRAM_GB) || 16 });
    return c.json(plan);
  });

  app.get("/snapshots/:id", (c) => {
    const snapStore = new ConfigSnapshotStore({ snapshotsDir: deps.snapshotsDir });
    const state = snapStore.list().find((s) => s.id === c.req.param("id"));
    if (!state) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    return c.json(state);
  });

  app.post("/snapshots/:id/restore", (c) => {
    const snapStore = new ConfigSnapshotStore({ snapshotsDir: deps.snapshotsDir });
    const restored = snapStore.list().find((s) => s.id === c.req.param("id"));
    if (!restored) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    return c.json({ restored });
  });

  app.get("/routing/recommendations", async (c) => {
    if (!deps.routing) return c.json({ recommendations: [] });
    return c.json({ recommendations: await deps.routing.recommendations() });
  });

  app.post("/routing/recommendations/:id/apply", async (c) => {
    if (!deps.routing) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    const applied = await deps.routing.apply(c.req.param("id"));
    if (!applied) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    return c.json({ applied });
  });

  app.post("/routing/recommendations/:id/dismiss", (c) => {
    if (!deps.routing) return c.json({ error: { message: "not_found", type: "invalid_request_error", code: "not_found" } }, 404);
    deps.routing.dismiss(c.req.param("id"));
    return c.json({ dismissed: c.req.param("id") });
  });

  return app;
}