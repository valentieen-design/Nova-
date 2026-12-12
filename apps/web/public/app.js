// APEX web console. Vanilla ES module, no build step, CSP-safe (no inline handlers). Data via /v1 with X-Api-Key.
import { testBuilder, workflowBuilder } from "./builders.js";
const $ = (s, r = document) => r.querySelector(s);
const main = () => $("#main");
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pill = s => `<span class="pill ${esc(s)}">${esc(s)}</span>`;
let KEY = sessionStorage.getItem("apexKey") || "";

async function api(path, opts = {}) {
  const res = await fetch("/v1" + path, { ...opts, headers: { "content-type": "application/json", "x-api-key": KEY, ...(opts.headers || {}) } });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error(body.message || res.statusText), { body, status: res.status });
  return body;
}
function setTitle(t) { document.title = `${t} · APEX`; }
function focusMain() { main().focus({ preventScroll: true }); }

const views = {
  async dashboard() {
    const [a, runs] = await Promise.all([api("/analytics/summary"), api("/runs")]);
    const m = Object.fromEntries(a.metrics.map(x => [x.name, x]));
    setTitle("Dashboard");
    return `<h1>Quality dashboard</h1>
    <div class="kpis">
      <div class="kpi"><div class="l">Tests</div><div class="v">${a.tests}</div></div>
      <div class="kpi"><div class="l">Pass rate</div><div class="v">${(m.pass_rate.value * 100).toFixed(1)}%</div><div class="muted">${m.pass_rate.numerator}/${m.pass_rate.denominator} runs</div></div>
      <div class="kpi"><div class="l">Heal rate</div><div class="v">${(m.heal_rate.value * 100).toFixed(1)}%</div><div class="muted">${m.heal_rate.numerator}/${m.heal_rate.denominator} steps</div></div>
      <div class="kpi"><div class="l">p95 duration</div><div class="v">${(m.p95_duration_ms.value / 1000).toFixed(1)}s</div></div>
      <div class="kpi"><div class="l">Heals awaiting review</div><div class="v">${a.pendingHeals}</div></div>
    </div>
    <h2>Pass-rate trend</h2>
    <div class="card">${a.trend.length ? a.trend.map(t => `<div class="row"><span class="day">${esc(t.day)}</span><meter class="grow" min="0" max="1" value="${t.passRate}" aria-label="Pass rate on ${esc(t.day)}"></meter><span>${(t.passRate * 100).toFixed(0)}% of ${t.runs}</span></div>`).join("") : '<p class="muted">No runs yet.</p>'}</div>
    <h2>Latest runs</h2>${runTable(runs.items.slice(0, 10))}`;
  },
  async tests() {
    const t = await api("/tests"); setTitle("Tests");
    return `<h1>Tests</h1>
    <table><thead><tr><th>ID</th><th>Name</th><th>Type</th><th>Version</th><th>Tags</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
    ${t.items.map(x => `<tr><td><code>${esc(x.id)}</code></td><td>${esc(x.name)}</td><td>${esc(x.type)}</td><td>v${x.latestVersion}</td><td>${x.tags.map(esc).join(", ")}</td>
      <td><button data-run="${esc(x.id)}">Run</button></td></tr>`).join("") || '<tr><td colspan="6" class="muted">No tests yet.</td></tr>'}</tbody></table>
    <h2>Run environment</h2>
    <div class="card"><label for="runenv">Environment variables (JSON)</label><textarea id="runenv" class="short">{}</textarea></div>
    <h2>Create or update a test (DSL v4 JSON)</h2>
    <div class="card"><label for="dsl">Test definition</label><textarea id="dsl" spellcheck="false"></textarea>
    <div class="row"><button id="validate" class="secondary">Validate</button><button id="save">Save version</button><span id="vres" role="status" aria-live="polite"></span></div><ul id="issues" class="issues"></ul></div>`;
  },
  async runs() { const r = await api("/runs"); setTitle("Runs"); return `<h1>Runs</h1>${runTable(r.items)}`; },
  async run(id) {
    const r = await api("/runs/" + id); setTitle("Run " + id);
    setTimeout(() => stream(id), 0);
    return `<h1>Run <code>${esc(id)}</code> <span id="rstate">${pill(r.state.toLowerCase())}</span></h1>
    <p class="muted">Test <code>${esc(r.testId)}</code> · version <code>${esc(r.versionId)}</code></p>
    <div class="row"><button id="cancel" class="danger" data-id="${esc(id)}">Cancel run</button><button id="autofix" class="secondary" data-id="${esc(id)}">Propose auto-fix</button></div>
    <h2>Live step stream</h2><ol id="tl" class="timeline" aria-live="polite" aria-label="Step results"></ol>
    <div id="cls"></div><div id="fixout"></div>`;
  },
  async heals() {
    const h = await api("/heals"); setTitle("Healing review");
    return `<h1>Healing review</h1><p class="muted">Every heal is explainable: score parts are stored with the decision. Unreviewed heals block release by default.</p>
    <table><thead><tr><th>Heal</th><th>Test / step</th><th>Via</th><th>Score</th><th>Suggested locator</th><th>Status</th><th><span class="sr">Decision</span></th></tr></thead><tbody>
    ${h.items.map(x => `<tr><td><code>${esc(x.id)}</code></td><td>${esc(x.testId)} / <code>${esc(x.stepId)}</code></td><td>${esc(x.healed.via)}</td><td>${esc(x.healed.score ?? "-")}</td>
      <td><code>${esc(JSON.stringify(x.healed.suggestedLocator ?? ""))}</code></td><td>${pill(x.status)}</td>
      <td>${x.status === "pending" ? `<button data-heal="${esc(x.id)}" data-decision="approve">Approve</button> <button class="secondary" data-heal="${esc(x.id)}" data-decision="reject">Reject</button>` : esc(x.decidedBy)}</td></tr>`).join("") || '<tr><td colspan="7" class="muted">Nothing to review.</td></tr>'}</tbody></table>`;
  },
  async findings() {
    const f = await api("/findings"); setTitle("Findings");
    return `<h1>Findings</h1><p class="muted">Accessibility (axe-core), passive security and visual findings across runs. Export as SARIF from the CLI.</p>
    <table><thead><tr><th>Kind</th><th>Severity</th><th>Rule</th><th>Message</th><th>Target</th><th>Run</th></tr></thead><tbody>
    ${f.items.map(x => `<tr><td>${esc(x.kind)}</td><td>${pill(x.severity)}</td><td><code>${esc(x.ruleId)}</code></td><td>${esc(x.message)}</td><td><code>${esc(x.target)}</code></td><td><a href="#/run/${esc(x.runId)}">${esc(x.runId)}</a></td></tr>`).join("") || '<tr><td colspan="6" class="muted">No findings.</td></tr>'}</tbody></table>`;
  },
  async impact() {
    setTitle("Change impact");
    return `<h1>Change impact</h1><div class="card"><label for="graph">Knowledge graph (JSON: edges, tests)</label><textarea id="graph"></textarea>
    <label for="changed">Changed files (one per line)</label><textarea id="changed" class="short"></textarea>
    <label for="budget">Time budget (ms, optional)</label> <input id="budget" type="number" min="0">
    <div class="row"><button id="analyse">Analyse</button></div></div><div id="impactout"></div>`;
  },
  async gates() {
    const g = await api("/gates"); setTitle("Quality gates");
    return `<h1>Quality gates</h1>${g.items.map(p => `<div class="card"><h2>${esc(p.id)} <span class="muted">v${p.version}</span></h2>
    <table><thead><tr><th>Rule</th><th>Metric</th><th>Condition</th><th>Blocking</th></tr></thead><tbody>${p.rules.map(r => `<tr><td>${esc(r.id)}</td><td><code>${esc(r.metric)}</code></td><td>${esc(r.op)} ${esc(r.threshold)}</td><td>${r.blocking ? "yes" : "no"}</td></tr>`).join("")}</tbody></table></div>`).join("") || '<p class="muted">No gate policies. Create one with PUT /v1/gates/{id}.</p>'}`;
  },
  async audit() {
    const a = await api("/audit"); setTitle("Audit log");
    return `<h1>Audit log</h1><p>Hash chain: ${a.verification.valid ? pill("pass") + " verified" : pill("block") + " broken at " + esc(a.verification.brokenAt)}</p>
    <table><thead><tr><th>#</th><th>At</th><th>Actor</th><th>Action</th><th>Resource</th><th>Hash</th></tr></thead><tbody>
    ${a.items.slice().reverse().map(e => `<tr><td>${e.seq}</td><td>${esc(e.at)}</td><td><code>${esc(e.actor)}</code></td><td>${esc(e.action)}</td><td><code>${esc(e.resource)}</code></td><td><code>${esc(e.hash.slice(7, 19))}</code></td></tr>`).join("")}</tbody></table>`;
  },
};

