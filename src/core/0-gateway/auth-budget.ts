import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface AppGrant {
  id: string;
  grants: string[];
  virtual_key?: string;
  max_requests_per_day?: number;
  max_cost_usd_per_day?: number;
}

export function loadApps(path?: string): AppGrant[] {
  const p = path ?? join(process.cwd(), "config", "apps.yaml");
  if (!existsSync(p)) return [];
  const raw = parseYaml(readFileSync(p, "utf-8")) as { apps?: AppGrant[] };
  return raw.apps ?? [];
}

export interface AuthResult {
  ok: boolean;
  authenticatedAppId?: string;
  status?: 401 | 429;
  error?: { message: string; type: string; code: string };
}

export class GatewayAuthBudget {
  private counters = new Map<string, { date: string; requests: number }>();

  constructor(
    private readonly apps: AppGrant[],
    private readonly required: boolean,
  ) {}

  private appFor(appId: string | undefined, key: string | undefined): AppGrant | undefined {
    if (appId) return this.apps.find((a) => a.id === appId);
    if (key) return this.apps.find((a) => a.virtual_key === key);
    return undefined;
  }

  validate(appId: string | undefined, authHeader: string | undefined, xKey: string | undefined): AuthResult {
    const key = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : xKey;
    const app = this.appFor(appId, key);
    if (key && app?.virtual_key && app.virtual_key !== key) {
      return { ok: false, status: 401, error: { message: "invalid api key", type: "authentication_error", code: "invalid_key" } };
    }
    const identity = key && app?.virtual_key === key ? { authenticatedAppId: app.id } : {};
    if (!this.required) return { ok: true, ...identity };
    if (!key) return { ok: false, status: 401, error: { message: "missing api key", type: "authentication_error", code: "missing_key" } };
    if (!app) {
      return { ok: false, status: 401, error: { message: "unknown app or key", type: "authentication_error", code: "unknown_key" } };
    }
    return { ok: true, ...identity };
  }

  budgetCheck(appId: string | undefined): AuthResult {
    if (!appId) return { ok: true };
    const app = this.apps.find((a) => a.id === appId);
    if (!app?.max_requests_per_day) return { ok: true };
    const today = new Date().toISOString().slice(0, 10);
    let c = this.counters.get(appId);
    if (!c || c.date !== today) {
      c = { date: today, requests: 0 };
      this.counters.set(appId, c);
    }
    c.requests += 1;
    if (c.requests > app.max_requests_per_day) {
      return { ok: false, status: 429, error: { message: `daily request budget exceeded for ${appId}`, type: "rate_limit_error", code: "budget_exceeded" } };
    }
    return { ok: true };
  }
}