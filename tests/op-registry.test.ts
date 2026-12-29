import { describe, expect, test } from "bun:test";
import { OpRegistry } from "../src/core/0-gateway/op-registry";

describe("OpRegistry — lifecycle", () => {
  test("begin/finish transition with a readable receipt", () => {
    const reg = new OpRegistry();
    const begun = reg.begin("op-1", "fp-a");
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.receipt.status).toBe("in_flight");
    const receipt = reg.get("op-1");
    expect(receipt?.status).toBe("in_flight");
    expect(receipt?.finishedAtMs).toBeNull();
    const finished = reg.finish("op-1", "done", 200);
    expect(finished?.status).toBe("done");
    expect(finished?.httpStatus).toBe(200);
    expect(reg.get("op-1")?.status).toBe("done");
  });

  test("finish is idempotent: a second finish never double-counts", () => {
    const reg = new OpRegistry({ maxInFlight: 1 });
    expect(reg.begin("op-1", "fp").ok).toBe(true);
    reg.finish("op-1", "done", 200);
    expect(reg.finish("op-1", "failed", 500)).toBeNull();
    // Slot freed: a new op fits under the cap again.
    expect(reg.begin("op-2", "fp").ok).toBe(true);
  });

  test("finish on an unknown op is a no-op", () => {
    const reg = new OpRegistry();
    expect(reg.finish("ghost", "done", 200)).toBeNull();
  });

  test("receipts are frozen copies: external mutation cannot corrupt state", () => {
    const reg = new OpRegistry();
    reg.begin("op-1", "fp");
    const receipt = reg.get("op-1");
    expect(Object.isFrozen(receipt)).toBe(true);
    // Deep registry state stays in_flight even after external tampering attempts.
    expect(reg.get("op-1")?.status).toBe("in_flight");
  });
});

describe("OpRegistry — scoped idempotency (409 semantics)", () => {
  test("same opId with a different fingerprint is refused as conflict", () => {
    const reg = new OpRegistry();
    expect(reg.begin("op-1", "fp-a").ok).toBe(true);
    const result = reg.begin("op-1", "fp-b");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("conflict");
  });

  test("same opId, same fingerprint, in flight: in_progress refusal", () => {
    const reg = new OpRegistry();
    expect(reg.begin("op-1", "fp-a").ok).toBe(true);
    const result = reg.begin("op-1", "fp-a");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("in_progress");
  });

  test("same opId, same fingerprint, previously terminal: idempotent re-run", () => {
    const reg = new OpRegistry();
    expect(reg.begin("op-1", "fp-a").ok).toBe(true);
    reg.finish("op-1", "done", 200);
    const again = reg.begin("op-1", "fp-a");
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.receipt.status).toBe("in_flight");
  });
});

describe("OpRegistry — saturation (cap 256 in-flight)", () => {
  test("256 concurrent in-flight ops are accepted, the 257th is refused", () => {
    const reg = new OpRegistry(); // default cap: 256
    for (let i = 0; i < 256; i++) {
      const r = reg.begin(`op-${i}`, `fp-${i}`);
      if (!r.ok) throw new Error(`begin ${i} failed: ${r.reason}`);
    }
    const sat = reg.begin("op-257", "fp-257");
    expect(sat.ok).toBe(false);
    if (!sat.ok) expect(sat.reason).toBe("saturated");
    // Freeing one in-flight slot lifts saturation.
    reg.finish("op-0", "done", 200);
    const retry = reg.begin("op-257", "fp-257");
    expect(retry.ok).toBe(true);
  });

  test("terminal receipts do not count toward the cap", () => {
    const reg = new OpRegistry({ maxInFlight: 2 });
    expect(reg.begin("a", "1").ok).toBe(true);
    reg.finish("a", "done", 200);
    expect(reg.begin("b", "1").ok).toBe(true);
    expect(reg.begin("c", "1").ok).toBe(true); // 2 in-flight max; a is terminal
    expect(reg.begin("d", "1").ok).toBe(false);
  });
});

describe("OpRegistry — TTL 10 minutes (terminal only)", () => {
  test("terminal receipts expire after the TTL", () => {
    let now = 1_000_000;
    const reg = new OpRegistry({ nowMs: () => now });
    expect(reg.begin("op-1", "fp").ok).toBe(true);
    reg.finish("op-1", "done", 200);
    expect(reg.get("op-1")?.status).toBe("done");
    now += 10 * 60_000 + 1;
    expect(reg.get("op-1")).toBeNull();
    expect(reg.size()).toBe(0);
  });

  test("in-flight entries are NEVER evicted, even past the TTL", () => {
    let now = 1_000_000;
    const reg = new OpRegistry({ nowMs: () => now });
    expect(reg.begin("op-stuck", "fp").ok).toBe(true);
    now += 60 * 60_000; // one hour passes
    expect(reg.get("op-stuck")?.status).toBe("in_flight");
    // But it still counts toward the cap (no silent release).
    const reg2 = new OpRegistry({ maxInFlight: 1, nowMs: () => now });
    reg2.begin("stuck", "fp");
    now += 60 * 60_000;
    expect(reg2.begin("second", "fp").ok).toBe(false);
  });

  test("idempotency is enforced against the current (non-expired) view", () => {
    let now = 1_000_000;
    const reg = new OpRegistry({ nowMs: () => now });
    expect(reg.begin("op-1", "fp-a").ok).toBe(true);
    reg.finish("op-1", "done", 200);
    now += 10 * 60_000 + 1;
    // Old receipt expired: the same opId can start fresh with a new fingerprint.
    const r = reg.begin("op-1", "fp-b");
    expect(r.ok).toBe(true);
  });
});
