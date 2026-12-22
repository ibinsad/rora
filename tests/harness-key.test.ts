import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHarnessApiKey } from "../src/core/5-executor/executor";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("HarnessRouter API key resolution", () => {
  test("prefers HARNESSROUTER_API_KEY env var over .hrkey file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-hrkey-test-"));
    const previousCwd = process.cwd();
    const previousEnv = process.env.HARNESSROUTER_API_KEY;
    try {
      process.chdir(dir);
      writeFileSync(join(dir, ".hrkey"), "file-key");
      process.env.HARNESSROUTER_API_KEY = "env-key";
      expect(readHarnessApiKey()).toBe("env-key");
    } finally {
      if (previousEnv === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = previousEnv;
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to .hrkey file when env var is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-hrkey-test-"));
    const previousCwd = process.cwd();
    const previousEnv = process.env.HARNESSROUTER_API_KEY;
    try {
      process.chdir(dir);
      writeFileSync(join(dir, ".hrkey"), "  file-key\n");
      delete process.env.HARNESSROUTER_API_KEY;
      expect(readHarnessApiKey()).toBe("file-key");
    } finally {
      if (previousEnv === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = previousEnv;
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns null when neither env var nor .hrkey exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-hrkey-test-"));
    const previousCwd = process.cwd();
    const previousEnv = process.env.HARNESSROUTER_API_KEY;
    try {
      process.chdir(dir);
      delete process.env.HARNESSROUTER_API_KEY;
      expect(readHarnessApiKey()).toBeNull();
    } finally {
      if (previousEnv === undefined) delete process.env.HARNESSROUTER_API_KEY;
      else process.env.HARNESSROUTER_API_KEY = previousEnv;
      process.chdir(previousCwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
