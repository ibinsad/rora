import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { GpuGuard } from "../core/3-router/gpu-guard";
import { ModelInventory, defaultRoutingConfig, loadRoutingConfig, saveRoutingConfigAtomic, type Recommendation, type SystemScan } from "../core/3-router/model-inventory";

export type LocalBackendKind = "ollama" | "lmstudio" | "seppia" | "strata" | "basalt" | "vllm";

export interface ProbeEndpoints {
  ollama: string;
  lmStudio: string;
  seppia: string;
  strata: string;
  basalt: string;
  vllm: string;
  semanticRouter?: string;
  bifrost?: string;
}

export interface DetectedBackendInfo {
  backend: LocalBackendKind;
  baseUrl: string;
  models: string[];
  chatModels: string[];
  requiresAuth?: boolean;
}

export interface DiscoveredAdapter {
  name: string;
  format: "safetensors" | "gguf" | "peft-dir";
  path: string;
}

export interface HardwareProfile {
  cpuCores: number;
  totalRamGb: number;
  recommendedNumCtx: number;
  recommendedMaxTokens: number;
  recommendedQloraRank: number;
  recommendedQuantization: "nf4" | "bf16";
}

export interface ProbeResult {
  detectedBackend: LocalBackendKind | null;
  baseUrl: string | null;
  defaultModel: string | null;
  recommendedSlowModel: string | null;
  semanticRouterReachable: boolean;
  bifrostReachable: boolean;
  port8080Conflict: boolean;
  models: string[];
  chatModels: string[];
  availableBackends: DetectedBackendInfo[];
  discoveredAdapters: DiscoveredAdapter[];
}

export interface SetupOptions {
  dir?: string;
  yes?: boolean;
  json?: boolean;
  detailed?: boolean;
  restore?: boolean;
  endpoints?: Partial<ProbeEndpoints>;
  env?: Record<string, string | undefined>;
  hardware?: Partial<Pick<HardwareProfile, "cpuCores" | "totalRamGb">>;
  timeoutMs?: number;
}

export interface SetupResult {
  ok: true;
  envPath: string;
  backupPath: string | null;
  modelProfilesPath: string;
  hardware: HardwareProfile;
  detected: ProbeResult;
  cloudProviders: string[];
  createdDirs: string[];
  nextCommand: string;
  routingPath: string | null;
  gpu: { state: string; utilPct: number | null; vramUsedMb: number | null; vramTotalMb: number | null };
  lmStudioLoaded: string[];
  omnirouteModels: number;
  omnirouteFree: number;
  recommendations: Recommendation[];
}

export interface RestoreResult {
  ok: true;
  envPath: string;
  restoredFrom: string;
  modelProfilesRestored: boolean;
}

const DEFAULT_ENV_FALLBACK = [
  "HOST=127.0.0.1",
  "PORT=4000",
  "LOCAL_LLM_BACKEND=ollama",
  "OLLAMA_URL=http://localhost:11434",
  "OLLAMA_MODEL=qwen2.5:7b",
  "RORA_SLOW_MODEL=qwen2.5:7b",
  "RORA_LLM_TEMPERATURE=0.2",
  "RORA_LLM_TOP_P=0.9",
  "RORA_LLM_NUM_CTX=16384",
  "RORA_LLM_MAX_TOKENS=2048",
  "OBSIDIAN_VAULT_PATH=./data/vault",
  "DIRECTOR_MODE=learning",
  "# SEMANTIC_ROUTER_URL=http://localhost:8801",
  "# BIFROST_URL=http://localhost:8080",
  "# OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006",
  "# RORA_ADMIN_TOKEN=",
  "# RORA_AUTH_REQUIRED=false",
].join("\n");

