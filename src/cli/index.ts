/**
 * RORA CLI — doctor, init, plan. Deterministic and offline-first.
 */
import { existsSync, readFileSync, mkdirSync, cpSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { classifyL0 } from "../core/2-planner/classifier";
import { classifyL1 } from "../core/2-planner/l1-classifier";
import { runSetup, restoreSetupBackup, runRescan, runReview } from "./setup";
import { runConnect } from "./connect";
import { runUp } from "./up";
import { runSmokeTest } from "./smoke-test";
import { runRunnerCommand, formatJobResult } from "./run";
import { runDoctor as runDoctorAsync } from "./doctor";
import type { DoctorOptions } from "./doctor";

interface DoctorReport {
  bun_version: string;
  configs: Array<{ file: string; status: "ok" | "corrupt"; detail?: string }>;
  env: { exists: boolean; example: boolean };
  vault: { configured: boolean; writable: boolean | null };
  docker: { available: boolean };
}

export function runDoctor(cwd = process.cwd()): DoctorReport {
  const configs: DoctorReport["configs"] = [];
  for (const f of ["config/stack-registry.yaml", "config/apps.yaml", "config/verifiers.yaml", "config/upstream.yaml"]) {
    const path = join(cwd, f);
    if (!existsSync(path)) {
      configs.push({ file: f, status: "corrupt", detail: "missing" });
      continue;
    }
    try {
      parseYaml(readFileSync(path, "utf-8"));
      configs.push({ file: f, status: "ok" });
    } catch (e) {
      configs.push({ file: f, status: "corrupt", detail: String(e) });
    }
  }
  const vaultPath = process.env.OBSIDIAN_VAULT_PATH;
  let vaultWritable: boolean | null = null;
  if (vaultPath && existsSync(vaultPath)) {
    const probeExists = existsSync(join(vaultPath, ".rora-doctor-probe"));
    vaultWritable = probeExists ? true : false;
  }
  let dockerAvailable = false;
  return {
    bun_version: Bun.version,
    configs,
    env: { exists: existsSync(join(cwd, ".env")), example: existsSync(join(cwd, ".env.example")) },
    vault: { configured: Boolean(vaultPath), writable: vaultWritable },
    docker: { available: dockerAvailable },
  };
}

export function runInit(opts: { dir?: string; cwd?: string } = {}): { created: string[]; env_copied: boolean } {
  const base = opts.dir ?? opts.cwd ?? process.cwd();
  const created: string[] = [];
  for (const dir of ["data/vault/Inbox", "data/workspaces"]) {
    const target = join(base, dir);
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
      created.push(dir);
    }
  }
  let envCopied = false;
  const envPath = join(base, ".env");
  const examplePath = join(base, ".env.example");
  if (!existsSync(envPath) && existsSync(examplePath)) {
    cpSync(examplePath, envPath);
    envCopied = true;
  }
  return { created, env_copied: envCopied };
}

export function runPlan(prompt: string): { plan: unknown; l1: unknown } {
  const plan = classifyL0({ prompt });
  const l1 = classifyL1(plan, prompt);
  return { plan, l1 };
}

export function formatDoctor(report: DoctorReport): string {
  const lines = [
    `RORA doctor — bun ${report.bun_version}`,
    ...report.configs.map((c) => `config ${c.file}: ${c.status}${c.detail ? ` (${c.detail})` : ""}`),
    `env: ${report.env.exists ? "present" : "missing"} (example ${report.env.example ? "present" : "missing"})`,
    `vault: ${report.vault.configured ? `configured writable=${report.vault.writable}` : "not configured"}`,
    `docker: ${report.docker.available ? "available" : "unavailable"}`,
  ];
  return lines.join("\n");
}

