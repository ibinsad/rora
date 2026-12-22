/**
 * RORA CLI — doctor, init, plan. Deterministic and offline-first.
 */
import { existsSync, readFileSync, statSync, mkdirSync, cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { classifyL0 } from "../core/2-planner/classifier";
import { classifyL1 } from "../core/2-planner/l1-classifier";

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
    try {
      const probe = join(vaultPath, ".rora-doctor-probe");
      writeFileSync(probe, "probe", "utf-8");
      vaultWritable = statSync(probe).size > 0;
      rmProbe(probe);
    } catch {
      vaultWritable = false;
    }
  }
  let dockerAvailable = false;
  try {
    const res = Bun.spawnSync({ cmd: ["docker", "version", "--format", "{{.Server.Version}}"], stdout: "pipe", stderr: "pipe" });
    dockerAvailable = res.exitCode === 0;
  } catch {
    dockerAvailable = false;
  }
  return {
    bun_version: Bun.version,
    configs,
    env: { exists: existsSync(join(cwd, ".env")), example: existsSync(join(cwd, ".env.example")) },
    vault: { configured: Boolean(vaultPath), writable: vaultWritable },
    docker: { available: dockerAvailable },
  };
}

function rmProbe(p: string) {
  try {
    Bun.spawnSync({ cmd: ["rm", "-f", p] });
  } catch {
    /* ignore */
  }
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
    const report = runDoctor();
    console.log(formatDoctor(report));
    const coreCorrupt = report.configs.some((c) => c.status === "corrupt");
    process.exit(coreCorrupt ? 1 : 0);
  } else if (cmd === "init") {
    const dirIdx = argv.indexOf("--dir");
    const dir = dirIdx >= 0 ? argv[dirIdx + 1] : undefined;
    const res = runInit({ dir });
    console.log(JSON.stringify(res));
  } else if (cmd === "plan") {
    const prompt = argv.slice(3).join(" ");
    if (!prompt) {
      console.error("usage: rora plan \"<prompt>\"");
      process.exit(1);
    }
    const res = runPlan(prompt);
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error("usage: rora doctor | init [--dir <path>] | plan \"<prompt>\"");
    process.exit(1);
  }
}

if (import.meta.main) await main(process.argv);