/**
 * Evolution flywheel: append validated prompt/response pairs to a local JSONL dataset
 * and write-back notes into the Obsidian vault Inbox via the memory adapter.
 */
import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { MemoryProvider } from "../core/contracts";

export interface FlywheelEntry {
  prompt: string;
  response: string;
  planPath?: string;
  privacy?: string;
  ts?: string;
}

const DEFAULT_PATH = join(process.cwd(), "data", "flywheel-dataset.jsonl");

export function recordTrajectory(entry: FlywheelEntry, filePath: string = DEFAULT_PATH): void {
  const dir = join(filePath, "..");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const record = { ts: entry.ts ?? new Date().toISOString(), ...entry };
  appendFileSync(filePath, JSON.stringify(record) + "\n");
}

export async function writeBackMemory(obsidianAdapter: MemoryProvider, note: string): Promise<string> {
  const key = `flywheel-${Date.now()}`;
  await obsidianAdapter.put(key, note, "evolution");
  return key;
}