const CLOUD_ENV_MAP: ReadonlyArray<readonly [string, string]> = [
  ["OPENAI_API_KEY", "openai"],
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["OPENROUTER_API_KEY", "openrouter"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["GEMINI_API_KEY", "gemini"],
  ["GROQ_API_KEY", "groq"],
  ["XAI_API_KEY", "xai"],
];

const NON_CHAT_MODEL_RE = /(embed|rerank|bge-|mxbai-embed|nomic-embed|snowflake-arctic-embed|whisper|tts|moderation|guard)/i;
const FAST_MODEL_RE = /(?:^|[^0-9])(0\.5b|1\.5b|1b|2b|3b|4b|7b|8b)(?:[^0-9]|$)|(?:^|[^a-z])(mini|nano|haiku|flash|lite|small)(?:[^a-z]|$)/i;
const SLOW_MODEL_RE = /(?:^|[^0-9])(14b|24b|27b|30b|32b|70b|72b)(?:[^0-9]|$)|(?:^|[^a-z])(coder|code|r1|reasoning|think|opus|sonnet|pro)(?:[^a-z]|$)/i;

export function detectHardwareProfile(
  override: Partial<Pick<HardwareProfile, "cpuCores" | "totalRamGb">> = {},
): HardwareProfile {
  const cpuCores = Math.max(1, Math.round(override.cpuCores ?? cpus().length));
  const totalRamGb = Math.max(
    1,
    Math.round(override.totalRamGb ?? totalmem() / (1024 * 1024 * 1024)),
  );

  if (totalRamGb >= 48) {
    return {
      cpuCores,
      totalRamGb,
      recommendedNumCtx: 32768,
      recommendedMaxTokens: 4096,
      recommendedQloraRank: 32,
      recommendedQuantization: "bf16",
    };
  }
  if (totalRamGb >= 24) {
    return {
      cpuCores,
      totalRamGb,
      recommendedNumCtx: 16384,
      recommendedMaxTokens: 2048,
      recommendedQloraRank: 16,
      recommendedQuantization: "nf4",
    };
  }
  return {
    cpuCores,
    totalRamGb,
    recommendedNumCtx: 8192,
    recommendedMaxTokens: 1024,
    recommendedQloraRank: 8,
    recommendedQuantization: "nf4",
  };
}

export function filterChatModels(models: string[]): string[] {
  const chat = models.filter((m) => !NON_CHAT_MODEL_RE.test(m));
  return chat.length > 0 ? chat : models;
}

export function pickFastAndSlowModels(models: string[]): {
  fastModel: string | null;
  slowModel: string | null;
} {
  const chat = filterChatModels(models);
  if (chat.length === 0) return { fastModel: null, slowModel: null };
  if (chat.length === 1) return { fastModel: chat[0] ?? null, slowModel: chat[0] ?? null };

  const fastCandidate = chat.find((m) => FAST_MODEL_RE.test(m)) ?? chat[0] ?? null;
  const slowCandidate =
    chat.find((m) => m !== fastCandidate && SLOW_MODEL_RE.test(m)) ??
    chat.find((m) => m !== fastCandidate) ??
    fastCandidate;

  return { fastModel: fastCandidate, slowModel: slowCandidate };
}

export function detectConfiguredCloudProviders(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const found: string[] = [];
  for (const [envKey, providerName] of CLOUD_ENV_MAP) {
    const val = env[envKey];
    if (typeof val === "string" && val.trim().length > 0) {
      found.push(providerName);
    }
  }
  return found;
}

export function discoverLocalAdapters(lorasDir: string): DiscoveredAdapter[] {
  if (!existsSync(lorasDir)) return [];
  const results: DiscoveredAdapter[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(lorasDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const fullPath = join(lorasDir, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(fullPath);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (
        existsSync(join(fullPath, "adapter_config.json")) ||
        existsSync(join(fullPath, "adapter_model.safetensors"))
      ) {
        results.push({ name: entry, format: "peft-dir", path: fullPath });
      }
      continue;
    }
    const ext = extname(entry).toLowerCase();
    if (ext === ".safetensors") {
      results.push({ name: entry.slice(0, -ext.length), format: "safetensors", path: fullPath });
    } else if (ext === ".gguf") {
      results.push({ name: entry.slice(0, -ext.length), format: "gguf", path: fullPath });
    }
  }
  return results;
}

function extractModelsFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];
  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
        out.push((item as Record<string, unknown>).id as string);
      }
    }
  }
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.name === "string") out.push(rec.name);
        else if (typeof rec.id === "string") out.push(rec.id);
      }
    }
  }
  return out;
}

interface ProbeResponse {
  models: string[] | null;
  serverHeader: string;
  requiresAuth: boolean;
}

async function fetchModelsDetailed(
  url: string,
  timeoutMs: number,
  apiKey?: string,
): Promise<ProbeResponse> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey && apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const serverHeader = (res.headers.get("server") ?? res.headers.get("x-powered-by") ?? "").toLowerCase();
    if (res.status === 401 || res.status === 403) {
      return { models: [], serverHeader, requiresAuth: true };
    }
    if (!res.ok) return { models: null, serverHeader, requiresAuth: false };
    const json: unknown = await res.json();
    return { models: extractModelsFromPayload(json), serverHeader, requiresAuth: false };
  } catch {
    return { models: null, serverHeader: "", requiresAuth: false };
  }
}

