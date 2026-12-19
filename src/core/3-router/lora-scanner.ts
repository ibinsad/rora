/**
 * LoRA auto-download scanner — discovers local models (LM Studio API + on-disk
 * GGUF/safetensors), queries HuggingFace Hub for matching LoRA adapters, and
 * downloads them to a local cache dir on demand.
 *
 * Design principle: local detection first, remote download only as fallback.
 * Never auto-unload active models; never hardcode machine-specific paths.
 */
import { readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listModels } from "./lmstudio";

export interface LocalModel {
  source: "lmstudio" | "disk";
  id: string;
  path?: string; // for disk-scanned models
}

export interface AdapterCandidate {
  repo_id: string;
  base_model: string;
  downloads: number;
  url: string;
}

const HF_API = "https://huggingface.co/api/models";
const LORA_CACHE_DIR = join(process.cwd(), ".loras");

/** Scan LM Studio API + local disk for available models. */
export async function scanLocalModels(): Promise<LocalModel[]> {
  const results: LocalModel[] = [];

  // 1. LM Studio API (dynamic, may be unreachable)
  try {
    const lm = await listModels();
    for (const m of lm) {
      results.push({ source: "lmstudio", id: m.id });
    }
  } catch {
    // LM Studio unreachable; continue with disk scan.
  }

  // 2. Disk scan: LM Studio models dir + Ollama blobs (best-effort, no crash)
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const lmStudioDir = join(home, ".lmstudio", "models");
  const ollamaDir = join(home, ".ollama", "models", "blobs");

  for (const dir of [lmStudioDir, ollamaDir]) {
    if (!existsSync(dir)) continue;
    try {
      const files = readdirSync(dir, { recursive: true }) as string[];
      for (const f of files) {
        if (typeof f === "string" && (f.endsWith(".gguf") || f.endsWith(".safetensors"))) {
          results.push({ source: "disk", id: f, path: join(dir, f) });
        }
      }
    } catch {
      // Permission or path error; skip silently.
    }
  }

  return results;
}

/** Query HuggingFace Hub for LoRA adapters matching a base model family keyword. */
export async function findAdaptersForKeyword(keyword: string): Promise<AdapterCandidate[]> {
  try {
    const res = await fetch(`${HF_API}?filter=adapter&search=${encodeURIComponent(keyword)}&sort=downloads&direction=-1&limit=5`);
    if (!res.ok) return [];
    const data = (await res.json()) as { id?: string; downloads?: number }[];
    return data
      .filter((m) => m.id && m.id.includes("/"))
      .map((m) => ({
        repo_id: m.id!,
        base_model: keyword,
        downloads: m.downloads ?? 0,
        url: `https://huggingface.co/${m.id}/resolve/main/adapter_model.safetensors`,
      }));
  } catch {
    return [];
  }
}

/** Download a single adapter file to the local cache dir. */
export async function downloadAdapter(repoId: string, url: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());

    // Cap at 500 MB to avoid filling disk.
    if (buf.length > 500 * 1024 * 1024) {
      return { ok: false, error: "Adapter exceeds 500 MB cap" };
    }

    const dir = join(LORA_CACHE_DIR, repoId.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "adapter_model.safetensors");
    writeFileSync(path, buf);
    return { ok: true, path };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/** Extract a family keyword from a model id for HF search (e.g., "qwen4-35b" -> "qwen3"). */
export function extractFamilyKeyword(modelId: string): string {
  // Heuristic: take the first hyphen-separated segment that looks like a family name.
  const parts = modelId.split(/[-_]/);
  for (const p of parts) {
    if (/^(qwen|llama|mistral|gemma|phi|deepseek)/i.test(p)) return p.toLowerCase();
  }
  return parts[0]?.toLowerCase() ?? modelId;
}