function runTable(items) {
  return `<table><thead><tr><th>Run</th><th>Test</th><th>State</th><th>Duration</th><th>Created</th></tr></thead><tbody>
  ${items.map(r => `<tr><td><a href="#/run/${esc(r.id)}">${esc(r.id)}</a></td><td><code>${esc(r.testId)}</code></td><td>${pill((r.status || r.state).toLowerCase())}</td><td>${r.durationMs ?? "-"} ms</td><td>${esc(r.createdAt)}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">No runs yet.</td></tr>'}</tbody></table>`;
}

let es;
function stream(id) {
  es?.close();
  const tl = $("#tl"); if (!tl) return;
  // EventSource cannot send the X-Api-Key header, so the SSE stream is read with fetch() to keep the key out of URLs and logs.
  const ctrl = new AbortController(); es = { close: () => ctrl.abort() };
  fetch(`/v1/runs/${id}/events`, { headers: { "x-api-key": KEY }, signal: ctrl.signal }).then(async res => {
    const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf("\n\n")) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const data = /^data: (.*)$/m.exec(chunk)?.[1]; if (data) onEvent(JSON.parse(data)); }
    }
  }).catch(() => {});
}
function onEvent(ev) {
  if (ev.type === "run.state") $("#rstate").innerHTML = pill(ev.data.state.toLowerCase());
  if (ev.type === "step.completed") {
    const s = ev.data; const li = document.createElement("li"); li.className = "new";
    li.innerHTML = `<code>${esc(s.stepId)}</code><span>${esc(s.type)}</span><span>${pill(s.status)}</span><span>${s.durationMs} ms</span><span>${esc(s.message || "")}${s.healed ? ` <strong>healed via ${esc(s.healed.via)}${s.healed.score ? " @ " + esc(s.healed.score) : ""}</strong>` : ""}</span>`;
    $("#tl").appendChild(li);
  }
  if (ev.type === "run.completed") { $("#rstate").innerHTML = pill(ev.data.status); if (ev.data.classification) $("#cls").innerHTML = `<div class="card"><h2>Failure classification</h2><p>${pill(ev.data.classification.label)} confidence ${esc(ev.data.classification.confidence)}</p><ul>${ev.data.classification.evidence.map(e => `<li>${esc(e)}</li>`).join("")}</ul></div>`; }
}

