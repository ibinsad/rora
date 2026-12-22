import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SUPPORTED_AGENTS,
  generateAgentConnectConfig,
  isSupportedAgent,
} from "../src/cli/connect";
import {
  buildModelProfilesYaml,
  detectConfiguredCloudProviders,
  detectHardwareProfile,
  discoverLocalAdapters,
  filterChatModels,
  mergeEnvContent,
  pickFastAndSlowModels,
  probeLocalBackends,
  restoreSetupBackup,
  runSetup,
} from "../src/cli/setup";
import {
  findAvailablePort,
  parseDotEnv,
  runLiveSelfTest,
  validateBindHost,
} from "../src/cli/up";
import {
  ParamAutoTuner,
  buildQloraFlywheelPlan,
  clampInferenceParams,
} from "../src/evolution/param-tuner";
import { renderDashboardHtml } from "../src/panel/dashboard";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "rora-golden-"));
}

describe("Golden Templates — Setup & Multi-Backend Discovery", () => {
  test("filters embedding models and selects fast vs slow chat models", () => {
    const models = ["nomic-embed-text:latest", "qwen2.5:7b", "qwen2.5-coder:32b"];
    expect(filterChatModels(models)).toEqual(["qwen2.5:7b", "qwen2.5-coder:32b"]);
    const picked = pickFastAndSlowModels(models);
    expect(picked.fastModel).toBe("qwen2.5:7b");
    expect(picked.slowModel).toBe("qwen2.5-coder:32b");
    const reversed = pickFastAndSlowModels(["deepseek-r1:14b", "qwen3:4b"]);
    expect(reversed.fastModel).toBe("qwen3:4b");
    expect(reversed.slowModel).toBe("deepseek-r1:14b");
  });

  test("detectHardwareProfile scales context and QLoRA defaults by RAM", () => {
    const low = detectHardwareProfile({ cpuCores: 4, totalRamGb: 16 });
    const high = detectHardwareProfile({ cpuCores: 16, totalRamGb: 64 });
    expect(low.recommendedNumCtx).toBe(8192);
    expect(low.recommendedQuantization).toBe("nf4");
    expect(high.recommendedNumCtx).toBe(32768);
    expect(high.recommendedQuantization).toBe("bf16");
  });

  test("detectConfiguredCloudProviders returns provider names without leaking secrets", () => {
    const providers = detectConfiguredCloudProviders({
      OPENAI_API_KEY: "sk-secret-123",
      GROQ_API_KEY: "gsk-secret-456",
      ANTHROPIC_API_KEY: "",
    });
    expect(providers).toEqual(["openai", "groq"]);
    expect(JSON.stringify(providers)).not.toContain("sk-secret-123");
  });

  test("discoverLocalAdapters detects safetensors, gguf, and PEFT folders", () => {
    const dir = makeTempDir();
    try {
      const loras = join(dir, ".loras");
      mkdirSync(join(loras, "coder-peft"), { recursive: true });
      writeFileSync(join(loras, "sql-helper.safetensors"), "stub", "utf8");
      writeFileSync(join(loras, "fast-style.gguf"), "stub", "utf8");
      writeFileSync(join(loras, "coder-peft", "adapter_config.json"), "{}", "utf8");

      const adapters = discoverLocalAdapters(loras);
      const formats = adapters.map((a) => `${a.name}:${a.format}`).sort();
      expect(formats).toEqual([
        "coder-peft:peft-dir",
        "fast-style:gguf",
        "sql-helper:safetensors",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("probeLocalBackends detects Seppia and Basalt via headers", async () => {
    const seppiaSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ data: [{ id: "seppia-qwen-7b" }] });
      },
    });
    const basaltSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(JSON.stringify({ data: [{ id: "basalt-coder-32b" }] }), {
          headers: { "content-type": "application/json", server: "basalt/0.5" },
        });
      },
    });
    try {
      const dead = "http://127.0.0.1:1";
      const res = await probeLocalBackends(
        {
          ollama: dead,
          lmStudio: dead,
          seppia: `http://127.0.0.1:${seppiaSrv.port}`,
          strata: `http://127.0.0.1:${basaltSrv.port}`,
          vllm: dead,
        },
        300,
        {},
      );
      expect(res.detectedBackend).toBe("seppia");
      expect(res.defaultModel).toBe("seppia-qwen-7b");
      expect(res.availableBackends.map((b) => b.backend)).toEqual(["seppia", "basalt"]);
    } finally {
      seppiaSrv.stop(true);
      basaltSrv.stop(true);
    }
  });

  test("runSetup writes .env + model-profiles.yaml, preserves secrets, and supports restore", async () => {
    const dir = makeTempDir();
    const ollamaSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({
          data: [{ id: "nomic-embed-text" }, { id: "qwen2.5:7b" }, { id: "qwen2.5-coder:14b" }],
        });
      },
    });
    try {
      const dead = "http://127.0.0.1:1";
      const mockUrl = `http://127.0.0.1:${ollamaSrv.port}`;
      const r1 = await runSetup({
        dir,
        yes: true,
        json: true,
        endpoints: { ollama: mockUrl, lmStudio: dead, seppia: dead, strata: dead, vllm: dead },
        env: {},
        hardware: { cpuCores: 8, totalRamGb: 32 },
        timeoutMs: 300,
      });
      expect(r1.detected.detectedBackend).toBe("ollama");
      expect(r1.detected.defaultModel).toBe("qwen2.5:7b");
      expect(existsSync(join(dir, ".env"))).toBe(true);
      expect(existsSync(join(dir, "config", "model-profiles.yaml"))).toBe(true);

      // Inject custom secret and run again -> must preserve secret and create .env.bak
      writeFileSync(
        join(dir, ".env"),
        "RORA_ADMIN_TOKEN=keep-secret\r\nOLLAMA_URL=http://custom:11434\r\n",
        "utf8",
      );
      const r2 = await runSetup({
        dir,
        yes: true,
        json: true,
        endpoints: { ollama: dead, lmStudio: dead, seppia: dead, strata: dead, vllm: dead },
        env: {},
        timeoutMs: 150,
      });
      expect(r2.backupPath).not.toBeNull();
      const envAfter = readFileSync(join(dir, ".env"), "utf8");
      expect(envAfter).toContain("RORA_ADMIN_TOKEN=keep-secret");
      expect(envAfter).toContain("OLLAMA_URL=http://custom:11434");

      // Mutate .env and restore from .env.bak
      writeFileSync(join(dir, ".env"), "BROKEN=1\n", "utf8");
      const restored = restoreSetupBackup(dir, true);
      expect(restored.ok).toBe(true);
      expect(readFileSync(join(dir, ".env"), "utf8")).toContain("RORA_ADMIN_TOKEN=keep-secret");
    } finally {
      ollamaSrv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mergeEnvContent avoids duplicate keys and comments out unreachable optional keys", () => {
    const merged = mergeEnvContent(
      "HOST=127.0.0.1\r\nSEMANTIC_ROUTER_URL=http://localhost:8801\r\n",
      null,
      { HOST: "127.0.0.1", PORT: "4000" },
      ["SEMANTIC_ROUTER_URL"],
    );
    expect(merged).toContain("PORT=4000");
    expect(merged).toContain("# SEMANTIC_ROUTER_URL=http://localhost:8801");
    expect(merged.match(/^HOST=/gm)?.length).toBe(1);
  });

  test("buildModelProfilesYaml safely quotes special characters", () => {
    const yaml = buildModelProfilesYaml({
      backend: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      fastModel: "qwen2.5:7b",
      slowModel: "qwen2.5-coder:32b",
      temperature: 0.2,
      topP: 0.9,
      minP: 0.05,
      repeatPenalty: 1.05,
      numCtx: 16384,
      maxTokens: 2048,
      adapters: [],
      cloudProviders: ["openai"],
      hardware: detectHardwareProfile({ cpuCores: 8, totalRamGb: 32 }),
      autoTuneEnabled: true,
    });
    expect(yaml).toContain('model: "qwen2.5:7b"');
    expect(yaml).toContain('provider: "openai"');
    expect(yaml).toContain("allow_pii: false");
  });
});

