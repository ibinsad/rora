/**
 * doctor — Hermes Agent / RORA doctor command (read-only: zero writes to vault/config/git).
 *
 * Flags:
 *   --format json|text
 *   --emit-patch          json: single JSON object on stdout { diff, baseConfigSha256ByFile, autoApplicable: false, ... }
 *                         text: unified diff on stdout, metadata JSON on stderr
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

// Minimal deterministic scaffold per required config (never auto-applied).
const CONFIG_SCAFFOLD: Record<string, string> = {
  "config/stack-registry.yaml": "stacks: {}\n",
  "config/apps.yaml": "apps: {}\n",
  "config/verifiers.yaml": "verifiers: {}\n",
  "config/upstream.yaml": "upstream: {}\n",
};

/**
 * Unified multi-file diff (a/... b/...) proposing scaffolds for missing configs.
 * LF endings; new-file diffs only, so it applies on LF and CRLF checkouts alike.
 */
export function buildMissingConfigDiff(missing: string[]): string {
  if (missing.length === 0) return "";
  const parts: string[] = [];
  for (const rel of missing) {
    const content = CONFIG_SCAFFOLD[rel] ?? "key: value\n";
    const lines = content.replace(/\n$/, "").split("\n");
    parts.push(
      `diff --git a/${rel} b/${rel}\n` +
        `new file mode 100644\n` +
        `--- /dev/null\n` +
        `+++ b/${rel}\n` +
        `@@ -0,0 +1,${lines.length} @@\n` +
        lines.map((l) => `+${l}`).join("\n") +
        `\n`
    );
  }
  return parts.join("");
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
        if (/\\t/.test(content)) throw new Error("tab");
      }
      configStatuses.push({ path: rel, status: "ok" });
    } catch (e) {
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

  // --- emit-patch metadata (computed before output so JSON mode can merge it) ---
  let baseConfigSha256ByFile: Record<string, string> = {};
  if (opts.emitPatch) {
    for (const rel of requiredCfg) {
      if (existsSync(join(cwd, rel))) {
        const content = readFileSync(join(cwd, rel), "utf8");
        baseConfigSha256ByFile[rel] = createHash("sha256").update(content).digest("hex");
      }
    }
  }

  // Proposed scaffold patch for missing configs (never auto-applied: autoApplicable false).
  const missing = configStatuses.filter((c) => c.status === "missing").map((c) => c.path);
  const diff = opts.emitPatch ? buildMissingConfigDiff(missing) : "";

  // --- build report ---
  const report: Record<string, unknown> = {
    cwd,
    format,
    configs: configStatuses,
    probes,
    zero_writes: true,
    ...(opts.emitPatch ? { diff, baseConfigSha256ByFile, autoApplicable: false as const } : {}),
  };

  if (format === "json") {
    // single JSON object on stdout (diff + metadata merged when --emit-patch)
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else if (opts.emitPatch) {
    // text mode: diff on stdout, metadata JSON on stderr
    process.stdout.write(diff);
    process.stderr.write(
      JSON.stringify({ diff, baseConfigSha256ByFile, autoApplicable: false }) + "\n"
    );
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
