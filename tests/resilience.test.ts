import { describe, expect, test } from "bun:test";
import { CircuitBreaker, createRequestAbortSignal, withTimeout } from "../src/core/0-gateway/resilience";

describe("withTimeout", () => {
  test("resolves when promise wins", async () => {
    expect(await withTimeout(Promise.resolve("ok"), 100, "t")).toBe("ok");
  });

  test("rejects on timeout with label", async () => {
    await expect(withTimeout(new Promise(() => {}), 30, "slow")).rejects.toThrow("slow timed out after 30ms");
  });
});

describe("createRequestAbortSignal", () => {
  test("aborts on wall time", async () => {
    const a = createRequestAbortSignal(undefined, 20);
    await new Promise((r) => setTimeout(r, 40));
    expect(a.signal.aborted).toBe(true);
    a.dispose();
  });

  test("aborts on client signal", async () => {
    const client = new AbortController();
    const a = createRequestAbortSignal(client.signal, 1000);
    client.abort();
    expect(a.signal.aborted).toBe(true);
    a.dispose();
  });
});

describe("CircuitBreaker", () => {
  test("closed -> open after threshold", () => {
    const cb = new CircuitBreaker(2, 50);
    expect(cb.allow()).toBe(true);
    cb.recordFailure();
    expect(cb.allow()).toBe(true);
    cb.recordFailure();
    expect(cb.state).toBe("open");
    expect(cb.allow()).toBe(false);
  });

  test("open -> half-open after cooldown -> closed on success", async () => {
    const cb = new CircuitBreaker(1, 30);
    cb.recordFailure();
    expect(cb.state).toBe("open");
    await new Promise((r) => setTimeout(r, 40));
    expect(cb.allow()).toBe(true);
    expect(cb.state).toBe("half-open");
    cb.recordSuccess();
    expect(cb.state).toBe("closed");
  });

  test("half-open failure reopens", async () => {
    const cb = new CircuitBreaker(1, 20);
    cb.recordFailure();
    await new Promise((r) => setTimeout(r, 30));
    cb.allow();
    cb.recordFailure();
    expect(cb.state).toBe("open");
  });
});