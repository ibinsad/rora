/**
 * Golden-dataset eval runner — executes evals/golden-dataset.jsonl through the
 * L0 classifier and reports honest pass/fail per case, including unimplemented
 * expectations (pre-alpha gaps are surfaced, not hidden).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyL0 } from "../2-planner/classifier";

export interface EvalCaseResult {
  id: string;
  input_preview: string;
  expected_path: string;
  actual_path: string;
  path_ok: boolean;
  flags_ok: boolean | null; // null = no flag expectation in dataset
  privacy_expectation: string | null;
  privacy_ok: boolean | null;
  notes: string;
  pass: boolean;
}

interface GoldenCase {
  id: string;
  input: string;
  expected_path?: string;
  expected_flags?: string[];
  expected_privacy_mode?: string;
  notes?: string;
}

export function runEvals(): { results: EvalCaseResult[]; pass_rate: number; total: number } {
  const path = join(process.cwd(), "evals", "golden-dataset.jsonl");
  let cases: GoldenCase[] = [];
  try {
    const raw = readFileSync(path, "utf-8");
    cases = raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as GoldenCase);
  } catch {
    return { results: [], pass_rate: 0, total: 0 };
  }

  const results: EvalCaseResult[] = cases.map((c) => {
    const plan = classifyL0({ prompt: c.input });
    const pathOk = c.expected_path ? plan.path === c.expected_path : true;

    let flagsOk: boolean | null = null;
    if (c.expected_flags && c.expected_flags.length > 0) {
      // Only "local_only" flag is implemented in pre-alpha schema.
      flagsOk = c.expected_flags.every((f) =>
        f === "local_only" ? plan.privacy === "local_only" : false,
      );
    }

    let privacyOk: boolean | null = null;
    let privacyNote = "";
    if (c.expected_privacy_mode) {
      // The dataset expects a "redact" privacy mode that the pre-alpha schema
      // does not implement yet — report honestly as unimplemented.
      if (c.expected_privacy_mode === "redact") {
        privacyOk = false;
        privacyNote = "redact mode not implemented in pre-alpha schema";
      } else {
        privacyOk = plan.privacy === c.expected_privacy_mode;
      }
    }

    const pass = pathOk && flagsOk !== false && privacyOk !== false;
    return {
      id: c.id,
      input_preview: c.input.slice(0, 60),
      expected_path: c.expected_path ?? "-",
      actual_path: plan.path,
      path_ok: pathOk,
      flags_ok: flagsOk,
      privacy_expectation: c.expected_privacy_mode ?? null,
      privacy_ok: privacyOk,
      notes: [c.notes, privacyNote].filter(Boolean).join(" — "),
      pass,
    };
  });

  const passed = results.filter((r) => r.pass).length;
  return {
    results,
    total: results.length,
    pass_rate: results.length > 0 ? Math.round((passed / results.length) * 100) : 0,
  };
}