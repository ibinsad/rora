import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { MemoryProvider } from "../../core/contracts";

/**
 * Obsidian memory adapter (stack-registry: memory_obsidian).
 *
 * - Read and text search are read-only over the whole vault.
 * - Writes are allowed exclusively inside `Inbox/`; any path that resolves
 *   outside `Inbox/` (traversal via `..` or absolute keys) is rejected.
 */
export class ObsidianMemoryProvider implements MemoryProvider {
  readonly name = "obsidian";

  constructor(private readonly vaultPath: string) {}

  private inboxDir(): string {
    return join(this.vaultPath, "Inbox");
  }

  private safeInboxPath(...segments: string[]): string {
    const target = resolve(this.inboxDir(), ...segments);
    const rel = relative(this.inboxDir(), target);
    if (rel === "" || rel.startsWith("..")) {
      throw new Error(`obsidian write outside Inbox blocked: ${segments.join("/")}`);
    }
    return target;
  }

  async put(key: string, value: string, scope = "session"): Promise<void> {
    if (key.includes("..") || key.startsWith("/")) {
      throw new Error(`obsidian write outside Inbox blocked: ${key}`);
    }
    const dir = this.safeInboxPath(scope);
    await mkdir(dir, { recursive: true });
    await writeFile(this.safeInboxPath(scope, `${key}.md`), value, "utf-8");
  }

  async get(key: string, scope = "session"): Promise<string | null> {
    try {
      return await readFile(this.safeInboxPath(scope, `${key}.md`), "utf-8");
    } catch {
      return null;
    }
  }

  async list(scope = "session"): Promise<string[]> {
    try {
      const entries = await readdir(this.safeInboxPath(scope));
      return entries.filter((e) => e.endsWith(".md")).map((e) => e.replace(/\.md$/, ""));
    } catch {
      return [];
    }
  }

  /** Read-only textual search over the whole vault. */
  async search(query: string): Promise<{ path: string; excerpt: string }[]> {
    const out: { path: string; excerpt: string }[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: string[];
      try {
        entries = await readdir(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry);
        const s = await stat(full);
        if (s.isDirectory()) await walk(full);
        else if (entry.endsWith(".md")) {
          const text = await readFile(full, "utf-8");
          if (text.toLowerCase().includes(query.toLowerCase())) {
            out.push({ path: full, excerpt: text.slice(0, 200) });
          }
        }
      }
    };
    await walk(this.vaultPath);
    return out;
  }
}