/**
 * Runner interfaces (Milestone C, Commit 8).
 *
 * Everything the engine touches is injectable so the state machine is testable
 * without network, without spawning commands and without touching a real
 * workspace. Production wiring supplies the concrete guard/verifier/gateway.
 */
import type { VerifyCommand } from "./contract";
import type { FileOp } from "./schemas";

export interface OpContext {
  jobId: string;
  stepId: string;
  signal?: AbortSignal;
}

export interface AppliedOp {
  opId: string;
  path: string;
  /** sha256 of the file content before/after the op (null when absent). */
  preHash: string | null;
  postHash: string | null;
}

export interface WorkspaceGuard {
  /** Throws when the relative path is outside the allowlist or forbidden. */
  assertPathAllowed(relPath: string): void;
  /** Apply ops with staging + durable journal; returns observed hashes. */
  applyOps(ops: FileOp[], ctx: OpContext): Promise<AppliedOp[]>;
  /** Reconcile or roll back journal entries for a job (resume / failure). */
  reconcile(jobId: string): Promise<void>;
  rollback(jobId: string): Promise<void>;
}

export interface VerifyResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** false when the command ran without a demonstrable OS sandbox. */
  isolated: boolean;
  /** Set when the verifier refused to run (fail-closed reasons). */
  blockedReason?: string;
  /** "unknown" when the command ran without a demonstrated egress boundary. */
  egressBoundary?: "loopback_only" | "unknown" | null;
}

export interface CommandVerifier {
  /** "strict_os_sandbox" (fail-closed) or "trusted_local_host" (opt-in). */
  readonly isolation: "strict_os_sandbox" | "trusted_local_host";
  /** True only when OS-level isolation was demonstrably established. */
  readonly isolated: boolean;
  run(command: VerifyCommand, ctx: { cwd: string; signal?: AbortSignal }): Promise<VerifyResult>;
}

export interface PreflightResult {
  version: string;
  generation: string;
}

export interface GatewayChatRequest {
  sessionId: string;
  prompt: string;
  /** Caller-supplied operation id: the gateway echoes it for reconciliation. */
  opId: string;
  maxMicrousd: number;
  /** Model family to exclude (independent reviewer). */
  excludeFamily?: string;
  signal?: AbortSignal;
}

export interface GatewayUsage {
  microusd: number;
}

export interface GatewayChatResult {
  opId: string;
  content: string;
  usage: GatewayUsage;
}

export interface GatewayClient {
  readonly baseUrl: string;
  /** Read-only pre-check: contract version + active generation. */
  preflight(): Promise<PreflightResult>;
  /** Billable call; MUST refuse when no successful preflight was recorded. */
  chat(req: GatewayChatRequest): Promise<GatewayChatResult>;
  /** Op status lookup used for post-crash recovery (null when unknown/expired). */
  getOp(opId: string): Promise<{ opId: string; state: string } | null>;
}

export type EngineTerminal =
  | "READY_FOR_REVIEW"
  | "BLOCKED"
  | "BUDGET_EXHAUSTED"
  | "TIMEOUT"
  | "ABORTED";

export interface EngineOutcome {
  terminal: EngineTerminal;
  reason: string;
  steps: number;
  spentMicrousd: number;
  /** Set when the terminal is BLOCKED for an uncertain spend. */
  uncertainOpId?: string;
}
