import { describe, expect, test } from "bun:test";
import { LocalDirectorSupervisor } from "../src/core/5-verification/director";

const lessons = [
  { id: "l1", trigger: "destructive_fs", confidence: 0.9, reason: "rm -rf seen before" },
  { id: "l2", trigger: "payment", confidence: 0.6, reason: "low confidence lesson" },
];

describe("LocalDirectorSupervisor", () => {
  test("off never pauses", () => {
    const s = new LocalDirectorSupervisor("off", lessons);
    expect(s.shouldPause({ risk: "destructive_fs" }).pause).toBe(false);
  });

  test("learning pauses on matched lesson", () => {
    const s = new LocalDirectorSupervisor("learning", lessons);
    const d = s.shouldPause({ risk: "destructive_fs" });
    expect(d.pause).toBe(true);
    expect(d.reason).toBe("rm -rf seen before");
  });

  test("learning does not pause without a matching lesson", () => {
    const s = new LocalDirectorSupervisor("learning", lessons);
    expect(s.shouldPause({ risk: "unknown" }).pause).toBe(false);
  });

  test("autonomous pauses only below min confidence", () => {
    const s = new LocalDirectorSupervisor("autonomous", lessons, 0.85);
    expect(s.shouldPause({ risk: "destructive_fs" }).pause).toBe(false);
    expect(s.shouldPause({ risk: "payment" }).pause).toBe(true);
  });

  test("autonomous with high-confidence lesson does not pause", () => {
    const s = new LocalDirectorSupervisor("autonomous", [{ id: "x", trigger: "r", confidence: 0.95, reason: "ok" }], 0.85);
    expect(s.shouldPause({ risk: "r" }).pause).toBe(false);
  });
});