let catalog;
const getCatalog = async () => (catalog ??= await api("/catalog"));
const ago = iso => iso ? new Date(iso).toLocaleString() : "-";
Object.assign(views, {
  async builder(arg) {
    setTitle("Test builder");
    let initial; if (arg) { const t = await api(`/tests/${encodeURIComponent(decodeURIComponent(arg))}`); initial = structuredClone(t.latest.definition); }
    return testBuilder(api, await getCatalog(), initial);
  },
  async workflows() {
    const [w, r] = await Promise.all([api("/workflows"), api("/workflow-runs")]); setTitle("Workflows");
    return `<h1>Workflows</h1><p class="muted">Visual CI/CD quality pipelines: tests, gates, approvals, HTTP deploy hooks and notifications, triggered manually, on a schedule, by signed webhook or from any CI system.</p>
    <p><a class="btn" href="#/workflow">New workflow</a></p>
    <table><thead><tr><th>Workflow</th><th>Version</th><th>Nodes</th><th>Triggers</th><th>Updated</th></tr></thead><tbody>
    ${w.items.map(x => `<tr><td><a href="#/workflow/${esc(x.id)}">${esc(x.name)}</a> <code>${esc(x.id)}</code></td><td>v${x.version}</td><td>${x.nodes}</td><td>${x.triggers.map(t => pill(t)).join(" ")}</td><td>${ago(x.updatedAt)}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">No workflows yet. Build one visually.</td></tr>'}</tbody></table>
    <h2>Recent workflow runs</h2><table><thead><tr><th>Run</th><th>Workflow</th><th>Status</th><th>Trigger</th><th>Waiting for approval</th><th>Started</th></tr></thead><tbody>
    ${r.items.map(x => `<tr><td><code>${esc(x.id)}</code></td><td><a href="#/workflow/${esc(x.workflowId)}">${esc(x.workflowId)}</a> v${x.version}</td><td>${pill(x.status)}</td><td>${esc(x.trigger)}</td><td>${x.pendingApprovals.map(p => `<button class="secondary" data-wfapprove="${esc(x.id)}" data-node="${esc(p.nodeId)}">Approve ${esc(p.nodeId)}</button>`).join(" ") || "-"}</td><td>${ago(x.createdAt)}</td></tr>`).join("") || '<tr><td colspan="6" class="muted">No runs yet.</td></tr>'}</tbody></table>`;
  },
  async workflow(arg) {
    setTitle("Workflow builder");
    let initial; if (arg) initial = (await api(`/workflows/${encodeURIComponent(arg)}`)).definition;
    return workflowBuilder(api, await getCatalog(), initial && structuredClone(initial));
  },
  async quality() {
    const q = await api("/analytics/quality-scores"); setTitle("Quality scores");
    return `<h1>Test quality scores</h1><p class="muted">Score = 100 × (0.5 pass rate + 0.3 stability + 0.2 first-attempt reliability). A test needs at least 3 runs to be scored.</p>
    <table><thead><tr><th>Test</th><th>Score</th><th>Status</th><th>Runs</th><th>Pass rate</th><th>Stability</th><th>Reliability</th></tr></thead><tbody>
    ${q.items.map(x => `<tr><td><code>${esc(x.testId)}</code></td><td>${x.score ?? "-"}</td><td>${pill(x.status)}</td><td>${x.runs}</td><td>${x.passRate != null ? (x.passRate * 100).toFixed(0) + "%" : "-"}</td><td>${x.stability ?? "-"}</td><td>${x.reliability ?? "-"}</td></tr>`).join("") || '<tr><td colspan="7" class="muted">No runs yet.</td></tr>'}</tbody></table>`;
  },
  async traceability() {
    const t = await api("/traceability"); setTitle("Traceability");
    return `<h1>Requirements traceability</h1>
    <div class="kpis"><div class="kpi"><div class="l">Requirements</div><div class="v">${t.coverage.total}</div></div><div class="kpi"><div class="l">Covered by a test</div><div class="v">${t.coverage.covered}</div></div><div class="kpi"><div class="l">Verified (latest run passed)</div><div class="v">${t.coverage.verified}</div></div></div>
    <form id="reqform" class="card row" aria-label="Add requirement"><label for="req-id">Id</label><input id="req-id" required placeholder="REQ-12"><label for="req-title">Title</label><input id="req-title" required class="wide"><label for="req-src">Source</label><input id="req-src" placeholder="jira:PAY-12"><button>Add requirement</button></form>
    <p class="muted">Link a test to a requirement by listing the id in the test's <code>test.requirements</code> array.</p>
    <table><thead><tr><th>Requirement</th><th>Status</th><th>Tests (latest result)</th></tr></thead><tbody>
    ${t.rows.map(r => `<tr><td><code>${esc(r.requirement.id)}</code> ${esc(r.requirement.title)}</td><td>${pill(r.status)}</td><td>${r.tests.map(x => `<code>${esc(x.testId)}</code> ${pill(x.lastStatus)}`).join(" ") || "-"}</td></tr>`).join("") || '<tr><td colspan="3" class="muted">No requirements yet.</td></tr>'}</tbody></table>`;
  },
  async agents() {
    const [g, a] = await Promise.all([api("/guardrails"), api("/agent-actions")]); setTitle("Agent guardrails");
    return `<h1>AI agent guardrails</h1><p class="muted">Every action an AI agent (MCP client, IDE agent, autonomous fixer) takes goes through this policy. The most specific rule wins; on a tie <em>block</em> wins; anything unmatched needs human approval. An agent can never approve its own action.</p>
    <table><thead><tr><th>Action</th><th>Environment</th><th>Decision</th><th>Reason</th></tr></thead><tbody>${g.rules.map(r => `<tr><td><code>${esc(r.action)}</code></td><td>${esc(r.scope?.environment ?? "any")}</td><td>${pill(r.decision)}</td><td>${esc(r.reason ?? "")}</td></tr>`).join("")}</tbody></table>
    <h2>Agent action queue</h2><table><thead><tr><th>Action</th><th>Agent</th><th>Status</th><th>Reason</th><th>Decide</th></tr></thead><tbody>
    ${a.items.map(p => `<tr><td><code>${esc(p.request.action)}</code> ${esc(p.request.summary ?? "")}</td><td>${esc(p.request.agentId)}</td><td>${pill(p.status)}</td><td>${esc(p.reason)}</td><td>${p.status === "pending" ? `<button data-agent="${esc(p.id)}" data-decision="approve">Approve</button> <button class="secondary" data-agent="${esc(p.id)}" data-decision="reject">Reject</button>` : "-"}</td></tr>`).join("") || '<tr><td colspan="5" class="muted">No agent actions yet.</td></tr>'}</tbody></table>`;
  },
});

async function route() {
  const [, view = "dashboard", arg] = location.hash.split("/");
  document.querySelectorAll("[data-nav]").forEach(a => a.dataset.nav === view ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  if (!KEY) return;
  try { const out = await (views[view] || views.dashboard)(arg); if (typeof out === "string") main().innerHTML = out; else { main().innerHTML = out.html; out.mount(); } focusMain(); }
  catch (e) { main().innerHTML = `<h1>Error</h1><p role="alert">${esc(e.message)}</p>`; }
}

document.addEventListener("click", async e => {
  const t = e.target.closest("button"); if (!t) return;
  try {
    if (t.dataset.run) { const env = JSON.parse($("#runenv").value || "{}"); const r = await api(`/tests/${t.dataset.run}/runs`, { method: "POST", body: JSON.stringify({ env }), headers: { "idempotency-key": crypto.randomUUID() } }); location.hash = `#/run/${r.id}`; }
    if (t.dataset.wfapprove) { await api(`/workflow-runs/${t.dataset.wfapprove}/approvals/${t.dataset.node}`, { method: "POST", body: JSON.stringify({ approve: true }) }); route(); }
    if (t.dataset.agent) { await api(`/agent-actions/${t.dataset.agent}/${t.dataset.decision}`, { method: "POST" }); route(); }
    if (t.dataset.heal) { await api(`/heals/${t.dataset.heal}/${t.dataset.decision}`, { method: "POST" }); route(); }
    if (t.id === "cancel") { await api(`/runs/${t.dataset.id}/cancel`, { method: "POST" }); }
    if (t.id === "autofix") { const p = await api(`/runs/${t.dataset.id}/auto-fix`, { method: "POST" }); $("#fixout").innerHTML = `<div class="card"><h2>Proposed patch (${p.proposals.length} change${p.proposals.length === 1 ? "" : "s"}, requires approval)</h2><pre>${esc(p.diff)}</pre></div>`; }
    if (t.id === "validate" || t.id === "save") {
      const def = JSON.parse($("#dsl").value);
      const r = t.id === "validate" ? await api(`/tests/${encodeURIComponent(def.test?.id || "draft")}/validate`, { method: "POST", body: JSON.stringify(def) }) : await api("/tests", { method: "POST", body: JSON.stringify(def), headers: { "idempotency-key": crypto.randomUUID() } });
      $("#vres").textContent = t.id === "validate" ? (r.valid ? `Valid · ${r.stepCount} steps · ${r.contentHash.slice(0, 19)}` : "Invalid") : `Saved v${r.version} (${r.contentHash.slice(0, 19)})`;
      $("#issues").innerHTML = (r.issues || []).map(i => `<li><code>${esc(i.code)}</code> ${esc(i.stepId || "")} ${esc(i.message)}</li>`).join("");
      if (t.id === "save") route();
    }
    if (t.id === "analyse") {
      const r = await api("/change-validations", { method: "POST", body: JSON.stringify({ graph: JSON.parse($("#graph").value), changedFiles: $("#changed").value.split("\n").map(s => s.trim()).filter(Boolean), budgetMs: Number($("#budget").value) || undefined }) });
      $("#impactout").innerHTML = `<h2>Impacted tests</h2><table><thead><tr><th>Test</th><th>Risk score</th><th>Path</th></tr></thead><tbody>${r.impacted.map(i => `<tr><td><code>${esc(i.testId)}</code></td><td>${i.score}</td><td>${i.via.map(esc).join(" → ")}</td></tr>`).join("")}</tbody></table>
      <h2>Coverage gaps</h2><p>${r.uncovered.length ? r.uncovered.map(u => `<code>${esc(u)}</code>`).join(" ") : "None"}</p><p class="muted">Selected duration ${r.selectedDurationMs} ms</p>`;
    }
  } catch (err) {
    const issues = err.body?.details?.issues; if (issues && $("#issues")) $("#issues").innerHTML = issues.map(i => `<li><code>${esc(i.code)}</code> ${esc(i.stepId || "")} ${esc(i.message)}</li>`).join("");
    const out = $("#vres") || main(); out.insertAdjacentHTML("beforeend", ` <span role="alert" class="pill failed">${esc(err.message)}</span>`);
  }
});

document.addEventListener("submit", async e => {
  if (e.target.id !== "reqform") return; e.preventDefault();
  try { await api("/requirements", { method: "POST", body: JSON.stringify({ id: $("#req-id").value.trim(), title: $("#req-title").value.trim(), source: $("#req-src").value.trim() || undefined }) }); route(); }
  catch (err) { e.target.insertAdjacentHTML("beforeend", ` <span role="alert" class="pill failed">${esc(err.message)}</span>`); }
});
$("#keyform")?.addEventListener("submit", async e => {
  e.preventDefault(); KEY = $("#apikey").value.trim(); sessionStorage.setItem("apexKey", KEY);
  try { await api("/tests"); $("#conn").textContent = "Connected"; route(); } catch (err) { $("#conn").textContent = "Rejected: " + err.message; }
});
window.addEventListener("hashchange", route);
if (KEY) { $("#conn").textContent = "Connected"; route(); }
