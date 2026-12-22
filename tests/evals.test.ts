import { describe, expect, test } from "bun:test";
import { runEvals } from "../src/core/4-telemetry/evals";

describe("golden evals", () => {
  test("runs the complete local golden dataset", () => {
    const result = runEvals();
    expect(result.total).toBe(8);
    expect(result.results.length).toBe(8);
    expect(result.pass_rate).toBe(100);
    expect(result.results.every((r) => r.pass)).toBe(true);
  });
});
