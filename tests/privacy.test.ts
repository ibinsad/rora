import { describe, expect, test } from "bun:test";
import { redactSensitiveData } from "../src/core/1-ingress/privacy";

describe("redactSensitiveData", () => {
  test("redacts email", () => {
    const r = redactSensitiveData("write to john@example.com now");
    expect(r.redactedText).toBe("write to [REDACTED_EMAIL] now");
    expect(r.redactions).toEqual([{ type: "email", count: 1 }]);
  });

  test("redacts SSN", () => {
    const r = redactSensitiveData("ssn 123-45-6789");
    expect(r.redactedText).toBe("ssn [REDACTED_SSN]");
    expect(r.redactions).toEqual([{ type: "ssn", count: 1 }]);
  });

  test("redacts API key", () => {
    const r = redactSensitiveData("key sk-abcdef1234567890xy");
    expect(r.redactedText).toBe("key [REDACTED_API_KEY]");
    expect(r.redactions).toEqual([{ type: "api_key", count: 1 }]);
  });

  test("redacts bearer token", () => {
    const r = redactSensitiveData("Authorization: Bearer abc.def-12345678");
    expect(r.redactedText).toBe("Authorization: [REDACTED_BEARER]");
    expect(r.redactions).toEqual([{ type: "bearer", count: 1 }]);
  });

  test("redacts private key block", () => {
    const r = redactSensitiveData("-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----");
    expect(r.redactedText).toBe("[REDACTED_PRIVATE_KEY]");
    expect(r.redactions).toEqual([{ type: "private_key", count: 1 }]);
  });

  test("clean text passes through untouched", () => {
    const r = redactSensitiveData("hello world 42");
    expect(r.redactedText).toBe("hello world 42");
    expect(r.redactions).toEqual([]);
  });

  test("counts multiple occurrences", () => {
    const r = redactSensitiveData("a@b.com c@d.com");
    expect(r.redactions).toEqual([{ type: "email", count: 2 }]);
  });
});