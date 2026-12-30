/**
 * init — RORA `init` command (Commit 12).
 *
 * Preserves `init --dir` for backward compatibility with documented upgrade migrations.
 * NEW in Commit 12:
 *   - Preview mode by default: read-only probe (doctor-style), zero network, zero secrets
 *   - Ready-to-use snippets for Claude Code, Cursor, Cline, Open WebUI, Hermes
 *     (indicating prerequisites and noting client-not-verified where applicable)
 *   - `--write` creates files only when they don't exist (fail-closed)
 *   - `--write --force` creates exclusive .bak backups (never overwrites existing .bak)
 *     and validates scaffolds before replacing originals
 *
 * Exit codes: 0 ok, 1 usage/validation error, 2 preview detected missing setup.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SUPPORTED_AGENTS, generateAgentConnectConfig } from "./connect";

export interface InitOptions {
  dir?: string;
  write?: boolean;
  force?: boolean;
  json?: boolean;
}

interface PreviewFinding {
  path: string;
  status: "ok" | "missing";
  note?: string;
}

interface InitResult {
  mode: "preview" | "write";
  findings: PreviewFinding[];
  snippets: Record<string, { prerequisite: string; snippet: string; verified: boolean }>;
  created?: string[];
  backed_up?: string[];
  zero_secrets: boolean;
  zero_network: boolean;
}

const INIT_SCAFFOLDS: Record<string, string> = {
  "data/vault/Inbox/.gitkeep": "",
  "data/workspaces/.gitkeep": "",
  ".env": "", // special: copy from .env.example when present
};

/**
 * Preview mode (default): read-only probe, no writes, zero network, zero secrets.
 * Returns findings and agent-ready snippets.
 */
function runPreview(base: string): InitResult {
  const findings: PreviewFinding[] = [];

  for (const rel of Object.keys(INIT_SCAFFOLDS)) {
    const target = join(base, rel);
    const parentExists = existsSync(join(target, ".."));
    if (existsSync(target)) {
      findings.push({ path: rel, status: "ok" });
    } else if (!parentExists) {
      findings.push({ path: rel, status: "missing", note: "parent directory missing" });
    } else if (rel === ".env") {
      const examplePath = join(base, ".env.example");
      findings.push({
        path: rel,
        status: "missing",
        note: existsSync(examplePath) ? "will copy from .env.example" : ".env.example also missing",
      });
    } else {
      findings.push({ path: rel, status: "missing" });
    }
  }

  // Generate agent snippets (indicating prerequisites and client-not-verified).
  const snippets: InitResult["snippets"] = {};
  for (const agent of SUPPORTED_AGENTS) {
    const cfg = generateAgentConnectConfig(agent, {});
    const verified = ["hermes", "open-webui"].includes(agent);
    const prereq =
      agent === "hermes"
        ? "RORA gateway running (`bun run up`)"
        : agent === "open-webui"
          ? "Open WebUI running with Admin Settings access"
          : "RORA gateway running; client config not verified by maintainers";
    snippets[agent] = {
      prerequisite: prereq,
      snippet: cfg.configSnippet ?? cfg.shellBash,
      verified,
    };
  }

  return {
    mode: "preview",
    findings,
    snippets,
    zero_secrets: true,
    zero_network: true,
  };
}

/**
 * Write mode: create missing files (fail-closed: never overwrite without --force).
 * With --force: create exclusive .bak backups (fail when .bak exists), validate before replacing.
 */
