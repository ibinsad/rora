import { describe, expect, test } from "bun:test";
import { redactSensitiveText } from "../src/core/5-executor/executor";
import { classifyL0, detectL0 } from "../src/core/2-planner/classifier";

describe("privacy regression coverage", () => {
  test("redacts the complete international phone number", () => {
    expect(redactSensitiveText("call +39 333 123 4567")).toBe("call [REDACTED_PHONE]");
  });

  test("detects the same phone number as PII", () => {
    expect(detectL0("call +39 333 123 4567").pii_detected).toBe(true);
    expect(classifyL0({ prompt: "call +39 333 123 4567" }).privacy).toBe("redact");
  });
});
