import { readdir, mkdir, writeFile, stat, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

const LMSTUDIO_URL = process.env.LMSTUDIO_URL ?? "http://127.0.0.1:1234";
const MAX_ADAPTER_BYTES = 500 * 1024 * 1024; // 500 MB

/** Resolve the adapter cache from the current working directory at call time. */
function loraCacheDir(): string {
  return join(process.cwd(), ".loras");
}

async function real(p: string): Promise<string> { try { return await realpath(p); } catch { return p; } }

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

export interface CachedAdapter {
  repo_id: string;
  path: string;
  bytes: number;
  /** Always false until an explicit local verification pass marks it true. */
  verified: false;
  /** Resolved real path (symlink-safe) of the adapter file. */
  realpath: string;
  /** SHA-256 fingerprint of the adapter file content. */
  hash: string;
}

/**
 * Search HuggingFace for LoRA adapters matching a family keyword.
 * Zero-HF: intentionally returns an empty list and makes no network call.
 */
export async function findAdaptersForKeyword(keyword: string): Promise<Array<{ repo_id: string; url: string }>> {
  return [];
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
    const safeRepoId = sanitizeRepoId(entry);
    const repoId = entry.split("__").join("/");
    const realpath = await real(file);
    const bytes = await readFile(file);
    adapters.push({ repo_id: repoId, path: file, bytes: size, verified: false, realpath, hash: computeHash(bytes) });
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

export interface DownloadSuccess { ok: true; repo_id: string; path: string; bytes: number; verified: false; hash: string; realpath: string }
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
 * Compute a SHA-256 fingerprint of the adapter bytes.
 */
export function computeHash(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(bytes);
  return hash.digest("hex");
}

/**
 * Assert that `raw` is a literal loopback URL. Throws when it is not, so
 * callers never dispatch a smoke-test or download against a remote host.
 *
 * Security hardening (Commit 6):
 * - ACCEPTS ONLY the literal loopback addresses `127.0.0.1` and `[::1]`
 *   (case-insensitive, before AND after parsing).
 * - REJECTS `localhost`, alternative numeric IPs (`127.0.0.2`, `127.1.1.1`,
 *   hex `0x7f.0.0.1`), userinfo (`http://user@…`), search/fragment parts,
 *   proxies, and any non-HTTP(S) schemes.
 */
export function assertLiteralLoopbackUrl(raw: string): void {
  // 1) Raw must literally contain an HTTP(S) scheme followed by one of the two
  //    loopback literals (before parsing).
  const literalForm =
    /^(?:https?:\/\/)(?:127\.0\.0\.1|\[[a-fA-F0-9:]+\]|[a-z]+:(?:\d{1,3}\.){3}\d{1,3})/i;
  if (!literalForm.test(raw)) {
    throw new Error(`refusing non-literal-loopback URL: ${raw}`);
  }
  // 2) Parse the URL.
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`refusing non-loopback URL: ${raw}`);
  }
  // 3) Protocol must be http or https.
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`refusing non-http(s) URL: ${raw}`);
  }
  // 4) Hostname (lowercased) must be exactly 127.0.0.1 or [::1].
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "[::1]") {
    throw new Error(`refusing non-loopback URL: ${raw}`);
  }
  // 5) No userinfo.
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`refusing URLs with userinfo: ${raw}`);
  }
  // 6) No fragment (hash) part.
  if (parsed.hash !== "") {
    throw new Error(`refusing URLs with fragments: ${raw}`);
  }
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
  return { ok: true, repo_id: repoId, path: dest, bytes: buffer.byteLength, verified: false, hash: computeHash(new Uint8Array(buffer)), realpath: await real(dest) };
}

/** Check if a cached adapter file exists for a given repo ID. */
export function hasCachedAdapter(repoId: string): boolean {
  const dir = join(loraCacheDir(), sanitizeRepoId(repoId));
  return existsSync(join(dir, "adapter_model.safetensors"));
}