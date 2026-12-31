import { describe, expect, test } from "bun:test";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  ModelInventory,
  defaultRoutingConfig,
  loadRoutingConfig,
  routingConfigSchema,
  saveRoutingConfigAtomic,
} from "../src/core/3-router/model-inventory";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "rora-inv-"));
}

describe("routing config schema", () => {
  test("default config validates and repo routing.yaml parses", () => {
    const cfg = defaultRoutingConfig();
    expect(cfg.version).toBe(1);
    expect(cfg.tiers.low_cost.enabled).toBe(false);
    const repo = loadRoutingConfig(join(process.cwd(), "config", "routing.yaml"));
    expect(repo.version).toBe(1);
  });

  test("rejects wrong version and missing tier", () => {
    expect(routingConfigSchema.safeParse({ version: 2, tiers: defaultRoutingConfig().tiers, ranking: {}, rescan: { interval_hours: 6, max_recommendations: 50 } }).success).toBe(false);
    const bad = defaultRoutingConfig();
    delete (bad.tiers as Record<string, unknown>).free;
    expect(routingConfigSchema.safeParse(bad).success).toBe(false);
  });

  test("atomic save roundtrips through YAML and leaves no tmp", () => {
    const dir = tempDir();
    const path = join(dir, "config", "routing.yaml");
    const cfg = defaultRoutingConfig();
    cfg.tiers.principal.binding = { model: "qwen3.6-27b", provider: "lmstudio" };
    saveRoutingConfigAtomic(path, cfg);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}.tmp`)).toBe(false);
    const loaded = loadRoutingConfig(path);
    expect(loaded.tiers.principal.binding).toEqual({ model: "qwen3.6-27b", provider: "lmstudio" });
    expect(parseYaml(readFileSync(path, "utf8")).version).toBe(1);
  });
});

describe("ModelInventory poller", () => {
  test("parses {data:[...]} with metadata and degrades gracefully on 500", async () => {
    const dir = tempDir();
    let fail = false;
    const inv = new ModelInventory({
      dataDir: dir,
      omnirouteUrl: "http://omni.test",
      lmStudioBaseUrl: "http://127.0.0.1:1",
      env: {},
      timeoutMs: 200,
      pollIntervalMs: 10_000,
      fetchImpl: (async (_url: string) => {
        if (fail) return new Response("boom", { status: 500 });
        return new Response(
          JSON.stringify({
            data: [
              { id: "qwen3.6-27b", metadata: { provider: "lmstudio", free: true } },
              { id: "deepseek-v3", metadata: { provider: "deepseek", prompt: 0.27, completion: 1.1 } },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });
    await inv.poll();
    const scan = await inv.scan();
    expect(scan.omniroute.map((m) => m.id)).toEqual(["qwen3.6-27b", "deepseek-v3"]);
    expect(scan.omniroute[0]?.free).toBe(true);
    expect(scan.omniroute[1]?.pricing?.prompt).toBe(0.27);
    fail = true;
    await inv.poll();
    const scan2 = await inv.scan();
    expect(scan2.omniroute.length).toBe(2);
    await inv.stop();
  });

  test("cache caps at 256 models", async () => {
    const dir = tempDir();
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `m-${i}`, metadata: { provider: "x" } }));
    const inv = new ModelInventory({
      dataDir: dir,
      omnirouteUrl: "http://omni.test",
      lmStudioBaseUrl: "http://127.0.0.1:1",
      env: {},
      timeoutMs: 200,
      fetchImpl: (async () => new Response(JSON.stringify({ data: many }), { status: 200 })) as unknown as typeof fetch,
    });
    await inv.poll();
    const scan = await inv.scan();
    expect(scan.omniroute.length).toBe(256);
    await inv.stop();
  });
});

describe("auto tier binding and recommendations", () => {
  function inventory(dir: string, fetchImpl: typeof fetch) {
    return new ModelInventory({ dataDir: dir, omnirouteUrl: "http://omni.test", lmStudioBaseUrl: "http://127.0.0.1:1", env: {}, timeoutMs: 200, fetchImpl });
  }

  test("ranking table promotes qwen family deterministically over others", async () => {
    const dir = tempDir();
    const inv = inventory(
      dir,
      (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "zeta-model", metadata: { provider: "omni", free: true } },
              { id: "alpha-qwen3.6-35b", metadata: { provider: "omni", free: true } },
              { id: "beta-model", metadata: { provider: "omni", free: true } },
            ],
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    await inv.poll();
    const scan = await inv.scan();
    const free = await inv.resolveBinding("free", scan);
    expect(free.model).toBe("alpha-qwen3.6-35b");
    const free2 = await inv.resolveBinding("free", scan);
    expect(free2.model).toBe(free.model);
    await inv.stop();
  });

  test("bound tier produces deterministic recommendation; dismiss persists and filters", async () => {
    const dir = tempDir();
    const cfg = defaultRoutingConfig();
    cfg.tiers.free.binding = { model: "old-model", provider: "omni" };
    saveRoutingConfigAtomic(join(dir, "config", "routing.yaml"), cfg);
    const inv = inventory(
      dir,
      (async () =>
        new Response(JSON.stringify({ data: [{ id: "qwen3.6-27b", metadata: { provider: "omni", free: true } }] }), { status: 200 })) as unknown as typeof fetch,
    );
    await inv.poll();
    const recs = await inv.recommendations();
    expect(recs.length).toBe(1);
    expect(recs[0]?.kind).toBe("binding_change");
    expect(recs[0]?.model).toBe("qwen3.6-27b");
    const id = recs[0]!.id;
    inv.dismiss(id);
    const state = JSON.parse(readFileSync(join(dir, "data", "routing-recommendations.json"), "utf8"));
    expect(state.dismissed).toContain(id);
    const recs2 = await inv.recommendations();
    expect(recs2.length).toBe(0);
    await inv.stop();
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("OmniRoute poller opt-in", () => {
  test("no omnirouteUrl: poll() and start() never fetch, stop() idempotent", async () => {
    const dir = tempDir();
    let fetchCalls = 0;
    const inv = new ModelInventory({
      dataDir: dir,
      omnirouteUrl: "",
      lmStudioBaseUrl: "http://127.0.0.1:1",
      env: {},
      timeoutMs: 200,
      pollIntervalMs: 50,
      fetchImpl: (async () => {
        fetchCalls++;
        throw new Error("must never be called without opt-in");
      }) as unknown as typeof fetch,
    });
    await inv.poll();
    expect(fetchCalls).toBe(0);
    inv.start();
    inv.start(); // idempotent
    await inv.stop();
    await inv.stop(); // idempotent
    expect(fetchCalls).toBe(0);
  });

  test("with omnirouteUrl: manual poll and timer poll fetch once each; stop() silences timer", async () => {
    const dir = tempDir();
    let fetchCalls = 0;
    const inv = new ModelInventory({
      dataDir: dir,
      omnirouteUrl: "http://omni.test",
      lmStudioBaseUrl: "http://127.0.0.1:1",
      env: {},
      timeoutMs: 200,
      pollIntervalMs: 50,
      fetchImpl: (async () => {
        fetchCalls++;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await inv.poll();
    expect(fetchCalls).toBe(1);
    inv.start();
    inv.start(); // idempotent: does not double the timer
    await sleep(70);
    expect(fetchCalls).toBe(2);
    await inv.stop();
    await sleep(70);
    expect(fetchCalls).toBe(2);
  });
});

describe("ModelInventory poller C6b: {} preserves cache, {\"data\":[]} clears", () => {
  test("200 {} keeps previous cache with warning; empty array clears; recovery works", async () => {
    const dir = tempDir();
    let payload: unknown;
    const inv = new ModelInventory({
      dataDir: dir,
      omnirouteUrl: "http://omni.test",
      lmStudioBaseUrl: "http://127.0.0.1:1",
      env: {},
      timeoutMs: 200,
      fetchImpl: (async () => new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch,
    });
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg?: unknown) => { warns.push(String(msg)); };
    try {
      payload = { data: [{ id: "qwen3.6-27b", metadata: { provider: "lmstudio", free: true } }] };
      await inv.poll();
      expect((await inv.scan()).omniroute.length).toBe(1);
      payload = {};
      await inv.poll();
      expect((await inv.scan()).omniroute.length).toBe(1); // preserved
      payload = { data: [] };
      await inv.poll();
      expect((await inv.scan()).omniroute.length).toBe(0); // cleared
      payload = { data: [{ id: "qwen3.6-27b", metadata: { provider: "lmstudio", free: true } }] };
      await inv.poll();
      expect((await inv.scan()).omniroute.length).toBe(1); // recovery
      expect(warns.some((w) => w.includes("omniroute poll"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      await inv.stop();
    }
  });
});
