import { describe, expect, test } from "bun:test";
import { getAggregate, getSnapshots, getTraces, pushSnapshot, recordTrace } from "../src/core/4-telemetry/store";

describe("telemetry store", () => {
  test("records traces and returns the newest first", () => {
    const before = getTraces().length;
    recordTrace("first", "fast", "passthrough", 10, null, []);
    recordTrace("second", "slow", "redact", 20, "error", []);
    const traces = getTraces(2);
    expect(traces.length).toBe(2);
    expect(traces[0].prompt_preview).toBe("second");
    expect(traces[1].prompt_preview).toBe("first");
    expect(getTraces().length).toBeGreaterThanOrEqual(before + 2);
  });

  test("computes aggregate and snapshots", () => {
    const aggregate = getAggregate();
    expect(aggregate.total).toBeGreaterThan(0);
    expect(aggregate.errors).toBeGreaterThan(0);
    const snapshot = pushSnapshot();
    expect(snapshot.total).toBe(aggregate.total);
    expect(getSnapshots().length).toBeGreaterThan(0);
  });
});
