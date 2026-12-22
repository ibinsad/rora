/**
 * RORA async worker — evolution/ and radar/ jobs on Redis/BullMQ.
 *
 * Evolution: memory write-back, dataset flywheel, prompt evolution.
 * Radar: scout (new models/adapters), auditor (quality checks), benchmarker, promoter, model-catalog-sync.
 *
 * Uses LM Studio for LLM calls (via executor.ts) to avoid VRAM contention with other profiles.
 */
import { Worker } from "bullmq";
import Ioredis from "ioredis";
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { executePlan } from "./core/5-executor/executor";
import { listModels, selectExecutionModels } from "./core/3-router/lmstudio";
import { classifyL0 } from "./core/2-planner/classifier";
import { runEvals } from "./core/4-telemetry/evals";
import { scanLocalModels, findAdaptersForKeyword, extractFamilyKeyword } from "./core/3-router/lora-scanner";
import { LocalDirectorSupervisor, runDirectorSweepOnce } from "./core/5-verification/director";
import { FileHitlStore } from "./core/5-verification/hitl-store";
import { auditStackRegistry } from "./radar/auditor";
import { sanitizePrompt } from "./evolution/prompt-evolution/sanitizer";
import { ShadowBandit } from "./evolution/prompt-evolution/shadow-bandit";
import type { DirectorMode } from "./core/contracts";

export { runDirectorSweepOnce };

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const connection = new Ioredis(REDIS_URL, { maxRetriesPerRequest: null });

console.log(`[rora-worker] connecting to Redis at ${REDIS_URL}`);

const DATA_DIR = join(process.cwd(), "data");
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

// --- Evolution jobs ---
async function handleEvolution(job: { name: string; data: Record<string, unknown> }) {
  console.log(`[evolution] processing job: ${job.name}`, job.data);

  if (job.name === "memory-writeback") {
    // Write conversation traces to a local JSONL store (Obsidian vault path from env).
    const tracePath = join(DATA_DIR, "memory-writeback.jsonl");
    const record = { ts: new Date().toISOString(), ...job.data };
    appendFileSync(tracePath, JSON.stringify(record) + "\n");
    console.log(`[evolution] memory write-back: appended 1 record to ${tracePath}`);
  } else if (job.name === "dataset-flywheel") {
    // Collect high-quality prompts/responses for fine-tuning dataset.
    const flywheelPath = join(DATA_DIR, "dataset-flywheel.jsonl");
    const prompt = String(job.data.prompt ?? "");
    const response = String(job.data.response ?? "");
    if (prompt && response) {
      appendFileSync(flywheelPath, JSON.stringify({ ts: new Date().toISOString(), prompt, response }) + "\n");
      console.log(`[evolution] dataset flywheel: collected 1 example`);
    } else {
      console.log(`[evolution] dataset flywheel: skipped (missing prompt or response)`);
    }
  } else if (job.name === "prompt-evolution") {
    // Use LLM to refine/improve system prompts based on feedback.
    const plan = classifyL0({ prompt: String(job.data.prompt ?? "") });
    const models = selectExecutionModels(await listModels());
    const result = await executePlan(plan, String(job.data.prompt ?? ""), models.map((m) => m.id));
    if (result.error) {
      throw new Error(`prompt evolution failed: ${result.error}`);
    }
    console.log(`[evolution] prompt evolution via LLM: backend=${result.backend} len=${result.text.length}`);
  }
}

