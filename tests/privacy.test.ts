import { describe, expect, test } from "bun:test";
import { redactSensitiveText } from "../src/core/5-executor/executor";

describe("redactSensitiveText", () => {
  test("redacts email addresses", () => {
    expect(redactSensitiveText("email john@example.com")).toBe("email [REDACTED_EMAIL]");
  });

  test("redacts phone numbers", () => {
    expect(redactSensitiveText("call +39 333 123 4567")).toBe("call [REDACTED_PHONE]");
  });

  test("redacts secret assignments", () => {
    expect(redactSensitiveText("password=secret123")).toBe("password=[REDACTED]");
    expect(redactSensitiveText("api_key=sk-1234567890abcdef")).toBe("api_key=[REDACTED]");
  });

  test("leaves ordinary text unchanged", () => {
    expect(redactSensitiveText("what is 2+2?")).toBe("what is 2+2?");
  });
});
