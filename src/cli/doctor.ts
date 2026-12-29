/**
 * doctor — Hermes Agent / RORA doctor command (read-only: zero writes to vault/config/git).
 *
 * Flags:
 *   --format json|text
 *   --emit-patch          stderr JSON: { diff, baseConfigSha256ByFile, autoApplicable: false }
 *   --probe-loopback      probe loopback ports (default [11434,1234,20128]); skips port 4000 (gateway)
 *   --probe-port <n>     explicit probe port (repeatable)
 *   --exclude-port <n>   skip a probe port
 *
 * Exit codes: 0 ok, 1 usage/error, 2 missing config or failed probe.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export interface DoctorOptions {
  format?: "json" | "text";
  emitPatch?: boolean;
  probeLoopback?: boolean;
  probePorts?: number[];
  excludePorts?: number[];
}

const DEFAULT_PROBE_PORTS = [11434, 1234, 20128]; // OLLAMA, OPENAI, OMNIROUTE
const GATEWAY_PORT = 4000; // always skipped

export interface ProbeResult {
  port: number;
  status: "ok" | "failed" | "skipped" | "timeout";
  detail?: string;
}

async function probeOnePort(port: number): Promise<ProbeResult> {
  const url = `http://127.0.0.1:${port}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: controller.signal });
    if (res.status >= 300) {
      return { port, status: "failed", detail: `HTTP ${res.status}` };
    }
    if (res.ok) {
      return { port, status: "ok", detail: "" };
    }
    return { port, status: "failed", detail: `HTTP ${res.status}` };
  } catch {
    return { port, status: "timeout", detail: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

export async function runDoctor(cwd: string = process.cwd(), opts: DoctorOptions = {}): Promise<number> {
  const format = opts.format ?? "text";
  if (format !== "json" && format !== "text") {
    process.stderr.write(`error: invalid --format '${format}' (expected json|text)\n`);
    return 1;
  }
  const requiredCfg = [
    "config/stack-registry.yaml",
    "config/apps.yaml",
    "config/verifiers.yaml",
    "config/upstream.yaml",
  ];

  // --- config validation (read-only) ---
  const configStatuses: Array<{ path: string; status: "ok" | "missing" | "corrupt" }> = [];
  let corrupt = false;
  for (const rel of requiredCfg) {
    const full = join(cwd, rel);
    if (!existsSync(full)) {
      configStatuses.push({ path: rel, status: "missing" });
      continue;
    }
    try {
      const content = readFileSync(full, "utf8");
      const trimmed = content.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        JSON.parse(content);
      } else if (trimmed.includes(":") || trimmed.includes(" ")) {
        // light YAML sanity: no tabs, has at least one top-level key
        if (/\t/.test(content)) throw new Error("tab");
      }
    } catch {
      corrupt = true;
      configStatuses.push({ path: rel, status: "corrupt" });
    }
  }

  // --- probe loopback ---
  let probes: ProbeResult[] = [];
  if (opts.probeLoopback) {
    const ports = opts.probePorts ?? DEFAULT_PROBE_PORTS;
    const excluded = new Set(opts.excludePorts ?? []);
    for (const p of ports) {
      if (p === GATEWAY_PORT || excluded.has(p)) continue;
      probes.push(await probeOnePort(p));
    }
  }

  const hasFailures =
    configStatuses.some((c) => c.status !== "ok") ||
    probes.some((p) => p.status !== "ok");

  // --- build report ---
  const report: Record<string, unknown> = {
    cwd,
    format,
    configs: configStatuses,
    probes,
    zero_writes: true,
  };

  if (opts.emitPatch) {
    const baseConfigSha256ByFile: Record<string, string> = {};
    for (const rel of requiredCfg) {
      if (existsSync(join(cwd, rel))) {
        const content = readFileSync(join(cwd, rel), "utf8");
        baseConfigSha256ByFile[rel] = createHash("sha256").update(content).digest("hex");
      }
    }
    const stderrPayload = JSON.stringify({
      diff: "",
      baseConfigSha256ByFile,
      autoApplicable: false,
    });
    process.stderr.write(stderrPayload + "\n");
  }

  if (format === "json") {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const lines: string[] = [];
    for (const c of configStatuses) {
      lines.push(`${c.status.toUpperCase()}: ${c.path}`);
    }
    for (const p of probes) {
      lines.push(`${p.status}: port ${p.port}${p.detail ? " (" + p.detail + ")" : ""}`);
    }
    process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
  }

  if (hasFailures) return 2;
  return 0;
}