// --- Radar jobs ---
async function handleRadar(job: { name: string; data: Record<string, unknown> }) {
  console.log(`[radar] processing job: ${job.name}`, job.data);

  if (job.name === "scout") {
    // Scan for new models/adapters on HuggingFace matching local families.
    const localModels = await scanLocalModels();
    const families = new Set(localModels.map((m) => extractFamilyKeyword(m.id)));
    let found = 0;
    for (const fam of families) {
      const adapters = await findAdaptersForKeyword(fam);
      if (adapters.length > 0) {
        console.log(`[radar] found ${adapters.length} new adapters for family '${fam}'`);
        found += adapters.length;
      }
    }
    console.log(`[radar] scout complete: ${found} total adapters across ${families.size} families`);
  } else if (job.name === "auditor") {
    // Quality check: run evals, flag regressions below threshold.
    const result = runEvals();
    const threshold = Number(job.data.threshold ?? 90);
    if (result.pass_rate < threshold) {
      console.error(`[radar] AUDITOR REGRESSION: pass_rate=${result.pass_rate}% < threshold=${threshold}%`);
    } else {
      console.log(`[radar] auditor OK: pass_rate=${result.pass_rate}% (threshold=${threshold}%)`);
    }
  } else if (job.name === "benchmarker") {
    // Benchmark local models against golden dataset (latency per path tier).
    const result = runEvals();
    console.log(`[radar] benchmarker: ${result.total} cases, pass_rate=${result.pass_rate}%`);
  } else if (job.name === "model-catalog-sync") {
    // Sync config/upstream.yaml with latest verified versions.
    try {
      const path = join(process.cwd(), "config", "upstream.yaml");
      const raw = readFileSync(path, "utf-8");
      const lines = raw.split("\n").filter((l) => l.trim() && !l.startsWith("#"));
      console.log(`[radar] model-catalog-sync: upstream.yaml has ${lines.length} non-comment lines (sync requires network approval)`);
    } catch (e) {
      console.error(`[radar] model-catalog-sync failed:`, e);
    }
  }
}

// --- Worker setup ---
const worker = new Worker(
  "rora-jobs",
  async (job) => {
    if (job.name.startsWith("evolution:")) {
      return handleEvolution({ name: job.name.split(":")[1], data: job.data as Record<string, unknown> });
    } else if (job.name.startsWith("radar:")) {
      return handleRadar({ name: job.name.split(":")[1], data: job.data as Record<string, unknown> });
    } else {
      throw new Error(`Unknown job type: ${job.name}`);
    }
  },
  { connection, concurrency: 2 },
);

worker.on("completed", (job) => console.log(`[worker] completed: ${job.id}`));
worker.on("failed", (job, err) => console.error(`[worker] failed: ${job?.id}`, err));

console.log("[rora-worker] listening for jobs on queue 'rora-jobs'");

const DIRECTOR_MODE = (process.env.DIRECTOR_MODE ?? "learning") as DirectorMode;
console.log(`[rora-worker] director sweep loop: mode=${DIRECTOR_MODE}`);

const director = new LocalDirectorSupervisor(DIRECTOR_MODE);
director.loadLessons(process.env.DIRECTOR_LESSONS_PATH ?? join(process.cwd(), "config", "director-lessons.yaml"));
const hitlStore = new FileHitlStore();
const sweepIntervalMs = Number(process.env.DIRECTOR_SWEEP_INTERVAL_MS ?? 30_000);
const sweepTimer = setInterval(() => {
  try {
    const decisions = runDirectorSweepOnce({ store: hitlStore, director });
    if (decisions.length > 0) console.log(`[director] sweep: ${decisions.length} decision(s)`, decisions);
  } catch (e) {
    console.error(`[director] sweep failed:`, e);
  }
}, sweepIntervalMs);

// Heartbeat to keep container alive.
const heartbeat = setInterval(() => {
  // No-op; real health checks land in a later phase.
}, 60_000);

function shutdown() {
  clearInterval(heartbeat);
  clearInterval(sweepTimer);
  worker.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

/** Testable one-shot radar audit (license audit of the stack registry). */
export function runRadarAuditOnce(): unknown {
  const report = auditStackRegistry();
  console.log(`[radar] audit: checked=${report.checked} rejected=${report.rejected.length}`);
  return report;
}

/** Testable one-shot evolution tick: sanitize candidate prompt + bandit decision. */
export function runEvolutionTickOnce(): unknown {
  const candidate = "Summarize the stack registry and report rejected licenses.";
  const sanitize = sanitizePrompt(candidate);
  const bandit = new ShadowBandit("champion");
  bandit.record("champion", true, 120);
  const decision = bandit.decide();
  console.log(`[evolution] tick: sanitize=${sanitize.ok} promote=${decision.promote}`);
  return { sanitize, decision };
}