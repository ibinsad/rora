/**
 * RORA local dashboard server (Commit 13).
 *
 * Separate process: binds 127.0.0.1 only, default port 4010, refuses 4000,
 * supports --port 0. Reads the gateway telemetry over literal HTTP loopback
 * and the runner store through the minimal JobStore interface (read +
 * requestAbort). No child processes, no YAML writes, no import of
 * src/server.ts or the runner engine module. Bootstrap auth is a one-shot
 * 32-byte hex secret in an ACL-verified file outside the runner workspace;
 * sessions live in RAM only.
 */
import { Hono, type Context } from "hono";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { JobStore } from "../runner/store";
import { createSecretFile, removeSecretFile } from "../utils/secret-file-acl";
import { dashboardCss, dashboardJs, renderDashboardHtml } from "./ui";

export const DASHBOARD_DEFAULT_PORT = 4010;
export const DASHBOARD_FORBIDDEN_PORT = 4000;
const BOOTSTRAP_TTL_MS = 5 * 60 * 1000;
const SESSION_TTL_MS = 60 * 60 * 1000;
const BUNDLE_FILES = ["summary.json", "diff.patch", "verify.log", "review.json", "privacy-receipt.json"] as const;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface DashboardOptions {
  gatewayUrl: string;
  dbPath?: string | null;
  canonicalRoot?: string | null;
  stateDir: string;
  /** Pre-set bootstrap token (tests); when absent one is generated and printed. */
  bootstrapToken?: string;
  now?: () => number;
}

interface Session {
  csrf: string;
  expiresAt: number;
}

export interface DashboardApp {
  app: Hono;
  /** Starts on 127.0.0.1:port (0 = ephemeral). Returns the bound port and close(). */
  start(port: number): Promise<{ port: number; close(): Promise<void> }>;
  bootstrap: { token: string; path: string; expiresAt: number } | null;
}

