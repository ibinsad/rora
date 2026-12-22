import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { runSetup } from "./setup";

export interface UpOptions {
  dir?: string;
  docker?: boolean;
  profiles?: string[];
  noWorker?: boolean;
  open?: boolean;
  selfTest?: boolean;
}

export interface BindValidationResult {
  ok: boolean;
  host: string;
  reason?: string;
}

export interface LiveSelfTestResult {
  ok: boolean;
  checks: Array<{ endpoint: string; ok: boolean; status: number }>;
}

interface HealthCheckResult {
  healthy: boolean;
  version: string | null;
  elapsedMs: number;
}

export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function validateBindHost(
  host: string,
  env: Record<string, string | undefined>,
): BindValidationResult {
  const normalized = host.trim();
  const isPublic = normalized === "0.0.0.0" || normalized === "::" || normalized === "[::]";
  if (!isPublic) {
    return { ok: true, host: normalized };
  }
  const hasAdminToken = typeof env.RORA_ADMIN_TOKEN === "string" && env.RORA_ADMIN_TOKEN.trim().length > 0;
  const hasAuthRequired = env.RORA_AUTH_REQUIRED === "true";
  if (!hasAdminToken && !hasAuthRequired) {
    return {
      ok: false,
      host: normalized,
      reason:
        "Refusing to bind on public interface without RORA_ADMIN_TOKEN or RORA_AUTH_REQUIRED=true. Use HOST=127.0.0.1 for local mode.",
    };
  }
  return { ok: true, host: normalized };
}

export function isPortFree(host: string, port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolvePromise) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePromise(false));
    srv.once("listening", () => {
      srv.close(() => resolvePromise(true));
    });
    srv.listen({ port, host, exclusive: true });
  });
}

export async function findAvailablePort(
  host: string,
  preferredPort: number,
  maxTries = 10,
): Promise<number> {
  for (let offset = 0; offset < maxTries; offset += 1) {
    const candidate = preferredPort + offset;
    if (await isPortFree(host, candidate)) {
      return candidate;
    }
  }
  throw new Error(`No free port found starting at ${preferredPort} on ${host}`);
}

export async function runLiveSelfTest(baseUrl: string, timeoutMs = 1500): Promise<LiveSelfTestResult> {
  const root = baseUrl.replace(/\/+$/, "");
  const checks: Array<{ endpoint: string; ok: boolean; status: number }> = [];

  for (const path of ["/health", "/v1/models", "/ui"]) {
    try {
      const res = await fetch(`${root}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
      checks.push({ endpoint: `GET ${path}`, ok: res.ok, status: res.status });
    } catch {
      checks.push({ endpoint: `GET ${path}`, ok: false, status: 0 });
    }
  }

  try {
    const res = await fetch(`${root}/v1/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "ping" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    checks.push({ endpoint: "POST /v1/plan", ok: res.ok, status: res.status });
  } catch {
    checks.push({ endpoint: "POST /v1/plan", ok: false, status: 0 });
  }

  return { ok: checks.every((c) => c.ok), checks };
}

async function waitForHealth(
  host: string,
  port: number,
  serverProc: ReturnType<typeof Bun.spawn>,
  maxAttempts = 15,
): Promise<HealthCheckResult> {
  const start = Date.now();
  const probeHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  for (let i = 0; i < maxAttempts; i += 1) {
    if (serverProc.exitCode !== null) {
      return { healthy: false, version: null, elapsedMs: Date.now() - start };
    }
    try {
      const res = await fetch(`http://${probeHost}:${port}/health`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) {
        let version: string | null = null;
        try {
          const body = (await res.json()) as Record<string, unknown>;
          if (typeof body.version === "string") version = body.version;
        } catch {
          // ignore non-JSON body
        }
        return { healthy: true, version, elapsedMs: Date.now() - start };
      }
    } catch {
      // retry
    }
    await Bun.sleep(300);
  }
  return { healthy: false, version: null, elapsedMs: Date.now() - start };
}

function tryOpenBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      Bun.spawn(["cmd", "/c", "start", "", url], { stdout: "ignore", stderr: "ignore" });
    } else if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
    } else {
      Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
    }
  } catch {
    // non-fatal
  }
}

export async function runUp(options: UpOptions = {}): Promise<void> {
  const dir = resolve(options.dir ?? process.cwd());
  const envPath = join(dir, ".env");

  if (!existsSync(envPath)) {
    await runSetup({ dir, yes: true });
  }

  if (options.docker) {
    const profiles = options.profiles && options.profiles.length > 0 ? options.profiles : ["core"];
    const args = ["compose", ...profiles.flatMap((p) => ["--profile", p]), "up", "-d"];
    const proc = Bun.spawn(["docker", ...args], {
      cwd: dir,
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(`docker compose exited with code ${code}`);
    }
    return;
  }

  const fileEnv = existsSync(envPath) ? parseDotEnv(readFileSync(envPath, "utf8")) : {};
  const mergedEnv: Record<string, string | undefined> = { ...fileEnv, ...process.env };
  const host = mergedEnv.HOST ?? "127.0.0.1";
  const parsedPort = Number.parseInt(mergedEnv.PORT ?? "4000", 10);
  const preferredPort = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4000;

  const check = validateBindHost(host, mergedEnv);
  if (!check.ok) {
    throw new Error(check.reason ?? "Invalid HOST configuration");
  }

  const resolvedPort = await findAvailablePort(host, preferredPort, 10);
  if (resolvedPort !== preferredPort) {
    console.log(`Port ${preferredPort} is busy; switching to port ${resolvedPort}.`);
  }
  mergedEnv.HOST = host;
  mergedEnv.PORT = String(resolvedPort);

  const serverProc = Bun.spawn([process.execPath, "run", "src/server.ts"], {
    cwd: dir,
    env: mergedEnv,
    stdout: "inherit",
    stderr: "inherit",
  });

  const workerProc = options.noWorker
    ? null
    : Bun.spawn([process.execPath, "run", "src/worker.ts"], {
        cwd: dir,
        env: mergedEnv,
        stdout: "inherit",
        stderr: "inherit",
      });

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      serverProc.kill();
    } catch {
      // ignore
    }
    try {
      workerProc?.kill();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    const health = await waitForHealth(host, resolvedPort, serverProc);
    const uiHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
    const baseUrl = `http://${uiHost}:${resolvedPort}`;
    const uiUrl = `${baseUrl}/ui`;

    console.log("\n==========================================");
    console.log(
      ` RORA Control Plane ${health.healthy ? `READY (${health.version ?? "v0.2"} in ${health.elapsedMs}ms)` : "STARTING"}`,
    );
    console.log(` Bind:       http://${host}:${resolvedPort}`);
    console.log(` Dashboard:  ${uiUrl}`);
    console.log(` OpenAI API: ${baseUrl}/v1`);
    console.log(" Connect:    bun run connect cursor|hermes|opencode|aider|continue|roo-code");
    console.log("==========================================\n");

    if (options.selfTest && health.healthy) {
      const report = await runLiveSelfTest(baseUrl);
      for (const item of report.checks) {
        console.log(`  [${item.ok ? "OK" : "FAIL"}] ${item.endpoint} (HTTP ${item.status})`);
      }
      if (!report.ok) {
        throw new Error("Live self-test failed");
      }
    }

    if (options.open && health.healthy) {
      tryOpenBrowser(uiUrl);
    }

    await serverProc.exited;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    try {
      workerProc?.kill();
    } catch {
      // ignore
    }
  }
}