describe("Golden Templates — Connect, Up & Dashboard", () => {
  test("generateAgentConnectConfig works for all supported agents", () => {
    expect(SUPPORTED_AGENTS.length).toBe(10);
    for (const agent of SUPPORTED_AGENTS) {
      expect(isSupportedAgent(agent)).toBe(true);
      const cfg = generateAgentConnectConfig(agent, {
        baseUrl: "http://127.0.0.1:4050",
        model: "rora-fast",
      });
      expect(cfg.openaiBaseUrl).toBe("http://127.0.0.1:4050/v1");
      expect(cfg.shellPowerShell.length).toBeGreaterThan(0);
      expect(cfg.shellBash.length).toBeGreaterThan(0);
      expect(cfg.verifyCommand).toContain("/v1/models");
    }
  });

  test("validateBindHost enforces loopback-only security without auth", () => {
    expect(validateBindHost("127.0.0.1", {}).ok).toBe(true);
    expect(validateBindHost("0.0.0.0", {}).ok).toBe(false);
    expect(validateBindHost("::", {}).ok).toBe(false);
    expect(validateBindHost("0.0.0.0", { RORA_ADMIN_TOKEN: "tok" }).ok).toBe(true);
    expect(validateBindHost("0.0.0.0", { RORA_AUTH_REQUIRED: "true" }).ok).toBe(true);
  });

  test("parseDotEnv strips quotes and comments", () => {
    const env = parseDotEnv('# comment\r\nHOST="127.0.0.1"\r\nPORT=\'4123\'\r\n');
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.PORT).toBe("4123");
  });

  test("findAvailablePort skips busy port and runLiveSelfTest validates endpoints", async () => {
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/health" || path === "/v1/models" || path === "/ui" || path === "/v1/plan") {
          return new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const nextPort = await findAvailablePort("127.0.0.1", srv.port, 10);
      expect(nextPort).not.toBe(srv.port);

      const selfTest = await runLiveSelfTest(`http://127.0.0.1:${srv.port}`);
      expect(selfTest.ok).toBe(true);
      expect(selfTest.checks.length).toBe(4);
    } finally {
      srv.stop(true);
    }
  });

  test("renderDashboardHtml produces XSS-safe HTML with all endpoints", () => {
    const html = renderDashboardHtml("0.2.0<script>");
    expect(html).not.toContain("<script>\"");
    expect(html).not.toContain("innerHTML");
    expect(html).toContain("/v1/models");
    expect(html).toContain("/v1/plan");
    expect(html).toContain("/v1/chat/completions");
    expect(html).toContain("/v1/responses");
    expect(html).toContain("/admin/status");
    expect(html).toContain("/admin/traces");
    expect(html).toContain("connect-snippet");
  });
});