function runWrite(base: string, force: boolean): InitResult {
  const created: string[] = [];
  const backed_up: string[] = [];
  const findings: PreviewFinding[] = [];

  // Create parent directories.
  for (const dir of ["data/vault/Inbox", "data/workspaces"]) {
    const target = join(base, dir);
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
    }
  }

  // Create missing files (fail-closed: refuse to overwrite existing files without --force).
  for (const [rel, content] of Object.entries(INIT_SCAFFOLDS)) {
    const target = join(base, rel);
    // Special case: .env copies from .env.example when present; without an
    // example there is nothing honest to write, so .env is skipped entirely
    // (before any backup would be taken).
    let finalContent = content;
    if (rel === ".env") {
      const examplePath = join(base, ".env.example");
      if (!existsSync(examplePath)) continue;
      finalContent = readFileSync(examplePath, "utf8");
    }

    if (!existsSync(target)) {
      writeFileSync(target, finalContent, { flag: "wx", mode: 0o600 });
      created.push(rel);
      findings.push({ path: rel, status: "ok", note: "created" });
      continue;
    }

    {
      if (!force) {
        findings.push({ path: rel, status: "ok", note: "already exists" });
        continue;
      }
      // --force: create exclusive .bak backup (fail when .bak already exists).
      const bakPath = `${target}.bak`;
      if (existsSync(bakPath)) {
        throw new Error(`refuse to overwrite existing backup: ${rel}.bak (remove it manually or choose a different --dir)`);
      }
      const original = readFileSync(target);
      writeFileSync(bakPath, original, { flag: "wx", mode: 0o600 });
      backed_up.push(rel);
    }

    // Validate scaffold before replacing original (paranoid: hash must match expected).
    const tempPath = `${target}.rora-tmp`;
    writeFileSync(tempPath, finalContent);
    const diskHash = createHash("sha256").update(readFileSync(tempPath)).digest("hex");
    const expectedHash = createHash("sha256").update(finalContent).digest("hex");
    if (diskHash !== expectedHash) {
      throw new Error(`scaffold validation failed for ${rel}: disk hash mismatch`);
    }
    renameSync(tempPath, target);
    created.push(rel);
    findings.push({ path: rel, status: "ok", note: "created" });
  }

  // Generate agent snippets (same as preview).
  const snippets: InitResult["snippets"] = {};
  for (const agent of SUPPORTED_AGENTS) {
    const cfg = generateAgentConnectConfig(agent, {});
    const verified = ["hermes", "open-webui"].includes(agent);
    const prereq =
      agent === "hermes"
        ? "RORA gateway running (`bun run up`)"
        : agent === "open-webui"
          ? "Open WebUI running with Admin Settings access"
          : "RORA gateway running; client config not verified by maintainers";
    snippets[agent] = {
      prerequisite: prereq,
      snippet: cfg.configSnippet ?? cfg.shellBash,
      verified,
    };
  }

  return {
    mode: "write",
    findings,
    snippets,
    created,
    backed_up,
    zero_secrets: true,
    zero_network: true,
  };
}

export function runInit(opts: InitOptions = {}): InitResult {
  const base = opts.dir ?? process.cwd();
  const write = opts.write ?? false;
  const force = opts.force ?? false;

  if (write) {
    return runWrite(base, force);
  }
  return runPreview(base);
}

export function formatInitResult(result: InitResult): string {
  const lines: string[] = [];
  lines.push(`RORA init — mode: ${result.mode}`);
  lines.push(`zero_secrets: ${result.zero_secrets}, zero_network: ${result.zero_network}`);
  lines.push("");

  for (const f of result.findings) {
    const note = f.note ? ` (${f.note})` : "";
    lines.push(`${f.status.toUpperCase()}: ${f.path}${note}`);
  }

  if (result.created && result.created.length > 0) {
    lines.push("");
    lines.push(`Created: ${result.created.join(", ")}`);
  }

  if (result.backed_up && result.backed_up.length > 0) {
    lines.push("");
    lines.push(`Backed up: ${result.backed_up.map((r) => `${r}.bak`).join(", ")}`);
  }

  lines.push("");
  lines.push("Agent snippets ready (use --json for full output):");
  for (const [agent, { verified }] of Object.entries(result.snippets)) {
    lines.push(`  ${agent}: ${verified ? "verified" : "client-not-verified"}`);
  }

  return lines.join("\n");
}