export function createDashboardApp(opts: DashboardOptions): DashboardApp {
  const now = opts.now ?? (() => Date.now());
  const sessions = new Map<string, Session>();
  let boundHost = `127.0.0.1:${DASHBOARD_DEFAULT_PORT}`;

  const app = new Hono();

  // Fixed security headers on every response.
  app.use("*", async (c, next) => {
    await next();
    c.header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
  });

  let bootstrap: { token: string; path: string; expiresAt: number } | null = null;
  if (opts.bootstrapToken) {
    bootstrap = { token: opts.bootstrapToken, path: "", expiresAt: now() + BOOTSTRAP_TTL_MS };
  } else {
    const token = randomBytes(32).toString("hex");
    const file = createSecretFile(opts.stateDir, "rora-dashboard-bootstrap.token", token);
    bootstrap = { token, path: file.path, expiresAt: now() + BOOTSTRAP_TTL_MS };
  }

  function sessionOf(c: Context): Session | null {
    const cookie = c.req.header("cookie") ?? "";
    const m = /(?:^|;\s*)rora_dash_session=([A-Za-z0-9-]+)/.exec(cookie);
    if (!m) return null;
    const s = sessions.get(m[1]!);
    if (!s || s.expiresAt <= now()) {
      sessions.delete(m[1]!);
      return null;
    }
    return s;
  }

  function localHostOk(c: Context): boolean {
    return (c.req.header("host") ?? "") === boundHost;
  }

  function mutationOk(c: Context): boolean {
    const s = sessionOf(c);
    if (!s) return false;
    if (!localHostOk(c)) return false;
    const origin = c.req.header("origin") ?? "";
    if (origin !== `http://${boundHost}`) return false;
    return (c.req.header("x-csrf-token") ?? "") === s.csrf;
  }

  function requireMutation(c: Context): Response | undefined {
    if (!sessionOf(c)) return c.json({ error: "unauthenticated" }, 401);
    if (!mutationOk(c)) return c.json({ error: "forbidden: host/origin/csrf" }, 403);
    return undefined;
  }

  function openStore(): JobStore | null {
    if (!opts.dbPath || !existsSync(opts.dbPath)) return null;
    return new JobStore({
      dbPath: opts.dbPath,
      canonicalRoot: opts.canonicalRoot ?? dirname(opts.dbPath),
      lockRoot: false,
    });
  }

  app.post("/api/auth/login", async (c) => {
    if (!localHostOk(c)) return c.json({ error: "forbidden: local host" }, 403);
    let body: { token?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    const token = typeof body.token === "string" ? body.token : "";
    if (!bootstrap || bootstrap.expiresAt <= now() || token.length !== bootstrap.token.length) {
      return c.json({ error: "invalid or expired token" }, 401);
    }
    const a = Buffer.from(token, "utf8");
    const b = Buffer.from(bootstrap.token, "utf8");
    if (!timingSafeEqual(a, b)) return c.json({ error: "invalid or expired token" }, 401);
    // One-shot: consume and delete the bootstrap file immediately.
    if (bootstrap.path) removeSecretFile(bootstrap.path);
    bootstrap = null;
    const sessionId = randomUUID();
    const csrf = randomBytes(32).toString("hex");
    sessions.set(sessionId, { csrf, expiresAt: now() + SESSION_TTL_MS });
    c.header("Set-Cookie", `rora_dash_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/`);
    return c.json({ csrfToken: csrf });
  });

  app.post("/api/auth/logout", (c) => {
    const guard = requireMutation(c);
    if (guard !== undefined) return guard;
    const cookie = c.req.header("cookie") ?? "";
    const m = /(?:^|;\s*)rora_dash_session=([A-Za-z0-9-]+)/.exec(cookie);
    if (m) sessions.delete(m[1]!);
    c.header("Set-Cookie", "rora_dash_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    return c.json({ ok: true });
  });

  app.get("/api/telemetry", async (c) => {
    if (!sessionOf(c)) return c.json({ error: "unauthenticated" }, 401);
    let upstream: Response;
    try {
      upstream = await fetch(`${opts.gatewayUrl}/v1/telemetry`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
    } catch (err) {
      const detail = (err as Error).name === "TimeoutError" ? "timeout" : "fetch failed";
      return c.json({ error: { code: "gateway_unavailable", detail } }, detail === "timeout" ? 503 : 502);
    }
    if (!upstream.ok) return c.json({ error: { code: "gateway_unavailable", detail: `upstream status ${upstream.status}` } }, 502);
    const body = await upstream.text();
    try {
      JSON.parse(body);
    } catch {
      return c.json({ error: { code: "gateway_unavailable", detail: "invalid upstream json" } }, 502);
    }
    return new Response(body, { status: upstream.status, headers: { "Content-Type": "application/json" } });
  });

  app.get("/api/jobs", (c) => {
    if (!sessionOf(c)) return c.json({ error: "unauthenticated" }, 401);
    const store = openStore();
    if (!store) return c.json({ jobs: [] });
    try {
      return c.json({ jobs: store.listJobs() });
    } finally {
      store.close();
    }
  });

  app.get("/api/jobs/:id/bundle", (c) => {
    if (!sessionOf(c)) return c.json({ error: "unauthenticated" }, 401);
    const id = c.req.param("id");
    if (!JOB_ID_RE.test(id)) return c.json({ error: "invalid job id" }, 400);
    const root = opts.canonicalRoot ?? (opts.dbPath ? dirname(opts.dbPath) : null);
    if (!root) return c.json({ error: "no bundle root" }, 404);
    const dir = join(root, ".rora", "bundles", id);
    const manifestPath = join(dir, "privacy-receipt.json");
    if (!existsSync(manifestPath)) return c.json({ error: "bundle not found" }, 404);
    let manifest: { files?: Record<string, string> };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      return c.json({ error: "manifest unreadable" }, 409);
    }
    const files: Record<string, string> = {};
    for (const name of BUNDLE_FILES) {
      const p = join(dir, name);
      if (!existsSync(p)) return c.json({ error: `bundle file missing: ${name}` }, 409);
      const content = readFileSync(p, "utf8");
      if (name !== "privacy-receipt.json") {
        const hash = createHash("sha256").update(content).digest("hex");
        if (manifest.files?.[name] !== hash) return c.json({ error: `bundle tampered: ${name}` }, 409);
      }
      files[name] = content;
    }
    return c.json({ jobId: id, manifest, files });
  });

  app.post("/api/jobs/:id/abort", (c) => {
    const guard = requireMutation(c);
    if (guard !== undefined) return guard;
    const id = c.req.param("id");
    if (!JOB_ID_RE.test(id)) return c.json({ error: "invalid job id" }, 400);
    const store = openStore();
    if (!store) return c.json({ error: "job not found" }, 404);
    try {
      const row = store.getJob(id);
      if (!row) return c.json({ error: "job not found" }, 404);
      store.requestAbort(id, row.fencing_token);
      return c.json({ ok: true, abortRequested: store.isAbortRequested(id) });
    } finally {
      store.close();
    }
  });

  app.get("/", (c) => {
    if (!localHostOk(c)) return c.body("forbidden: local host", 403);
    return c.html(renderDashboardHtml());
  });

  app.get("/app.js", (c) => {
    if (!localHostOk(c)) return c.body("forbidden: local host", 403);
    return c.body(dashboardJs, 200, { "Content-Type": "application/javascript; charset=utf-8" });
  });

  app.get("/app.css", (c) => {
    if (!localHostOk(c)) return c.body("forbidden: local host", 403);
    return c.body(dashboardCss, 200, { "Content-Type": "text/css; charset=utf-8" });
  });

  return {
    app,
    bootstrap,
    async start(port: number) {
      if (port === DASHBOARD_FORBIDDEN_PORT) throw new Error("port 4000 is reserved for the gateway");
      boundHost = `127.0.0.1:${port}`;
      const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
      const bound = server.port ?? port;
      boundHost = `127.0.0.1:${bound}`;
      return {
        port: bound,
        close: async () => {
          await server.stop();
        },
      };
    },
  };
}