describe("Golden Templates — ParamAutoTuner & QLoRA Flywheel", () => {
  test("clampInferenceParams enforces safety bounds", () => {
    const clamped = clampInferenceParams({
      temperature: 9.9,
      top_p: 0.1,
      min_p: -1,
      repeat_penalty: 2.5,
      num_ctx: 512,
      max_tokens: 999999,
      lora_adapter: "coder-v1",
    });
    expect(clamped.temperature).toBe(1.2);
    expect(clamped.top_p).toBe(0.5);
    expect(clamped.min_p).toBe(0);
    expect(clamped.repeat_penalty).toBe(1.3);
    expect(clamped.num_ctx).toBe(2048);
    expect(clamped.max_tokens).toBe(32768);
    expect(clamped.lora_adapter).toBe("coder-v1");
  });

  test("ParamAutoTuner promotes better challenger, persists state, and auto-rolls back on regression", () => {
    const dir = makeTempDir();
    try {
      const stateFile = join(dir, "tuner-state.json");
      const tuner = new ParamAutoTuner(
        {
          temperature: 0.6,
          top_p: 0.9,
          min_p: 0.05,
          repeat_penalty: 1.05,
          num_ctx: 16384,
          max_tokens: 2048,
          lora_adapter: null,
        },
        { minSamples: 5, minImprovementDelta: 0.05, challengerTrafficRatio: 0.2 },
      );

      tuner.proposeChallenger("coder-lora-v2", { temperature: 0.15, lora_adapter: "coder-peft" });
      expect(tuner.selectVariant(0).role).toBe("challenger");
      expect(tuner.selectVariant(50).role).toBe("champion");

      for (let i = 0; i < 5; i += 1) {
        tuner.recordOutcome("champion", { verifierPassed: i < 2, latencyMs: 3000 });
        tuner.recordOutcome("challenger", { verifierPassed: true, latencyMs: 800 });
      }
      const promo = tuner.evaluateAndPromote();
      expect(promo.promoted).toBe(true);
      expect(promo.championId).toBe("coder-lora-v2");

      // Persist and reload
      tuner.saveState(stateFile);
      const reloaded = ParamAutoTuner.loadState(stateFile, tuner.getChampion().params);
      expect(reloaded.getChampion().variantId).toBe("coder-lora-v2");

      // Simulate severe regression -> auto-rollback restores previous champion
      for (let i = 0; i < 15; i += 1) {
        reloaded.recordOutcome("champion", { verifierPassed: false, latencyMs: 8000 });
      }
      const rb = reloaded.checkAndAutoRollback(0.05);
      expect(rb.rolledBack).toBe(true);
      expect(rb.championId).toBe("champion-v1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildQloraFlywheelPlan evaluates dataset readiness and VRAM presets", () => {
    const dir = makeTempDir();
    try {
      const ds = join(dir, "flywheel.jsonl");
      writeFileSync(
        ds,
        '{"verified":true,"prompt":"a"}\n{"verified":false,"prompt":"b"}\n{"verified":true,"prompt":"c"}\n',
        "utf8",
      );
      const notReady = buildQloraFlywheelPlan({
        datasetPath: ds,
        baseModel: "qwen2.5:7b",
        minRequired: 5,
        vramGb: 16,
      });
      expect(notReady.ready).toBe(false);
      expect(notReady.verifiedExamples).toBe(2);
      expect(notReady.hyperparams.quantization).toBe("nf4");
      expect(notReady.hyperparams.rank).toBe(8);

      const readyHigh = buildQloraFlywheelPlan({
        datasetPath: ds,
        baseModel: "qwen2.5:32b",
        minRequired: 2,
        vramGb: 48,
      });
      expect(readyHigh.ready).toBe(true);
      expect(readyHigh.method).toBe("lora");
      expect(readyHigh.hyperparams.quantization).toBe("bf16");
      expect(readyHigh.hyperparams.rank).toBe(32);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
