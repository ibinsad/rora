import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDashboardApp } from "../src/dashboard/server";
import { writeAuditBundle } from "../src/runner/audit-bundle";
import { JobStore } from "../src/runner/store";
import { verifyWindowsAcl } from "../src/utils/secret-file-acl";

let dir: string;
let closes: Array<() => Promise<void>> = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rora-dash-")); });
afterEach(async () => {
  for (const c of closes) await c();
  closes = [];
  rmSync(dir, { recursive: true, force: true });
});

async function start(opts: Record<string, unknown> = {}) {
  const app = createDashboardApp({ gatewayUrl: "http://127.0.0.1:4000", stateDir: dir, ...opts });
  const started = await app.start(0);
  closes.push(() => started.close());
  return { app, url: `http://127.0.0.1:${started.port}`, bootstrap: app.bootstrap! };
}

async function login(url: string, token: string, headers: Record<string, string> = {}) {
  return fetch(`${url}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ token }),
  });
}

test("bootstrap login is one-shot, deletes the file and rejects reuse", async () => {
  const { url, bootstrap } = await start();
  expect(existsSync(bootstrap.path)).toBe(true);
  if (process.platform === "win32") expect(verifyWindowsAcl(bootstrap.path)).toBe(true);
  const bad = await login(url, "deadbeef".repeat(8));
  expect(bad.status).toBe(401);
  const ok = await login(url, bootstrap.token);
  expect(ok.status).toBe(200);
  const cookie = ok.headers.get("set-cookie") ?? "";
  expect(cookie).toContain("rora_dash_session=");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  const { csrfToken } = await ok.json();
  expect(csrfToken).toMatch(/^[0-9a-f]{64}$/);
  expect(existsSync(bootstrap.path)).toBe(false);
  expect((await login(url, bootstrap.token)).status).toBe(401);
});

test("login rejects wrong Host and mutation needs session+origin+csrf", async () => {
  const { url, bootstrap } = await start();
  expect((await login(url, bootstrap.token, { host: "evil.example" })).status).toBe(403);
  const login2 = await login(url, bootstrap.token);
  const cookie = login2.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login2.json();
  expect((await fetch(`${url}/api/jobs`)).status).toBe(401);
  expect((await fetch(`${url}/api/jobs`, { headers: { cookie } })).status).toBe(200);
  expect((await fetch(`${url}/api/jobs/x/abort`, { method: "POST", headers: { cookie } })).status).toBe(403);
  expect((await fetch(`${url}/api/jobs/x/abort`, { method: "POST", headers: { cookie, origin: "http://evil.example" } })).status).toBe(403);
  expect((await fetch(`${url}/api/jobs/x/abort`, { method: "POST", headers: { cookie, origin: url } })).status).toBe(403);
  expect((await fetch(`${url}/api/jobs/x/abort`, { method: "POST", headers: { cookie, origin: url, "x-csrf-token": csrfToken } })).status).toBe(404);
});

test("telemetry proxies the gateway read-only", async () => {
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ gpu: { state: "IDLE" } }) });
  closes.push(() => gateway.stop());
  const { url, bootstrap } = await start({ gatewayUrl: `http://127.0.0.1:${gateway.port}` });
  const login2 = await login(url, bootstrap.token);
  const cookie = login2.headers.get("set-cookie")!.split(";")[0]!;
  const r = await fetch(`${url}/api/telemetry`, { headers: { cookie } });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ gpu: { state: "IDLE" } });
});

test("jobs list reads SQLite without creating it and abort persists", async () => {
  const dbPath = join(dir, "runner.db");
  const { url, bootstrap } = await start({ dbPath, canonicalRoot: dir });
  const login2 = await login(url, bootstrap.token);
  const cookie = login2.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login2.json();
  expect((await (await fetch(`${url}/api/jobs`, { headers: { cookie } })).json()).jobs).toEqual([]);
  const store = new JobStore({ dbPath, canonicalRoot: dir });
  store.registerJob({ jobId: "job-1", contractHash: "h", capMicrousd: 100 });
  store.close();
  const jobs = (await (await fetch(`${url}/api/jobs`, { headers: { cookie } })).json()).jobs;
  expect(jobs).toHaveLength(1);
  const ok = await fetch(`${url}/api/jobs/job-1/abort`, {
    method: "POST", headers: { cookie, origin: url, "x-csrf-token": csrfToken },
  });
  expect(ok.status).toBe(200);
  const store2 = new JobStore({ dbPath, canonicalRoot: dir });
  expect(store2.isAbortRequested("job-1")).toBe(true);
  store2.close();
});

test("bundle is SHA-256 verified and tampering blocks rendering", async () => {
  const dbPath = join(dir, "runner.db");
  const { url, bootstrap } = await start({ dbPath, canonicalRoot: dir });
  writeAuditBundle({
    workspacePath: dir, jobId: "job-2",
    terminalOutcome: { terminal: "DONE", reason: "ok", steps: 1, spentMicrousd: 0 },
    diffPatch: "diff --git a/x b/x", verifyLog: "verify ok", reviewMetadata: { verdict: "pass" },
    sanitize: (s) => s, externalHostsContacted: [], egressBoundary: "loopback_only", verifierIsolated: true,
  });
  const login2 = await login(url, bootstrap.token);
  const cookie = login2.headers.get("set-cookie")!.split(";")[0]!;
  const bundle = await (await fetch(`${url}/api/jobs/job-2/bundle`, { headers: { cookie } })).json();
  expect(Object.keys(bundle.files).sort()).toEqual(["diff.patch", "privacy-receipt.json", "review.json", "summary.json", "verify.log"]);
  writeFileSync(join(dir, ".rora", "bundles", "job-2", "verify.log"), "tampered");
  expect((await fetch(`${url}/api/jobs/job-2/bundle`, { headers: { cookie } })).status).toBe(409);
  expect((await fetch(`${url}/api/jobs/..%2f..%2fetc/bundle`, { headers: { cookie } })).status).toBe(400);
});

test("dashboard refuses port 4000 and src/dashboard stays spawn/import free", async () => {
  const app = createDashboardApp({ gatewayUrl: "http://127.0.0.1:4000", stateDir: dir });
  await expect(app.start(4000)).rejects.toThrow("port 4000");
  for (const file of ["server.ts", "ui.ts"]) {
    const src = readFileSync(join("src", "dashboard", file), "utf8");
    expect(src).not.toContain("Bun.spawn");
    expect(src).not.toContain('from "../server"');
    expect(src).not.toContain("runner/engine");
  }
});