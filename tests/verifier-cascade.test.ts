import { describe, expect, test } from "bun:test";
import { verifyResponse, executeWithCascade } from "../src/core/5-verification/verifier";

describe("verifyResponse", () => {
  test("none mode accepts anything", () => {
    expect(verifyResponse("   ", "deterministic").reason).toBe("empty_response");
  });
  test("empty response fails", () => {
    expect(verifyResponse("   ", "deterministic").reason).toBe("empty_response");
  });
  test("json mode validates JSON", () => {
    expect(verifyResponse('{"a":1}', "none", true).ok).toBe(true);
    expect(verifyResponse("{oops", "none", true).reason).toBe("invalid_json");
  });
  test("deterministic mode requires balanced fences", () => {
    expect(verifyResponse("```\ncode\n```", "deterministic").ok).toBe(true);
    expect(verifyResponse("```\ncode", "deterministic").reason).toBe("unbalanced_code_fences");
  });
});

describe("executeWithCascade", () => {
  test("passes through when primary verifies", async () => {
    const out = await executeWithCascade(async () => "ok", async () => "fallback", verifyResponse);
    expect(out).toBe("ok");
  });
  test("single retry with reason on failure", async () => {
    let calls = 0;
    const out = await executeWithCascade(
      async () => {
        calls++;
        return "```\nbroken";
      },
      async (reason) => `fallback:${reason}`,
      (content) => verifyResponse(content, "deterministic"),
    );
    expect(calls).toBe(1);
    expect(out).toBe("fallback:unbalanced_code_fences");
  });
  test("no fallback configured returns primary", async () => {
    const out = await executeWithCascade(async () => "```\nbroken", undefined, verifyResponse);
    expect(out).toBe("```\nbroken");
  });
});