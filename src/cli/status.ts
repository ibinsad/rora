/**
 * `rora status` — compact gateway & local state readout.
 *
 * - Gateway: short HTTP HEAD/GET to /health (no body, 500ms timeout), reports
 *   "up" | "down" | "unknown" (never creates or initializes anything).
 * - DB: checks sqlite file exists at given path; "present" | "missing" (no init).
 * - Config: presence of .rora/config.json, contracts/ dir, bundles/ dir.
 * - Output: JSON (default) or human text; zero secrets.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { assertLiteralLoopbackUrl } from "../core/3-router/lora-scanner";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = resolve(__dirname, "..", "..");

export interface StatusOptions {
  gatewayUrl?: string;
  dbPath?: string;
  format?: "json" | "text";
}

export interface StatusResult {
  gateway: "up" | "down" | "unknown";
  db: "present" | "missing";
  config: "present" | "missing";
  contracts: "present" | "missing";
  bundles: "present" | "missing";
}

async function probeGateway(url: string): Promise<"up" | "down" | "unknown"> {
  // Commit 12: literal loopback only — never touch external hosts or port 4000.
  assertLiteralLoopbackUrl(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(`${url.replace(/\/$/, "")}/health`, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal,
    });
    return res.ok ? "up" : "down";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timeout);
  }
}

function resolveDbPath(input?: string): string {
  if (!input) return join(PROJECT_ROOT, ".rora", "jobs.sqlite");
  return resolve(input);
}

function resolveGatewayUrl(input?: string): string {
  return input ?? "http://127.0.0.1:4000";
}

export async function runStatus(opts: StatusOptions): Promise<StatusResult> {
  const gatewayUrl = resolveGatewayUrl(opts.gatewayUrl);
  const dbPath = resolveDbPath(opts.dbPath);

  const presence = (p: string): "present" | "missing" => (existsSync(p) ? "present" : "missing");
  const [gateway, db, config, contracts, bundles] = await Promise.all([
    probeGateway(gatewayUrl),
    Promise.resolve(presence(dbPath)),
    Promise.resolve(presence(join(PROJECT_ROOT, ".rora", "config.json"))),
    Promise.resolve(presence(join(PROJECT_ROOT, ".rora", "contracts"))),
    Promise.resolve(presence(join(PROJECT_ROOT, ".rora", "bundles"))),
  ]);

  return { gateway, db, config, contracts, bundles };
}

export function formatStatus(result: StatusResult, format: "json" | "text"): string {
  if (format === "json") return JSON.stringify(result, null, 2);
  const lines: string[] = [];
  lines.push("rora status");
  lines.push(`  gateway : ${result.gateway}`);
  lines.push(`  db      : ${result.db}`);
  lines.push(`  config  : ${result.config}`);
  lines.push(`  contracts: ${result.contracts}`);
  lines.push(`  bundles : ${result.bundles}`);
  return lines.join("\n");
}

export async function main(args: string[]): Promise<number> {
  const gatewayIdx = args.indexOf("--gateway");
  const dbIdx = args.indexOf("--db");
  const formatIdx = args.indexOf("--format");
  const gatewayUrl = gatewayIdx >= 0 ? args[gatewayIdx + 1] : undefined;
  const dbPath = dbIdx >= 0 ? args[dbIdx + 1] : undefined;
  const format = formatIdx >= 0 ? (args[formatIdx + 1] as "json" | "text") : "json";
  if (format !== "json" && format !== "text") {
    console.error("error: --format must be 'json' or 'text'");
    return 1;
  }
  const res = await runStatus({ gatewayUrl, dbPath, format });
  console.log(formatStatus(res, format));
  return 0;
}