import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyL0 } from "../src/core/2-planner/classifier";

interface GoldenRow {
  input: string;
  expected_path: string;
  expected_privacy_mode?: string;
  expected_flags?: string[];
}

const threshold = Number(process.env.RORA_EVAL_THRESHOLD ?? 100);
const rows = readFileSync(join(process.cwd(), "evals", "golden-dataset.jsonl"), "utf-8")
  .split("\n")
  .filter((l) => l.trim().length > 0)
  .map((l) => JSON.parse(l) as GoldenRow);

let matched = 0;
let totalMs = 0;
const failures: string[] = [];
for (const row of rows) {
  const t0 = performance.now();
  const plan = classifyL0({ prompt: row.input });
  totalMs += performance.now() - t0;
  const pathOk = plan.path === row.expected_path;
  const privacyOk = row.expected_privacy_mode === undefined || plan.privacy === row.expected_privacy_mode;
  const flagsOk =
    row.expected_flags === undefined ||
    row.expected_flags.every((f) => f === "local_only" ? plan.privacy === "redact" || plan.privacy === "local_only" : plan.privacy === f);
  if (pathOk && privacyOk && flagsOk) matched += 1;
  else failures.push(`${row.input} -> got ${plan.path}/${plan.privacy} want ${row.expected_path}/${row.expected_privacy_mode ?? "*"}/${row.expected_flags?.join(",") ?? "*"}`);
}

const accuracy = rows.length > 0 ? Math.round((matched / rows.length) * 1000) / 10 : 0;
const avgMs = rows.length > 0 ? Math.round((totalMs / rows.length) * 100) / 100 : 0;
console.log(`routing-bench: ${matched}/${rows.length} matched (accuracy ${accuracy}%), avg classify ${avgMs} ms`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(accuracy >= threshold ? 0 : 1);