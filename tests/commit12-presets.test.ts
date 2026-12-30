import { describe, expect, test } from "bun:test";
import {
  getPreset,
  isStallExemptForEmptyFileOps,
  validateAllPresets,
  validatePreset,
} from "../src/runner/presets";

describe("Commit 12b: runner presets", () => {
  test("the built-in presets pass policy validation", () => {
    expect(validateAllPresets()).toEqual([]);
  });

  test.each(["fix-tests", "refactor-safe", "audit-readonly"] as const)(
    "%s does not opt into trusted host verification",
    (id) => {
      const preset = getPreset(id);
      expect(preset).toBeDefined();
      expect(JSON.stringify(preset)).not.toContain("trusted_local_host");
    },
  );

  test("audit-readonly allows no file operations and exempts only empty steps from stall", () => {
    const audit = getPreset("audit-readonly")!;
    expect(audit.guard.maxFileOpsPerStep).toBe(0);
    expect(isStallExemptForEmptyFileOps(audit, 0)).toBe(true);
    expect(isStallExemptForEmptyFileOps(audit, 1)).toBe(false);
    expect(isStallExemptForEmptyFileOps(getPreset("fix-tests"), 0)).toBe(false);
    expect(audit.verifyCommands.map(command => [...command.argv])).toEqual([
      ["bun", "run", "typecheck"],
      ["bun", "test"],
      ["git", "diff", "--check"],
    ]);
  });
});
