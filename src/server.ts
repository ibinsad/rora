import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { classifyL0, detectL0, type PlanRequest } from "./core/2-planner/classifier";
import { recordTrace, getTraces, pushSnapshot, getSnapshots, type TraceStep } from "./core/4-telemetry/store";
import { runEvals } from "./core/4-telemetry/evals";
import { listModels, suggestSwitch, selectExecutionModels } from "./core/3-router/lmstudio";
import { executePlan, redactSensitiveText } from "./core/5-executor/executor";
import { scanLocalModels, findAdaptersForKeyword, downloadAdapter, extractFamilyKeyword } from "./core/3-router/lora-scanner";

const app = new Hono();
const STARTED_AT = Date.now();

app.get("/health", (c) =>
  c.json({ status: "ok", service: "rora", version: "0.1.0-pre-alpha" })
);

app.post("/v1/plan", async (c) => {
  const t0 = performance.now();
  let body: PlanRequest;
  try {
    const raw = await c.req.json();
    if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
    body = raw as PlanRequest;
  } catch {
    return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
  }

  const plan = classifyL0(body);
  const latency = Math.round((performance.now() - t0) * 100) / 100;
  const signals = detectL0(body.prompt);

  // Build trace steps from actual execution.
  const steps: TraceStep[] = [
    { name: "intake", detail: `prompt length=${body.prompt.length}`, status: "ok", ms: 0 },
    {
      name: "L0 classify",
      detail: Object.entries(signals).filter(([, v]) => v).map(([k]) => k).join(", ") || "no signals",
      status: "ok",
      ms: 0,
    },
    {
      name: "privacy gate",
      detail: `mode=${plan.privacy} (pii=${signals.pii_detected}, secrets=${signals.secrets_detected})`,
      status: "ok",
      ms: 0,
    },
    {
      name: "path select",
      detail: `${plan.path} (heavy=${signals.code_command || signals.vault_command || signals.coding_intent ? "yes" : "no"}, prep=${signals.long_prompt || signals.attachment ? "yes" : "no"})`,
      status: "ok",
      ms: 0,
    },
    {
      name: "route target",
      detail: `provider=${plan.target.provider} model=${plan.target.model} harness=${plan.target.harness}`,
      status: "ok",
      ms: 0,
    },
    { name: "emit response", detail: "200 OK", status: "ok", ms: latency },
  ];

  recordTrace((plan.privacy !== "passthrough" ? redactSensitiveText(body.prompt) : body.prompt).slice(0, 80), plan.path, plan.privacy, latency, null, steps);

  const explain = c.req.header("X-ControlPlane-Explain") === "true";
  if (explain) {
    return c.json({ plan, explain: true });
  }
  return c.json(plan);
});

// --- Telemetry API ---

app.get("/api/traces", (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  return c.json(getTraces(limit));
});

app.get("/api/metrics", (c) => {
  const agg = pushSnapshot();
  return c.json({ aggregate: agg, snapshots: getSnapshots() });
});

app.get("/api/evals", (c) => {
  return c.json(runEvals());
});

app.get("/api/upstream", (c) => {
  try {
    const path = join(process.cwd(), "config", "upstream.yaml");
    const raw = readFileSync(path, "utf-8");
    const data = parseYaml(raw);
    return c.json(data);
  } catch (e) {
    return c.json({ error: "failed_to_load_upstream", detail: String(e) }, 500);
  }
});

app.get("/api/status", async (c) => {
  const uptime_s = Math.round((Date.now() - STARTED_AT) / 1000);
  
  // Probe non-core services dynamically.
  const probes: Array<{ name: string; url?: string; env?: string; path: string }> = [
    { name: "semantic-router", env: "SEMANTIC_ROUTER_URL", path: "/health" },
    { name: "harness-router", env: "HARNESS_ROUTER_URL", path: "/api/harness" },
    { name: "bifrost", env: "BIFROST_URL", path: "/health" },
    { name: "openviking", env: "OPENVIKING_URL", path: "/health" },
    { name: "graphiti", env: "GRAPHITI_URL", path: "/health" },
  ];

  const components: Array<{ name: string; status: string }> = [
    { name: "control-plane", status: "ok" },
    { name: "redis", status: "configured (profile core)" },
    { name: "phoenix", status: "configured (profile core, :6006)" },
  ];

  for (const probe of probes) {
    const url = process.env[probe.env ?? ""];
    if (!url) {
      components.push({ name: probe.name, status: "not configured" });
      continue;
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const healthUrl = new URL(probe.path, url).toString();
      const r = await fetch(healthUrl, { signal: controller.signal, redirect: "manual" });
      clearTimeout(timeout);
      const status = r.ok
        ? "healthy"
        : r.status === 401 || r.status === 403 || r.status === 307 || r.status === 308
          ? `authentication required (${r.status})`
          : `unreachable (${r.status})`;
      components.push({ name: probe.name, status });
    } catch (e) {
      components.push({ name: probe.name, status: `error (${String(e).slice(0, 40)})` });
    }
  }

  return c.json({
    service: "rora",
    version: "0.1.0-pre-alpha",
    uptime_s,
    started_at: new Date(STARTED_AT).toISOString(),
    components,
  });
});

