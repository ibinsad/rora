/**
 * SSE hedging (Commit 10, `hedge_after_ms`, off by default).
 *
 * A second physical attempt is allowed ONLY when both destinations are
 * distinct and billed as `free`. `included`, `payg`, T1, `local_only`,
 * sensitive data and requests with side effects are never duplicated.
 *
 * At most ONE second attempt per request. A single arbiter decides at the
 * first committable event: a client abort always wins, otherwise the first
 * committable event wins and ties resolve deterministically in favour of the
 * primary. The loser is cancelled with bounded cleanup and contributes ZERO
 * bytes downstream.
 *
 * Transport and budget admission are supplied by the dispatcher.
 */

export type HedgeDenial =
  | "disabled"
  | "not_stream"
  | "billing_not_free"
  | "targets_not_distinct"
  | "privacy_restricted"
  | "local_only"
  | "sensitive_data"
  | "side_effects"
  | "no_budget";

export interface HedgeEligibility {
  /** `routing.optimizations.hedge_after_ms`; 0 (default) disables hedging. */
  hedgeAfterMs: number;
  stream: boolean;
  /** Billing class of every candidate destination (primary + hedge). */
  billing: readonly string[];
  /** True only when primary and hedge are two distinct destinations. */
  distinctTargets: boolean;
  privacy: string;
  localOnly: boolean;
  /** Vault/redact-class content: never duplicated. */
  sensitive: boolean;
  /** Request can trigger actions with effects: never duplicated. */
  sideEffects: boolean;
  /** Remaining physical attempts in the shared dispatch budget. */
  attemptsRemaining: number;
}

export interface HedgeDecision {
  eligible: boolean;
  reason: HedgeDenial | null;
  /** Delay before the second attempt starts; 0 when ineligible. */
  afterMs: number;
}

export function hedgeEligible(input: HedgeEligibility): HedgeDecision {
  const no = (reason: HedgeDenial): HedgeDecision => ({ eligible: false, reason, afterMs: 0 });
  if (!Number.isFinite(input.hedgeAfterMs) || input.hedgeAfterMs <= 0) return no("disabled");
  if (!input.stream) return no("not_stream");
  if (!input.distinctTargets) return no("targets_not_distinct");
  if (input.localOnly) return no("local_only");
  if (input.sensitive) return no("sensitive_data");
  if (input.sideEffects) return no("side_effects");
  if (input.privacy !== "passthrough") return no("privacy_restricted");
  if (input.billing.length < 2 || !input.billing.every((b) => b === "free")) return no("billing_not_free");
  if (input.attemptsRemaining < 1) return no("no_budget");
  return { eligible: true, reason: null, afterMs: Math.max(1, Math.floor(input.hedgeAfterMs)) };
}

export type HedgeLeg = "primary" | "hedge";

/** A committable event observed on one leg. */
export interface HedgeObservation {
  leg: HedgeLeg;
  /** Monotonic timestamp of the event that makes this leg committable. */
  atMs: number;
  /** Bounded size of the payload that would be forwarded (bytes). */
  bytes: number;
}

export type HedgeOutcome = { winner: HedgeLeg | "abort"; loser: HedgeLeg | null };

/**
 * Single arbiter. The first committable event wins; a client abort preempts
 * everything; a tie resolves deterministically in favour of the primary.
 * The loser is reported so the caller can cancel it with zero bytes emitted.
 */
export function hedgeArbiter(observations: readonly HedgeObservation[], clientAborted = false): HedgeOutcome {
  if (clientAborted) return { winner: "abort", loser: null };
  const committable = observations.filter((o) => o.bytes > 0);
  if (!committable.length) return { winner: "abort", loser: null };
  let best = committable[0]!;
  for (const candidate of committable.slice(1)) {
    if (candidate.atMs < best.atMs) best = candidate;
    else if (candidate.atMs === best.atMs && candidate.leg === "primary" && best.leg !== "primary") best = candidate;
  }
  return { winner: best.leg, loser: best.leg === "primary" ? "hedge" : "primary" };
}

export function raceSseHedge<T>(options: {
  delayMs: number;
  signal: AbortSignal;
  start: (leg: HedgeLeg) => Promise<T> | null;
  cancel: (leg: HedgeLeg) => void;
  onFailure: (leg: HedgeLeg, error: unknown) => void;
}): Promise<T> {
  const { delayMs, signal, start, cancel, onFailure } = options;
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const observations: HedgeObservation[] = [];
    const values = new Map<HedgeLeg, T>();
    const failures = new Map<HedgeLeg, unknown>();
    let hedgeSettled = false, closed = false;
    let launch: ReturnType<typeof setTimeout>;
    let decision: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      closed = true;
      clearTimeout(launch);
      clearTimeout(decision);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      finish();
      cancel('primary');
      cancel('hedge');
      reject(signal.reason);
    };
    const decide = () => {
      decision = undefined;
      if (closed) return;
      if (signal.aborted) { abort(); return; }
      const { winner, loser } = hedgeArbiter(observations);
      if (winner !== 'abort') {
        finish();
        if (loser) cancel(loser);
        for (const [leg, error] of failures) onFailure(leg, error);
        resolve(values.get(winner)!);
      } else if (failures.has('primary') && hedgeSettled) {
        finish();
        cancel('primary');
        cancel('hedge');
        if (failures.has('hedge')) onFailure('hedge', failures.get('hedge'));
        reject(failures.get('primary'));
      }
    };
    const schedule = () => { if (!closed && decision === undefined) decision = setTimeout(decide, 0); };
    const run = (leg: HedgeLeg) => {
      const failed = (error: unknown) => {
        if (closed) return;
        failures.set(leg, error);
        if (leg === 'hedge') hedgeSettled = true;
        schedule();
      };
      try {
        const attempt = start(leg);
        if (attempt === null) { hedgeSettled = true; schedule(); return; }
        void attempt.then(value => {
          if (closed) return;
          values.set(leg, value);
          observations.push({ leg, atMs: performance.now(), bytes: 1 });
          schedule();
        }, failed);
      } catch (error) { failed(error); }
    };
    launch = setTimeout(() => {
      if (observations.length || signal.aborted) { decide(); return; }
      run('hedge');
    }, delayMs);
    signal.addEventListener('abort', abort, { once: true });
    run('primary');
  });
}
