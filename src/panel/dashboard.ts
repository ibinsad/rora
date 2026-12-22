export function renderDashboardHtml(version: string): string {
  const safeVersion = version.replace(/[^a-zA-Z0-9._-]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>RORA Control Plane — Dashboard</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --err:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:var(--bg); color:var(--text); padding:20px; }
  header { display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; border-bottom:1px solid var(--border); padding-bottom:14px; margin-bottom:18px; }
  h1 { margin:0; font-size:20px; }
  h2 { margin:0 0 10px 0; font-size:15px; color:var(--accent); }
  .badge { font-size:12px; padding:2px 8px; border-radius:999px; border:1px solid var(--border); color:var(--muted); margin-left:8px; }
  .badge-ok { color:var(--ok); border-color:var(--ok); }
  .badge-warn { color:var(--warn); border-color:var(--warn); }
  .badge-err { color:var(--err); border-color:var(--err); }
  .controls { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  input, select, textarea, button { background:#0d1117; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font:inherit; font-size:13px; }
  button { cursor:pointer; background:#21262d; }
  button:hover { border-color:var(--accent); }
  button.primary { background:#1f6feb; border-color:#1f6feb; color:#fff; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:14px; margin-bottom:16px; }
  .two-col { display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:14px; margin-bottom:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  .kpi { font-size:22px; font-weight:700; margin-top:4px; }
  .muted { color:var(--muted); font-size:12px; }
  textarea { width:100%; min-height:74px; resize:vertical; }
  pre { background:#0d1117; border:1px solid var(--border); border-radius:6px; padding:10px; overflow:auto; max-height:220px; font-size:12px; white-space:pre-wrap; margin:10px 0 0 0; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--border); }
  th { color:var(--muted); font-weight:600; }
  .row-actions { display:flex; gap:6px; flex-wrap:wrap; }
  .section-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px; }
</style>
</head>
<body data-version="${safeVersion}">
  <header>
    <div>
      <h1>RORA Control Plane <span class="badge" id="ver-badge">v${safeVersion}</span><span class="badge" id="models-badge">Models: -</span></h1>
    </div>
    <div class="controls">
      <input id="admin-token" type="password" placeholder="Optional RORA_ADMIN_TOKEN" />
      <label class="muted"><input id="auto-refresh" type="checkbox" checked /> Auto 5s</label>
      <button id="btn-radar">Radar Audit</button>
      <button id="btn-refresh">Refresh</button>
    </div>
  </header>

  <section class="grid">
    <div class="card">
      <div class="muted">Director Mode</div>
      <div class="kpi" id="kpi-director">-</div>
      <div class="controls" style="margin-top:8px;">
        <select id="director-mode-select">
          <option value="off">off</option>
          <option value="learning">learning</option>
          <option value="autonomous">autonomous</option>
        </select>
        <button id="btn-set-mode">Apply</button>
        <button id="btn-sweep">Sweep</button>
      </div>
    </div>
    <div class="card">
      <div class="muted">HITL Pending / Lessons</div>
      <div class="kpi" id="kpi-hitl">-</div>
      <div style="margin-top:6px;"><span class="badge" id="kpi-cb">Circuit breaker: -</span></div>
    </div>
    <div class="card">
      <div class="muted">Fast Path &amp; Cache Savings</div>
      <div class="kpi" id="kpi-savings">-</div>
      <div class="muted" id="kpi-traces-count">Traces analyzed: 0</div>
    </div>
    <div class="card">
      <div class="muted">Latency (P50 / P95)</div>
      <div class="kpi" id="kpi-latency">-</div>
      <div class="muted" id="kpi-avg">Average: -</div>
    </div>
  </section>

  <section class="two-col">
    <div class="card">
      <h2>Live Playground (/v1/plan, /v1/chat/completions, /v1/responses)</h2>
      <div class="controls" style="margin-bottom:8px;">
        <button id="preset-fast">Fast Preset</button>
        <button id="preset-code">Slow /code Preset</button>
        <button id="preset-pii">PII Redact Preset</button>
      </div>
      <textarea id="pg-prompt" placeholder="Enter a prompt...">Summarize why local routing reduces latency.</textarea>
      <div class="controls" style="margin-top:8px;">
        <select id="pg-model">
          <option value="rora-auto">rora-auto</option>
          <option value="rora-fast">rora-fast</option>
          <option value="rora-slow">rora-slow</option>
        </select>
        <button id="btn-plan">Dry-Run Plan</button>
        <button id="btn-chat" class="primary">Send Chat</button>
        <button id="btn-responses">Send /responses</button>
        <span class="muted" id="pg-meta"></span>
      </div>
      <pre id="pg-output">Ready.</pre>
    </div>

    <div class="card">
      <h2>Quick Connect Client</h2>
      <div class="controls">
        <select id="connect-agent">
          <option value="cursor">Cursor</option>
          <option value="hermes">Hermes Agent</option>
          <option value="open-webui">Open WebUI</option>
          <option value="opencode">OpenCode</option>
          <option value="continue">Continue</option>
          <option value="roo-code">Roo Code</option>
          <option value="aider">Aider</option>
          <option value="codex">Codex</option>
          <option value="cline">Cline</option>
          <option value="claude-code">Claude Code</option>
        </select>
        <button id="btn-copy-connect" class="primary">Copy Snippet</button>
        <button id="btn-copy-curl">Copy cURL</button>
        <span class="muted" id="copy-status"></span>
      </div>
      <pre id="connect-snippet"></pre>
    </div>
  </section>

  <section class="card" style="margin-bottom:16px;">
    <h2>LLM Param Tuning & LoRA Flywheel (/admin/tuning)</h2>
    <div class="controls" style="margin-bottom:8px;">
      <span class="muted" id="tuning-summary">-</span>
      <span class="muted" id="flywheel-summary">-</span>
    </div>
    <div class="controls">
      <input id="tune-temp" type="number" step="0.05" placeholder="Temp e.g. 0.15" />
      <input id="tune-lora" type="text" placeholder="LoRA adapter name" />
      <button id="btn-tune-propose">Propose Challenger</button>
      <button id="btn-tune-eval">Evaluate</button>
      <button id="btn-tune-rollback">Rollback</button>
    </div>
  </section>

  <section class="card" style="margin-bottom:16px;">
    <h2>Director HITL Queue (/admin/hitl)</h2>
    <table>
      <thead><tr><th>ID</th><th>Status</th><th>Risk</th><th>Reason</th><th>Actions</th></tr></thead>
      <tbody id="hitl-body"></tbody>
    </table>
  </section>

  <section class="card">
    <div class="section-head">
      <h2 style="margin:0;">Recent Traces (/admin/traces)</h2>
      <input id="trace-filter" placeholder="Filter path, cache, target..." />
    </div>
    <table>
      <thead><tr><th>Operation</th><th>Path</th><th>Privacy</th><th>Cache</th><th>Target</th><th>Duration</th><th>Status</th></tr></thead>
      <tbody id="traces-body"></tbody>
    </table>
  </section>

<script>
(function() {
  var NL = String.fromCharCode(10);
  var tokenInput = document.getElementById("admin-token");
  var saved = sessionStorage.getItem("rora_admin_token");
  if (saved) tokenInput.value = saved;
  tokenInput.addEventListener("change", function() {
    sessionStorage.setItem("rora_admin_token", tokenInput.value);
  });

  var latestTraces = [];

  function authHeaders() {
    var h = { "Content-Type": "application/json" };
    if (tokenInput.value.trim()) h["Authorization"] = "Bearer " + tokenInput.value.trim();
    return h;
  }

  function makeCell(text) {
    var td = document.createElement("td");
    td.textContent = text === undefined || text === null ? "-" : String(text);
    return td;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function copyText(text, label) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function() {
        document.getElementById("copy-status").textContent = label;
      }, function() {
        document.getElementById("copy-status").textContent = "Select & Ctrl+C";
      });
    } else {
      document.getElementById("copy-status").textContent = "Select & Ctrl+C";
    }
    setTimeout(function() { document.getElementById("copy-status").textContent = ""; }, 2000);
  }

  function renderConnectSnippet() {
    var agent = document.getElementById("connect-agent").value;
    var base = window.location.origin + "/v1";
    var lines = [];
    if (agent === "open-webui") {
      lines.push("OPENAI_API_BASE_URL=" + base);
      lines.push("OPENAI_API_KEY=rora-local");
    } else if (agent === "aider") {
      lines.push("# PowerShell");
      lines.push('$env:OPENAI_API_BASE="' + base + '"');
      lines.push('$env:OPENAI_API_KEY="rora-local"');
      lines.push("aider --model openai/rora-auto");
    } else if (agent === "continue") {
      lines.push("# ~/.continue/config.yaml");
      lines.push("models:");
      lines.push("  - name: RORA (rora-auto)");
      lines.push("    provider: openai");
      lines.push("    model: rora-auto");
      lines.push("    apiBase: " + base);
      lines.push("    apiKey: rora-local");
    } else {
      lines.push("# PowerShell");
      lines.push('$env:OPENAI_BASE_URL="' + base + '"');
      lines.push('$env:OPENAI_API_KEY="rora-local"');
      lines.push("");
      lines.push("# Bash / Zsh");
      lines.push('export OPENAI_BASE_URL="' + base + '"');
      lines.push('export OPENAI_API_KEY="rora-local"');
    }
    lines.push("# Model: rora-auto (or rora-fast / rora-slow)");
    document.getElementById("connect-snippet").textContent = lines.join(NL);
  }

  document.getElementById("connect-agent").addEventListener("change", renderConnectSnippet);
  document.getElementById("btn-copy-connect").addEventListener("click", function() {
    copyText(document.getElementById("connect-snippet").textContent || "", "Copied!");
  });
  document.getElementById("btn-copy-curl").addEventListener("click", function() {
    var url = window.location.origin + "/v1/chat/completions";
    var payload = JSON.stringify({
      model: document.getElementById("pg-model").value || "rora-auto",
      messages: [{ role: "user", content: "Hello RORA" }]
    });
    var cmd = "curl -i -X POST " + JSON.stringify(url) + ' -H "Content-Type: application/json" -H "X-ControlPlane-Explain: true" -d ' + JSON.stringify(payload);
    copyText(cmd, "cURL copied!");
  });
  renderConnectSnippet();

  document.getElementById("preset-fast").addEventListener("click", function() {
    document.getElementById("pg-prompt").value = "Explain what an API gateway does in one sentence.";
  });
  document.getElementById("preset-code").addEventListener("click", function() {
    document.getElementById("pg-prompt").value = "/code Write a TypeScript binary search function with edge case handling.";
  });
  document.getElementById("preset-pii").addEventListener("click", function() {
    document.getElementById("pg-prompt").value = "Contact alice.rossi@example.com with API key sk-1234567890abcdef1234567890abcdef.";
  });

  async function loadModels() {
    try {
      var res = await fetch("/v1/models");
      if (!res.ok) return;
      var body = await res.json();
      var list = Array.isArray(body && body.data) ? body.data : [];
      document.getElementById("models-badge").textContent = "Models: " + list.length;
      var sel = document.getElementById("pg-model");
      var current = sel.value || "rora-auto";
      if (list.length > 0) {
        clearNode(sel);
        for (var i = 0; i < list.length; i++) {
          var id = list[i] && list[i].id;
          if (!id) continue;
          var opt = document.createElement("option");
          opt.value = id;
          opt.textContent = id;
          sel.appendChild(opt);
        }
        sel.value = current;
        if (!sel.value && sel.options.length > 0) sel.selectedIndex = 0;
      }
    } catch (e) {}
  }

  function renderTracesTable() {
    var q = (document.getElementById("trace-filter").value || "").trim().toLowerCase();
    var tbody = document.getElementById("traces-body");
    clearNode(tbody);
    for (var i = 0; i < latestTraces.length; i++) {
      var s = latestTraces[i] || {};
      var attrs = s.attributes || {};
      var rowValues = [
        s.name || "-",
        attrs["rora.path"] || "-",
        attrs["rora.privacy"] || "-",
        attrs["rora.cache"] || "-",
        attrs["rora.target"] || "-",
        s.durationMs !== undefined ? s.durationMs + "ms" : "-",
        attrs["http.status_code"] || s.status || "-"
      ];
      if (q && rowValues.join(" ").toLowerCase().indexOf(q) === -1) continue;
      var tr = document.createElement("tr");
      for (var c = 0; c < rowValues.length; c++) tr.appendChild(makeCell(rowValues[c]));
      tbody.appendChild(tr);
    }
  }

  document.getElementById("trace-filter").addEventListener("input", renderTracesTable);

  async function refreshAll() {
    try {
      var tunRes = await fetch("/admin/tuning", { headers: authHeaders() });
      if (tunRes.ok) {
        var tunJson = await tunRes.json();
        var champ = tunJson.state;
        document.getElementById("tuning-summary").textContent = "Champion: " + champ.variantId + " temp=" + champ.params.temperature + " lora=" + (champ.params.lora_adapter || "none") + " samples=" + champ.samples;
      }
    } catch (e) {}
    try {
      var flyRes = await fetch("/admin/tuning/flywheel", { headers: authHeaders() });
      if (flyRes.ok) {
        var flyJson = await flyRes.json();
        document.getElementById("flywheel-summary").textContent = "QLoRA: ready=" + flyJson.ready + " examples=" + flyJson.verifiedExamples + "/" + flyJson.minRequired + " quant=" + flyJson.hyperparams.quantization + " rank=" + flyJson.hyperparams.rank;
      }
    } catch (e) {}
    try {
      var stRes = await fetch("/admin/status", { headers: authHeaders() });
      if (stRes.ok) {
        var st = await stRes.json();
        var mode = st.director_mode || (st.director && st.director.mode) || "learning";
        document.getElementById("kpi-director").textContent = mode;
        document.getElementById("director-mode-select").value = mode;
        var pending = (st.hitl && st.hitl.pending !== undefined) ? st.hitl.pending : "-";
        var lessons = (st.lessons && st.lessons.active !== undefined) ? st.lessons.active : (st.lessons && st.lessons.total !== undefined ? st.lessons.total : "-");
        document.getElementById("kpi-hitl").textContent = pending + " / " + lessons;
        var cbState = (st.circuit_breaker && st.circuit_breaker.state) ? st.circuit_breaker.state : "closed";
        var cbBadge = document.getElementById("kpi-cb");
        cbBadge.textContent = "Circuit breaker: " + cbState;
        cbBadge.className = "badge " + (cbState === "closed" ? "badge-ok" : (cbState === "half-open" ? "badge-warn" : "badge-err"));
      }
    } catch (e) {
      document.getElementById("kpi-director").textContent = "auth/offline";
    }

    try {
      var trRes = await fetch("/admin/traces?limit=30", { headers: authHeaders() });
      if (trRes.ok) {
        var trJson = await trRes.json();
        latestTraces = Array.isArray(trJson) ? trJson : (trJson.traces || trJson.spans || trJson.items || []);
        var fastCount = 0;
        var hitCount = 0;
        var durations = [];
        for (var i = 0; i < latestTraces.length; i++) {
          var s = latestTraces[i] || {};
          var attrs = s.attributes || {};
          if (attrs["rora.path"] === "fast") fastCount++;
          if (attrs["rora.cache"] === "HIT") hitCount++;
          if (typeof s.durationMs === "number") durations.push(s.durationMs);
        }
        var total = latestTraces.length;
        var fastPct = total ? Math.round((fastCount / total) * 100) : 0;
        var hitPct = total ? Math.round((hitCount / total) * 100) : 0;
        document.getElementById("kpi-savings").textContent = fastPct + "% fast / " + hitPct + "% hit";
        document.getElementById("kpi-traces-count").textContent = "Traces analyzed: " + total;
        if (durations.length > 0) {
          durations.sort(function(a, b) { return a - b; });
          var p50 = durations[Math.floor(durations.length * 0.5)];
          var p95 = durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))];
          var sum = 0;
          for (var k = 0; k < durations.length; k++) sum += durations[k];
          document.getElementById("kpi-latency").textContent = Math.round(p50) + "ms / " + Math.round(p95) + "ms";
          document.getElementById("kpi-avg").textContent = "Average: " + Math.round(sum / durations.length) + " ms";
        } else {
          document.getElementById("kpi-latency").textContent = "-";
          document.getElementById("kpi-avg").textContent = "Average: -";
        }
        renderTracesTable();
      }
    } catch (e) {}

    try {
      var hRes = await fetch("/admin/hitl", { headers: authHeaders() });
      if (hRes.ok) {
        var hJson = await hRes.json();
        var items = Array.isArray(hJson) ? hJson : (hJson.sessions || hJson.items || hJson.hitl || []);
        var hBody = document.getElementById("hitl-body");
        clearNode(hBody);
        if (items.length === 0) {
          var emptyTr = document.createElement("tr");
          var td = makeCell("No HITL sessions.");
          td.colSpan = 5;
          emptyTr.appendChild(td);
          hBody.appendChild(emptyTr);
        } else {
          for (var j = 0; j < items.length; j++) {
            (function(item) {
              var tr = document.createElement("tr");
              tr.appendChild(makeCell(item.id));
              tr.appendChild(makeCell(item.status));
              tr.appendChild(makeCell(item.risk_level || "-"));
              tr.appendChild(makeCell(item.reason || item.prompt || "-"));
              var actTd = document.createElement("td");
              if (item.status === "pending") {
                var wrap = document.createElement("div");
                wrap.className = "row-actions";
                var btnApp = document.createElement("button");
                btnApp.textContent = "Approve";
                btnApp.addEventListener("click", function() { resolveHitl(item.id, "approved", false); });
                var btnLearn = document.createElement("button");
                btnLearn.textContent = "Approve + Lesson";
                btnLearn.addEventListener("click", function() { resolveHitl(item.id, "approved", true); });
                var btnRej = document.createElement("button");
                btnRej.textContent = "Reject";
                btnRej.addEventListener("click", function() { resolveHitl(item.id, "rejected", false); });
                wrap.appendChild(btnApp);
                wrap.appendChild(btnLearn);
                wrap.appendChild(btnRej);
                actTd.appendChild(wrap);
              } else {
                actTd.textContent = item.resolved_by || "-";
              }
              tr.appendChild(actTd);
              hBody.appendChild(tr);
            })(items[j]);
          }
        }
      }
    } catch (e) {}
  }

  async function resolveHitl(id, decision, saveAsLesson) {
    try {
      await fetch("/admin/hitl/" + encodeURIComponent(id) + "/resolve", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ decision: decision, save_as_lesson: saveAsLesson })
      });
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "HITL resolve failed: " + String(e);
    }
  }

  document.getElementById("btn-set-mode").addEventListener("click", async function() {
    try {
      var mode = document.getElementById("director-mode-select").value;
      await fetch("/admin/director/mode", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ mode: mode })
      });
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "Director mode update failed: " + String(e);
    }
  });

  document.getElementById("btn-sweep").addEventListener("click", async function() {
    try {
      var res = await fetch("/admin/director/sweep", { method: "POST", headers: authHeaders() });
      var text = await res.text();
      document.getElementById("pg-meta").textContent = "Director sweep HTTP " + res.status;
      try { document.getElementById("pg-output").textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { document.getElementById("pg-output").textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "Director sweep failed: " + String(e);
    }
  });

  document.getElementById("btn-tune-propose").addEventListener("click", async function() {
    try {
      var body = { temperature: document.getElementById("tune-temp").value ? Number(document.getElementById("tune-temp").value) : undefined, lora_adapter: document.getElementById("tune-lora").value || undefined };
      var res = await fetch("/admin/tuning/challenger", { method: "POST", headers: authHeaders(), body: JSON.stringify(body) });
      var text = await res.text();
      document.getElementById("pg-meta").textContent = "Tuning challenger HTTP " + res.status;
      try { document.getElementById("pg-output").textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { document.getElementById("pg-output").textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "Tuning challenger failed: " + String(e);
    }
  });
  document.getElementById("btn-tune-eval").addEventListener("click", async function() {
    try {
      var res = await fetch("/admin/tuning/evaluate", { method: "POST", headers: authHeaders() });
      var text = await res.text();
      document.getElementById("pg-meta").textContent = "Tuning evaluate HTTP " + res.status;
      try { document.getElementById("pg-output").textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { document.getElementById("pg-output").textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "Tuning evaluate failed: " + String(e);
    }
  });
  document.getElementById("btn-tune-rollback").addEventListener("click", async function() {
    try {
      var res = await fetch("/admin/tuning/rollback", { method: "POST", headers: authHeaders() });
      var text = await res.text();
      document.getElementById("pg-meta").textContent = "Tuning rollback HTTP " + res.status;
      try { document.getElementById("pg-output").textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { document.getElementById("pg-output").textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-output").textContent = "Tuning rollback failed: " + String(e);
    }
  });
  document.getElementById("btn-radar").addEventListener("click", async function() {
    try {
      var res = await fetch("/admin/radar/audit", { headers: authHeaders() });
      var text = await res.text();
      document.getElementById("pg-meta").textContent = "Radar audit HTTP " + res.status;
      try { document.getElementById("pg-output").textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { document.getElementById("pg-output").textContent = text; }
    } catch (e) {
      document.getElementById("pg-output").textContent = "Radar audit failed: " + String(e);
    }
  });

  document.getElementById("btn-plan").addEventListener("click", async function() {
    var prompt = document.getElementById("pg-prompt").value;
    var out = document.getElementById("pg-output");
    out.textContent = "Planning...";
    try {
      var res = await fetch("/v1/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: prompt })
      });
      var data = await res.json();
      document.getElementById("pg-meta").textContent = "HTTP " + res.status;
      out.textContent = JSON.stringify(data, null, 2);
      refreshAll();
    } catch (e) {
      document.getElementById("pg-meta").textContent = "Error";
      out.textContent = "Plan request failed: " + String(e);
    }
  });

  document.getElementById("btn-chat").addEventListener("click", async function() {
    var prompt = document.getElementById("pg-prompt").value;
    var model = document.getElementById("pg-model").value || "rora-auto";
    var out = document.getElementById("pg-output");
    out.textContent = "Sending...";
    try {
      var res = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-ControlPlane-Explain": "true" },
        body: JSON.stringify({ model: model, messages: [{ role: "user", content: prompt }] })
      });
      var meta = [
        "HTTP " + res.status,
        "path=" + (res.headers.get("X-Rora-Path") || "-"),
        "privacy=" + (res.headers.get("X-Rora-Privacy") || "-"),
        "cache=" + (res.headers.get("X-Rora-Cache") || "-")
      ].join(" | ");
      document.getElementById("pg-meta").textContent = meta;
      var text = await res.text();
      try { out.textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { out.textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-meta").textContent = "Error";
      out.textContent = "Chat request failed: " + String(e);
    }
  });

  document.getElementById("btn-responses").addEventListener("click", async function() {
    var prompt = document.getElementById("pg-prompt").value;
    var model = document.getElementById("pg-model").value || "rora-auto";
    var out = document.getElementById("pg-output");
    out.textContent = "Calling /v1/responses...";
    try {
      var res = await fetch("/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: model, input: prompt })
      });
      document.getElementById("pg-meta").textContent = "/v1/responses HTTP " + res.status;
      var text = await res.text();
      try { out.textContent = JSON.stringify(JSON.parse(text), null, 2); } catch (e) { out.textContent = text; }
      refreshAll();
    } catch (e) {
      document.getElementById("pg-meta").textContent = "Error";
      out.textContent = "Responses request failed: " + String(e);
    }
  });

  document.getElementById("btn-refresh").addEventListener("click", function() {
    loadModels();
    refreshAll();
  });
  loadModels();
  refreshAll();
  setInterval(function() {
    if (document.getElementById("auto-refresh").checked) refreshAll();
  }, 5000);
})();
</script>
</body>
</html>`;
}
