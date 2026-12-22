import { describe, expect, test } from "bun:test";
import { classifyL0, detectL0 } from "../src/core/2-planner/classifier";
import { ExecutionPlanSchema } from "../src/core/2-planner/schema";

describe("L0 planner", () => {
  test("classifies fast, medium and slow paths", () => {
    expect(classifyL0({ prompt: "what is 2+2?" }).path).toBe("fast");
    expect(classifyL0({ prompt: "attach file:report.pdf" }).path).toBe("medium");
    expect(classifyL0({ prompt: "refactor the auth module" }).path).toBe("slow");
    expect(classifyL0({ prompt: "/code refactor auth" }).path).toBe("slow");
  });

  test("detects privacy and command signals", () => {
    const signals = detectL0("email john@example.com /code @vault");
    expect(signals.pii_detected).toBe(true);
    expect(signals.code_command).toBe(true);
    expect(signals.vault_command).toBe(true);
    expect(classifyL0({ prompt: "email john@example.com" }).privacy).toBe("redact");
  });

  test("produces a schema-valid plan", () => {
    const plan = classifyL0({ prompt: "what is 2+2?" });
    expect(ExecutionPlanSchema.parse(plan).path).toBe("fast");
  });
});
