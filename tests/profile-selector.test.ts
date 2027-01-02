import { describe, expect, test } from "bun:test";
import {
  canonicalExcludeFamily,
  orderCandidates,
  PROFILE_IDS,
  normalizeProfileRequest,
  selectTarget,
  type SelectableTarget,
  type SelectionQuery,
} from "../src/core/3-router/profile-selector";

function target(overrides: Partial<SelectableTarget>): SelectableTarget {
  return {
    id: "qwen2.5-coder-3b",
    tier: 0,
    family: "qwen",
    billing: "local",
    maxCostUsd: 0,
    capabilities: new Set(["tools", "json_schema"]),
    privacy: "local_only",
    ready: true,
    contextWindowTokens: 131072,
    ...overrides,
  };
}

function baseQuery(): SelectionQuery {
  return {
    profile: "rora:auto",
    privacy: "local_only",
    contextTokens: 4096,
    nowMs: 1000,
  };
}

describe("ProfileId contract", () => {
  test("lists all nine profiles exported", () => {
    expect(PROFILE_IDS).toEqual([
      "rora:auto",
      "rora:autofrontier",
      "rora:autofrontiergpu",
      "rora:autofrontierfree",
      "rora:code",
      "rora:local",
      "rora:fast",
      "rora:verify",
      "rora:verifyhq",
    ]);
  });

  test("normalizeProfileRequest keeps legacy rora-* aliases untouched", () => {
    expect(normalizeProfileRequest("rora-principal")).toEqual({
      legacyTierAlias: "rora-principal",
    });
    expect(normalizeProfileRequest("rora-fast")).toEqual({
      legacyTierAlias: "rora-fast",
    });
  });

  test("normalizeProfileRequest maps rora:* to ProfileId", () => {
    expect(normalizeProfileRequest("rora:auto")).toEqual({ profile: "rora:auto" });
    expect(normalizeProfileRequest("rora:verify")).toEqual({ profile: "rora:verify" });
    expect(normalizeProfileRequest("rora:nonexistent")).toEqual({ error: "unknown_profile", valid: [...PROFILE_IDS] });
  });
});

describe("X-Rora-Exclude-Family validation", () => {
  test("accepts trimmed/lowercased canonical ids", () => {
    expect(canonicalExcludeFamily(" Qwen ")).toEqual({ ok: true, value: "qwen" });
    expect(canonicalExcludeFamily("meta-llama.v1")).toEqual({ ok: true, value: "meta-llama.v1" });
  });

  test("rejects empty, uppercase spaces, invalid chars and oversized ids", () => {
    expect(canonicalExcludeFamily("")).toEqual({ ok: false, detail: "empty" });
    expect(canonicalExcludeFamily("   ")).toEqual({ ok: false, detail: "empty" });
    expect(canonicalExcludeFamily("Qwen")).toEqual({ ok: true, value: "qwen" }); // lowercased
    expect(canonicalExcludeFamily("qwen!bad")).toEqual({ ok: false, detail: expect.any(String) });
    expect(canonicalExcludeFamily("a".repeat(65))).toEqual({ ok: false, detail: expect.any(String) });
    expect(canonicalExcludeFamily(null)).toEqual({ ok: false, detail: "missing" });
  });
});

