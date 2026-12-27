/**
 * GpuGuard — read-only nvidia-smi poller for the v0.6 router (Blocco 1 + Blocco 4).
 *
 * Contract:
 * - Async poller with in-flight mutex, .unref() timer, .stop() teardown.
 * - Synchronous getSnapshot() overwritten in place (no array growth).
 * - Windows-safe CSV parsing: CRLF, empty compute-apps stdout, [N/A]/[Not Supported] never yield NaN.
 * - LM Studio residency false-positive guard: whitelisted process basenames never force BUSY.
 * - Hysteresis: external compute proc > threshold => BUSY in 1 sample; util/vram/temp thresholds
 *   need 2 consecutive samples; BUSY -> IDLE needs 3 consecutive clean samples.
 * - Error/timeout/missing nvidia-smi => UNKNOWN, never crash.
 * - Blocco 4: monotonicMs timestamp (performance.now, never Date.now) + ttlMs with
 *   isStale/effectiveState/staleReason computed synchronously at read time.
 *   nowFn and ttlMs are injectable for deterministic tests (no sleep).
 */

export type GpuState = "IDLE" | "BUSY" | "UNKNOWN";

export interface GpuComputeProc {
  pid: string;
  name: string;
  usedMemoryMb: number | null;
}

export interface GpuSnapshotCore {
  state: GpuState;
  gpuIndex: string | null;
  utilPct: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  vramFreeMb: number | null;
  tempC: number | null;
  externalComputeProcs: GpuComputeProc[];
  reason: string;
  updatedAt: number;
  monotonicMs: number | null;
  localAllowed: boolean;
}

export interface GpuSnapshot extends GpuSnapshotCore {
  /** true solo quando monotonicMs !== null e (nowFn() - monotonicMs) > ttlMs. */
  isStale: boolean;
  /** "UNKNOWN" se isStale, altrimenti lo stato campionato. */
  effectiveState: GpuState;
  /** "gpu_stale" | "gpu_unknown" | null */
  staleReason: "gpu_stale" | "gpu_unknown" | null;
}

export type GpuRunner = (kind: "gpu" | "apps") => Promise<string>;

export interface GpuGuardConfig {
  gpuIndex?: string;
  busyUtilPct?: number;
  extProcMb?: number;
  allowedProcs?: string[];
  unknownPolicy?: "allow_local" | "fallback_free";
  intervalMs?: number;
  cmdTimeoutMs?: number;
  /** TTL dello snapshot in ms (default = 3 * intervalMs, validato > 0). */
  ttlMs?: number;
  /** Clock monotono iniettabile (default = () => performance.now()). */
  nowFn?: () => number;
}

const DEFAULT_WHITELIST = ["lm studio", "lms", "llama-server", "ollama", "ollama_llama_server"];
const NA = /^\[(N\/A|Not Supported)\]$/i;

