import type { DirectorMode, DirectorSupervisor, HitlDecision, Lesson } from "../contracts";

/**
 * Director (Auto-HITL Supervisor) — stub implementation.
 *
 * Evaluates whether a step must pause for human confirmation against learned
 * lessons, according to the configured mode:
 * - off: never pauses.
 * - learning: pauses whenever a lesson matches the event risk.
 * - autonomous: pauses only when the best matched lesson confidence is below
 *   minConfidenceAutonomous.
 */
export class LocalDirectorSupervisor implements DirectorSupervisor {
  readonly name = "director";

  constructor(
    private readonly mode: DirectorMode,
    private readonly lessons: Lesson[] = [],
    private readonly minConfidenceAutonomous = 0.85,
  ) {}

  shouldPause(event: { risk?: string; confidence?: number }): HitlDecision {
    if (this.mode === "off") return { pause: false, confidence: 1 };
    const matched = this.lessons.filter((l) => event.risk !== undefined && l.trigger === event.risk);
    if (matched.length === 0) return { pause: false, confidence: event.confidence ?? 1 };
    const best = matched.reduce((a, b) => (b.confidence >= a.confidence ? b : a));
    if (this.mode === "autonomous") {
      return best.confidence >= this.minConfidenceAutonomous
        ? { pause: false, confidence: best.confidence }
        : { pause: true, reason: best.reason, confidence: best.confidence };
    }
    return { pause: true, reason: best.reason, confidence: best.confidence };
  }
}