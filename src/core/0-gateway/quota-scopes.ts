import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface QuotaScopePolicy {
  projects: Record<string, readonly string[]>;
  jobs: Record<string, readonly string[]>;
  caps: Record<string, { daily: number; weekly: number }>;
}

export const EMPTY_QUOTA_SCOPES: QuotaScopePolicy = { projects: {}, jobs: {}, caps: {} };

export function loadQuotaScopes(path?: string): QuotaScopePolicy {
  const p = path ?? join(process.cwd(), "config", "quota-scopes.yaml");
  if (!existsSync(p)) return EMPTY_QUOTA_SCOPES;
  const raw = parseYaml(readFileSync(p, "utf-8")) as { projects?: Record<string, string[]>; jobs?: Record<string, string[]>; caps?: Record<string, { daily: number; weekly: number }> };
  return { projects: raw.projects ?? {}, jobs: raw.jobs ?? {}, caps: raw.caps ?? {} };
}