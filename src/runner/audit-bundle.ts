/**
 * Runner audit bundle (Commit 12).
 *
 * Given a job run, writes a staging bundle at .rora/bundles/{jobId}/ with:
 *   - summary.json   (sanitized terminal summary of the job)
 *   - diff.patch     (patch for applied ops, redacted, never auto-applicable)
 *   - verify.log    (command verifier outputs)
 *   - review.json   (review metadata + verdict)
 *   - privacy-receipt.json (manifest referencing the other files + SHA-256 proof)
 *
 * The manifest lists final SHA-256 of the other files (not hashing the manifest
 * itself) and is stored at {workspace}/.rora/bundles/{jobId}/privacy-receipt.json.
 * Each file is sanitized before persisting; diff.patch is never presented as
 * auto-applicable and may redact secrets. External hosts contacted and egress
 * boundary reporting follows the honesty requirements: externalHostsContacted
 * is [] unless a strict host list is observed end-to-end with egress block (loopback
 * only); otherwise null (unknown). The runner must only report `egressBoundary` if it
 * has demonstrably isolated egress (per audit pipeline). This bundle is staged for
 * private distribution.
 */
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

import type { EngineOutcome } from "./types";
import type { AppliedOp } from "./types";

export interface AuditBundleOptions {
  workspacePath: string;
  jobId: string;
  terminalOutcome: EngineOutcome;
  diffPatch: string;
  verifyLog: string;
  reviewMetadata: Record<string, unknown>;
  sanitize: (text: string) => string;
  externalHostsContacted: string[] | null;
  egressBoundary: "loopback_only" | "unknown" | null;
  verifierIsolated: boolean;
}

interface AuditSummary {
  jobId: string;
  terminal: EngineOutcome["terminal"];
  reason: string;
  steps: number;
  spentMicrousd: number;
  uncertainOpId?: string;
  summaryHash: string;
}

/** Sanitize and write the audit bundle files. */
export function writeAuditBundle(opts: AuditBundleOptions): void {
  const parentDir = join(opts.workspacePath, ".rora", "bundles");
  const bundleDir = join(parentDir, opts.jobId);

  const sanitizedSummary = sanitizeSummary(opts);
  const summaryJson = JSON.stringify(sanitizedSummary, null, 2);
  const sanitizedDiff = opts.sanitize(opts.diffPatch);
  const sanitizedVerify = opts.sanitize(opts.verifyLog);
  const sanitizedReview = opts.sanitize(JSON.stringify(opts.reviewMetadata, null, 2));

  const files: Array<{ name: string; content: string }> = [
    { name: "summary.json", content: summaryJson },
    { name: "diff.patch", content: sanitizedDiff },
    { name: "verify.log", content: sanitizedVerify },
    { name: "review.json", content: sanitizedReview },
  ];

  const manifest = buildPrivacyReceipt(files, {
    externalHostsContacted: opts.externalHostsContacted,
    egressBoundary: opts.egressBoundary,
    verifierIsolated: opts.verifierIsolated,
  });
  const manifestPath = join(bundleDir, "privacy-receipt.json");
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(parentDir, ".stage-"));
  try {
    for (const file of files) {
      writeFileSync(join(stage, file.name), file.content, { flag: "wx", mode: 0o600 });
    }
    const diffApplicable = files.find((file) => file.name === "diff.patch")?.content === opts.diffPatch;
    writeFileSync(join(stage, "privacy-receipt.json"), JSON.stringify({ ...manifest, diffApplicable }, null, 2), {
      flag: "wx", mode: 0o600,
    });
    renameSync(stage, bundleDir);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function sanitizeSummary(opts: AuditBundleOptions): AuditSummary {
  const { terminalOutcome, jobId } = opts;
  const summary: AuditSummary = {
    jobId,
    terminal: terminalOutcome.terminal,
    // Commit 12: reason can carry executor output — sanitize before persisting.
    reason: opts.sanitize(terminalOutcome.reason),
    steps: terminalOutcome.steps,
    spentMicrousd: terminalOutcome.spentMicrousd,
    summaryHash: "",
  };
  if (terminalOutcome.uncertainOpId) {
    summary.uncertainOpId = terminalOutcome.uncertainOpId;
  }
  summary.summaryHash = createHash("sha256").update(JSON.stringify(summary)).digest("hex");
  return summary;
}

function buildPrivacyReceipt(files: Array<{ name: string; content: string }>, opts: {
  externalHostsContacted: string[] | null;
  egressBoundary: "loopback_only" | "unknown" | null;
  verifierIsolated: boolean;
}): Record<string, unknown> {
  const entries: Record<string, string> = {};
  for (const file of files) {
    if (file.name === "privacy-receipt.json") continue;
    const hash = createHash("sha256").update(file.content).digest("hex");
    entries[file.name] = hash;
  }
  return {
    generatedAt: new Date().toISOString(),
    files: entries,
    manifestHash: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
    externalHostsContacted: opts.externalHostsContacted,
    egressBoundary: opts.egressBoundary,
    verifierIsolated: opts.verifierIsolated,
  };
}
