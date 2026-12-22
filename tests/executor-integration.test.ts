import { afterEach, describe, expect, test } from "bun:test";
import { executePlan } from "../src/core/5-executor/executor";
import { classifyL0 } from "../src/core/2-planner/classifier";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("executor integration", () => {
  test("redacts before inference and before returning output", async () => {
    let requestBody = "";
    globalThis.fetch = async (_url, init) => {
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { content: "email john@example.com" } }] }), { status: 200 });
    };
    const result = await executePlan(classifyL0({ prompt: "email john@example.com" }), "email john@example.com", ["qwen2.5-coder-3b-instruct"]);
    expect(requestBody).toContain("[REDACTED_EMAIL]");
    expect(requestBody).not.toContain("john@example.com");
    expect(result.text).toBe("email [REDACTED_EMAIL]");
  });

  test("falls back once when the selected model fails", async () => {
    const urls: string[] = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      if (urls.length === 1) return new Response("failed", { status: 500 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "fallback ok" } }] }), { status: 200 });
    };
    const result = await executePlan(classifyL0({ prompt: "refactor code" }), "refactor code", ["large-35b", "small-3b"]);
    expect(urls.length).toBe(2);
    expect(result.text).toBe("fallback ok");
    expect(result.error).toBeUndefined();
  });

  test("returns an error when no model is available", async () => {
    const result = await executePlan(classifyL0({ prompt: "what is 2+2?" }), "what is 2+2?", []);
    expect(result.backend).toBe("error");
    expect(result.error).toContain("No model available");
  });
});
