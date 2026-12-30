import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor, runInit, runPlan, formatDoctor } from "../src/cli/index";
import { createApp } from "../src/server";

describe("CLI rora", () => {
  test("doctor reports config status and exits 0 on healthy repo", () => {
    const report = runDoctor();
    expect(report.bun_version.length > 0).toBe(true);
    expect(report.configs.every((c) => c.status === "ok")).toBe(true);
    expect(formatDoctor(report)).toContain("RORA doctor");
  });

  test("doctor flags missing configs as corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rora-cli-"));
    try {
      const report = runDoctor(dir);
      expect(report.configs.some((c) => c.status === "corrupt")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("init --dir: preview is read-only, --write creates, second write never overwrites", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rora-init-"));
    try {
      await mkdir(join(dir, "data"), { recursive: true });
      await writeFile(join(dir, ".env.example"), "PORT=4000\n", "utf-8");
      // Commit 12: default mode is a read-only preview — nothing is created.
      const preview = runInit({ dir });
      expect(preview.mode).toBe("preview");
      expect(await Bun.file(join(dir, ".env")).exists()).toBe(false);
      expect(await Bun.file(join(dir, "data/vault/Inbox/.gitkeep")).exists()).toBe(false);
      // --write creates the missing scaffold and copies .env from the example.
      const res = runInit({ dir, write: true });
      expect(res.created).toContain("data/vault/Inbox/.gitkeep");
      expect(await Bun.file(join(dir, ".env")).text()).toContain("PORT=4000");
      // a second --write must not overwrite an existing .env
      await writeFile(join(dir, ".env"), "PORT=9999\n", "utf-8");
      const res2 = runInit({ dir, write: true });
      expect(res2.created).not.toContain(".env");
      expect(await Bun.file(join(dir, ".env")).text()).toContain("PORT=9999");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("plan returns ExecutionPlan plus L1 score", () => {
    const res = runPlan("refactor the classifier please");
    expect((res.plan as { path: string }).path).toBe("slow");
    expect((res.l1 as { recommendedPath: string }).recommendedPath).toBe("slow");
  });
});