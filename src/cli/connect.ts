export const SUPPORTED_AGENTS = [
  "open-webui",
  "cursor",
  "claude-code",
  "codex",
  "cline",
  "roo-code",
  "continue",
  "opencode",
  "aider",
  "hermes",
] as const;

export type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];

export interface AgentConnectOptions {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface AgentConnectConfig {
  agent: SupportedAgent;
  baseUrl: string;
  openaiBaseUrl: string;
  model: string;
  env: Record<string, string>;
  shellPowerShell: string;
  shellBash: string;
  configSnippet: string | null;
  verifyCommand: string;
  notes: string;
}

export function isSupportedAgent(value: string): value is SupportedAgent {
  return (SUPPORTED_AGENTS as readonly string[]).includes(value);
}

export function generateAgentConnectConfig(
  agent: SupportedAgent,
  options: AgentConnectOptions = {},
): AgentConnectConfig {
  const baseUrl = (options.baseUrl ?? "http://127.0.0.1:4000").replace(/\/+$/, "");
  const openaiBaseUrl = `${baseUrl}/v1`;
  const model = options.model ?? "rora-auto";
  const apiKey = options.apiKey ?? "rora-local";

  let env: Record<string, string>;
  let notes: string;
  let configSnippet: string | null = null;

  switch (agent) {
    case "open-webui":
      env = { OPENAI_API_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Open WebUI -> Admin Settings -> Connections -> OpenAI API -> URL: ${openaiBaseUrl}`;
      break;
    case "cursor":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Cursor -> Settings -> Models -> Override OpenAI Base URL: ${openaiBaseUrl} (model: ${model})`;
      break;
    case "cline":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Cline -> API Provider: OpenAI Compatible, Base URL: ${openaiBaseUrl}, Model ID: ${model}`;
      break;
    case "roo-code":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Roo Code -> Settings -> API Provider: OpenAI Compatible, Base URL: ${openaiBaseUrl}, Model: ${model}`;
      break;
    case "continue":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = "Paste configSnippet into ~/.continue/config.yaml.";
      configSnippet = [
        "models:",
        `  - name: RORA (${model})`,
        "    provider: openai",
        `    model: ${model}`,
        `    apiBase: ${openaiBaseUrl}`,
        `    apiKey: ${apiKey}`,
      ].join("\n");
      break;
    case "opencode":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = "Save configSnippet inside opencode.json to route OpenCode through RORA.";
      configSnippet = JSON.stringify(
        {
          provider: {
            rora: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: openaiBaseUrl, apiKey },
              models: { [model]: { name: `RORA (${model})` } },
            },
          },
        },
        null,
        2,
      );
      break;
    case "aider":
      env = { OPENAI_API_BASE: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Run: aider --model openai/${model}`;
      break;
    case "codex":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = `Export env vars and run codex with model '${model}'.`;
      break;
    case "hermes":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey, MODEL: model };
      notes = `Point Hermes OpenAI-compatible provider to ${openaiBaseUrl} with model '${model}'.`;
      break;
    case "claude-code":
      env = { OPENAI_BASE_URL: openaiBaseUrl, OPENAI_API_KEY: apiKey };
      notes = "OpenAI-compatible URL ready. Native Anthropic /v1/messages endpoint is planned for RORA v0.3.";
      break;
  }

  const shellPowerShell = Object.entries(env)
    .map(([k, v]) => `$env:${k}="${v}"`)
    .join("\n");
  const shellBash = Object.entries(env)
    .map(([k, v]) => `export ${k}="${v}"`)
    .join("\n");
  const verifyCommand = `curl -s ${openaiBaseUrl}/models`;

  return {
    agent,
    baseUrl,
    openaiBaseUrl,
    model,
    env,
    shellPowerShell,
    shellBash,
    configSnippet,
    verifyCommand,
    notes,
  };
}

export function runConnect(
  agent: string | undefined,
  options: AgentConnectOptions & { json?: boolean } = {},
): AgentConnectConfig | { supportedAgents: readonly SupportedAgent[] } {
  if (!agent) {
    const listPayload = { supportedAgents: SUPPORTED_AGENTS };
    if (options.json) {
      console.log(JSON.stringify(listPayload, null, 2));
    } else {
      console.log(`Supported agents: ${SUPPORTED_AGENTS.join(", ")}`);
      console.log("Usage: bun run connect <agent> [--url http://127.0.0.1:4000] [--model rora-auto] [--json]");
    }
    return listPayload;
  }
  if (!isSupportedAgent(agent)) {
    throw new Error(`Unsupported agent '${agent}'. Supported: ${SUPPORTED_AGENTS.join(", ")}`);
  }
  const cfg = generateAgentConnectConfig(agent, options);
  if (options.json) {
    console.log(JSON.stringify(cfg, null, 2));
  } else {
    console.log(`RORA connect profile: ${cfg.agent}`);
    console.log(`  OpenAI Base URL: ${cfg.openaiBaseUrl}`);
    console.log(`  Model: ${cfg.model}`);
    console.log(`  Notes: ${cfg.notes}\n`);
    console.log("PowerShell:");
    console.log(cfg.shellPowerShell);
    console.log("\nBash/Zsh:");
    console.log(cfg.shellBash);
    if (cfg.configSnippet) {
      console.log("\nConfig Snippet:");
      console.log(cfg.configSnippet);
    }
    console.log(`\nVerify: ${cfg.verifyCommand}`);
  }
  return cfg;
}
