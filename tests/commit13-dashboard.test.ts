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
  try {
    await Promise.all(closes.map((close) => close()));
  } finally {
    closes = [];
    rmSync(dir, { recursive: true, force: true });
  }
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

const dashboardCsp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const inlineMarkup = /<style\b|\b(?:style|on\w+)\s*=/i;

async function publicAsset(url: string, path: string, mime: string) {
  const response = await fetch(url + path, { redirect: "manual" });
  expect(response.status).toBe(200);
  const type = response.headers.get("content-type");
  expect(mime === "text/html" ? type?.toLowerCase() : type).toBe(`${mime}; charset=utf-8`);
  expect(response.headers.get("content-security-policy")).toBe(dashboardCsp);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const text = await response.text();
  expect(text.trim().length).toBeGreaterThan(0);
  return text;
}

test("dashboard HTML loads only same-origin assets after DOM parsing under the exact CSP", async () => {
  const { url } = await start();
  const html = await publicAsset(url, "/", "text/html");
  expect(html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi)).toEqual(['<script src="/app.js" defer></script>']);
  expect(html).toContain('<link rel="stylesheet" href="/app.css">');
  expect(html).not.toMatch(inlineMarkup);
});

test("dashboard serves public JavaScript with no inline handlers or styles in dynamic markup", async () => {
  const { url } = await start();
  const js = await publicAsset(url, "/app.js", "application/javascript");
  expect(js).not.toMatch(inlineMarkup);
  expect(js).not.toMatch(/<script\b/i);
  expect(new Bun.Transpiler({ loader: "js" }).transformSync(js)).toContain("/api/auth/login");
  expect(js).toContain("/api/auth/logout");
  expect(js).toContain("refresh().catch(showLogin)");
});

test("dashboard serves a public stylesheet with complete rules", async () => {
  const { url } = await start();
  const css = await publicAsset(url, "/app.css", "text/css");
  expect(css).toMatch(/:root\s*\{\s*color-scheme:\s*dark;/);
  expect(css).toMatch(/#login\s*\{[^}]*max-width:/);
  expect(css).toMatch(/^(?:\s*[.#:\w][\w.#:, -]*\{(?:\s*[\w-]+:\s*[^;{}]+;)+\s*\})+\s*$/);
});

test("dashboard rejects hostile Host for HTML and both public assets", async () => {
  const { url } = await start();
  for (const path of ["/", "/app.js", "/app.css"]) {
    const response = await fetch(url + path, { headers: { host: "evil.example" }, redirect: "manual" });
    expect(response.status).toBe(403);
  }
});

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

test("telemetry fails cleanly on gateway down, timeout, error and invalid JSON", async () => {
  const down = await start({ gatewayUrl: "http://127.0.0.1:1" });
  const loginDown = await login(down.url, down.bootstrap.token);
  const cookieDown = loginDown.headers.get("set-cookie")!.split(";")[0]!;
  const rDown = await fetch(`${down.url}/api/telemetry`, { headers: { cookie: cookieDown } });
  expect(rDown.status).toBe(502);
  expect(await rDown.json()).toEqual({ error: { code: "gateway_unavailable", detail: "fetch failed" } });

  const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
  closes.push(() => slow.stop());
  const slowApp = await start({ gatewayUrl: `http://127.0.0.1:${slow.port}` });
  const loginSlow = await login(slowApp.url, slowApp.bootstrap.token);
  const cookieSlow = loginSlow.headers.get("set-cookie")!.split(";")[0]!;
  const rSlow = await fetch(`${slowApp.url}/api/telemetry`, { headers: { cookie: cookieSlow } });
  expect(rSlow.status).toBe(503);
  expect(await rSlow.json()).toEqual({ error: { code: "gateway_unavailable", detail: "timeout" } });

  const err = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("boom", { status: 500 }) });
  closes.push(() => err.stop());
  const errApp = await start({ gatewayUrl: `http://127.0.0.1:${err.port}` });
  const loginErr = await login(errApp.url, errApp.bootstrap.token);
  const cookieErr = loginErr.headers.get("set-cookie")!.split(";")[0]!;
  const rErr = await fetch(`${errApp.url}/api/telemetry`, { headers: { cookie: cookieErr } });
  expect(rErr.status).toBe(502);
  expect(await rErr.json()).toEqual({ error: { code: "gateway_unavailable", detail: "upstream status 500" } });

  const bad = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{oops", { status: 200 }) });
  closes.push(() => bad.stop());
  const badApp = await start({ gatewayUrl: `http://127.0.0.1:${bad.port}` });
  const loginBad = await login(badApp.url, badApp.bootstrap.token);
  const cookieBad = loginBad.headers.get("set-cookie")!.split(";")[0]!;
  const rBad = await fetch(`${badApp.url}/api/telemetry`, { headers: { cookie: cookieBad } });
  expect(rBad.status).toBe(502);
  expect(await rBad.json()).toEqual({ error: { code: "gateway_unavailable", detail: "invalid upstream json" } });
});

test("jobs list reads SQLite without creating it and abort persists", async () => {
  const dbPath = join(dir, "runner.db");
  const { url, bootstrap } = await start({ dbPath, canonicalRoot: dir });
  const login2 = await login(url, bootstrap.token);
  const cookie = login2.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await login2.json();
  expect((await (await fetch(`${url}/api/jobs`, { headers: { cookie } })).json()).jobs).toEqual([]);
  const store = new JobStore({ dbPath, canonicalRoot: dir });
  try {
    store.registerJob({ jobId: "job-1", contractHash: "h", capMicrousd: 100 });
  } finally {
    store.close();
  }
  const jobs = (await (await fetch(`${url}/api/jobs`, { headers: { cookie } })).json()).jobs;
  expect(jobs).toHaveLength(1);
  const ok = await fetch(`${url}/api/jobs/job-1/abort`, {
    method: "POST", headers: { cookie, origin: url, "x-csrf-token": csrfToken },
  });
  expect(ok.status).toBe(200);
  const store2 = new JobStore({ dbPath, canonicalRoot: dir });
  try {
    expect(store2.isAbortRequested("job-1")).toBe(true);
  } finally {
    store2.close();
  }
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