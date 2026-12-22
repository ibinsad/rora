/**
 * Radar auditor: validate every active stack slot and alternative against the license allowlist.
 * Rejects non-allowed licenses (e.g. non-commercial) and returns a structured audit report.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const ALLOWED = new Set(["Apache-2.0", "MIT"]);

export interface AuditFinding {
  slot: string;
  repo: string;
  license: string;
  severity: "ok" | "reject";
  reason?: string;
}

export interface AuditReport {
  checked: number;
  rejected: AuditFinding[];
  allowed: AuditFinding[];
  registry: string;
}

export function auditStackRegistry(registryPath?: string): AuditReport {
  const path = registryPath ?? join(process.cwd(), "config", "stack-registry.yaml");
  const raw = readFileSync(path, "utf-8");
  const data = parseYaml(raw) as { stack?: Record<string, { repo: string; license: string; alternatives?: { repo: string; license: string }[] }> };
  const stack = data.stack ?? {};
  const allowed: AuditFinding[] = [];
  const rejected: AuditFinding[] = [];
  for (const [slot, entry] of Object.entries(stack)) {
    const findings: AuditFinding[] = [{ slot, repo: entry.repo, license: entry.license, severity: ALLOWED.has(entry.license) ? "ok" : "reject", reason: ALLOWED.has(entry.license) ? undefined : "license_not_allowed" }];
    for (const alt of entry.alternatives ?? []) {
      findings.push({ slot, repo: alt.repo, license: alt.license, severity: ALLOWED.has(alt.license) ? "ok" : "reject", reason: ALLOWED.has(alt.license) ? undefined : "license_not_allowed" });
    }
    for (const f of findings) (f.severity === "reject" ? rejected : allowed).push(f);
  }
  return { checked: allowed.length + rejected.length, rejected, allowed, registry: path };
}