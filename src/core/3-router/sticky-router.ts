/**
 * StickyRouter — deterministic session affinity for v0.9 (Commit 10).
 *
 * Key derivation order (first valid wins):
 * 1. X-Rora-Session-Id (validated: non-empty, bounded length, safe charset)
 * 2. prompt_cache_key (same validation)
 * 3. SHA-256 canonical digest of system + full tool signatures + bounded
 *    normalized first-user-message prefix (length-prefixed, unambiguous).
 *
 * Partitioning: security scope (privacy), profile id, config generation.
 * Storage: LRU max 1024 entries, TTL 15 minutes; raw keys never logged.
 * Affinity is honoured ONLY inside the admissible class: price, excluded
 * family, privacy floor, required capabilities, tier floor, health and
 * cooldown limits are re-checked against the candidate before reuse.
 */

import { createHash } from "node:crypto";

export const STICKY_MAX_ENTRIES = 1024;
export const STICKY_TTL_MS = 15 * 60_000;
const SESSION_ID_MAX = 128;
const FIRST_USER_PREFIX_MAX = 512;
const SAFE_ID = /^[A-Za-z0-9_.:-]+$/;

export interface StickyClass {
  billing: string;
  privacy: string;
  family: string;
  capabilities: readonly string[];
  tierFloor: number | null;
}

export interface StickyEntry {
  targetId: string;
  klass: StickyClass;
  insertedAtMs: number;
  lastUsedAtMs: number;
}

export interface StickyInput {
  sessionId?: string | null;
  promptCacheKey?: string | null;
  system: string;
  tools: readonly { name: string; signature: string }[];
  firstUserMessage: string;
}

export interface StickyKeyResult {
  key: string | null;
  source: "session" | "cache_key" | "digest" | null;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= SESSION_ID_MAX && SAFE_ID.test(value);
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Length-prefixed canonical digest: no separator can be forged by content. */
function canonicalDigest(input: StickyInput): string {
  const parts: string[] = [];
  const push = (s: string) => parts.push(`${s.length}:${s}`);
  push(normalizeText(input.system));
  push(String(input.tools.length));
  for (const tool of input.tools) push(tool.name);
  for (const tool of input.tools) push(tool.signature);
  push(normalizeText(input.firstUserMessage).slice(0, FIRST_USER_PREFIX_MAX));
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

export function deriveStickyKey(input: StickyInput): StickyKeyResult {
  if (validId(input.sessionId)) return { key: createHash("sha256").update(`session:${input.sessionId}`).digest("hex"), source: "session" };
  if (validId(input.promptCacheKey)) return { key: createHash("sha256").update(`cache:${input.promptCacheKey}`).digest("hex"), source: "cache_key" };
  if (input.system.length > 65536 || input.firstUserMessage.length > 131072 || input.tools.length > 64 ||
      input.tools.some(t => !validId(t.name) || t.signature.length > 8192)) return { key: null, source: null };
  return { key: canonicalDigest(input), source: "digest" };
}

export class StickyRouter {
  private readonly entries = new Map<string, StickyEntry>();
  private readonly nowMs: () => number;

  constructor(options: { maxEntries?: number; ttlMs?: number; nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.maxEntries = Math.min(options.maxEntries || STICKY_MAX_ENTRIES, STICKY_MAX_ENTRIES);
    this.ttlMs = options.ttlMs ?? STICKY_TTL_MS;
  }
  private maxEntries: number;
  private ttlMs: number;

  partition(privacy: string, profile: string, generation: string, scope = ""): string {
    return JSON.stringify([privacy, profile, generation, scope]);
  }

  get(partition: string, key: string): StickyEntry | undefined {
    const full = `${partition}#${key}`;
    const entry = this.entries.get(full);
    if (!entry) return undefined;
    const now = this.nowMs();
    if (now - entry.insertedAtMs >= this.ttlMs) {
      this.entries.delete(full);
      return undefined;
    }
    entry.lastUsedAtMs = now;
    this.entries.delete(full);
    this.entries.set(full, entry);
    return entry;
  }

  /**
   * Commit 12: pure read — same result as get() but NEVER mutates LRU order,
   * lastUsedAtMs or TTL state. Expired entries are reported as absent without
   * being evicted. Used by the /v1/plan peek mode (zero side-effects).
   */
  peek(partition: string, key: string): StickyEntry | undefined {
    const full = `${partition}#${key}`;
    const entry = this.entries.get(full);
    if (!entry) return undefined;
    if (this.nowMs() - entry.insertedAtMs >= this.ttlMs) return undefined;
    return entry;
  }

  set(partition: string, key: string, targetId: string, klass: StickyClass): void {
    const full = `${partition}#${key}`;
    this.entries.delete(full);
    this.entries.set(full, { targetId, klass, insertedAtMs: this.nowMs(), lastUsedAtMs: this.nowMs() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Admissible-class check: never violate price, family, privacy, caps, floor, health. */
  admissible(entry: StickyEntry, candidate: {
    billing: string; privacy: string; family: string; capabilities: readonly string[];
    tier: number; ready: boolean; cooldown429UntilMs?: number;
  }, query: { privacy: string; excludeFamily?: string | null; requiredCapabilities?: readonly string[]; tierFloor?: number | null; nowMs: number }): boolean {
    if (entry.klass.billing !== candidate.billing) return false;
    if (entry.klass.privacy !== candidate.privacy) return false;
    if (query.excludeFamily && candidate.family === query.excludeFamily) return false;
    if (entry.klass.family !== candidate.family) return false;
    for (const cap of entry.klass.capabilities) if (!candidate.capabilities.includes(cap)) return false;
    for (const cap of query.requiredCapabilities ?? []) if (!candidate.capabilities.includes(cap)) return false;
    if (query.tierFloor != null && candidate.tier < query.tierFloor) return false;
    if (query.privacy === "local_only" && candidate.privacy !== "local_only") return false;
    if (!candidate.ready) return false;
    if (candidate.cooldown429UntilMs !== undefined && candidate.cooldown429UntilMs > query.nowMs) return false;
    return true;
  }

  size(): number { return this.entries.size; }
  stats(): { entries: number } { return { entries: this.entries.size }; }
}