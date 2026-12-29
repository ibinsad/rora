/**
 * smoke-test — Hermes Agent / RORA smoke test command.
 *
 * Flags:
 *   --target <id|port|url>  target id (numeric port) or loopback URL
 *   --check-tools           check tools endpoint (GET <target>/v1/tools)
 *   --check-stream          check stream endpoint (POST <target>/v1/chat/completions, stream:true)
 *   --emit-patch            json: single JSON object on stdout { diff, baseConfigSha256ByFile, autoApplicable: false, ... }
 *                           text: unified diff on stdout, metadata JSON on stderr
 *   --format json|text
 *
 * Target must be a literal loopback URL (127.0.0.1 / [::1]); port 0 is not allowed.
 * Read-only: zero writes to vault/config/git.
 * Exit codes: 0 ok, 1 usage, 2 check failure.
 */
import { assertLiteralLoopbackUrl } from "../core/3-router/lora-scanner";

export interface SmokeTestOptions {
  target: string;
  checkTools?: boolean;
  checkStream?: boolean;
  emitPatch?: boolean;
  format?: "json" | "text";
}

export interface SmokeTestReport {
  target: string;
  ok: boolean;
  checks: Array<{ name: string; status: "pass" | "fail" }>;
  zero_writes: true;
}

export function resolveTargetUrl(target: string): string {
  // target may be "12345" (port) or a loopback URL
  if (/^\d+$/.test(target)) {
    return `http://127.0.0.1:${target}/`;
  }
  return target;
}

export interface PatchMeta {
  diff: string;
  baseConfigSha256ByFile: Record<string, string>;
  autoApplicable: false;
}

export type SmokeTestOutput = SmokeTestReport & Partial<PatchMeta>;

export async function runSmokeTest(
  targetArg: string,
  opts: { checkTools?: boolean; checkStream?: boolean; emitPatch?: boolean; format?: "json" | "text" } = {}
): Promise<SmokeTestOutput> {
  const target = resolveTargetUrl(targetArg);
  // security check: only literal loopback allowed (localhost rejected)
  assertLiteralLoopbackUrl(target);

  const checks: Array<{ name: string; status: "pass" | "fail" }> = [];
  let ok = true;

  if (opts.checkTools) {
    try {
      const res = await fetch(`${target.replace(/\/$/, "")}/v1/tools`, {
        method: "GET",
        redirect: "manual",
      });
      if (res.status === 200) {
        checks.push({ name: "tools", status: "pass" });
      } else {
        checks.push({ name: "tools", status: "fail" });
        ok = false;
      }
    } catch {
      checks.push({ name: "tools", status: "fail" });
      ok = false;
    }
  }

  if (opts.checkStream) {
    try {
      const res = await fetch(`${target.replace(/\/$/, "")}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", stream: true, messages: [{ role: "user", content: "hi" }] }),
        redirect: "manual",
      });
      if (res.status === 200 && res.body !== null) {
        checks.push({ name: "stream", status: "pass" });
      } else {
        checks.push({ name: "stream", status: "fail" });
        ok = false;
      }
    } catch {
      checks.push({ name: "stream", status: "fail" });
      ok = false;
    }
  }

  const report: SmokeTestOutput = {
    target,
    ok: ok,
    checks,
    zero_writes: true,
  };

  if (opts.emitPatch) {
    report.diff = "";
    report.baseConfigSha256ByFile = {};
    report.autoApplicable = false;
  }

  const format = opts.format ?? "text";
  if (format === "json") {
    // single JSON object on stdout (diff + metadata merged when --emit-patch)
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else if (opts.emitPatch) {
    // text mode: diff on stdout, metadata JSON on stderr
    process.stdout.write(report.diff ?? "");
    process.stderr.write(
      JSON.stringify({
        diff: report.diff ?? "",
        baseConfigSha256ByFile: report.baseConfigSha256ByFile ?? {},
        autoApplicable: false,
      }) + "\n"
    );
  } else {
    const lines = report.checks.map((c) => `${c.name}: ${c.status}`);
    process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
  }

  return report;
}