describe("Profile routing", () => {
  test("rora:autofrontier accepts only tier 0", () => {
    const sel = (tier: 0 | 1 | 2 | 3) =>
      selectTarget({ ...baseQuery(), profile: "rora:autofrontier", privacy: "none" }, [target({ tier })]).kind;
    expect(sel(0)).toBe("selected");
    expect(sel(1)).toBe("no_route");
  });

  test("rora:autofrontiergpu requires tier 1 + local billing + local_only", () => {
    const q = { ...baseQuery(), profile: "rora:autofrontiergpu", privacy: "local_only" };
    expect(selectTarget(q, [target({ tier: 1 })]).kind).toBe("selected");
    expect(selectTarget(q, [target({ tier: 0 })]).kind).toBe("no_route");
    expect(selectTarget(q, [target({ tier: 1, billing: "free" })]).kind).toBe("no_route");
    expect(selectTarget(q, [target({ tier: 1, billing: "local", privacy: "redact" })]).kind).toBe("no_route");
    // Explicit local_only request stays local_only even under non-gpu profiles.
    const q2 = { ...baseQuery(), profile: "rora:auto", privacy: "local_only" };
    expect(selectTarget(q2, [target({ tier: 0, privacy: "redact" })]).kind).toBe("no_route");
    expect(selectTarget(q2, [target({ tier: 0, privacy: "local_only" })]).kind).toBe("selected");
  });

  test("rora:autofrontierfree requires free billing and zero cost cap", () => {
    const q = { ...baseQuery(), profile: "rora:autofrontierfree", privacy: "none" };
    expect(selectTarget(q, [target({ tier: 2, billing: "free", maxCostUsd: 0 })]).kind).toBe("selected");
    expect(selectTarget(q, [target({ tier: 2, billing: "included", maxCostUsd: 0 })]).kind).toBe("no_route");
    expect(selectTarget(q, [target({ tier: 2, billing: "payg", maxCostUsd: 0 })]).kind).toBe("no_route");
    expect(selectTarget(q, [target({ tier: 2, billing: "free", maxCostUsd: 0.01 })]).kind).toBe("no_route");
  });

  test("rora:code requires both tools and json_schema", () => {
    const q = { ...baseQuery(), profile: "rora:code", privacy: "none" };
    expect(selectTarget(q, [target({ capabilities: new Set(["tools", "json_schema"]) })]).kind).toBe("selected");
    expect(selectTarget(q, [target({ capabilities: new Set(["tools"]) })]).kind).toBe("no_route");
    expect(selectTarget(q, [target({ capabilities: new Set(["json_schema"]) })]).kind).toBe("no_route");
  });

  test("rora:verify excludes the declared family and requires the header", () => {
    const q = { ...baseQuery(), profile: "rora:verify", privacy: "none", excludeFamily: "qwen" };
    const sel = selectTarget(q, [target({ family: "qwen" }), target({ id: "deepseek-7b", family: "deepseek", tier: 0 })]);
    expect(sel.kind).toBe("selected");
    expect((sel as any).target.id).toBe("deepseek-7b");
    const missing = selectTarget({ ...baseQuery(), profile: "rora:verify", privacy: "none" }, [target()]);
    expect(missing.kind).toBe("exclude_family_required");
  });
});

describe("429 vs 503 semantics", () => {
  test("eligible but all 429-cooled → 429 with Retry-After", () => {
    const q = { ...baseQuery(), profile: "rora:auto", privacy: "none" };
    const sel = selectTarget(q, [
      target({ cooldown429UntilMs: q.nowMs + 6000, ready: true }),
      target({ id: "b", cooldown429UntilMs: q.nowMs + 4000, ready: true }),
    ]);
    expect(sel.kind).toBe("cooldown_429");
    expect(sel.retryAfterSec).toBeGreaterThanOrEqual(4);
    expect(sel.blockedCount).toBe(2);
  });

  test("mixed 429 + unavailability → 503, not 429", () => {
    const q = { ...baseQuery(), profile: "rora:auto", privacy: "none" };
    const sel = selectTarget(q, [
      target({ cooldown429UntilMs: q.nowMs + 6000, ready: true }),
      target({ ready: false }),
    ]);
    expect(sel.kind).toBe("no_route");
  });

  test("empty eligible set → 503", () => {
    const q = { ...baseQuery(), profile: "rora:verify", privacy: "none", excludeFamily: "qwen" };
    const sel = selectTarget(q, [target({ family: "qwen" })]);
    expect(sel.kind).toBe("no_route");
    expect((sel as any).code).toBe("no_compatible_target");
  });
});

describe("Metadata and context rules", () => {
  test("unknown context window excluded when context demanded", () => {
    const q = { ...baseQuery(), profile: "rora:auto", privacy: "none", contextTokens: 4096 };
    const sel = selectTarget(q, [target({ contextWindowTokens: 0 }), target({ contextWindowTokens: 2048 })]);
    expect(sel.kind).toBe("no_route");
    expect(selectTarget(q, [target({ contextWindowTokens: 8192 })]).kind).toBe("selected");
  });

  test("LoRA eligible target ids restrict selection", () => {
    const q = { ...baseQuery(), profile: "rora:auto", privacy: "none", loraEligibleTargetIds: ["qwen2.5-coder-3b"] };
    expect(selectTarget(q, [target({ id: "qwen2.5-coder-3b" })]).kind).toBe("selected");
    expect(selectTarget(q, [target({ id: "other-model" })]).kind).toBe("no_route");
  });
});

describe("Ordering", () => {
  test("billing preference then tier, stable tie-break by id", () => {
    const q = { ...baseQuery(), profile: "rora:auto", privacy: "none" };
    const c = [
      target({ id: "z-local", tier: 3, billing: "local" }),
      target({ id: "a-free", tier: 0, billing: "free" }),
      target({ id: "m-local", tier: 1, billing: "local" }),
    ];
    const out = orderCandidates(c).map((t) => t.id);
    expect(out[0]).toBe("m-local");   // same billing, lower tier wins
    expect(out).toEqual(["m-local", "z-local", "a-free"]);
  });
});

test("snapshot and dispatch share profile contracts", async () => {
  const snapshot = await import("../src/core/3-router/config-snapshot");
  const models = await import("../src/core/3-router/models");
  expect(snapshot.modelProfilesConfigSchema).toBe(models.modelProfilesConfigSchema);
});
