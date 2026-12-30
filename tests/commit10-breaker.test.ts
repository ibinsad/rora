import { expect, spyOn, test } from "bun:test";
import { CircuitBreaker } from "../src/core/0-gateway/resilience";

test("admits exactly one half-open probe at 5s after 3 failures", () => {
  const now = spyOn(Date, "now").mockReturnValue(1000);
  try {
    const cb = new CircuitBreaker(3, 5000);
    cb.recordFailure();
    cb.recordFailure();
    cb.recordFailure();
    expect(cb.allow()).toBe(false);

    now.mockReturnValue(6000);
    expect(cb.peek()).toBe(true);
    expect(cb.peek()).toBe(true);
    expect(cb.allow()).toBe(true);
    expect(cb.peek()).toBe(false);
    cb.cancelProbe();
    expect(cb.allow()).toBe(true);
    expect(cb.allow()).toBe(false);

    cb.recordSuccess();
    expect(cb.allow()).toBe(true);
  } finally {
    now.mockRestore();
  }
});
