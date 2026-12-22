/**
 * RORA core contracts — hexagonal architecture boundary.
 * src/core/ contains pure logic only; every implementation lives in src/adapters/.
 */

export interface MemoryProvider {
  readonly name: string;
  /** Store a memory record under the given scope (e.g. "session", "user"). */
  put(key: string, value: unknown, scope?: string): Promise<void>;
  /** Retrieve one or all records by key prefix. */
  get(key: string, scope?: string): Promise<unknown | null>;
  /** List keys under a scope. */
  list(scope?: string): Promise<string[]>;
}

export interface ExecutionEngine {
  readonly name: string;
  /** Execute a single harness/tool step and return its output text. */
  run(step: EngineStep, signal?: AbortSignal): Promise<EngineResult>;
}

export interface EngineStep {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  timeout_ms: number;
}

export interface EngineResult {
  step_id: string;
  ok: boolean;
  output?: unknown;
  error?: string;
}

export interface Verifier {
  readonly name: string;
  /** Deterministic or semantic check of a result payload. */
  verify(payload: unknown, policy: Record<string, unknown>): Promise<VerifierResult>;
}

export interface VerifierResult {
  ok: boolean;
  score: number;
  reason?: string;
}

export interface QueuePublisher {
  /** Publish a job to the async worker queue (evolution/radar). */
  publish(queue: string, payload: Record<string, unknown>): Promise<void>;
  /** Subscribe to completed jobs. */
  subscribe(queue: string, handler: (payload: Record<string, unknown>) => void): Promise<void>;
}

/** Director mode: off | learning (pause on lessons) | autonomous (pause below min confidence). */
export type DirectorMode = "off" | "learning" | "autonomous";

/** A learned lesson that can trigger a HITL pause. */
export interface Lesson {
  id: string;
  trigger: string;
  confidence: number;
  reason: string;
}

export interface HitlDecision {
  pause: boolean;
  reason?: string;
  confidence: number;
}

/** Auto-HITL Supervisor: decides whether a step must pause for human confirmation. */
export interface DirectorSupervisor {
  readonly name: string;
  shouldPause(event: { risk?: string; confidence?: number }): HitlDecision;
}