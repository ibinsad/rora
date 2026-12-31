/**
 * RORA runner CLI (Milestone C, Commit 9): `rora run` and `rora job`.
 *
 * Exit codes: 0 READY_FOR_REVIEW, 3 WAITING_COOLDOWN, 2 invalid contract or
 * non-success terminal, 1 CLI/IO error. `--dry-run` is read-only: no store,
 * lock, network or spawn.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { redactSensitiveData } from "../core/1-ingress/privacy";

import { parseContract } from "../runner/contract";
import { evaluatePreStartPolicy } from "../runner/policy";
import { JobStore } from "../runner/store";
import { WorkspaceGuard, type GuardOptions } from "../runner/guard";
import { LocalHostVerifier } from "../runner/verifier";
import { HttpGatewayClient } from "../runner/gateway-client";
import { JobEngine } from "../runner/engine";
import type { EngineOutcome } from "../runner/types";
import { getPreset, validatePreset, type RunnerPreset, type PresetId } from "../runner/presets";

export interface RunCliOptions {
  contractFile?: string;
  dbPath?: string;
  dryRun?: boolean;
  format?: "json" | "text";
  trustLocalHost?: boolean;
  cwd?: string;
}

interface JobCliResult {
  command: "run" | "job" | "job-list" | "job-status" | "job-resume" | "job-abort" | "dry-run";
  ok: boolean;
  exitCode: number;
  report: unknown;
}

export async function runRunnerCommand(argv: string[], opts: RunCliOptions = {}): Promise<JobCliResult> {
  const cwd = opts.cwd ?? process.cwd();
  const sub = argv[2];
  const args = argv.slice(3);
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    if (i >= 0 && i + 1 < args.length) return args[i + 1];
    const j = args.indexOf(flag + "=");
    if (j >= 0) return args[j].slice(flag.length + 1);
    return undefined;
  };
  const contractFile = get("--contract") ?? opts.contractFile;
  const dbPath = get("--db") ?? opts.dbPath;
  const dryRun = args.includes("--dry-run") || opts.dryRun === true;
  const format = (get("--format") === "json" ? "json" : opts.format) ?? "text";
  const trustLocalHost = args.includes("--trust-local-host") || opts.trustLocalHost === true;
  const presetArg = args.indexOf("--preset");
  const presetId = presetArg >= 0 && presetArg < args.length - 1 ? (args[presetArg + 1] as PresetId) : undefined;

  if (sub === "run") return runJob(cwd, contractFile, dbPath, dryRun, format, trustLocalHost, false, undefined, presetId);
  if (sub === "job") {
    const action = args[0];
    const jobId = args[1];
    if (action === "list") return jobList(cwd, dbPath);
    if (action === "status" && jobId) return jobStatus(cwd, dbPath, jobId);
    if (action === "resume" && jobId) return runJob(cwd, contractFile, dbPath, false, format, trustLocalHost, true, jobId, presetId);
    if (action === "abort" && jobId) return jobAbort(cwd, dbPath, jobId);
    return { command: "job", ok: false, exitCode: 1, report: { error: "usage: rora job list|status|resume|abort <jobId>" } };
  }
  return { command: "run", ok: false, exitCode: 1, report: { error: "usage: rora run --contract <file> [--db <path>] [--dry-run] [--format json|text]" } };
}

async function runJob(
  cwd: string,
  contractFile: string | undefined,
  dbPath: string | undefined,
  dryRun: boolean,
  format: "json" | "text",
  trustLocalHost: boolean,
  resume: boolean,
  jobIdArg?: string,
  presetId?: PresetId | undefined,
): Promise<JobCliResult> {
  if (!contractFile) return { command: "run", ok: false, exitCode: 1, report: { error: "missing --contract <file>" } };
  const path = resolve(cwd, contractFile);
  if (!existsSync(path)) return { command: "run", ok: false, exitCode: 1, report: { error: `contract not found: ${path}` } };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (err) {
    return { command: "run", ok: false, exitCode: 1, report: { error: String(err) } };
  }

  // Commit 12: preset wiring (E1 — a preset never touches contract security
  // fields nor implicitly enables trusted_local_host; guard/stall tuning only).
  // verifyCommands are merged into the RAW contract BEFORE parseContract so the
  // frozen contract hash covers them (a post-parse mutation would break the
  // frozen-contract invariant checked on resume).
  let presetCfg: RunnerPreset | undefined;
  if (presetId !== undefined) {
    presetCfg = getPreset(presetId);
    if (!presetCfg) {
      return { command: "run", ok: false, exitCode: 1, report: { error: `unknown preset: ${presetId}` } };
    }
    const violations = validatePreset(presetCfg);
    if (violations.length > 0) {
      return { command: "run", ok: false, exitCode: 2, report: { error: "preset violation", violations } };
    }
    const existing = Array.isArray(raw.verifyCommands) ? (raw.verifyCommands as unknown[]) : [];
    raw = {
      ...raw,
      verifyCommands: [
        ...existing,
        ...presetCfg.verifyCommands.map((c) => ({ name: c.name, argv: c.argv, timeoutMs: c.timeoutMs ?? 60_000 })),
      ],
    };
  }

  let parsed;
  try {
    parsed = parseContract(raw);
  } catch (err) {
    return { command: "run", ok: false, exitCode: 1, report: { error: String(err) } };
  }
  if (!parsed.ok) return { command: "run", ok: false, exitCode: 2, report: { error: "invalid contract", errors: parsed.errors } };
  const contract = parsed.contract;
  const canonicalRoot = resolve(contract.workspacePath);
  const policy = evaluatePreStartPolicy({ contract, canonicalRoot, resume: resume ? { frozenContractHash: parsed.hash } : undefined });
  if (!policy.ok) {
    return { command: "run", ok: false, exitCode: 2, report: { error: "policy violation", violations: policy.violations } };
  }
  if (dryRun) {
    return {
      command: "dry-run",
      ok: true,
      exitCode: 0,
      report: {
        jobId: contract.jobId,
        workspacePath: contract.workspacePath,
        gatewayBaseUrl: contract.gatewayBaseUrl,
        verifierIsolation: contract.verifierIsolation,
        billing: contract.billing,
        limits: contract.limits,
        verifyCommands: contract.verifyCommands,
        policy,
      },
    };
  }
  const isolation = contract.verifierIsolation === "trusted_local_host" && trustLocalHost ? "trusted_local_host" : "strict_os_sandbox";
  const store = new JobStore({ dbPath: dbPath ?? join(canonicalRoot, ".rora", "jobs.sqlite"), canonicalRoot, lockRoot: true });
  try {
    const guardOptions: GuardOptions = { canonicalRoot };
    if (presetCfg) {
      guardOptions.maxFileOpsPerStep = presetCfg.guard.maxFileOpsPerStep;
      guardOptions.allowDelete = presetCfg.guard.allowDelete;
    }
    const guard = new WorkspaceGuard(guardOptions);
    await guard.reconcile(contract.jobId);
    const verifier = new LocalHostVerifier({ isolation });
    const gateway = new HttpGatewayClient({ baseUrl: contract.gatewayBaseUrl });
    const engine = new JobEngine({
      store,
      guard,
      verifier,
      gateway,
      contract,
      executorFamily: contract.roles.executor,
      // Commit 12: audit-readonly (readOnly) exempts zero-file-ops steps from stalling.
      stallExemptForEmptyFileOps: presetCfg?.readOnly === true,
      // Commit 12: sanitize every audit-bundle file before persisting.
      auditBundleSanitize: (text) => redactSensitiveData(text).redactedText,
    });
    const outcome: EngineOutcome = await engine.run();
    const state = store.getJob(contract.jobId)?.state;
    const exitCode = outcome.terminal === "READY_FOR_REVIEW" ? 0 : state === "WAITING_COOLDOWN" ? 3 : 2;
    return { command: resume ? "job-resume" : "run", ok: exitCode === 0, exitCode, report: outcome };
  } finally {
    store.close();
  }
}

function jobList(cwd: string, dbPath: string | undefined): JobCliResult {
  const store = new JobStore({ dbPath: dbPath ?? join(cwd, ".rora", "jobs.sqlite"), canonicalRoot: cwd, lockRoot: false });
  try {
    const jobs = store.listJobs();
    return { command: "job-list", ok: true, exitCode: 0, report: { jobs } };
  } finally {
    store.close();
  }
}

function jobStatus(cwd: string, dbPath: string | undefined, jobId: string): JobCliResult {
  const store = new JobStore({ dbPath: dbPath ?? join(cwd, ".rora", "jobs.sqlite"), canonicalRoot: cwd, lockRoot: false });
  try {
    const job = store.getJob(jobId);
    if (!job) return { command: "job-status", ok: false, exitCode: 1, report: { error: `unknown job: ${jobId}` } };
    return { command: "job-status", ok: true, exitCode: 0, report: { job, accounting: store.getAccounting(jobId), transitions: store.listTransitions(jobId) } };
  } finally {
    store.close();
  }
}

function jobAbort(cwd: string, dbPath: string | undefined, jobId: string): JobCliResult {
  const store = new JobStore({ dbPath: dbPath ?? join(cwd, ".rora", "jobs.sqlite"), canonicalRoot: cwd, lockRoot: false });
  try {
    const job = store.getJob(jobId);
    if (!job) return { command: "job-abort", ok: false, exitCode: 1, report: { error: `unknown job: ${jobId}` } };
    store.requestAbort(jobId, job.fencing_token);
    return { command: "job-abort", ok: true, exitCode: 0, report: { job: store.getJob(jobId) } };
  } finally {
    store.close();
  }
}

export function formatJobResult(result: JobCliResult): string {
  if (result.command === "dry-run") {
    const r = result.report as { jobId: string; workspacePath: string; verifierIsolation: string; billing: string };
    return `dry-run ok: job ${r.jobId} workspace ${r.workspacePath} isolation ${r.verifierIsolation} billing ${r.billing}`;
  }
  if (result.command === "job-list") {
    const jobs = (result.report as { jobs: Array<{ job_id: string; state: string }> }).jobs;
    return jobs.length === 0 ? "no jobs" : jobs.map((j) => `${j.job_id} ${j.state}`).join("\n");
  }
  if (result.command === "job-status") {
    const r = result.report as { job: { job_id: string; state: string; spent_microusd: number } };
    return `job ${r.job.job_id} state ${r.job.state} spent ${r.job.spent_microusd}uUSD`;
  }
  if (result.command === "job-abort") return `job aborted`;
  const outcome = result.report as { terminal: string; reason: string };
  return `terminal ${outcome.terminal}: ${outcome.reason}`;
}