// --- LM Studio dynamic model switching ---

app.get("/api/models", async (c) => {
  const models = await listModels();
  return c.json({
    lmstudio_url: process.env.LMSTUDIO_URL ?? "http://host.docker.internal:1234/v1",
    count: models.length,
    models: models.map((m) => m.id),
  });
});

app.get("/api/model-suggest", async (c) => {
  const prompt = c.req.query("prompt") ?? "";
  const models = await listModels();
  const plan = suggestSwitch(models, prompt);
  return c.json({ suggestion: plan, available: models.map((m) => m.id) });
});

// --- Real LLM execution with dynamic model switching ---

app.post("/v1/execute", async (c) => {
  const t0 = performance.now();
  let body: PlanRequest;
  try {
    const raw = await c.req.json();
    if (typeof raw?.prompt !== "string") throw new Error("missing prompt");
    body = raw as PlanRequest;
  } catch {
    return c.json({ error: "invalid_body", detail: "expected JSON with string field 'prompt'" }, 400);
  }

  const plan = classifyL0(body);
  const models = selectExecutionModels(await listModels());
  const modelIds = models.map((m) => m.id);
  const result = await executePlan(plan, body.prompt, modelIds);
  const latency = Math.round((performance.now() - t0) * 100) / 100;

  // Record trace with actual execution details.
  const steps: TraceStep[] = [
    { name: "intake", detail: `prompt length=${body.prompt.length}`, status: "ok", ms: 0 },
    { name: "L0 classify", detail: `path=${plan.path} privacy=${plan.privacy}`, status: "ok", ms: 0 },
    { name: "model select", detail: `backend=${result.backend} model=${result.model_used}`, status: result.error ? "fail" : "ok", ms: 0 },
    { name: "execute", detail: result.error ?? `response length=${result.text.length}`, status: result.error ? "fail" : "ok", ms: result.ms },
  ];
  recordTrace((plan.privacy !== "passthrough" ? redactSensitiveText(body.prompt) : body.prompt).slice(0, 80), plan.path, plan.privacy, latency, result.error ?? null, steps);

  return c.json({ plan, execution: result, latency_ms: latency });
});

// --- LoRA auto-download scanner ---

app.get("/api/loras/scan", async (c) => {
  const localModels = await scanLocalModels();
  // For each unique family keyword, search HF for adapters.
  const families = new Set(localModels.map((m) => extractFamilyKeyword(m.id)));
  const adapterCandidates: Record<string, unknown[]> = {};
  for (const fam of families) {
    const adapters = await findAdaptersForKeyword(fam);
    if (adapters.length > 0) adapterCandidates[fam] = adapters;
  }
  return c.json({ local_models: localModels, adapter_candidates: adapterCandidates });
});

app.post("/api/loras/download", async (c) => {
  let body: { repo_id?: string; url?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_body" }, 400);
  }
  if (!body.repo_id || !body.url) {
    return c.json({ error: "missing_fields", detail: "repo_id and url required" }, 400);
  }
  const result = await downloadAdapter(body.repo_id, body.url);
  return c.json(result);
});

// --- Panel UI ---

app.get("/", (c) => {
  try {
    const path = join(process.cwd(), "src", "panel", "index.html");
    const html = readFileSync(path, "utf-8");
    return c.html(html);
  } catch {
    return c.text("Panel not found. Ensure src/panel/index.html exists.", 404);
  }
});

const port = Number(process.env.PORT ?? 4000);

export default {
  port,
  fetch: app.fetch,
};

console.log(`[rora] control-plane listening on :${port} (v0.1.0-pre-alpha)`);