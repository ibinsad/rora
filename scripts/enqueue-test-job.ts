/**
 * Dev utility: enqueue a test job on the rora-jobs queue to verify worker wiring.
 * Usage: bun run scripts/enqueue-test-job.ts <job-name> [json-data]
 * Example: bun run scripts/enqueue-test-job.ts radar:auditor '{"threshold":90}'
 */
import { Queue } from "bullmq";
import Ioredis from "ioredis";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const connection = new Ioredis(REDIS_URL, { maxRetriesPerRequest: null });

const jobName = process.argv[2];
if (!jobName) {
  console.error("usage: enqueue-test-job.ts <job-name> [json-data]");
  process.exit(1);
}
let data: Record<string, unknown> = {};
try {
  data = JSON.parse(process.argv[3] ?? "{}");
} catch {
  console.error("invalid json-data");
  process.exit(1);
}

const queue = new Queue("rora-jobs", { connection });
const job = await queue.add(jobName, data);
console.log(`enqueued ${jobName} id=${job.id}`);
await queue.close();
process.exit(0);