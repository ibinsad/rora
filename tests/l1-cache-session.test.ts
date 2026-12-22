import { describe, expect, test } from "bun:test";
import { SemanticCache } from "../src/core/1-ingress/semantic-cache";
import { classifyL1, detectL1Features } from "../src/core/2-planner/l1-classifier";
import { classifyL0 } from "../src/core/2-planner/classifier";
import { SessionPinStore } from "../src/core/0-gateway/session-pin";

describe("SemanticCache", () => {
  test("exact and near-duplicate hits, LRU eviction and stats", () => {
    const cache = new SemanticCache(2, 60_000, 0.92);
    cache.set("what is the weather today", { ok: true });
    cache.set("how do I refactor code", { ok: true });
    cache.set("what is the weather today", { ok: true }); // exact re-set does not grow
    expect(cache.stats().size).toBe(2);
    const hit = cache.get("what is the weather today");
    expect(hit.hit).toBe(true);
    expect(hit.similarity).toBe(1);
    const miss = cache.get("completely different question about taxes");
    expect(miss.hit).toBe(false);
    // LRU: after touching the second entry, the first should be evicted on the next set.
    cache.get("how do I refactor code");
    cache.set("third distinct prompt about billing", { ok: true });
    expect(cache.stats().size).toBe(2);
    expect(cache.get("what is the weather today").hit).toBe(false);
    expect(cache.get("how do I refactor code").hit).toBe(true);
  });

  test("TTL expiry drops entries", async () => {
    const cache = new SemanticCache(4, 30, 0.92);
    cache.set("ttl probe", { v: 1 });
    expect(cache.get("ttl probe").hit).toBe(true);
    await Bun.sleep(50);
    expect(cache.get("ttl probe").hit).toBe(false);
  });
});

describe("L1 classifier", () => {
  test("detects features and recommends slow for code blocks", () => {
    const plan = classifyL0({ prompt: "hello" });
    const l1 = classifyL1(plan, "refactor this:\n```ts\nconst x = 1;\n```");
    expect(l1.features.has_code_block).toBe(true);
    expect(l1.recommendedPath).toBe("slow");
    expect(l1.confidence).toBeGreaterThan(0.8);
  });

  test("stack trace and long prompts escalate deterministically", () => {
    const plan = classifyL0({ prompt: "hello" });
    const l1 = classifyL1(plan, "Error:\n  at run.main (src/main.ts:12:5)");
    expect(l1.features.has_stack_trace).toBe(true);
    expect(l1.recommendedPath).toBe("slow");
    const long = classifyL1(plan, "x".repeat(4200), 3);
    expect(long.recommendedPath).toBe("medium");
  });

  test("detectL1Features exposes raw signals", () => {
    const f = detectL1Features("plain question", 2);
    expect(f.has_code_block).toBe(false);
    expect(f.turn_count).toBe(2);
  });
});

describe("SessionPinStore", () => {
  test("pins and expires", async () => {
    const store = new SessionPinStore(40);
    store.set("s1", { model: "qwen3", target: "local/qwen3/codex", promptVersion: "v1" });
    expect(store.get("s1")?.model).toBe("qwen3");
    await Bun.sleep(60);
    expect(store.get("s1")).toBeNull();
  });
});