async function main(argv: string[]) {
  const cmd = argv[2];
  if (cmd === "doctor") {
    const opts: DoctorOptions = {};
    for (const arg of argv.slice(4)) {
      if (arg.startsWith("--format=")) opts.format = arg.slice("--format=".length) as DoctorOptions["format"];
      if (arg === "--emit-patch") opts.emitPatch = true;
      if (arg === "--probe-loopback") opts.probeLoopback = true;
      if (arg.startsWith("--probe-port=")) {
        const p = Number(arg.slice("--probe-port=".length));
        opts.probePorts = (opts.probePorts ?? []).concat(p);
      }
      if (arg.startsWith("--exclude-port=")) {
        const p = Number(arg.slice("--exclude-port=".length));
        opts.excludePorts = (opts.excludePorts ?? []).concat(p);
      }
    }
    const exitCode = await runDoctorAsync(process.cwd(), opts);
    process.exit(exitCode);
  } else if (cmd === "init") {
    const dirIdx = argv.indexOf("--dir");
    const dir = dirIdx >= 0 ? argv[dirIdx + 1] : undefined;
    const res = runInit({ dir });
    console.log(JSON.stringify(res));
  } else if (cmd === "setup") {
    const dirIdx = argv.indexOf("--dir");
    const dir = dirIdx >= 0 ? argv[dirIdx + 1] : undefined;
    const json = argv.includes("--json");
    const detailed = argv.includes("--detailed");
    const restore = argv.includes("--restore");
    const yes = argv.includes("--yes");

    if (restore) {
      restoreSetupBackup(dir, json);
      process.exit(0);
    }
    if (argv.includes("--rescan")) {
      await runRescan({ dir, json });
      process.exit(0);
    }
    if (argv.includes("--review")) {
      await runReview({ dir, json, yes });
      process.exit(0);
    }
    const result = await runSetup({ dir, yes, json, detailed });
    if (!json) {
      const report = runDoctor();
      console.log(formatDoctor(report));
    }
    process.exit(result.ok ? 0 : 1);
  } else if (cmd === "connect") {
    const agent = argv[3];
    if (!agent) {
      console.error("usage: rora connect [agent] [--json] [--url <url>] [--model <model>] [--key <key>]");
      process.exit(1);
    }
    const json = argv.includes("--json");
    const urlIdx = argv.indexOf("--url");
    const baseUrl = urlIdx >= 0 ? argv[urlIdx + 1] : undefined;
    const modelIdx = argv.indexOf("--model");
    const model = modelIdx >= 0 ? argv[modelIdx + 1] : undefined;
    const keyIdx = argv.indexOf("--key");
    const apiKey = keyIdx >= 0 ? argv[keyIdx + 1] : undefined;

    const result = await runConnect(agent, { json, baseUrl, model, apiKey });
        process.exit(result instanceof Object && "supportedAgents" in result ? 1 : 0);
  } else if (cmd === "up") {
    const dirIdx = argv.indexOf("--dir");
    const dir = dirIdx >= 0 ? argv[dirIdx + 1] : undefined;
    const noWorker = argv.includes("--no-worker");
    const open = argv.includes("--open");
    const selfTest = argv.includes("--self-test");
    const profileIdx = argv.indexOf("--profile");
    const profiles = profileIdx >= 0 ? argv[profileIdx + 1]?.split(",").filter(Boolean) : undefined;

    const result = await runUp({ dir, profiles, noWorker, open, selfTest });
        process.exit(0);
  } else if (cmd === "plan") {
    const prompt = argv.slice(3).join(" ");
    if (!prompt) {
      console.error("usage: rora plan \"<prompt>\"");
      process.exit(1);
    }
    const res = runPlan(prompt);
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "smoke-test") {
    const targetIdx = argv.indexOf("--target");
    const target = targetIdx >= 0 ? argv[targetIdx + 1] : undefined;
    const checkTools = argv.includes("--check-tools");
    const checkStream = argv.includes("--check-stream");
    const emitPatch = argv.includes("--emit-patch");
    const format = argv.includes("--format=json") ? "json" : "text";
    if (!target) {
      console.error("usage: rora smoke-test --target <id|port> [--check-tools] [--check-stream] [--emit-patch] [--format json|text]");
      process.exit(1);
    }
    const report = await runSmokeTest(target, { checkTools, checkStream, emitPatch, format });
    process.exit(report.ok ? 0 : 2);
  } else if (cmd === "run" || cmd === "job") {
    const result = await runRunnerCommand(argv);
    if (result.report && typeof result.report === "object" && "error" in (result.report as object)) {
      console.error((result.report as { error: string }).error);
    } else if (!argv.includes("--format=json")) {
      console.log(formatJobResult(result));
    } else {
      console.log(JSON.stringify(result));
    }
    process.exit(result.exitCode);
  } else {
    console.error("usage: rora doctor | init [--dir <path>] | setup [--yes] [--json] [--detailed] [--restore] [--rescan] [--review] [--dir <path>] | connect [agent] [--json] [--url <url>] [--model <model>] [--key <key>] | up [--docker] [--profile <a,b>] [--no-worker] [--open] [--self-test] [--dir <path>] | plan \"<prompt>\"");
    process.exit(1);
  }
}

if (import.meta.main) await main(process.argv);