function num(s: string | undefined): number | null {
  const t = (s ?? "").trim();
  if (t === "" || NA.test(t) || t === "N/A") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function basename(name: string): string {
  const cut = name.replace(/\\/g, "/").split("/").pop() ?? name;
  return cut.replace(/\.exe$/i, "").trim().toLowerCase();
}

export class GpuGuard {
  private readonly cfg: {
    gpuIndex: string;
    busyUtilPct: number;
    extProcMb: number;
    allowedProcs: string[];
    unknownPolicy: "allow_local" | "fallback_free";
    intervalMs: number;
    cmdTimeoutMs: number;
    ttlMs: number;
  };
  private readonly nowFn: () => number;
  private readonly runner: GpuRunner;
  private readonly snap: GpuSnapshotCore;
  private busyStreak = 0;
  private idleStreak = 0;
  private latchedUnknown = false;
  private inFlight = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(config: GpuGuardConfig = {}, runner: GpuRunner = defaultRunner) {
    const env = process.env;
    const intervalMs = config.intervalMs ?? num(env.RORA_RESCAN_INTERVAL_MS ?? "") ?? 2500;
    const rawTtl = config.ttlMs ?? num(env.RORA_GPU_GUARD_TTL_MS ?? "") ?? 0;
    const ttlMs = rawTtl > 0 ? rawTtl : 3 * intervalMs;
    this.cfg = {
      gpuIndex: config.gpuIndex ?? env.RORA_GPU_INDEX ?? "0",
      busyUtilPct: config.busyUtilPct ?? num(env.RORA_GPU_BUSY_UTIL_PCT ?? "") ?? 75,
      extProcMb: config.extProcMb ?? num(env.RORA_GPU_EXT_PROC_MB ?? "") ?? 300,
      allowedProcs:
        config.allowedProcs ??
        (env.RORA_GPU_ALLOWED_PROCS ? env.RORA_GPU_ALLOWED_PROCS.split(",").map((s) => s.trim().toLowerCase()) : DEFAULT_WHITELIST),
      unknownPolicy: config.unknownPolicy ?? (env.RORA_GPU_UNKNOWN_POLICY === "fallback_free" ? "fallback_free" : "allow_local"),
      intervalMs,
      cmdTimeoutMs: config.cmdTimeoutMs ?? 1500,
      ttlMs,
    };
    this.nowFn = config.nowFn ?? (() => performance.now());
    this.runner = runner;
    this.snap = {
      state: "UNKNOWN",
      gpuIndex: null,
      utilPct: null,
      vramUsedMb: null,
      vramTotalMb: null,
      vramFreeMb: null,
      tempC: null,
      externalComputeProcs: [],
      reason: "init",
      updatedAt: 0,
      monotonicMs: null,
      localAllowed: false,
    };
  }

  getSnapshot(): GpuSnapshot {
    const s = this.snap;
    const now = this.nowFn();
    // elapsed=0 se now < monotonicMs (clock skew): mai stale per salti all'indietro.
    const elapsed = s.monotonicMs === null ? 0 : Math.max(0, now - s.monotonicMs);
    const isStale = s.monotonicMs !== null && elapsed > this.cfg.ttlMs;
    const effectiveState: GpuState = isStale ? "UNKNOWN" : s.state;
    let staleReason: GpuSnapshot["staleReason"] = null;
    if (isStale) staleReason = "gpu_stale";
    else if (s.monotonicMs === null || s.state === "UNKNOWN") staleReason = "gpu_unknown";
    return { ...s, isStale, effectiveState, staleReason };
  }

  async poll(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const [gpuOut, appsOut] = await Promise.all([this.runner("gpu"), this.runner("apps")]);
      this.apply(gpuOut, appsOut);
    } catch {
      this.markUnknown("poller_error");
    } finally {
      // Ogni tentativo di poll aggiorna il clock monotono: se il daemon si
      // blocca (nessun poll per ttlMs) lo snapshot diventa stale.
      this.snap.monotonicMs = this.nowFn();
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.cfg.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private markUnknown(reason: string): void {
    const s = this.snap;
    s.state = "UNKNOWN";
    s.reason = reason;
    s.updatedAt = Date.now();
    s.localAllowed = false;
    this.busyStreak = 0;
    this.idleStreak = 0;
    this.latchedUnknown = true;
  }

  private apply(gpuOut: string, appsOut: string): void {
    const gpuLine = gpuOut.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "")[0] ?? "";
    if (gpuLine === "") {
      this.markUnknown("gpu_query_empty");
      return;
    }
    const f = gpuLine.split(",");
    const s = this.snap;
    s.gpuIndex = f[0]?.trim() ?? null;
    s.utilPct = num(f[2]);
    s.vramUsedMb = num(f[3]);
    s.vramTotalMb = num(f[4]);
    s.vramFreeMb = s.vramUsedMb != null && s.vramTotalMb != null ? s.vramTotalMb - s.vramUsedMb : null;
    s.tempC = num(f[5]);
    s.updatedAt = Date.now();

    const procs: GpuComputeProc[] = [];
    for (const line of appsOut.split(/\r?\n/)) {
      const t = line.trim();
      if (t === "") continue;
      const p = t.split(",");
      if (p.length >= 4) procs.push({ pid: p[1].trim(), name: p[2].trim(), usedMemoryMb: num(p[3]) });
      else if (p.length === 3) procs.push({ pid: p[0].trim(), name: p[1].trim(), usedMemoryMb: num(p[2]) });
    }
    s.externalComputeProcs = procs;

    const ext = procs.filter((p) => !this.cfg.allowedProcs.includes(basename(p.name)));
    const util = s.utilPct;
    const immediateBusy = ext.some(
      (p) => (p.usedMemoryMb != null && p.usedMemoryMb > this.cfg.extProcMb) || (p.usedMemoryMb == null && util != null && util >= 25),
    );
    const thresholdBusy =
      (util != null && util >= this.cfg.busyUtilPct) ||
      (s.vramFreeMb != null && s.vramFreeMb < 512 && util != null && util >= 30) ||
      (s.tempC != null && s.tempC >= 88);

    if (immediateBusy) {
      this.busyStreak = 1;
      this.idleStreak = 0;
      s.state = "BUSY";
      s.reason = "external_compute_proc";
    } else if (thresholdBusy) {
      this.busyStreak += 1;
      this.idleStreak = 0;
      if (this.busyStreak >= 2) {
        s.state = "BUSY";
        s.reason = "util_threshold";
      }
    } else {
      this.busyStreak = 0;
      this.idleStreak += 1;
      if (s.state === "UNKNOWN" && !this.latchedUnknown) {
        s.state = "IDLE";
        s.reason = "first_clean";
      } else if (s.state === "BUSY" || s.state === "UNKNOWN") {
        if (this.idleStreak >= 3) {
          s.state = "IDLE";
          s.reason = "cooldown";
        } else {
          s.state = "BUSY";
          s.reason = "cooldown_pending";
        }
      }
    }
    s.localAllowed = s.state === "IDLE";
  }
}

async function defaultRunner(kind: "gpu" | "apps"): Promise<string> {
  const args =
    kind === "gpu"
      ? ["--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"]
      : ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"];
  const proc = Bun.spawn(["nvidia-smi", ...args], { stdout: "pipe", stderr: "pipe" });
  const killer = setTimeout(() => proc.kill(), 1500);
  const out = await new Response(proc.stdout).text();
  clearTimeout(killer);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`nvidia-smi exit ${code}`);
  return out;
}
