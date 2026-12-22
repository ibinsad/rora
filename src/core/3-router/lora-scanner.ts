import { readdir, mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";

const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? "http://127.0.0.1:1234";
const HF_API = "https://huggingface.co/api/models";
const MAX_ADAPTER_BYTES = 500 * 1024 * 1024; // 500 MB

/** Resolve the adapter cache from the current working directory at call time. */
function loraCacheDir(): string {
  return join(process.cwd(), ".loras");
}

export interface LocalModel { id: string; object?: string }

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** List models available in the local LM Studio instance. */
export async function scanLocalModels(): Promise<LocalModel[]> {
  const data = await fetchJson<{ data: LocalModel[] }>(`${LMSTUDIO_URL}/v1/models`);
  return data?.data ?? [];
}

/** Extract the family keyword from a model ID (first hyphen segment, e.g. "qwen2.5"). */
export function extractFamilyKeyword(modelId: string): string {
  const family = modelId.split("-")[0];
  return family && family.length > 0 ? family : "unknown";
}

/** Search HuggingFace for LoRA adapters matching a family keyword. */
export async function findAdaptersForKeyword(keyword: string): Promise<Array<{ repo_id: string; url: string }>> {
  const url = `${HF_API}?search=${encodeURIComponent(keyword)}&filter=adapter&sort=downloads&limit=10`;
  const data = await fetchJson<Array<{ id: string; downloads: number }>>(url);
  return (data ?? [])
    .filter((m) => typeof m.id === "string" && m.id.includes("/"))
    .map((m) => ({
      repo_id: m.id,
      url: `https://huggingface.co/${m.id}/resolve/main/adapter_model.safetensors`,
    }));
}

export interface CachedAdapter {
  repo_id: string;
  path: string;
  bytes: number;
}

/** List adapters already cached under <cwd>/.loras without any network call. */
export async function scanLocalAdapters(): Promise<CachedAdapter[]> {
  const root = loraCacheDir();
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const adapters: CachedAdapter[] = [];
  for (const entry of entries) {
    const file = join(root, entry, "adapter_model.safetensors");
    let size: number | null = null;
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0) size = info.size;
    } catch {
      continue;
    }
    if (size === null) continue;
    adapters.push({ repo_id: entry.split("__").join("/"), path: file, bytes: size });
  }
  return adapters;
}

/** Hostnames that count as local: loopback addresses and localhost. */
function isLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost" || h.startsWith("127.");
}

function sanitizeRepoId(repoId: string): string {
  return repoId.replace(/[\\/\\]/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** Validate a repo_id and return its sanitized form, or null if invalid. */
function validateRepoId(repoId: string): string | null {
  for (const segment of repoId.split(/[\\/\\]/)) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  const sanitized = sanitizeRepoId(repoId);
  return sanitized.length > 0 ? sanitized : null;
}

export interface DownloadSuccess { ok: true; repo_id: string; path: string; bytes: number }
export interface DownloadFailure { ok: false; error: string }
export type DownloadResult = DownloadSuccess | DownloadFailure;

/**
 * True only for loopback hosts. Any other host (or a malformed URL) is
 * rejected so local-only verification never depends on Hugging Face or any
 * other external service.
 */
function isLoopbackUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Download a LoRA adapter from an explicitly provided local loopback URL.
 * Remote hosts are rejected before any request is made, so verification never
 * depends on Hugging Face or other external services.
 */
export async function downloadAdapter(repoId: string, url: string): Promise<DownloadResult> {
  if (!repoId || !url) {
    return { ok: false, error: "repo_id and url are required" };
  }
  const safeRepoId = validateRepoId(repoId);
  if (safeRepoId === null) {
    return { ok: false, error: "invalid repo_id" };
  }
  if (!isLoopbackUrl(url)) {
    return { ok: false, error: "only local HTTP(S) URLs are allowed; non-loopback sources are rejected" };
  }

  const dir = join(loraCacheDir(), safeRepoId);
  await mkdir(dir, { recursive: true });
  const dest = join(dir, "adapter_model.safetensors");

  const res = await fetch(url);
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  const declaredLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ADAPTER_BYTES) {
    return { ok: false, error: `Adapter exceeds ${MAX_ADAPTER_BYTES} byte cap` };
  }
  const buffer = await res.arrayBuffer();
  if (buffer.byteLength > MAX_ADAPTER_BYTES) {
    return { ok: false, error: `Adapter exceeds ${MAX_ADAPTER_BYTES} byte cap` };
  }

  await writeFile(dest, new Uint8Array(buffer));
  return { ok: true, repo_id: repoId, path: dest, bytes: buffer.byteLength };
}

/** Check if a cached adapter file exists for a given repo ID. */
export function hasCachedAdapter(repoId: string): boolean {
  const dir = join(loraCacheDir(), sanitizeRepoId(repoId));
  return existsSync(join(dir, "adapter_model.safetensors"));
}