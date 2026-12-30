import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAuditBundle } from "../src/runner/audit-bundle";

const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
const files = ["diff.patch", "review.json", "summary.json", "verify.log"];

for (const redact of [false, true]) {
  test(`audit bundle hashes final bytes and ${redact ? "marks sanitized diff inapplicable" : "preserves the original patch"}`, () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "rora-commit12-bundle-"));
    const jobId = "job-test";
    const secret = "synthetic-test-secret";
    const diffPatch = redact ? patch.replace("+new", `+${secret}`) : patch;
    try {
      writeAuditBundle({
        workspacePath, jobId, diffPatch,
        terminalOutcome: { terminal: "DONE", reason: secret, steps: 1, spentMicrousd: 0 },
        verifyLog: secret,
        reviewMetadata: { output: secret },
        sanitize: (text) => text.replaceAll(secret, "[REDACTED]"),
        externalHostsContacted: null,
        egressBoundary: "unknown",
        verifierIsolated: false,
      });
      const parent = join(workspacePath, ".rora", "bundles");
      const bundle = join(parent, jobId);
      expect(readdirSync(parent)).toEqual([jobId]);
      expect(readdirSync(bundle).sort()).toEqual([...files, "privacy-receipt.json"].sort());
      const receipt = JSON.parse(readFileSync(join(bundle, "privacy-receipt.json"), "utf8"));
      expect(receipt).toMatchObject({ externalHostsContacted: null, egressBoundary: "unknown", verifierIsolated: false, diffApplicable: !redact });
      expect(Object.keys(receipt.files).sort()).toEqual(files);
      for (const name of files) {
        const bytes = readFileSync(join(bundle, name));
        expect(receipt.files[name]).toBe(createHash("sha256").update(bytes).digest("hex"));
        expect(bytes.toString("utf8")).not.toContain(secret);
      }
      if (!redact) expect(readFileSync(join(bundle, "diff.patch"), "utf8")).toBe(patch);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });
}
