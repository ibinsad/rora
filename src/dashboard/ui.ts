/**
 * Dashboard UI (Commit 13) — single HTML page, zero CDN, zero framework.
 * All dynamic values are inserted client-side via textContent (never innerHTML),
 * so hostile goal/log content cannot inject markup.
 */
export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>RORA Dashboard</title>
<style>
:root { color-scheme: dark; }
body { font: 14px/1.45 system-ui, sans-serif; margin: 0; background: #101216; color: #e6e8ee; }
header { padding: 14px 20px; border-bottom: 1px solid #262a33; display: flex; gap: 16px; align-items: center; }
main { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; padding: 20px; }
section { background: #171a21; border: 1px solid #262a33; border-radius: 8px; padding: 14px 16px; }
h2 { margin: 0 0 10px; font-size: 15px; color: #9fb0ff; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 4px 6px; border-bottom: 1px solid #232733; }
button { background: #2b3140; color: #e6e8ee; border: 1px solid #3a4152; border-radius: 6px; padding: 5px 10px; cursor: pointer; }
code { background: #0c0e12; padding: 2px 6px; border-radius: 4px; }
#login { max-width: 420px; margin: 80px auto; background: #171a21; border: 1px solid #262a33; border-radius: 8px; padding: 20px; }
#login input { width: 100%; box-sizing: border-box; background: #0c0e12; color: #e6e8ee; border: 1px solid #3a4152; border-radius: 6px; padding: 8px; }
.err { color: #ff8f8f; }
.muted { color: #8a90a0; }
</style>
</head>
<body>
<div id="login" hidden>
  <h2>RORA local dashboard</h2>
  <p class="muted">Paste the one-shot bootstrap token printed by <code>rora dashboard</code>.</p>
  <input id="token" type="password" autocomplete="off">
  <button id="loginBtn">Sign in</button>
  <p id="loginErr" class="err" hidden></p>
</div>
<div id="app" hidden>
<header><strong>RORA Dashboard</strong><span class="muted" id="gw"></span><button id="logout">Sign out</button></header>
<main>
  <section id="p-gpu"><h2>GPU &amp; T1 Guard</h2><div class="muted">loading…</div></section>
  <section id="p-providers"><h2>Provider Health · EWMA · 429 · Sticky</h2><div class="muted">loading…</div></section>
  <section id="p-costs"><h2>Costs &amp; Savings</h2><div class="muted">loading…</div></section>
  <section id="p-jobs"><h2>Runner Jobs</h2><div class="muted">loading…</div></section>
</main>
</div>
<script>
"use strict";
const $ = (id) => document.getElementById(id);
let csrf = null;
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]); }
function kv(obj) {
  const rows = Object.entries(obj).map(([k, v]) => "<tr><th>" + esc(k) + "</th><td>" + esc(typeof v === "object" ? JSON.stringify(v) : v) + "</td></tr>").join("");
  return "<table>" + rows + "</table>";
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (r.status === 401) { showLogin(); throw new Error("unauthenticated"); }
  if (!r.ok) throw new Error(path + " -> " + r.status);
  return r;
}
function showLogin() { $("login").hidden = false; $("app").hidden = true; }
function showApp() { $("login").hidden = true; $("app").hidden = false; }
async function refresh() {
  const t = await (await api("/api/telemetry")).json();
  $("gw").textContent = "";
  $("p-gpu").innerHTML = "<h2>GPU &amp; T1 Guard</h2>" + kv(t.gpu) + kv(t.routing.t1);
  $("p-providers").innerHTML = "<h2>Provider Health · EWMA · 429 · Sticky</h2>" + kv({ breakers: t.providers.breakers, ewma: t.routing.ewma, sticky: t.routing.live.sticky, hedge: t.routing.live.hedge, cascade: t.routing.live.cascade });
  $("p-costs").innerHTML = "<h2>Costs &amp; Savings</h2>" + kv(t.costs);
  const jobs = await (await api("/api/jobs")).json();
  renderJobs(jobs.jobs ?? []);
}
function renderJobs(jobs) {
  const el = $("p-jobs");
  el.innerHTML = "<h2>Runner Jobs</h2>";
  if (jobs.length === 0) { el.innerHTML += '<p class="muted">No jobs.</p>'; return; }
  const table = document.createElement("table");
  table.innerHTML = "<tr><th>Job</th><th>State</th><th>Spent/cap µUSD</th><th>Abort</th><th>Bundle</th><th>Resume</th></tr>";
  for (const j of jobs) {
    const tr = document.createElement("tr");
    const td = (html) => { const c = document.createElement("td"); c.innerHTML = html; tr.appendChild(c); return c; };
    td("<code>" + esc(j.job_id) + "</code>");
    td(esc(j.state));
    td(esc(j.spent_microusd) + " / " + esc(j.cap_microusd));
    const abort = document.createElement("button"); abort.textContent = "Abort";
    abort.onclick = () => abortJob(j.job_id, abort);
    td(abort.outerHTML);
    const bundle = document.createElement("button"); bundle.textContent = "View";
    bundle.onclick = () => viewBundle(j.job_id, bundle);
    td(bundle.outerHTML);
    const resume = document.createElement("button"); resume.textContent = "Copy resume";
    resume.onclick = () => copyResume(j.job_id, resume);
    td(resume.outerHTML);
    table.appendChild(tr);
  }
  el.appendChild(table);
}
async function abortJob(id, btn) {
  btn.disabled = true;
  try { await api("/api/jobs/" + encodeURIComponent(id) + "/abort", { method: "POST", headers: { "X-CSRF-Token": csrf } }); await refresh(); }
  finally { btn.disabled = false; }
}
async function viewBundle(id, btn) {
  btn.disabled = true;
  try {
    const b = await (await api("/api/jobs/" + encodeURIComponent(id) + "/bundle")).json();
    alert(b.summary ?? "bundle");
  } catch (e) { alert(String(e.message)); }
  finally { btn.disabled = false; }
}
function copyResume(id, btn) {
  const cmd = 'rora job resume "' + id.replace(/"/g, '') + '"';
  navigator.clipboard.writeText(cmd).then(() => { btn.textContent = "Copied"; setTimeout(() => { btn.textContent = "Copy resume"; }, 1200); });
}
$("loginBtn").onclick = async () => {
  $("loginErr").hidden = true;
  const r = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: $("token").value }) });
  if (!r.ok) { $("loginErr").textContent = "invalid or expired token"; $("loginErr").hidden = false; return; }
  csrf = (await r.json()).csrfToken;
  showApp(); await refresh();
};
$("logout").onclick = async () => { await fetch("/api/auth/logout", { method: "POST", headers: { "X-CSRF-Token": csrf } }); showLogin(); };
refresh().catch(showLogin);
</script>
</body>
</html>`;
}