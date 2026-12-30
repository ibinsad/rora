/**
 * `rora dashboard` (Commit 13): starts the local dashboard process.
 * Binds 127.0.0.1 only, default port 4010, refuses 4000, supports --port 0.
 * Prints the one-shot bootstrap token (never logged afterwards) and waits.
 */
import { join } from "node:path";

import { assertLiteralLoopbackUrl } from "../core/3-router/lora-scanner";
import { createDashboardApp, DASHBOARD_DEFAULT_PORT, DASHBOARD_FORBIDDEN_PORT } from "../dashboard/server";

export interface DashboardCliOptions {
  port?: number;
  gatewayUrl?: string;
  dbPath?: string;
  stateDir?: string;
}

export function parseDashboardArgs(argv: string[]): DashboardCliOptions {
  const opts: DashboardCliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--port") { opts.port = Number(argv[++i]); }
    else if (arg.startsWith("--port=")) { opts.port = Number(arg.slice("--port=".length)); }
    else if (arg === "--gateway") { opts.gatewayUrl = argv[++i]; }
    else if (arg.startsWith("--gateway=")) { opts.gatewayUrl = arg.slice("--gateway=".length); }
    else if (arg === "--db") { opts.dbPath = argv[++i]; }
    else if (arg.startsWith("--db=")) { opts.dbPath = arg.slice("--db=".length); }
    else if (arg === "--state-dir") { opts.stateDir = argv[++i]; }
    else if (arg.startsWith("--state-dir=")) { opts.stateDir = arg.slice("--state-dir=".length); }
  }
  return opts;
}

export async function runDashboard(opts: DashboardCliOptions): Promise<void> {
  const port = opts.port ?? DASHBOARD_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port: ${opts.port}`);
  }
  if (port === DASHBOARD_FORBIDDEN_PORT) {
    throw new Error("port 4000 is reserved for the gateway");
  }
  const gatewayUrl = opts.gatewayUrl ?? "http://127.0.0.1:4000";
  assertLiteralLoopbackUrl(gatewayUrl);
  const stateDir = opts.stateDir ?? join(process.env.TEMP ?? ".", "rora-dashboard");
  const app = createDashboardApp({ gatewayUrl, dbPath: opts.dbPath ?? null, stateDir });
  const started = await app.start(port);
  const bootstrap = app.bootstrap!;
  console.log(`RORA dashboard on http://127.0.0.1:${started.port}`);
  console.log(`bootstrap token (one-shot, 5 min): ${bootstrap.token}`);
  console.log(`bootstrap file: ${bootstrap.path}`);
  const shutdown = () => { started.close().then(() => process.exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}