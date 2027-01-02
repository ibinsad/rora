import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuotaGuard } from "../src/core/quota/quota-guard";

const limits = { dailyCapMicrousd: 10, weeklyCapMicrousd: 10, ratelimitRemainingMicrousd: null, cooldownUntilMs: null };
const modulePath = new URL("../src/core/quota/quota-guard.ts", import.meta.url).href;

for (const stage of ["reserved", "marked", "hit", "settled"] as const) {
  test(`orphan recovery after process death: ${stage}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rora-quota-crash-"));
    const path = join(dir, "quota.sqlite");
    let hits = 0;
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { hits++; return new Response("ok"); } });
    const flag = process.env.RORA_QUOTA_GUARD_ENABLED;
    process.env.RORA_QUOTA_GUARD_ENABLED = "true";
    let child: ReturnType<typeof spawn> | undefined;
    let live: QuotaGuard | undefined;
    let recovered: QuotaGuard | undefined;
    const spawn = () => Bun.spawn([process.execPath, "-e", `
      import { QuotaGuard } from ${JSON.stringify(modulePath)};
      const q = new QuotaGuard(${JSON.stringify(path)});
      if (!q.reserve("orphan", "global", 10, ${JSON.stringify(limits)}).allowed) throw Error("reserve");
      if (${stage !== "reserved"}) q.markDispatchPossible("orphan");
      console.log("ready");
      for await (const _ of Bun.stdin.stream()) {
        if (${stage === "settled"}) q.consume("orphan", 10);
        console.log("done");
      }
    `], { env: { ...process.env, RORA_QUOTA_GUARD_ENABLED: "true" }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      child = spawn();
      const output = child.stdout.getReader();
      expect(new TextDecoder().decode((await output.read()).value).trim()).toBe("ready");
      live = new QuotaGuard(path);
      expect(live.reserve("other", "global", 1, limits).allowed).toBe(false);
      expect(live.reserve("orphan", "global", 10, limits).allowed).toBe(false);
      if (stage === "hit" || stage === "settled") {
        // The parent owns the test listener; the child has durably reached its dispatch boundary.
        expect(await (await fetch(upstream.url)).text()).toBe("ok");
        child.stdin.write("terminal\n");
        child.stdin.flush();
        expect(new TextDecoder().decode((await output.read()).value).trim()).toBe("done");
      }
      output.releaseLock();
      child.kill("SIGKILL");
      await child.exited;
      recovered = new QuotaGuard(path);
      recovered.consume("orphan", 10);
      recovered.release("orphan");
      expect(recovered.peek("global", limits).dailyRemaining).toBe(stage === "reserved" ? 10 : 0);
      expect(recovered.ambiguousReservations()).toBe(stage === "marked" || stage === "hit" ? 1 : 0);
      expect(hits).toBe(stage === "hit" || stage === "settled" ? 1 : 0);
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.query("SELECT spent_microusd AS spent FROM quota_windows WHERE window='daily'").get()).toEqual({ spent: stage === "settled" ? 10 : 0 });
      } finally { inspect.close(); }
    } finally {
      if (child && child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
      recovered?.close();
      live?.close();
      if (flag === undefined) delete process.env.RORA_QUOTA_GUARD_ENABLED;
      else process.env.RORA_QUOTA_GUARD_ENABLED = flag;
      upstream.stop(true);
      rmSync(dir, { recursive: true });
    }
  });
}

test("migration from v0.9.2 fixture", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rora-quota-mig-"));
  const dbPath = join(dir, "quota.sqlite");
  // Simulate v0.9.2 DB: only quota_windows + quota_reservations (no quota_operations)
  const sqlite = new Database(dbPath);
  sqlite.exec("CREATE TABLE quota_windows (window TEXT NOT NULL, day TEXT NOT NULL, spent_microusd INTEGER NOT NULL DEFAULT 0, reserved_microusd INTEGER NOT NULL DEFAULT 0, cap_microusd INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (window, day))");
  sqlite.exec("CREATE TABLE quota_reservations (op_id TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL, microusd INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (op_id, window))");
  sqlite.exec("INSERT INTO quota_reservations VALUES ('legacy-op', 'daily', '20250101', 100, 1700000000000)");
  sqlite.close();
  const q = new QuotaGuard(dbPath);
  // After migration, quota_operations should have 1 row with owner NULL, state='ambiguous'
  // Use a fresh read-only handle since sqlite is closed above; re-open
  const inspect = new Database(dbPath, { readonly: true });
  try {
    const row = inspect.query("SELECT owner, state FROM quota_operations WHERE op_id='legacy-op'").get() as { owner: string | null; state: string } | undefined;
    expect(row?.owner).toBeNull();
    expect(row?.state).toBe("ambiguous");
    expect(q.ambiguousReservations()).toBe(1);
    // New DB with no legacy rows: clean start
    const dir2 = mkdtempSync(join(tmpdir(), "rora-quota-mig2-"));
    const dbPath2 = join(dir2, "quota.sqlite");
    const sqlite2 = new Database(dbPath2);
    sqlite2.exec("CREATE TABLE quota_windows (window TEXT NOT NULL, day TEXT NOT NULL, spent_microusd INTEGER NOT NULL DEFAULT 0, reserved_microusd INTEGER NOT NULL DEFAULT 0, cap_microusd INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (window, day))");
    sqlite2.exec("CREATE TABLE quota_reservations (op_id TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL, microusd INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (op_id, window))");
    sqlite2.close();
    const q2 = new QuotaGuard(dbPath2);
    expect(q2.ambiguousReservations()).toBe(0);
    q2.close();
    rmSync(dir2, { recursive: true });
  } finally { inspect.close(); q.close(); }
  rmSync(dir, { recursive: true });
});

test("two connections last credit race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rora-quota-race-"));
  const dbPath = join(dir, "quota.sqlite");
  const sqlite = new Database(dbPath);
  sqlite.exec("CREATE TABLE quota_windows (window TEXT NOT NULL, day TEXT NOT NULL, spent_microusd INTEGER NOT NULL DEFAULT 0, reserved_microusd INTEGER NOT NULL DEFAULT 0, cap_microusd INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (window, day))");
  sqlite.exec("CREATE TABLE quota_reservations (op_id TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL, microusd INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (op_id, window))");
  sqlite.exec("CREATE TABLE quota_operations (op_id TEXT PRIMARY KEY NOT NULL, owner TEXT, state TEXT NOT NULL, microusd INTEGER NOT NULL, created_at INTEGER NOT NULL)");
  sqlite.exec(`INSERT INTO quota_windows VALUES ('daily', '${new Date().toISOString().split("T")[0]}', 0, 0, 10)`);
  sqlite.close();
  const flag = process.env.RORA_QUOTA_GUARD_ENABLED;
  process.env.RORA_QUOTA_GUARD_ENABLED = "true";
  // Guard A reserves last credit
  const qa = new QuotaGuard(dbPath);
  const aDecision = qa.reserve("race-A", "global", 10, limits);
  expect(aDecision.allowed).toBe(true);
  // Guard B also tries to reserve same last credit
  const qb = new QuotaGuard(dbPath);
  const bDecision = qb.reserve("race-B", "global", 10, limits);
  expect(bDecision.allowed).toBe(false);
  // Guard A releases → credit freed for Guard B
  qa.release("race-A");
  // Now Guard B should be able to reserve again
  try {
    const bDecision2 = qb.reserve("race-B2", "global", 10, limits);
    expect(bDecision2.allowed).toBe(true);
  } finally {
    if (flag === undefined) delete process.env.RORA_QUOTA_GUARD_ENABLED;
    else process.env.RORA_QUOTA_GUARD_ENABLED = flag;
    qa.close();
    qb.close();
    rmSync(dir, { recursive: true });
  }
});