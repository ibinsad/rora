import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObsidianMemoryProvider } from "../src/adapters/memory/obsidian";

async function vault(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rora-vault-"));
  await mkdir(join(dir, "Inbox"), { recursive: true });
  await writeFile(join(dir, "note.md"), "hello world", "utf-8");
  return dir;
}

describe("ObsidianMemoryProvider", () => {
  test("put writes inside Inbox and get reads back", async () => {
    const p = new ObsidianMemoryProvider(await vault());
    await p.put("k1", "value1", "session");
    expect(await p.get("k1", "session")).toBe("value1");
    expect(await p.list("session")).toEqual(["k1"]);
  });

  test("path traversal outside Inbox is blocked", async () => {
    const p = new ObsidianMemoryProvider(await vault());
    await expect(p.put("../escape", "x", "session")).rejects.toThrow("outside Inbox");
    await expect(p.put("k", "x", "../../etc")).rejects.toThrow("outside Inbox");
  });

  test("search is read-only over the vault", async () => {
    const p = new ObsidianMemoryProvider(await vault());
    const hits = await p.search("hello");
    expect(hits.length).toBe(1);
    expect(hits[0].excerpt).toContain("hello world");
  });

  test("get returns null for missing key", async () => {
    const p = new ObsidianMemoryProvider(await vault());
    expect(await p.get("nope", "session")).toBeNull();
  });
});