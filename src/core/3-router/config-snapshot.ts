/**
 * ConfigSnapshotStore — hot-reload with last-known-good semantics for the
 * routing + model-profiles configuration PAIR (Commit 4, Milestone B).
 *
 * Sources of truth:
 * - config/routing.yaml        (tracked, Zod-validated via model-inventory.ts)
 * - config/model-profiles.yaml (optional LOCAL file; .gitignore may exclude
 *   it — defaults below are the tracked reproducible contract, so a clean
 *   checkout works without any local file)
 *
 * Invariants (non-derogable):
 * - Loading happens OFF the hot path; published snapshots are deep-frozen
 *   (objects AND arrays) and swapped as a single reference.
 * - A generation is published only for the verified PAIR: explicit reload,
 *   stable double-read (two reads, identical content hashes), common
 *   generation hash. A debounce alone never publishes anything.
 * - A slow reload can never replace a newer snapshot: publishing requires a
 *   NEW generation; identical generation is an idempotent no-op.
 * - First boot without a valid configuration → sanitized error (throw).
 * - Corrupt update → sanitized error result; the previous snapshot stays
 *   intact and published. No false revocations are ever confirmed.
 * - Sanitized errors never include absolute paths, secrets or file contents.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { routingConfigSchema, defaultRoutingConfig, type RoutingConfig } from "./model-inventory";

import { modelProfilesConfigSchema, defaultModelProfilesConfig as canonicalProfiles, type ModelProfilesConfig } from "./models";
export { modelProfilesConfigSchema, type ModelProfilesConfig };

export function defaultModelProfilesConfig(): ModelProfilesConfig {
  return canonicalProfiles();
}

export interface ConfigPairSnapshot {
  /** Common generation of the verified pair: sha256(routingHash || profilesHash). */
  generation: string;
  routingHash: string;
  profilesHash: string;
  routing: RoutingConfig;
  profiles: ModelProfilesConfig;
  seq: number;
}

export type ReloadResult =
  | { ok: true; snapshot: ConfigPairSnapshot; changed: boolean }
  | { ok: false; error: string };

function sha256(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

/** Deep-freeze plain objects and arrays (collections included). */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    if (!Object.isFrozen(value)) Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export class ConfigSnapshotStore {
  private snapshot: ConfigPairSnapshot | null = null;
  private seqCounter = 0;

  constructor(
    private readonly opts: {
      routingPath: string;
      profilesPath: string | null;
    }
  ) {}

  /** First boot: throws a sanitized error when no valid configuration exists. */
  firstLoad(): ConfigPairSnapshot {
    const result = this.reload();
    if (!result.ok) {
      throw new Error(`configuration load failed: ${result.error}`);
    }
    return result.snapshot;
  }

  current(): ConfigPairSnapshot {
    if (!this.snapshot) throw new Error("no configuration snapshot loaded");
    return this.snapshot;
  }

  /**
   * Explicit reload. Publishes only a verified, stable, NEW generation;
   * identical generation is an idempotent no-op; any failure keeps the
   * previous snapshot intact and returns a sanitized error.
   */
  reload(expected?: { routingHash?: string; profilesHash?: string }): ReloadResult {
    let routingRaw: string;
    try {
      routingRaw = readFileSync(this.opts.routingPath, "utf8");
    } catch {
      // Fall back to tracked defaults ONLY on first boot semantics? No:
      // routing.yaml is tracked; absence means broken checkout.
      if (!this.snapshot) return { ok: false, error: "routing configuration file unreadable or missing" };
      return { ok: false, error: "routing configuration file unreadable or missing; keeping last-known-good snapshot" };
    }

    // Stable read: a second read must produce the identical hash.
    let routingHash = sha256(routingRaw);
    try {
      const again = readFileSync(this.opts.routingPath, "utf8");
      if (sha256(again) !== routingHash) {
        return { ok: false, error: "routing configuration changed during read; keeping last-known-good snapshot" };
      }
    } catch {
      return { ok: false, error: "routing configuration unstable; keeping last-known-good snapshot" };
    }

    if (expected?.routingHash && expected.routingHash !== routingHash) {
      return { ok: false, error: "routing generation mismatch; keeping last-known-good snapshot" };
    }

    let profilesRaw: string | null = null;
    let profilesHash = "default";
    if (this.opts.profilesPath && existsSync(this.opts.profilesPath)) {
      try {
        profilesRaw = readFileSync(this.opts.profilesPath, "utf8");
      } catch {
        return { ok: false, error: "model profiles file unreadable; keeping last-known-good snapshot" };
      }
      profilesHash = sha256(profilesRaw);
      try {
        const again = readFileSync(this.opts.profilesPath, "utf8");
        if (sha256(again) !== profilesHash) {
          return { ok: false, error: "model profiles changed during read; keeping last-known-good snapshot" };
        }
      } catch {
        return { ok: false, error: "model profiles unstable; keeping last-known-good snapshot" };
      }
      if (expected?.profilesHash && expected.profilesHash !== profilesHash) {
        return { ok: false, error: "profiles generation mismatch; keeping last-known-good snapshot" };
      }
    } else if (expected?.profilesHash) {
      return { ok: false, error: "model profiles file missing but expected; keeping last-known-good snapshot" };
    }

    // Validate both sides before publishing anything.
    let routing: RoutingConfig;
    try {
      routing = routingConfigSchema.parse(parseYaml(routingRaw));
    } catch (err) {
      return { ok: false, error: `routing configuration invalid: ${(err as Error).message.split("\n")[0]}` };
    }

    let profiles: ModelProfilesConfig;
    if (profilesRaw !== null) {
      try {
        const parsed = parseYaml(profilesRaw);
        const config = modelProfilesConfigSchema.parse(parsed);
        // Duplicate profile ids are invalid.
        const ids = config.profiles.map((p) => p.id);
        if (new Set(ids).size !== ids.length) {
          return { ok: false, error: "model profiles invalid: duplicate profile ids" };
        }
        profiles = config;
      } catch (err) {
        return { ok: false, error: `model profiles invalid: ${(err as Error).message.split("\n")[0]}` };
      }
    } else {
      profiles = defaultModelProfilesConfig();
    }

    const generation = sha256(`${routingHash}:${profilesHash}`);
    if (this.snapshot && this.snapshot.generation === generation) {
      // Same generation: idempotent no-op. A slow reload of identical content
      // can never replace or bump a newer published snapshot.
      return { ok: true, snapshot: this.snapshot, changed: false };
    }

    const candidate: ConfigPairSnapshot = deepFreeze({
      generation,
      routingHash,
      profilesHash,
      routing,
      profiles,
      seq: ++this.seqCounter,
    });

    // Single-reference swap.
    this.snapshot = candidate;
    return { ok: true, snapshot: candidate, changed: true };
  }
}

/** Convenience: default routing config used when routing.yaml is absent (tracked). */
export { defaultRoutingConfig };
