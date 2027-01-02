import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSnapshotStore, deepFreeze } from "../src/core/3-router/config-snapshot";

const ROUTING_YAML = `version: 1
tiers:
  principal: { binding: auto, default_effort: medium }
  local_gpu: { binding: auto }
  free: { binding: auto }
  low_cost: { binding: auto, enabled: false, daily_budget_usd: 2 }
ranking:
  principal: [{ pattern: ".*", priority: 1 }]
  local_gpu: [{ pattern: ".*", priority: 1 }]
  free: [{ pattern: ".*", priority: 1 }]
  low_cost: [{ pattern: ".*", priority: 1 }]
rescan: { interval_hours: 6, max_recommendations: 50 }
`;

const ROUTING_YAML_V2 = ROUTING_YAML.replace("max_recommendations: 50", "max_recommendations: 40");

const PROFILES_YAML = `version: 1
profiles:
  - id: rora:auto
    billing: local
    max_cost_usd: 0
  - id: rora:code
    require_capabilities: [tools, json_schema]
`;

function sha(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rora-snap-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ConfigSnapshotStore — clean checkout", () => {
  test("boots from tracked defaults when model-profiles.yaml is absent", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: null });
    const snap = store.firstLoad();
    expect(snap.profiles.profiles.map((p) => p.id)).toEqual([
      "rora:auto",
      "rora:autofrontier",
      "rora:autofrontiergpu",
      "rora:autofrontierfree",
      "rora:code",
      "rora:verify",
      "rora:local",
      "rora:fast",
      "rora:verifyhq",
    ]);
    // Generation is deterministic for identical content.
    const again = store.reload();
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.changed).toBe(false);
    expect(store.current().generation).toBe(snap.generation);
  });

  test("first boot without a valid routing.yaml throws a sanitized error", async () => {
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "missing.yaml"), profilesPath: null });
    try {
      store.firstLoad();
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain("configuration load failed");
      // Sanitized: no absolute paths leaked.
      expect(message).not.toContain(dir);
    }
  });
});

describe("ConfigSnapshotStore — corrupt updates keep last-known-good", () => {
  test("corrupt model-profiles.yaml keeps the previous snapshot", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    await writeFile(join(dir, "profiles.yaml"), PROFILES_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: join(dir, "profiles.yaml") });
    const good = store.firstLoad();
    await writeFile(join(dir, "profiles.yaml"), "version: 1\nprofiles: [ this is: not valid yaml", "utf8");
    const result = store.reload();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.error).not.toContain(dir);
    }
    expect(store.current().generation).toBe(good.generation);
    expect(store.current().profiles.profiles[0].id).toBe("rora:auto");
  });

  test("corrupt routing.yaml keeps the previous snapshot", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: null });
    const good = store.firstLoad();
    await writeFile(join(dir, "routing.yaml"), "version: 999\nnonsense: true", "utf8");
    const result = store.reload();
    expect(result.ok).toBe(false);
    expect(store.current().generation).toBe(good.generation);
  });

  test("duplicate profile ids are rejected", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    await writeFile(join(dir, "profiles.yaml"),
      "version: 1\nprofiles:\n  - id: rora:auto\n    billing: local\n  - id: rora:auto\n    billing: free\n", "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: join(dir, "profiles.yaml") });
    const result = store.reload();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("duplicate profile ids");
  });
});

describe("ConfigSnapshotStore — generation semantics", () => {
  test("content change publishes a new generation; identical content is a no-op", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: null });
    const g1 = store.firstLoad();
    const same = store.reload();
    expect(same.ok).toBe(true);
    if (same.ok) {
      expect(same.changed).toBe(false);
      expect(same.snapshot.seq).toBe(g1.seq);
    }
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML_V2, "utf8");
    const next = store.reload();
    expect(next.ok).toBe(true);
    if (next.ok) {
      expect(next.changed).toBe(true);
      expect(next.snapshot.generation).not.toBe(g1.generation);
      expect(next.snapshot.seq).toBe(g1.seq + 1);
    }
  });

  test("a slow reload cannot replace a newer snapshot (expected-hash mismatch)", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: null });
    const g1 = store.firstLoad();
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML_V2, "utf8");
    const g2 = store.reload();
    expect(g2.ok).toBe(true);
    // A reload that started when generation 1 was on disk finishes after
    // generation 2 was published: it must NOT replace the newer snapshot.
    const stale = store.reload({ routingHash: sha(ROUTING_YAML) });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("mismatch");
    expect(store.current().generation).not.toBe(g1.generation);
    if (g2.ok) expect(store.current().generation).toBe(g2.snapshot.generation);
  });

  test("rapid repeated reloads stay stable (concurrent reload discipline)", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: null });
    const g1 = store.firstLoad();
    let gen = g1.generation;
    for (let i = 0; i < 50; i++) {
      const r = store.reload();
      expect(r.ok).toBe(true);
      if (r.ok) gen = r.snapshot.generation;
    }
    expect(gen).toBe(g1.generation);
    expect(store.current().seq).toBe(g1.seq);
  });
});

describe("ConfigSnapshotStore — immutability", () => {
  test("published snapshots are deep-frozen: mutation throws, no mutable Map/Set exposed", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    await writeFile(join(dir, "profiles.yaml"), PROFILES_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: join(dir, "profiles.yaml") });
    const snap = store.firstLoad();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.profiles)).toBe(true);
    expect(Object.isFrozen(snap.profiles.profiles)).toBe(true);
    expect(Object.isFrozen(snap.routing.tiers)).toBe(true);
    expect(() => {
      (snap as unknown as { generation: string }).generation = "tampered";
    }).toThrow();
    expect(() => {
      (snap.profiles as unknown as { version: number }).version = 2;
    }).toThrow();
    // Receipts expose plain objects only: no Map/Set to mutate.
    expect(snap.profiles instanceof Map).toBe(false);
    expect(snap.profiles instanceof Set).toBe(false);
    expect(snap.routing instanceof Map).toBe(false);
    expect(snap.generation).not.toBe("tampered");
  });

  test("deepFreeze freezes nested plain data (objects and arrays)", () => {
    const frozen = deepFreeze({ a: { b: [1, 2, { c: 3 }] } });
    expect(Object.isFrozen(frozen.a)).toBe(true);
    expect(Object.isFrozen(frozen.a.b)).toBe(true);
    expect(Object.isFrozen(frozen.a.b[2])).toBe(true);
  });
});

describe("ConfigSnapshotStore — profiles file lifecycle", () => {
  test("profiles file appears later: generation changes, defaults replaced", async () => {
    await writeFile(join(dir, "routing.yaml"), ROUTING_YAML, "utf8");
    const store = new ConfigSnapshotStore({ routingPath: join(dir, "routing.yaml"), profilesPath: join(dir, "profiles.yaml") });
    const g1 = store.firstLoad();
    expect(g1.profilesHash).toBe("default");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "profiles.yaml"), PROFILES_YAML, "utf8");
    const g2 = store.reload();
    expect(g2.ok).toBe(true);
    if (g2.ok) {
      expect(g2.changed).toBe(true);
      expect(g2.snapshot.generation).not.toBe(g1.generation);
      expect(g2.snapshot.profiles.profiles.some((p) => p.id === "rora:code")).toBe(true);
    }
  });
});
