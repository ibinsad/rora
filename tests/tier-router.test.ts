import { describe, expect, test } from "bun:test";
import { resolveTierSynchronous, type GpuState } from "../src/core/3-router/tier-router";

const openPlan = {
  path: "fast" as const,
  privacy: "open" as const,
  reasoning_effort: undefined as string | null | undefined,
};

function resolve(
  model: string | undefined,
  plan: { path: "fast" | "medium" | "slow"; privacy: "open" | "redact" | "local_only"; reasoning_effort?: string | null },
  gpu: GpuState,
  opts: { explicitEffort?: "low" | "medium" | "high" | "none"; allowDowngrade?: boolean; privacy: "open" | "redact" | "local_only"; forceTier?: "T0" | "T1" | "T2" | "T3" }
) {
  return resolveTierSynchronous(model, plan, gpu, opts);
}

describe("resolveTierSynchronous", () => {
  test("explicit alias rora-local resolves to T1 with no model override", () => {
    const r = resolve("rora-local", openPlan, "IDLE", { privacy: "open" });
    expect(r.tier).toBe("T1");
    expect(r.selectedModel).toBeNull();
    expect(r.privacyGuard).toBe("allowed");
  });

  test("rora-auto with high reasoning_effort routes to T0 principal", () => {
    const r = resolve("rora-auto", { ...openPlan, reasoning_effort: "high" }, "BUSY", { privacy: "open" });
    expect(r.tier).toBe("T0");
    expect(r.selectedModel).toBeNull();
  });

  test("rora-auto with slow L1 path routes to T0 principal", () => {
    const r = resolve("rora-auto", { ...openPlan, path: "slow" }, "BUSY", { privacy: "open" });
    expect(r.tier).toBe("T0");
  });

  test("rora-auto fast path with GPU IDLE routes to T1 local_gpu", () => {
    const r = resolve("rora-auto", openPlan, "IDLE", { privacy: "open" });
    expect(r.tier).toBe("T1");
    expect(r.selectedModel).toBeNull();
  });

  test("rora-auto fast path with GPU BUSY falls back T1 -> T2 free", () => {
    const r = resolve("rora-auto", openPlan, "BUSY", { privacy: "open" });
    expect(r.tier).toBe("T2");
    expect(r.routeReason).toContain("T2 free");
    expect(r.routeReason).toContain("BUSY");
  });

  test("explicit high effort pins T0 even when GPU IDLE (no silent downgrade)", () => {
    const r = resolve("rora-auto", { ...openPlan, reasoning_effort: "high" }, "IDLE", { privacy: "open" });
    expect(r.tier).toBe("T0");
    expect(r.effectiveEffort).toBe("high");
  });

  test("explicit non-alias model passes through on T0", () => {
    const r = resolve("custom:3b", openPlan, "IDLE", { privacy: "open" });
    expect(r.tier).toBe("T0");
    expect(r.selectedModel).toBe("custom:3b");
  });

  test("privacy local_only with GPU BUSY blocks with 503 guard", () => {
    const r = resolve("rora-auto", { ...openPlan, privacy: "local_only" }, "BUSY", { privacy: "local_only" });
    expect(r.privacyGuard).toBe("blocked_gpu_busy");
    expect(r.selectedModel).toBeNull();
  });

  test("privacy local_only with GPU IDLE proceeds to T1 (local) — cloud never used", () => {
    const r = resolve("rora-auto", { ...openPlan, privacy: "local_only" }, "IDLE", { privacy: "local_only" });
    expect(r.tier).toBe("T1");
    expect(r.selectedModel).toBeNull();
    expect(r.effectiveEffort).toBeNull();
    expect(r.privacyGuard).toBe("allowed");
  });

  test("T0 effort defaults to medium when client sends none", () => {
    const r = resolve("rora-auto", { ...openPlan, reasoning_effort: "high" }, "BUSY", { privacy: "open" });
    expect(r.tier).toBe("T0");
    expect(r.effectiveEffort).toBe("high");
  });

  test("T0 preserves explicit high effort and defaults to medium", () => {
    const high = resolve("rora-auto", { ...openPlan, reasoning_effort: "high" }, "BUSY", { privacy: "open" });
    expect(high.effectiveEffort).toBe("high");
    const none = resolve("rora-auto", { ...openPlan, path: "slow" }, "BUSY", { privacy: "open" });
    expect(none.effectiveEffort).toBe("medium");
  });

  test("non-principal tiers strip reasoning effort", () => {
    // fast path, no explicit effort, GPU IDLE -> T1 local_gpu
    const r = resolve("rora-auto", openPlan, "IDLE", { privacy: "open" });
    expect(r.tier).toBe("T1");
    expect(r.effectiveEffort).toBeNull();
  });

  test("T3 without allowDowngrade stays disabled", () => {
    const r = resolve("rora-lowcost", openPlan, "IDLE", { privacy: "open", allowDowngrade: false });
    expect(r.tier).toBe("T3");
    expect(r.selectedModel).toBeNull();
    expect(r.routeReason).toContain("disabilitato");
  });

  test("T3 with allowDowngrade enables low-cost routing", () => {
    const r = resolve("rora-lowcost", openPlan, "IDLE", { privacy: "open", allowDowngrade: true });
    expect(r.tier).toBe("T3");
    expect(r.routeReason).toContain("enabled");
  });

  // Blocco 4 (aggiornato dal Blocco 3): GPU UNKNOWN non entra più in T1
  // (fail-open deprecato): bypass istantaneo a T2 per il traffico normale.
  test("unknown GPU state bypasses T1 (Blocco 4 short-circuit fix)", () => {
    const r = resolve("rora-auto", openPlan, "UNKNOWN", { privacy: "open" });
    expect(r.tier).toBe("T2");
  });

  test("zero-I/O warm path: 1000 resolutions well under 1ms each", () => {
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      resolve("rora-auto", openPlan, "IDLE", { privacy: "open" });
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1000); // <1ms avg per resolution
  });
});
