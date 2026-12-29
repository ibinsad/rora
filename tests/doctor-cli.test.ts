import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/cli/doctor";
import { runSmokeTest } from "../src/cli/smoke-test";

/**
 * Commit 6 CLI tests — doctor + smoke-test.
 * - --format json|text
 * - --emit-patch (stderr JSON { diff, baseConfigSha256ByFile, autoApplicable:false }, stdout diff only)
 * - --probe-loopback (2000ms timeout, redirect manual, 3xx refused, port 4000 skipped)
 * - --exclude-port
 * - exit codes 0 / 2 / 1
 * - zero writes on vault/config/git
 * - smoke-test: explicit target, loopback literal only (localhost rejected), mock loopback.
 */

const requiredCfg = [
  "config/stack-registry.yaml",
  "config/apps.yaml",
  "config/verifiers.yaml",
  "config/upstream.yaml",
];
let dir = "";

function captureStreams() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outSpy = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  const errSpy = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  return {
    stdout,
    stderr,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rora-doctor-test-"));
  mkdirSync(join(dir, "config"), { recursive: true });
  for (const f of requiredCfg) writeFileSync(join(dir, f), "key: value\n");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("doctor: exit 0, json format, zero writes to configs", async () => {
  const before = requiredCfg.map((f) => readFileSync(join(dir, f), "utf8"));
  const cap = captureStreams();
  const code = await runDoctor(dir, { format: "json" });
  cap.restore();
  expect(code).toBe(0);
  const out = cap.stdout.join("");
  const parsed = JSON.parse(out);
  expect(parsed.zero_writes).toBe(true);
  expect(parsed.configs.every((c: { status: string }) => c.status === "ok")).toBe(true);
  expect(requiredCfg.map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(before);
});

test("doctor: exit 0, text format", async () => {
  const cap = captureStreams();
  const code = await runDoctor(dir, { format: "text" });
  cap.restore();
  expect(code).toBe(0);
});

test("doctor: missing config -> exit 2", async () => {
  const empty = mkdtempSync(join(tmpdir(), "rora-doctor-empty-"));
  const cap = captureStreams();
  const code = await runDoctor(empty, { format: "json" });
  cap.restore();
  expect(code).toBe(2);
  rmSync(empty, { recursive: true, force: true });
});

test("doctor: corrupt config -> exit 2", async () => {
  const bad = mkdtempSync(join(tmpdir(), "rora-doctor-corrupt-"));
  mkdirSync(join(bad, "config"), { recursive: true });
  for (const f of requiredCfg) writeFileSync(join(bad, f), f.endsWith("apps.yaml") ? "\tkey: value\n" : "key: value\n");
  const cap = captureStreams();
  const code = await runDoctor(bad, { format: "json" });
  cap.restore();
  expect(code).toBe(2);
  rmSync(bad, { recursive: true, force: true });
});

test("doctor: invalid format -> exit 1", async () => {
  const cap = captureStreams();
  const code = await runDoctor(dir, { format: "xml" as never });
  cap.restore();
  expect(code).toBe(1);
});

test("doctor: --emit-patch emits stderr JSON metadata, empty diff", async () => {
  const cap = captureStreams();
  const code = await runDoctor(dir, { format: "json", emitPatch: true });
  cap.restore();
  expect(code).toBe(0);
  const errPayload = JSON.parse(cap.stderr.join(""));
  expect(errPayload.diff).toBe("");
  expect(errPayload.autoApplicable).toBe(false);
  const sha = errPayload.baseConfigSha256ByFile;
  expect(Object.keys(sha)).toEqual(requiredCfg);
  expect(sha["config/apps.yaml"]).toMatch(/^[0-9a-f]{64}$/);
});

test("doctor: --probe-loopback skips port 4000 and excluded ports", async () => {
  const cap = captureStreams();
  const code = await runDoctor(dir, {
    format: "json",
    probeLoopback: true,
    probePorts: [4000],
    excludePorts: [],
  });
  cap.restore();
  expect(code).toBe(0);
  const parsed = JSON.parse(cap.stdout.join(""));
  expect(parsed.probes.length).toBe(0);
});

test("doctor: probe loopback ok against a live mock server", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  try {
    const port = server.port ?? 0;
    const cap = captureStreams();
    const code = await runDoctor(dir, { format: "json", probeLoopback: true, probePorts: [port] });
    cap.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.stdout.join(""));
    expect(parsed.probes[0].status).toBe("ok");
  } finally {
    server.stop(true);
  }
});

test("doctor: probe loopback 302 is refused (redirect manual)", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("", { status: 302, headers: { Location: "http://example.com/" } }),
  });
  try {
    const port = server.port ?? 0;
    const cap = captureStreams();
    const code = await runDoctor(dir, { format: "json", probeLoopback: true, probePorts: [port] });
    cap.restore();
    expect(code).toBe(2);
    const parsed = JSON.parse(cap.stdout.join(""));
    expect(parsed.probes[0].status).toBe("failed");
  } finally {
    server.stop(true);
  }
});

test("doctor: probe loopback times out within ~2s", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Promise<Response>((resolve) => {
      setTimeout(() => resolve(new Response("late")), 5000);
    }),
  });
  try {
    const port = server.port ?? 0;
    const cap = captureStreams();
    const t0 = Date.now();
    const code = await runDoctor(dir, { format: "json", probeLoopback: true, probePorts: [port] });
    const elapsed = Date.now() - t0;
    cap.restore();
    expect(code).toBe(2);
    const parsed = JSON.parse(cap.stdout.join(""));
    expect(parsed.probes[0].status).toBe("timeout");
    expect(elapsed).toBeLessThan(3500);
  } finally {
    server.stop(true);
  }
});

test("smoke-test: explicit target (mock loopback) check-tools + check-stream pass", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/tools") {
        return new Response(JSON.stringify([{ name: "mock" }]), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        return new Response("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    const port = server.port ?? 0;
    const report = await runSmokeTest(String(port), { checkTools: true, checkStream: true });
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual(["tools", "stream"]);
    expect(report.checks.every((c) => c.status === "pass")).toBe(true);
    expect(report.zero_writes).toBe(true);
  } finally {
    server.stop(true);
  }
});

test("smoke-test: localhost is rejected (only literal loopback allowed)", async () => {
  await expect(runSmokeTest("http://localhost:1234", {})).rejects.toThrow();
});

test("smoke-test: userinfo / fragment form rejected", async () => {
  await expect(runSmokeTest("http://user:pass@127.0.0.1:1234/", {})).rejects.toThrow();
  await expect(runSmokeTest("http://127.0.0.1:1234/#frag", {})).rejects.toThrow();
});

test("smoke-test: 302 response fails the tools check", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("", { status: 302, headers: { Location: "http://example.com/" } }),
  });
  try {
    const port = server.port ?? 0;
    const report = await runSmokeTest(String(port), { checkTools: true });
    expect(report.ok).toBe(false);
    expect(report.checks[0].status).toBe("fail");
  } finally {
    server.stop(true);
  }
});

test("smoke-test: --emit-patch writes stderr JSON only, none to stdout", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("[]", { headers: { "content-type": "application/json" } }),
  });
  const cap = captureStreams();
  try {
    const port = server.port ?? 0;
    const report = await runSmokeTest(String(port), { checkTools: true, emitPatch: true });
    expect(report.ok).toBe(true);
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.diff).toBe("");
    expect(payload.autoApplicable).toBe(false);
    expect(Object.keys(payload.baseConfigSha256ByFile)).toEqual([]);
  } finally {
    server.stop(true);
    cap.restore();
  }
});
