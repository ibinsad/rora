/**
 * EwmaScorer — censored EWMA quality scores per target+version (Commit 10).
 *
 * TTFT (time to first useful delta) and success rate are tracked SEPARATELY:
 * non-stream duration is never mixed into SSE TTFT. Clock is injectable and
 * monotonic. Scores decay toward a neutral prior when idle, so recovery needs
 * no continuous traffic. A cancelled losing hedge is a CENSORED sample, not
 * a failure. Degradation is reported before the circuit breaker's threshold
 * of 3 consecutive failures and never bypasses an open circuit.
 */

export interface EwmaOptions {
  /** Neutral prior: success rate 1.0, TTFT 0 (no penalty until observed). */
  priorSuccess?: number;
  priorTtftMs?: number;
  /** Decay half-life in ms; score relaxes toward the prior over this span. */
  decayMs?: number;
  /** Minimum observed samples before degradation is reported. */
  minSamples?: number;
  /** Success-rate EWMA below which the target is degraded. */
  degradeSuccessBelow?: number;
  nowMs?: () => number;
}

export interface EwmaSample {
  target: string;
  version: string;
  ttftMs?: number | null;
  success?: boolean | null;
  /** True when the attempt was cancelled as a losing hedge: censored, not failed. */
  censored?: boolean;
}

export interface EwmaScore {
  ttftMs: number;
  successRate: number;
  samples: number;
  degraded: boolean;
}

interface State { ttft: number; success: number; samples: number; lastMs: number; }

export class EwmaScorer {
  private censored = 0;
  private readonly states = new Map<string, State>();
  private readonly opts: Required<EwmaOptions>;

  constructor(options: EwmaOptions = {}) {
    this.opts = {
      priorSuccess: options.priorSuccess ?? 1,
      priorTtftMs: options.priorTtftMs ?? 0,
      decayMs: options.decayMs ?? 600_000,
      minSamples: options.minSamples ?? 2,
      degradeSuccessBelow: options.degradeSuccessBelow ?? 0.8,
      nowMs: options.nowMs ?? (() => performance.now()),
    };
  }

  private keyOf(sample: EwmaSample): string { return JSON.stringify([sample.target, sample.version]); }

  record(sample: EwmaSample): void {
    if (sample.censored) { this.censored++; return; }
    const key = this.keyOf(sample);
    const st = this.states.get(key) ?? { ttft: this.opts.priorTtftMs, success: this.opts.priorSuccess, samples: 0, lastMs: this.opts.nowMs() };
    this.decay(st);
    if (sample.ttftMs != null && Number.isFinite(sample.ttftMs) && sample.ttftMs >= 0) {
      st.ttft = 0.5 * st.ttft + 0.5 * sample.ttftMs;
    }
    if (sample.success != null) {
      st.success = 0.5 * st.success + 0.5 * (sample.success ? 1 : 0);
    }
    st.samples += 1;
    st.lastMs = this.opts.nowMs();
    this.states.delete(key);
    this.states.set(key, st);
    if (this.states.size > 1024) this.states.delete(this.states.keys().next().value!);
  }

  private decay(st: State): void {
    const dt = Math.max(0, this.opts.nowMs() - st.lastMs);
    if (dt <= 0) return;
    const alpha = Math.exp(-dt / this.opts.decayMs);
    st.ttft = this.opts.priorTtftMs + (st.ttft - this.opts.priorTtftMs) * alpha;
    st.success = this.opts.priorSuccess + (st.success - this.opts.priorSuccess) * alpha;
  }

  score(target: string, version: string): EwmaScore {
    const stored = this.states.get(this.keyOf({ target, version }));
    const st = stored && { ...stored };
    if (!st) return { ttftMs: this.opts.priorTtftMs, successRate: this.opts.priorSuccess, samples: 0, degraded: false };
    this.decay(st);
    return {
      ttftMs: st.ttft,
      successRate: st.success,
      samples: st.samples,
      degraded: st.samples >= this.opts.minSamples && st.success < this.opts.degradeSuccessBelow,
    };
  }

  stats() { return { targets: this.states.size, censored: this.censored }; }

  /** Read-only snapshot of observed target+version pairs for GET /v1/telemetry (Commit 13). */
  entries(): Array<EwmaScore & { target: string; version: string }> {
    const out: Array<EwmaScore & { target: string; version: string }> = [];
    for (const [key] of this.states) {
      const [target, version] = JSON.parse(key) as [string, string];
      out.push({ target, version, ...this.score(target, version) });
    }
    return out;
  }
}