async function isUrlReachable(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function probeLocalBackends(
  endpoints: Partial<ProbeEndpoints> = {},
  timeoutMs = 1500,
  env: Record<string, string | undefined> = process.env,
  lorasDir?: string,
): Promise<ProbeResult> {
  const ollama = (endpoints.ollama ?? "http://localhost:11434").replace(/\/+$/, "");
  const lmStudio = (endpoints.lmStudio ?? "http://localhost:1234").replace(/\/+$/, "");
  const seppia = (endpoints.seppia ?? "http://localhost:8003").replace(/\/+$/, "");
  const strata = (endpoints.strata ?? "http://localhost:8080").replace(/\/+$/, "");
  const basalt = (endpoints.basalt ?? strata).replace(/\/+$/, "");
  const vllm = (endpoints.vllm ?? "http://localhost:8000").replace(/\/+$/, "");
  const semanticRouter = (endpoints.semanticRouter ?? env.SEMANTIC_ROUTER_URL)?.replace(/\/+$/, "");
  const bifrost = (endpoints.bifrost ?? env.BIFROST_URL)?.replace(/\/+$/, "");

  const seppiaKey = env.SEPPIA_API_KEY ?? env.LOCAL_LLM_API_KEY;
  const strataKey = env.STRATA_API_KEY ?? env.BASALT_API_KEY ?? env.LOCAL_LLM_API_KEY;
  const sameStrataBasalt = strata === basalt;

  const [
    ollamaV1,
    ollamaTags,
    lmRes,
    seppiaRes,
    strataRes,
    basaltRes,
    vllmRes,
    srHealth,
    srModels,
    bifrostTools,
  ] = await Promise.all([
    fetchModelsDetailed(`${ollama}/v1/models`, timeoutMs),
    fetchModelsDetailed(`${ollama}/api/tags`, timeoutMs),
    fetchModelsDetailed(`${lmStudio}/v1/models`, timeoutMs, env.LMSTUDIO_API_KEY),
    fetchModelsDetailed(`${seppia}/v1/models`, timeoutMs, seppiaKey),
    fetchModelsDetailed(`${strata}/v1/models`, timeoutMs, strataKey),
    sameStrataBasalt
      ? Promise.resolve<ProbeResponse>({ models: null, serverHeader: "", requiresAuth: false })
      : fetchModelsDetailed(`${basalt}/v1/models`, timeoutMs, strataKey),
    fetchModelsDetailed(`${vllm}/v1/models`, timeoutMs, env.VLLM_API_KEY),
    semanticRouter ? isUrlReachable(`${semanticRouter}/health`, timeoutMs) : Promise.resolve(false),
    semanticRouter ? isUrlReachable(`${semanticRouter}/v1/models`, timeoutMs) : Promise.resolve(false),
    bifrost ? isUrlReachable(`${bifrost}/tools`, timeoutMs) : Promise.resolve(false),
  ]);

  const availableBackends: DetectedBackendInfo[] = [];

  const ollamaModels = ollamaV1.models ?? ollamaTags.models;
  if (ollamaModels !== null) {
    availableBackends.push({
      backend: "ollama",
      baseUrl: ollama,
      models: ollamaModels,
      chatModels: filterChatModels(ollamaModels),
    });
  }
  if (lmRes.models !== null) {
    availableBackends.push({
      backend: "lmstudio",
      baseUrl: lmStudio,
      models: lmRes.models,
      chatModels: filterChatModels(lmRes.models),
      requiresAuth: lmRes.requiresAuth,
    });
  }
  if (seppiaRes.models !== null) {
    availableBackends.push({
      backend: "seppia",
      baseUrl: seppia,
      models: seppiaRes.models,
      chatModels: filterChatModels(seppiaRes.models),
      requiresAuth: seppiaRes.requiresAuth,
    });
  }
  if (strataRes.models !== null) {
    const kind: LocalBackendKind = strataRes.serverHeader.includes("basalt") ? "basalt" : "strata";
    availableBackends.push({
      backend: kind,
      baseUrl: strata,
      models: strataRes.models,
      chatModels: filterChatModels(strataRes.models),
      requiresAuth: strataRes.requiresAuth,
    });
  }
  if (!sameStrataBasalt && basaltRes.models !== null) {
    availableBackends.push({
      backend: "basalt",
      baseUrl: basalt,
      models: basaltRes.models,
      chatModels: filterChatModels(basaltRes.models),
      requiresAuth: basaltRes.requiresAuth,
    });
  }
  if (vllmRes.models !== null) {
    availableBackends.push({
      backend: "vllm",
      baseUrl: vllm,
      models: vllmRes.models,
      chatModels: filterChatModels(vllmRes.models),
      requiresAuth: vllmRes.requiresAuth,
    });
  }

  const primary = availableBackends[0] ?? null;
  const picked = pickFastAndSlowModels(primary?.models ?? []);
  const semanticRouterReachable = srHealth || srModels;
  const bifrostReachable = bifrostTools;
  const port8080Conflict =
    availableBackends.some((b) => b.baseUrl.endsWith(":8080")) &&
    Boolean(bifrost && bifrost.endsWith(":8080"));
  const discoveredAdapters = lorasDir ? discoverLocalAdapters(lorasDir) : [];

  return {
    detectedBackend: primary?.backend ?? null,
    baseUrl: primary?.baseUrl ?? null,
    defaultModel: picked.fastModel,
    recommendedSlowModel: picked.slowModel,
    semanticRouterReachable,
    bifrostReachable,
    port8080Conflict,
    models: primary?.models ?? [],
    chatModels: primary?.chatModels ?? [],
    availableBackends,
    discoveredAdapters,
  };
}

export function mergeEnvContent(
  exampleContent: string,
  existingContent: string | null,
  updates: Record<string, string>,
  commentOutKeys: string[] = [],
): string {
  const existingActive = new Map<string, string>();
  if (existingContent !== null) {
    for (const rawLine of existingContent.replace(/\r\n/g, "\n").split("\n")) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      existingActive.set(k, v);
    }
  }

  const baseText = (existingContent ?? exampleContent).replace(/\r\n/g, "\n");
  const lines = baseText.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  for (const [key, value] of Object.entries(updates)) {
    const existingVal = existingActive.get(key);
    if (existingVal !== undefined && existingVal.length > 0) {
      continue;
    }
    const nextLine = `${key}=${value}`;
    const activeIdx = lines.findIndex((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith("#") && trimmed.startsWith(`${key}=`);
    });
    if (activeIdx >= 0) {
      lines[activeIdx] = nextLine;
      continue;
    }
    const commentedIdx = lines.findIndex((line) => {
      const stripped = line.trim().replace(/^#\s*/, "");
      return stripped.startsWith(`${key}=`);
    });
    if (commentedIdx >= 0) {
      lines[commentedIdx] = nextLine;
    } else {
      lines.push(nextLine);
    }
  }

  for (const key of commentOutKeys) {
    const existingVal = existingActive.get(key);
    if (existingVal !== undefined && existingVal.length > 0) {
      continue;
    }
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (!trimmed.startsWith("#") && trimmed.startsWith(`${key}=`)) {
        lines[i] = `# ${trimmed}`;
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export interface ModelProfilesConfigInput {
  backend: LocalBackendKind | "custom";
  baseUrl: string;
  fastModel: string;
  slowModel: string;
  temperature: number;
  topP: number;
  minP: number;
  repeatPenalty: number;
  numCtx: number;
  maxTokens: number;
  adapters: DiscoveredAdapter[];
  cloudProviders: string[];
  hardware: HardwareProfile;
  autoTuneEnabled: boolean;
}

function yamlStr(value: string): string {
  return JSON.stringify(value);
}

export function buildModelProfilesYaml(cfg: ModelProfilesConfigInput): string {
  const adapterLines =
    cfg.adapters.length === 0
      ? ["  # Drop .safetensors, .gguf, or PEFT adapter folders inside ./.loras/"]
      : cfg.adapters.flatMap((a) => [
          `  - name: ${yamlStr(a.name)}`,
          `    format: ${yamlStr(a.format)}`,
          `    path: ${yamlStr(a.path.replace(/\\/g, "/"))}`,
          "    routes: [slow]",
          "    enabled: true",
        ]);

  const fallbackLines =
    cfg.cloudProviders.length === 0
      ? ["  - provider: local", "    allow_pii: true"]
      : [
          "  - provider: local",
          "    allow_pii: true",
          ...cfg.cloudProviders.flatMap((provider) => [
            `  - provider: ${yamlStr(provider)}`,
            "    allow_pii: false",
          ]),
        ];

  return [
    "# RORA Model Profiles, Inference Parameters & LoRA/QLoRA Auto-Improvement Config",
    "version: 1",
    "hardware:",
    `  cpu_cores: ${cfg.hardware.cpuCores}`,
    `  total_ram_gb: ${cfg.hardware.totalRamGb}`,
    "backend:",
    `  type: ${yamlStr(cfg.backend)}`,
    `  base_url: ${yamlStr(cfg.baseUrl)}`,
    "",
    "profiles:",
    "  fast:",
    `    model: ${yamlStr(cfg.fastModel)}`,
    `    temperature: ${cfg.temperature}`,
    `    top_p: ${cfg.topP}`,
    `    min_p: ${cfg.minP}`,
    `    repeat_penalty: ${cfg.repeatPenalty}`,
    `    num_ctx: ${cfg.numCtx}`,
    `    max_tokens: ${cfg.maxTokens}`,
    "    lora_adapter: null",
    "  slow:",
    `    model: ${yamlStr(cfg.slowModel)}`,
    `    temperature: ${Math.max(0, Number((cfg.temperature - 0.1).toFixed(2)))}`,
    `    top_p: ${cfg.topP}`,
    `    min_p: ${cfg.minP}`,
    `    repeat_penalty: ${cfg.repeatPenalty}`,
    `    num_ctx: ${Math.max(cfg.numCtx, 32768)}`,
    `    max_tokens: ${Math.max(cfg.maxTokens, 4096)}`,
    `    lora_adapter: ${cfg.adapters[0] ? yamlStr(cfg.adapters[0].name) : "null"}`,
    "",
    "fallback_chain:",
    ...fallbackLines,
    "",
    "adapters:",
    ...adapterLines,
    "",
    "auto_improve:",
    `  enabled: ${cfg.autoTuneEnabled}`,
    "  strategy: shadow-bandit",
    "  state_file: ./data/param-tuner-state.json",
    "  min_samples: 20",
    "  min_improvement_delta: 0.05",
    "  challenger_traffic_ratio: 0.15",
    "  auto_rollback_on_regression: true",
    "  bounds:",
    "    temperature: [0.0, 1.2]",
    "    top_p: [0.5, 1.0]",
    "    min_p: [0.0, 0.2]",
    "    repeat_penalty: [1.0, 1.3]",
    "  qlora_flywheel:",
    "    enabled: false",
    "    dataset_path: ./data/flywheel-dataset.jsonl",
    "    min_verified_examples: 200",
    "    output_dir: ./.loras",
    `    rank: ${cfg.hardware.recommendedQloraRank}`,
    `    alpha: ${cfg.hardware.recommendedQloraRank * 2}`,
    `    quantization: ${cfg.hardware.recommendedQuantization}`,
    "    require_eval_gate: true",
    "",
  ].join("\n");
}

export function restoreSetupBackup(dir: string = process.cwd(), json = false): RestoreResult {
  const root = resolve(dir);
  const envPath = join(root, ".env");
  const backupPath = join(root, ".env.bak");
  if (!existsSync(backupPath)) {
    throw new Error(`No backup found at ${backupPath}`);
  }
  copyFileSync(backupPath, envPath);

  const profilesPath = join(root, "config", "model-profiles.yaml");
  const profilesBak = join(root, "config", "model-profiles.yaml.bak");
  let modelProfilesRestored = false;
  if (existsSync(profilesBak)) {
    copyFileSync(profilesBak, profilesPath);
    modelProfilesRestored = true;
  }

  const result: RestoreResult = { ok: true, envPath, restoredFrom: backupPath, modelProfilesRestored };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Restored ${envPath} from ${backupPath}`);
    if (modelProfilesRestored) {
      console.log(`Restored ${profilesPath} from ${profilesBak}`);
    }
  }
  return result;
}

function parseBoundedNumber(raw: string, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const dir = resolve(options.dir ?? process.cwd());
  const timeoutMs = options.timeoutMs ?? 1500;
  const envSource = options.env ?? process.env;

  const vaultInbox = join(dir, "data", "vault", "Inbox");
  const workspaces = join(dir, "data", "workspaces");
  const lorasDir = join(dir, ".loras");
  const configDir = join(dir, "config");
  mkdirSync(vaultInbox, { recursive: true });
  mkdirSync(workspaces, { recursive: true });
  mkdirSync(lorasDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const createdDirs = [vaultInbox, workspaces, lorasDir];

  const hardware = detectHardwareProfile(options.hardware);
  const detected = await probeLocalBackends(options.endpoints, timeoutMs, envSource, lorasDir);
  const cloudProviders = detectConfiguredCloudProviders(envSource);

  let backend: LocalBackendKind | "custom" = detected.detectedBackend ?? "ollama";
  let baseUrl = detected.baseUrl ?? "http://localhost:11434";
  let fastModel = detected.defaultModel ?? "qwen2.5:7b";
  let slowModel = detected.recommendedSlowModel ?? fastModel;
  let temperature = 0.2;
  let topP = 0.9;
  let minP = 0.05;
  let repeatPenalty = 1.05;
  let numCtx = hardware.recommendedNumCtx;
  let maxTokens = hardware.recommendedMaxTokens;
  let vaultPath = "./data/vault";
  let directorMode = "learning";
  let host = "127.0.0.1";
  let port = "4000";
  let adminToken = "";
  let authRequired = "false";
  let bifrostUrl = detected.port8080Conflict ? "http://localhost:8085" : "http://localhost:8080";
  let otlpEndpoint = "";
  let autoTuneEnabled = true;

  const interactive = !options.yes && !options.json && Boolean(process.stdin.isTTY);
  if (interactive) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`Host hardware: ${hardware.cpuCores} CPU cores, ${hardware.totalRamGb} GB RAM`);
      if (detected.availableBackends.length > 0) {
        const list = detected.availableBackends
          .map((b, i) => `${i + 1}) ${b.backend} @ ${b.baseUrl} (${b.chatModels.length} chat models)`)
          .join(", ");
        console.log(`Detected local backends: ${list}`);
      }
      const aBackend = (
        await rl.question(`Local backend (ollama/lmstudio/seppia/strata/basalt/vllm/custom) [${backend}]: `)
      ).trim();
      if (
        aBackend === "ollama" ||
        aBackend === "lmstudio" ||
        aBackend === "seppia" ||
        aBackend === "strata" ||
        aBackend === "basalt" ||
        aBackend === "vllm" ||
        aBackend === "custom"
      ) {
        backend = aBackend;
        const matched = detected.availableBackends.find((b) => b.backend === aBackend);
        if (matched) {
          baseUrl = matched.baseUrl;
          const picked = pickFastAndSlowModels(matched.models);
          if (picked.fastModel) fastModel = picked.fastModel;
          slowModel = picked.slowModel ?? fastModel;
        } else if (aBackend === "lmstudio") {
          baseUrl = "http://localhost:1234";
        } else if (aBackend === "seppia") {
          baseUrl = "http://localhost:8003";
        } else if (aBackend === "strata" || aBackend === "basalt") {
          baseUrl = "http://localhost:8080";
        } else if (aBackend === "vllm") {
          baseUrl = "http://localhost:8000";
        }
      }

      const aUrl = (await rl.question(`Local backend URL [${baseUrl}]: `)).trim();
      if (aUrl) baseUrl = aUrl;
      const aFast = (await rl.question(`Fast-path model [${fastModel}]: `)).trim();
      if (aFast) fastModel = aFast;
      const aVault = (await rl.question(`Obsidian vault path [${vaultPath}]: `)).trim();
      if (aVault) vaultPath = aVault;
      const aDir = (await rl.question(`Director mode (off/learning/autonomous) [${directorMode}]: `)).trim();
      if (aDir === "off" || aDir === "learning" || aDir === "autonomous") directorMode = aDir;

      if (options.detailed) {
        const aSlow = (await rl.question(`Slow-path / coding model [${slowModel}]: `)).trim();
        if (aSlow) slowModel = aSlow;
        const aTemp = (await rl.question(`Default temperature (0.0-1.2) [${temperature}]: `)).trim();
        if (aTemp) temperature = parseBoundedNumber(aTemp, temperature, 0, 1.2);
        const aCtx = (await rl.question(`Context window num_ctx (2048-131072) [${numCtx}]: `)).trim();
        if (aCtx) numCtx = Math.round(parseBoundedNumber(aCtx, numCtx, 2048, 131072));
        const aMaxTok = (await rl.question(`Max output tokens (256-32768) [${maxTokens}]: `)).trim();
        if (aMaxTok) maxTokens = Math.round(parseBoundedNumber(aMaxTok, maxTokens, 256, 32768));
        const aTune = (await rl.question("Enable parameter/LoRA shadow auto-tuner? (y/n) [y]: ")).trim().toLowerCase();
        if (aTune === "n" || aTune === "no") autoTuneEnabled = false;

        const aHost = (await rl.question(`Bind host (127.0.0.1 recommended) [${host}]: `)).trim();
        if (aHost) host = aHost;
        const aPort = (await rl.question(`Server port [${port}]: `)).trim();
        if (aPort) port = aPort;
        const aGenToken = (await rl.question("Generate random RORA_ADMIN_TOKEN? (y/n) [n]: ")).trim().toLowerCase();
        if (aGenToken === "y" || aGenToken === "yes") {
          adminToken = `rora_adm_${randomBytes(18).toString("hex")}`;
        }
        const aAuth = (await rl.question("Require virtual key auth on /v1/*? (y/n) [n]: ")).trim().toLowerCase();
        if (aAuth === "y" || aAuth === "yes") authRequired = "true";
        const aBifrost = (await rl.question(`Bifrost MCP URL (empty to keep commented) [${bifrostUrl}]: `)).trim();
        if (aBifrost) bifrostUrl = aBifrost;
        const aOtlp = (await rl.question("OTLP Telemetry endpoint (e.g. http://localhost:6006, empty to skip): ")).trim();
        if (aOtlp) otlpEndpoint = aOtlp;
      }
    } finally {
      rl.close();
    }
  }

  const examplePath = join(dir, ".env.example");
  const envPath = join(dir, ".env");
  const exampleContent = existsSync(examplePath)
    ? readFileSync(examplePath, "utf8")
    : DEFAULT_ENV_FALLBACK;
  const existingContent = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;

  let backupPath: string | null = null;
  if (existingContent !== null) {
    backupPath = join(dir, ".env.bak");
    copyFileSync(envPath, backupPath);
  }

  const updates: Record<string, string> = {
    HOST: host,
    PORT: port,
    LOCAL_LLM_BACKEND: backend,
    OLLAMA_URL: baseUrl,
    OBSIDIAN_VAULT_PATH: vaultPath,
    DIRECTOR_MODE: directorMode,
    RORA_LLM_TEMPERATURE: String(temperature),
    RORA_LLM_TOP_P: String(topP),
    RORA_LLM_NUM_CTX: String(numCtx),
    RORA_LLM_MAX_TOKENS: String(maxTokens),
  };
  if (detected.defaultModel || options.detailed) {
    updates.OLLAMA_MODEL = fastModel;
    updates.RORA_SLOW_MODEL = slowModel;
  }
  if (adminToken) {
    updates.RORA_ADMIN_TOKEN = adminToken;
  }
  if (options.detailed) {
    updates.RORA_AUTH_REQUIRED = authRequired;
    if (otlpEndpoint) updates.OTEL_EXPORTER_OTLP_ENDPOINT = otlpEndpoint;
    if (detected.port8080Conflict || detected.bifrostReachable) {
      updates.BIFROST_URL = bifrostUrl;
    }
  }

  const commentOutKeys: string[] = [];
  if (!detected.semanticRouterReachable) commentOutKeys.push("SEMANTIC_ROUTER_URL");

  const merged = mergeEnvContent(exampleContent, existingContent, updates, commentOutKeys);
  writeFileSync(envPath, merged, "utf8");

  const modelProfilesPath = join(configDir, "model-profiles.yaml");
  if (existsSync(modelProfilesPath)) {
    copyFileSync(modelProfilesPath, `${modelProfilesPath}.bak`);
  }
  const yamlContent = buildModelProfilesYaml({
    backend,
    baseUrl,
    fastModel,
    slowModel,
    temperature,
    topP,
    minP,
    repeatPenalty,
    numCtx,
    maxTokens,
    adapters: detected.discoveredAdapters,
    cloudProviders,
    hardware,
    autoTuneEnabled,
  });
  writeFileSync(modelProfilesPath, yamlContent, "utf8");

  // v0.6: system discovery (GPU, LM Studio loaded, OmniRoute models, provider keys SET/MISSING) + routing.yaml proposal.
  const inv = new ModelInventory({ dataDir: dir, env: envSource, timeoutMs });
  const scan = await inv.scan();
  const routingPath = join(configDir, "routing.yaml");
  let routingCfg = existsSync(routingPath) ? loadRoutingConfig(routingPath) : defaultRoutingConfig();
  let routingWritten: string | null = null;
  if (interactive) {
    console.log("v0.6 system discovery:");
    console.log(`  GPU: ${scan.gpu.state}${scan.gpu.utilPct != null ? ` util=${scan.gpu.utilPct}%` : ""}${scan.gpu.vramUsedMb != null && scan.gpu.vramTotalMb != null ? ` vram=${scan.gpu.vramUsedMb}/${scan.gpu.vramTotalMb}MB` : ""}`);
    console.log(`  LM Studio loaded: ${scan.lmStudioLoaded.length > 0 ? scan.lmStudioLoaded.join(", ") : "(none)"}`);
    console.log(`  OmniRoute models: ${scan.omniroute.length} (${scan.omniroute.filter((m) => m.free).length} free)`);
    const setP = scan.providers.filter((p) => p.set).map((p) => p.name);
    const missP = scan.providers.filter((p) => !p.set).map((p) => p.name);
    console.log(`  Provider keys: SET ${setP.length > 0 ? setP.join(", ") : "(none)"} / MISSING ${missP.join(", ")}`);
    const aEffort = (await createInterface({ input: process.stdin, output: process.stdout }).question(`Principal default effort (low/medium/high) [${routingCfg.tiers.principal.default_effort}]: `)).trim().toLowerCase();
    if (aEffort === "low" || aEffort === "medium" || aEffort === "high") routingCfg.tiers.principal.default_effort = aEffort;
    const aLowCost = (await createInterface({ input: process.stdin, output: process.stdout }).question("Enable low_cost tier? (y/n) [n]: ")).trim().toLowerCase();
    routingCfg.tiers.low_cost.enabled = aLowCost === "y" || aLowCost === "yes";
    if (routingCfg.tiers.low_cost.enabled) {
      const aBudget = (await createInterface({ input: process.stdin, output: process.stdout }).question(`low_cost daily budget USD [${routingCfg.tiers.low_cost.daily_budget_usd}]: `)).trim();
      if (aBudget) routingCfg.tiers.low_cost.daily_budget_usd = parseBoundedNumber(aBudget, routingCfg.tiers.low_cost.daily_budget_usd, 0.5, 100);
    }
    const aConfirm = (await createInterface({ input: process.stdin, output: process.stdout }).question(`Write config/routing.yaml with the proposal? (Enter=write, anything else=skip): `)).trim();
    if (aConfirm === "") {
      saveRoutingConfigAtomic(routingPath, routingCfg);
      routingWritten = routingPath;
    }
  } else {
    saveRoutingConfigAtomic(routingPath, routingCfg);
    routingWritten = routingPath;
  }
  const recommendations = await inv.recommendations();
  await inv.stop();

  const result: SetupResult = {
    ok: true,
    envPath,
    backupPath,
    modelProfilesPath,
    hardware,
    detected,
    cloudProviders,
    createdDirs,
    nextCommand: "bun run up",
    routingPath: routingWritten,
    gpu: { state: scan.gpu.state, utilPct: scan.gpu.utilPct, vramUsedMb: scan.gpu.vramUsedMb, vramTotalMb: scan.gpu.vramTotalMb },
    lmStudioLoaded: scan.lmStudioLoaded,
    omnirouteModels: scan.omniroute.length,
    omnirouteFree: scan.omniroute.filter((m) => m.free).length,
    recommendations,
  };

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log("RORA setup complete:");
    console.log(`  Hardware: ${hardware.cpuCores} cores, ${hardware.totalRamGb} GB RAM -> num_ctx=${numCtx}, qlora=${hardware.recommendedQuantization}/r${hardware.recommendedQloraRank}`);
    console.log(`  .env: ${envPath}${backupPath ? ` (backup: ${backupPath})` : ""}`);
    console.log(`  Model profiles: ${modelProfilesPath}`);
    console.log(
      `  Local backend: ${detected.detectedBackend ? `${detected.detectedBackend} @ ${detected.baseUrl}` : `default ${backend} @ ${baseUrl} (none running right now)`}`,
    );
    if (detected.defaultModel) console.log(`  Fast / Slow models: ${fastModel} / ${slowModel}`);
    if (detected.discoveredAdapters.length > 0) {
      console.log(`  LoRA/QLoRA adapters in .loras/: ${detected.discoveredAdapters.map((a) => a.name).join(", ")}`);
    }
    if (detected.port8080Conflict) {
      console.log("  Warning: port 8080 conflict between local LLM (Strata/Basalt) and Bifrost MCP — move Bifrost to :8085.");
    }
    if (cloudProviders.length > 0) console.log(`  Cloud keys in env: ${cloudProviders.join(", ")}`);
    console.log(`  GPU: ${result.gpu.state}${result.gpu.utilPct != null ? ` util=${result.gpu.utilPct}%` : ""}`);
    if (result.lmStudioLoaded.length > 0) console.log(`  LM Studio loaded: ${result.lmStudioLoaded.join(", ")}`);
    if (result.omnirouteModels > 0) console.log(`  OmniRoute models: ${result.omnirouteModels} (${result.omnirouteFree} free)`);
    if (result.routingPath) console.log(`  Routing config: ${result.routingPath}`);
    if (result.recommendations.length > 0) console.log(`  Pending recommendations: ${result.recommendations.length} (rora setup --review)`);
    console.log(`  Next step: ${result.nextCommand}`);
  }

  return result;
}

export interface RescanResult {
  recommendations: Recommendation[];
  scan: SystemScan;
}

export async function runRescan(options: SetupOptions = {}): Promise<RescanResult> {
  const dir = resolve(options.dir ?? process.cwd());
  const inv = new ModelInventory({ dataDir: dir, env: options.env ?? process.env, timeoutMs: options.timeoutMs ?? 1500 });
  const recommendations = await inv.recommendations();
  const scan = await inv.scan();
  await inv.stop();
  if (options.json) {
    console.log(JSON.stringify({ recommendations, scan }, null, 2));
  } else if (recommendations.length === 0) {
    console.log("No pending routing recommendations.");
  } else {
    console.log(`Pending routing recommendations (${recommendations.length}):`);
    for (const r of recommendations) {
      console.log(`  [${r.id}] ${r.tier}: ${r.reason}${r.model ? ` -> ${r.model}` : ""}`);
    }
    console.log("Apply with: rora setup --review");
  }
  return { recommendations, scan };
}

export async function runReview(options: SetupOptions = {}): Promise<RescanResult> {
  const dir = resolve(options.dir ?? process.cwd());
  const inv = new ModelInventory({ dataDir: dir, env: options.env ?? process.env, timeoutMs: options.timeoutMs ?? 1500 });
  const recommendations = await inv.recommendations();
  const scan = await inv.scan();
  if (recommendations.length === 0) {
    console.log("No pending routing recommendations.");
    await inv.stop();
    return { recommendations, scan };
  }
  const interactive = !options.yes && !options.json && Boolean(process.stdin.isTTY);
  for (const r of recommendations) {
    console.log(`[${r.id}] ${r.tier}: ${r.reason}${r.model ? ` -> ${r.model}` : ""}`);
    if (!interactive) continue;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question("Apply? (Enter=apply, d=dismiss, s=skip): ")).trim().toLowerCase();
      if (ans === "d") {
        inv.dismiss(r.id);
        console.log("Dismissed.");
      } else if (ans !== "s") {
        const applied = await inv.apply(r.id);
        console.log(applied ? `Applied ${applied.id}.` : "Not applied.");
      }
    } finally {
      rl.close();
    }
  }
  await inv.stop();
  return { recommendations, scan };
}
