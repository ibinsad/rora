import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml } from "yaml";
import type { DirectorMode, DirectorSupervisor, HitlDecision, Lesson } from "../contracts";
import type { HitlSessionStore } from "./hitl-store";

export interface DirectorLesson extends Lesson {
  enabled: boolean;
  risk_level: "low" | "medium" | "high";
}

export interface SweepDecision {
  session_id: string;
  action: "none" | "proposal" | "auto_resolved";
  lesson_id?: string;
  reason: string;
}

/**
 * Director (Auto-HITL Supervisor) — operational implementation.
 *
 * Evaluates whether a step must pause for human confirmation against learned
 * lessons, according to the configured mode:
 * - off: never pauses.
 * - learning: pauses whenever a lesson matches the event risk.
 * - autonomous: pauses only when the best matched lesson confidence is below
 *   minConfidenceAutonomous.
 *
 * Adds YAML lesson persistence, per-lesson `enabled` toggling and
 * `sweepPending` over a HitlSessionStore.
 */
export class LocalDirectorSupervisor implements DirectorSupervisor {
  readonly name = "director";

  constructor(
    private mode: DirectorMode,
    private lessons: DirectorLesson[] = [],
    private readonly minConfidenceAutonomous = 0.85,
  ) {}

  getMode(): DirectorMode {
    return this.mode;
  }

  setMode(mode: DirectorMode): void {
    this.mode = mode;
  }

  getLessons(): DirectorLesson[] {
    return [...this.lessons];
  }

  setLessons(lessons: DirectorLesson[]): void {
    this.lessons = lessons;
  }

  upsertLesson(lesson: DirectorLesson): DirectorLesson {
    const idx = this.lessons.findIndex((l) => l.id === lesson.id);
    if (idx >= 0) this.lessons[idx] = lesson;
    else this.lessons.push(lesson);
    return lesson;
  }

  loadLessons(path: string): void {
    if (!existsSync(path)) return;
    const raw = parseYaml(readFileSync(path, "utf-8")) as { lessons?: DirectorLesson[] };
    this.lessons = (raw.lessons ?? []).map((l) => ({ ...l, enabled: l.enabled !== false }));
  }

  saveLessons(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `lessons:\n${this.lessons.map((l) => YAML_LESSON(l)).join("")}`, "utf-8");
  }

  shouldPause(event: { risk?: string; confidence?: number }): HitlDecision {
    if (this.mode === "off") return { pause: false, confidence: 1 };
    const matched = this.lessons.filter((l) => l.enabled !== false && event.risk !== undefined && l.trigger === event.risk);
    if (matched.length === 0) return { pause: false, confidence: event.confidence ?? 1 };
    const best = matched.reduce((a, b) => (b.confidence >= a.confidence ? b : a));
    if (this.mode === "autonomous") {
      return best.confidence >= this.minConfidenceAutonomous
        ? { pause: false, confidence: best.confidence }
        : { pause: true, reason: best.reason, confidence: best.confidence };
    }
    return { pause: true, reason: best.reason, confidence: best.confidence };
  }

  /** Scan pending HITL pauses and act per mode. Returns the decision report. */
  sweepPending(store: HitlSessionStore): SweepDecision[] {
    const decisions: SweepDecision[] = [];
    for (const session of store.list({ status: "pending" })) {
      if (this.mode === "off") {
        decisions.push({ session_id: session.id, action: "none", reason: "director mode off" });
        continue;
      }
      const matched = this.lessons.filter((l) => l.enabled !== false && l.trigger === session.risk_level + ":" + session.reason);
      const best = matched.length > 0 ? matched.reduce((a, b) => (b.confidence >= a.confidence ? b : a)) : undefined;
      if (this.mode === "learning") {
        decisions.push({
          session_id: session.id,
          action: "proposal",
          lesson_id: best?.id,
          reason: best ? `proposed lesson ${best.id} (confidence ${best.confidence})` : "no matching lesson",
        });
        continue;
      }
      if (best && best.confidence >= this.minConfidenceAutonomous && session.risk_level !== "high") {
        store.resolve(session.id, { status: "auto_resolved", resolution: best.reason, resolved_by: "director" });
        decisions.push({ session_id: session.id, action: "auto_resolved", lesson_id: best.id, reason: best.reason });
      } else {
        decisions.push({ session_id: session.id, action: "none", reason: best ? "below confidence or high risk" : "no matching lesson" });
      }
    }
    return decisions;
  }
}

function YAML_LESSON(l: DirectorLesson): string {
  return `  - id: ${l.id}\n    trigger: ${l.trigger}\n    confidence: ${l.confidence}\n    reason: ${l.reason}\n    enabled: ${l.enabled}\n    risk_level: ${l.risk_level}\n`;
}

/** One-shot director sweep over a store; loads lessons first when a path is given. */
export function runDirectorSweepOnce(deps: {
  store: HitlSessionStore;
  director: LocalDirectorSupervisor;
  lessonsPath?: string;
}): SweepDecision[] {
  if (deps.lessonsPath) deps.director.loadLessons(deps.lessonsPath);
  return deps.director.sweepPending(deps.store);
}