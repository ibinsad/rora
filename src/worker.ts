/**
 * RORA async worker — evolution/ and radar/ jobs on Redis/BullMQ.
 *
 * Evolution: memory write-back, dataset flywheel, prompt evolution.
 * Radar: scout (new models/adapters), auditor (quality checks), benchmarker, promoter, model-catalog-sync.
 *
 * Uses LM Studio for LLM calls (via executor.ts) to avoid VRAM contention with other profiles.
 */
import { Worker, Queue } from "bullmq";
import Ioredis from "ioredis";
import { executePlan } from "./core/5-executor/executor";
import { classifyL0 } from "./core/2-planner/classifier";
import { scanLocalModels, findAdaptersForKeyword, extractFamilyKeyword } from "./core/3-router/lora-scanner";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const connection = new Ioredis(REDIS_URL, { maxRetriesPerRequest: null });

console.log(`[rora-worker] connecting to Redis at ${REDIS_URL}`);

// --- Evolution jobs ---
async function handleEvolution(job: { name: string; data: Record<string, unknown> }) {
  console.log(`[evolution] processing job: ${job.name}`, job.data);

  if (job.name === "memory-writeback") {
    // Placeholder: write conversation traces to Obsidian vault or local store.
    console.log("[evolution] memory write-back not yet implemented (pre-alpha stub)");
  } else if (job.name === "dataset-flywheel") {
    // Placeholder: collect high-quality prompts/responses for fine-tuning dataset.
    console.log("[evolution] dataset flywheel not yet implemented (pre-alpha stub)");
  } else if (job.name === "prompt-evolution") {
    // Use LLM to refine/improve system prompts based on feedback.
    const plan = classifyL0({ prompt: String(job.data.prompt ?? "") });
    const result = await executePlan(plan, String(job.data.prompt ?? ""), []);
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
    for (const fam of families) {
      const adapters = await findAdaptersForKeyword(fam);
      if (adapters.length > 0) {
        console.log(`[radar] found ${adapters.length} new adapters for family '${fam}'`);
      }
    }
  } else if (job.name === "auditor") {
    // Quality check: run evals, flag regressions.
    console.log("[radar] auditor not yet implemented (pre-alpha stub)");
  } else if (job.name === "benchmarker") {
    // Benchmark local models against golden dataset.
    console.log("[radar] benchmarker not yet implemented (pre-alpha stub)");
  } else if (job.name === "model-catalog-sync") {
    // Sync config/upstream.yaml with latest verified versions.
    console.log("[radar] model-catalog-sync not yet implemented (pre-alpha stub)");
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

// Heartbeat to keep container alive.
const heartbeat = setInterval(() => {
  // No-op; real health checks land in a later phase.
}, 60_000);

process.on("SIGTERM", () => {
  clearInterval(heartbeat);
  worker.close();
  process.exit(0);
});