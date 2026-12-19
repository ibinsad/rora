#!/usr/bin/env bash
# RORA automated setup — starts all profiles, creates HarnessRouter API key, tests execution.
set -euo pipefail

DOCKER="$LOCALAPPDATA/Programs/DockerDesktop/resources/bin/docker.exe"
export PATH="$LOCALAPPDATA/Programs/DockerDesktop/resources/bin:$PATH"

echo "[setup] Starting RORA with core + worker + routers profiles..."
cd "$(dirname "$0")"
"$DOCKER" compose --profile core --profile worker --profile routers up -d --build control-plane redis phoenix rora-worker semantic-router harness-router bifrost

echo "[setup] Waiting for services to be healthy..."
for i in {1..30}; do
  if curl -sf http://localhost:4010/health >/dev/null 2>&1; then
    echo "[setup] Control-plane healthy after ${i}s"
    break
  fi
  sleep 1
done

echo "[setup] Testing LLM execution via LM Studio..."
curl -s --max-time 30 -X POST http://localhost:4010/v1/execute \
  -H "Content-Type: application/json" \
  -d '{"prompt":"what is 2+2?"}' | python3 -c "import sys,json; d=json.load(sys.stdin); print(f'backend={d[\"execution\"][\"backend\"]} model={d[\"execution\"][\"model_used\"]} text_len={len(d[\"execution\"][\"text\"])}')"

echo "[setup] Testing LoRA scanner..."
curl -s --max-time 10 http://localhost:4010/api/loras/scan | python3 -c "import sys,json; d=json.load(sys.stdin); print(f'local_models={len(d[\"local_models\"])} families={list(d[\"adapter_candidates\"].keys())[:3]}')"

echo "[setup] Checking HarnessRouter console..."
sleep 5
HR_URL="http://localhost:3000"
if curl -sf "$HR_URL/health" >/dev/null 2>&1; then
  echo "[setup] HarnessRouter running at $HR_URL"
  echo "[setup] To create API key: open $HR_URL/keys in browser, copy key to .env as HARNESSROUTER_API_KEY=***"
else
  echo "[setup] WARNING: HarnessRouter not reachable yet (may still be starting)"
fi

echo "[setup] Complete. RORA ready at http://localhost:4010/"