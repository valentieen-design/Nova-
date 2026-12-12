// APEX visual builders: drag-and-drop test builder and workflow (CI/CD pipeline) builder.
// CSP-safe: no inline handlers or style attributes; positions use SVG attributes and CSSOM only.
// Every drag interaction has a keyboard/button equivalent (WCAG 2.2 SC 2.5.7 Dragging Movements).
const SVGNS = "http://www.w3.org/2000/svg";
const $ = (s, r = document) => r.querySelector(s);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const STEP_DEFAULTS = {
  navigate: { target: "{{baseUrl}}/" }, click: { locator: { strategy: "role", role: "button", name: "Submit" } }, fill: { locator: { strategy: "label", value: "Email" }, value: "" },
  select: { locator: { strategy: "label", value: "" }, value: "" }, check: { locator: { strategy: "label", value: "" } }, uncheck: { locator: { strategy: "label", value: "" } },
  hover: { locator: { strategy: "text", value: "" } }, double_click: { locator: { strategy: "text", value: "" } }, press: { value: "Enter" },
  wait_for: { locator: { strategy: "text", value: "" } }, wait_not_present: { locator: { strategy: "text", value: "" } },
  assert: { assertion: { kind: "visible", target: { strategy: "text", value: "" } } }, a11y_scan: { assertion: { kind: "a11y_violations_max", expected: 0 } },
  screenshot: {}, perf_metrics: {}, security_scan: {}, reload: {}, go_back: {}, http_request: { request: { method: "GET", url: "{{baseUrl}}/api" } },
  set_variable: { target: "name", value: "" }, generate_data: { target: "email", value: "email" }, totp: { target: "code", value: "{{mfaSecret}}" },
  extract_text: { locator: { strategy: "css", value: "" }, target: "text" }, upload: { locator: { strategy: "label", value: "" }, files: [""] },
  visual_check: { value: "baseline-name" }, download: { locator: { strategy: "text", value: "" }, target: "file" },
  db_query: { value: "select count(*) as n from orders", options: { connection: "dbUrl" }, assertion: { kind: "db_value", path: "n", expected: "1" } },
};
const summary = s => {
  const L = s.locator ? `${s.locator.strategy}${s.locator.role ? ":" + s.locator.role : ""} "${s.locator.name ?? s.locator.value ?? ""}"` : "";
  if (s.type === "navigate") return s.target; if (s.type === "fill") return `${L} ← ${s.value}`; if (s.type === "assert") return `${s.assertion?.kind} ${s.assertion?.target ? (s.assertion.target.value ?? "") : ""} ${s.assertion?.expected ?? ""}`;
  if (s.type === "http_request") return `${s.request?.method} ${s.request?.url}`; if (s.type === "db_query") return s.value; return L || s.value || s.target || "";
};

// ---------------------------------------------------------------- test builder
export function testBuilder(api, catalog, initial) {
  let def = initial ?? { schemaVersion: "4.0", test: { id: "t-new", name: "New test", type: "browser", objective: "Describe what this test proves", tags: [] }, variables: [{ name: "baseUrl", type: "string", source: "environment" }], steps: [] };
  let selected = -1; let n = def.steps.length;
  const families = {};
  for (const [type, spec] of Object.entries(catalog.steps)) if (!["group", "loop", "if", "retry_block", "use_flow", "mock_route", "evaluate", "drag_to", "switch_tab", "scroll_to", "email_wait", "pdf_check"].includes(type)) (families[spec.family] ??= []).push(type);
  const html = `<h1>Test builder</h1>
  <p class="muted">Drag steps from the palette onto the canvas, or focus a step type and press <kbd>Enter</kbd>. Reorder by dragging or with the arrow buttons. The JSON on the right is the test: what you see is what runs.</p>
  <div class="card"><label for="tb-intent">Describe the test in plain language (one instruction per line)</label>
    <textarea id="tb-intent" class="short" placeholder="Go to the home page&#10;Type &quot;omar@blitzcreed.test&quot; into Email&#10;Click the Sign in button&#10;Verify the page shows &quot;Welcome&quot;"></textarea>
    <div class="row"><button id="tb-author" class="secondary">Build steps from text</button><span id="tb-authout" role="status" aria-live="polite"></span></div><ul id="tb-decisions" class="issues"></ul></div>
  <div class="builder">
    <section class="palette" aria-labelledby="pal-h"><h2 id="pal-h">Steps</h2>
      ${Object.entries(families).map(([f, types]) => `<h3>${esc(f)}</h3><ul class="chips">${types.map(t => `<li><button class="chip" draggable="true" data-add-step="${esc(t)}" aria-label="Add ${esc(t)} step">${esc(t)}</button></li>`).join("")}</ul>`).join("")}
    </section>
    <section class="canvas" aria-labelledby="can-h"><h2 id="can-h">Test steps</h2>
      <div class="meta"><label for="tb-id">Test id</label><input id="tb-id"><label for="tb-name">Name</label><input id="tb-name"><label for="tb-type">Type</label><select id="tb-type"><option>browser</option><option>api</option></select>
      <label for="tb-obj">Objective</label><input id="tb-obj" class="wide"></div>
      <ol id="tb-steps" class="steps dropzone" aria-label="Steps; drop here"></ol>
      <div class="row"><button id="tb-validate" class="secondary">Validate</button><button id="tb-save">Save version</button><button id="tb-run" class="secondary">Save and run</button><span id="tb-res" role="status" aria-live="polite"></span></div>
      <ul id="tb-issues" class="issues"></ul>
    </section>
    <section class="inspector" aria-labelledby="ins-h"><h2 id="ins-h">Inspector</h2><div id="tb-inspector"><p class="muted">Select a step to edit it.</p></div>
      <h2>Test JSON</h2><pre id="tb-json" class="json" tabindex="0" aria-label="Test definition JSON"></pre></section>
  </div>`;

  const mount = () => {
    const list = $("#tb-steps");
    const sync = () => { $("#tb-json").textContent = JSON.stringify(def, null, 2); };
    const meta = () => { $("#tb-id").value = def.test.id; $("#tb-name").value = def.test.name; $("#tb-type").value = def.test.type; $("#tb-obj").value = def.test.objective; };
    const render = () => {
      list.innerHTML = def.steps.map((s, i) => `<li draggable="true" data-i="${i}" class="step${i === selected ? " sel" : ""}">
        <span class="grip" aria-hidden="true">⠿</span><button class="link" data-sel="${i}"><code>${esc(s.id)}</code> <strong>${esc(s.type)}</strong> <span class="muted">${esc(summary(s))}</span></button>
        <span class="acts"><button class="icon" data-up="${i}" aria-label="Move ${esc(s.id)} up" ${i === 0 ? "disabled" : ""}>↑</button><button class="icon" data-down="${i}" aria-label="Move ${esc(s.id)} down" ${i === def.steps.length - 1 ? "disabled" : ""}>↓</button><button class="icon" data-del="${i}" aria-label="Remove ${esc(s.id)}">✕</button></span></li>`).join("")
        || '<li class="empty muted">Drop steps here</li>';
      sync(); inspector();
    };
    const add = (type, at = def.steps.length) => { const s = { id: `s${++n}`, type, ...structuredClone(STEP_DEFAULTS[type] ?? {}) }; def.steps.splice(at, 0, s); selected = at; render(); };
    const field = (label, path, value, kind = "text") => `<label for="f-${path}">${esc(label)}</label>${kind === "area" ? `<textarea id="f-${path}" data-path="${path}" class="short">${esc(value)}</textarea>` : `<input id="f-${path}" data-path="${path}" value="${esc(value)}">`}`;
    const inspector = () => {
      const box = $("#tb-inspector"); const s = def.steps[selected];
      if (!s) { box.innerHTML = '<p class="muted">Select a step to edit it.</p>'; return; }
      const strategies = ["role", "label", "text", "test_id", "placeholder", "css"];
      box.innerHTML = `<p><code>${esc(s.id)}</code> · ${esc(s.type)}</p>
        ${field("Description (intent)", "description", s.description ?? "")}
        ${s.locator ? `<fieldset><legend>Element</legend><label for="f-locator.strategy">Find by</label><select id="f-locator.strategy" data-path="locator.strategy">${strategies.map(x => `<option ${s.locator.strategy === x ? "selected" : ""}>${x}</option>`).join("")}</select>
          ${s.locator.strategy === "role" ? field("Role", "locator.role", s.locator.role ?? "") + field("Accessible name", "locator.name", s.locator.name ?? "") : field("Value", "locator.value", s.locator.value ?? "")}</fieldset>` : ""}
        ${"target" in s && s.type !== "assert" ? field(s.type === "navigate" ? "URL" : "Variable / target", "target", s.target ?? "") : ""}
        ${"value" in s ? field(s.type === "db_query" ? "SQL (read-only)" : "Value", "value", s.value ?? "", s.type === "db_query" ? "area" : "text") : ""}
        ${s.assertion ? `<fieldset><legend>Assertion</legend><label for="f-assertion.kind">Kind</label><select id="f-assertion.kind" data-path="assertion.kind">${catalog.assertions.map(k => `<option ${s.assertion.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select>
          ${field("Expected", "assertion.expected", s.assertion.expected ?? "")}${s.assertion.target ? field("Target text / selector", "assertion.target.value", s.assertion.target.value ?? "") : ""}${"path" in s.assertion || /json|db_value/.test(s.assertion.kind) ? field("Path / column", "assertion.path", s.assertion.path ?? "") : ""}</fieldset>` : ""}
        ${s.request ? field("Method", "request.method", s.request.method) + field("URL", "request.url", s.request.url) : ""}
        ${field("Timeout (ms, blank = learned/default)", "timeoutMs", s.timeoutMs ?? "")}
        <label for="f-healing">Healing</label><select id="f-healing" data-path="healing">${["", "allow", "review", "strict"].map(h => `<option value="${h}" ${(s.healing ?? "") === h ? "selected" : ""}>${h || "policy default"}</option>`).join("")}</select>
        <label class="inline"><input type="checkbox" id="f-breakpoint" data-path="breakpoint" ${s.breakpoint ? "checked" : ""}> Breakpoint (live debugger pauses here)</label>`;
    };
    const setPath = (obj, path, v) => { const ks = path.split("."); let o = obj; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; const last = ks.at(-1);
      if (v === "" && ["timeoutMs", "healing", "description"].includes(last)) delete o[last]; else o[last] = last === "timeoutMs" || (last === "expected" && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : v; };

    // palette: click/Enter adds; drag drops at a position
    document.querySelectorAll("[data-add-step]").forEach(b => {
      b.addEventListener("click", () => add(b.dataset.addStep));
      b.addEventListener("dragstart", e => { e.dataTransfer.setData("text/apex-step", b.dataset.addStep); e.dataTransfer.effectAllowed = "copy"; });
    });
    const indexAt = y => { const items = [...list.querySelectorAll("li[data-i]")]; const i = items.findIndex(li => { const r = li.getBoundingClientRect(); return y < r.top + r.height / 2; }); return i < 0 ? def.steps.length : i; };
    list.addEventListener("dragstart", e => { const li = e.target.closest("li[data-i]"); if (li) { e.dataTransfer.setData("text/apex-move", li.dataset.i); e.dataTransfer.effectAllowed = "move"; } });
    list.addEventListener("dragover", e => { e.preventDefault(); list.classList.add("over"); });
    list.addEventListener("dragleave", () => list.classList.remove("over"));
    list.addEventListener("drop", e => {
      e.preventDefault(); list.classList.remove("over"); const at = indexAt(e.clientY);
      const t = e.dataTransfer.getData("text/apex-step"); if (t) return add(t, at);
      const from = Number(e.dataTransfer.getData("text/apex-move")); if (Number.isNaN(from)) return;
      const [s] = def.steps.splice(from, 1); const to = at > from ? at - 1 : at; def.steps.splice(to, 0, s); selected = to; render();
    });
    list.addEventListener("click", e => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.sel) { selected = Number(b.dataset.sel); render(); $("#tb-inspector input, #tb-inspector select")?.focus(); }
      const mv = (i, d) => { const [s] = def.steps.splice(i, 1); def.steps.splice(i + d, 0, s); selected = i + d; render(); list.querySelector(`[data-sel="${selected}"]`)?.focus(); };
      if (b.dataset.up) mv(Number(b.dataset.up), -1); if (b.dataset.down) mv(Number(b.dataset.down), 1);
      if (b.dataset.del) { def.steps.splice(Number(b.dataset.del), 1); selected = -1; render(); }
    });
    $("#tb-inspector").addEventListener("input", e => { const p = e.target.dataset.path; if (!p) return; const s = def.steps[selected];
      if (p === "breakpoint") { if (e.target.checked) s.breakpoint = true; else delete s.breakpoint; }
      else if (p === "locator.strategy") { s.locator = { strategy: e.target.value, ...(e.target.value === "role" ? { role: "button", name: "" } : { value: "" }) }; render(); return; }
      else setPath(s, p, e.target.value);
      list.querySelector(`[data-i="${selected}"] .muted`).textContent = summary(s); sync(); });
    for (const [id, k] of [["tb-id", "id"], ["tb-name", "name"], ["tb-type", "type"], ["tb-obj", "objective"]]) $("#" + id).addEventListener("input", e => { def.test[k] = e.target.value; sync(); });

    const report = (r, prefix) => { $("#tb-issues").innerHTML = (r.issues || []).map(i => `<li><code>${esc(i.code)}</code> ${esc(i.stepId || "")} ${esc(i.message)}</li>`).join(""); $("#tb-res").textContent = prefix; };
    $("#tb-validate").addEventListener("click", async () => { const r = await api(`/tests/${encodeURIComponent(def.test.id)}/validate`, { method: "POST", body: JSON.stringify(def) }); report(r, r.valid ? `Valid · ${r.stepCount} steps` : `${r.issues.length} issue(s)`); });
    const save = async () => { try { const v = await api("/tests", { method: "POST", body: JSON.stringify(def), headers: { "idempotency-key": crypto.randomUUID() } }); report({ issues: [] }, `Saved v${v.version}`); return v; } catch (e) { report(e.body?.details ?? { issues: [] }, "Not saved: " + e.message); } };
    $("#tb-save").addEventListener("click", save);
    $("#tb-run").addEventListener("click", async () => { if (!(await save())) return; let env = {}; try { env = JSON.parse(sessionStorage.getItem("apexEnv") || "{}"); } catch {} const r = await api(`/tests/${encodeURIComponent(def.test.id)}/runs`, { method: "POST", body: JSON.stringify({ env }), headers: { "idempotency-key": crypto.randomUUID() } }); location.hash = `#/run/${r.id}`; });
    $("#tb-author").addEventListener("click", async () => {
      const r = await api("/authoring/compile", { method: "POST", body: JSON.stringify({ text: $("#tb-intent").value, name: def.test.name !== "New test" ? def.test.name : undefined }) });
      def = { ...r.definition, test: { ...r.definition.test, id: def.test.id !== "t-new" ? def.test.id : r.definition.test.id } }; n = def.steps.length; selected = -1; meta(); render();
      $("#tb-authout").textContent = `${def.steps.length} step(s) built${r.unrecognised.length ? `, ${r.unrecognised.length} not understood` : ""}`;
      $("#tb-decisions").innerHTML = [...r.decisions.map(d => `<li>${esc(d)}</li>`), ...r.unrecognised.map(u => `<li><strong>Not understood:</strong> ${esc(u)}</li>`)].join("");
    });
    meta(); render();
  };
  return { html, mount };
}

// ---------------------------------------------------------------- workflow builder
export function workflowBuilder(api, catalog, initial) {
  let wf = initial ?? { schemaVersion: "1.0", id: "wf-release", name: "Release pipeline", triggers: [{ type: "manual" }], nodes: [], edges: [], concurrency: 8 };
  let sel = null; let n = wf.nodes.length; let runId = null;
  const kinds = catalog.workflowNodes; const W = 168, H = 56;
  const html = `<h1>Workflow builder</h1>
  <p class="muted">Build CI/CD quality pipelines visually. Drag a node onto the canvas, then drag from a node's right-hand port to another node's left-hand port to connect them. Click a connection to switch it between <em>on success</em>, <em>on failure</em> and <em>always</em>. Every action also has a button.</p>
  <div class="builder wf">
    <section class="palette" aria-labelledby="wpal-h"><h2 id="wpal-h">Nodes</h2><ul class="chips col">${Object.entries(kinds).map(([k, v]) => `<li><button class="chip" draggable="true" data-add-node="${esc(k)}" title="${esc(v.description)}" aria-label="Add ${esc(v.label)} node">${esc(v.label)}</button></li>`).join("")}</ul>
      <h2>Triggers</h2><div id="wf-triggers"></div>
      <div class="row wrap"><label for="wf-trig-type" class="sr">Trigger type</label><select id="wf-trig-type"><option>manual</option><option>push</option><option>pull_request</option><option>schedule</option><option>webhook</option></select>
      <label for="wf-trig-cron" class="sr">Cron or branches</label><input id="wf-trig-cron" placeholder="cron or branches" class="wide"><button id="wf-trig-add" class="secondary">Add trigger</button></div>
    </section>
    <section class="canvas" aria-labelledby="wcan-h"><h2 id="wcan-h">Pipeline</h2>
      <div class="meta"><label for="wf-id">Workflow id</label><input id="wf-id"><label for="wf-name">Name</label><input id="wf-name" class="wide"></div>
      <svg id="wf-svg" class="wfcanvas" role="group" aria-label="Workflow canvas: drop nodes here" viewBox="0 0 900 460"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="arrowhead"/></marker></defs><g id="wf-edges"></g><g id="wf-nodes"></g><path id="wf-ghost" class="edge ghost" d=""/></svg>
      <p id="wf-node-help" class="sr">Workflow node. Press Enter to edit, arrow keys to move, Delete to remove.</p><fieldset class="row wrap"><legend>Connect (keyboard)</legend><label for="wf-from">From</label><select id="wf-from"></select><label for="wf-to">To</label><select id="wf-to"></select>
        <label for="wf-when">When</label><select id="wf-when"><option>success</option><option>failure</option><option>always</option></select><button id="wf-connect" class="secondary">Add connection</button></fieldset>
      <div class="row wrap"><button id="wf-validate" class="secondary">Validate</button><button id="wf-save">Save</button><button id="wf-run">Save and run</button>
        <label for="wf-export-target" class="sr">Export target</label><select id="wf-export-target"><option value="github">GitHub Actions</option><option value="gitlab">GitLab CI</option><option value="jenkins">Jenkinsfile</option><option value="azure">Azure Pipelines</option><option value="circleci">CircleCI</option><option value="bitbucket">Bitbucket Pipelines</option></select><button id="wf-export" class="secondary">Export CI file</button>
        <span id="wf-res" role="status" aria-live="polite"></span></div>
      <ul id="wf-issues" class="issues"></ul><div id="wf-runout"></div><pre id="wf-exportout" class="json" hidden></pre>
    </section>
    <section class="inspector" aria-labelledby="wins-h"><h2 id="wins-h">Inspector</h2><div id="wf-inspector"><p class="muted">Select a node.</p></div>
      <h2>Edges</h2><ul id="wf-edgelist" class="issues"></ul></section>
  </div>`;

  const mount = () => {
    const svg = $("#wf-svg"); const gN = $("#wf-nodes"); const gE = $("#wf-edges"); const ghost = $("#wf-ghost");
    const el = (tag, attrs = {}, parent) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.appendChild(e); return e; };
    const pt = e => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; return p.matrixTransform(svg.getScreenCTM().inverse()); };
    const node = id => wf.nodes.find(x => x.id === id);
    let status = {};
    const drawEdges = () => {
      gE.innerHTML = "";
      wf.edges.forEach((e, i) => { const a = node(e.from), b = node(e.to); if (!a || !b) return;
        const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x, y2 = b.y + H / 2, dx = Math.max(40, (x2 - x1) / 2);
        const p = el("path", { d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`, class: `edge ${e.when ?? "success"}`, "marker-end": "url(#arrow)", "data-edge": i, tabindex: "0", role: "button", "aria-label": `Edge ${e.from} to ${e.to} on ${e.when ?? "success"}; activate to change` }, gE);
        el("title", {}, p).textContent = `${e.from} → ${e.to} (${e.when ?? "success"})`; });
      $("#wf-edgelist").innerHTML = wf.edges.map((e, i) => `<li><code>${esc(e.from)}</code> → <code>${esc(e.to)}</code> <span class="pill ${esc(e.when ?? "success")}">${esc(e.when ?? "success")}</span> <button class="icon" data-cycle-edge="${i}" aria-label="Change condition of ${esc(e.from)} to ${esc(e.to)}">⟳</button><button class="icon" data-del-edge="${i}" aria-label="Delete edge ${esc(e.from)} to ${esc(e.to)}">✕</button></li>`).join("") || '<li class="muted">No edges yet.</li>';
    };
    const draw = () => {
      gN.innerHTML = "";
      for (const nd of wf.nodes) {
        const st = status[nd.id];
        const g = el("g", { transform: `translate(${nd.x},${nd.y})`, class: `wfnode${sel === nd.id ? " sel" : ""}${st ? " st-" + st : ""}`, "data-node": nd.id, tabindex: "0", role: "button", "aria-describedby": "wf-node-help" }, gN);
        el("rect", { width: W, height: H, rx: 10 }, g);
        el("text", { x: 12, y: 22, class: "t1" }, g).textContent = (nd.label ?? nd.id).slice(0, 22);
        el("text", { x: 12, y: 42, class: "t2" }, g).textContent = ` ${kinds[nd.kind]?.label ?? nd.kind}${st ? " · " + st : ""}`;
        el("circle", { cx: 0, cy: H / 2, r: 7, class: "port in", "data-port-in": nd.id }, g);
        el("circle", { cx: W, cy: H / 2, r: 7, class: "port out", "data-port-out": nd.id }, g);
      }
      drawEdges();
      const opts = wf.nodes.map(x => `<option value="${esc(x.id)}">${esc(x.label ?? x.id)}</option>`).join(""); $("#wf-from").innerHTML = opts; $("#wf-to").innerHTML = opts;
      $("#wf-triggers").innerHTML = wf.triggers.map((t, i) => `<div class="row"><span class="pill">${esc(t.type)}</span> <code>${esc(t.cron ?? (t.branches ?? []).join(","))}</code><button class="icon" data-del-trig="${i}" aria-label="Remove ${esc(t.type)} trigger">✕</button></div>`).join("");
      $("#wf-id").value = wf.id; $("#wf-name").value = wf.name; inspector();
    };
    const defaults = { run_test: { testId: "" }, run_plan: { testIds: [] }, gate: { policyId: "release-default" }, approval: { message: "Approve release to production?" }, notify: { channel: "slack", text: "Pipeline ${{ inputs.ref }} finished" },
      http: { url: "https://deploy.example.test/hooks/deploy", method: "POST", expectStatus: 200 }, condition: { expression: "nodes.gate.status == \"succeeded\"" }, delay: { ms: 1000 }, impact: {}, set: { values: { env: "staging" } } };
    const add = (kind, x = 30 + (wf.nodes.length % 4) * 210, y = 30 + Math.floor(wf.nodes.length / 4) * 100) => {
      let id; do { id = `${kind}${++n}`; } while (node(id));
      const prev = wf.nodes.at(-1);
      wf.nodes.push({ id, kind, label: kinds[kind].label, config: structuredClone(defaults[kind] ?? {}), x: Math.round(x), y: Math.round(y) });
      if (prev && !wf.edges.some(e => e.from === prev.id)) wf.edges.push({ from: prev.id, to: id, when: "success" });   // auto-chain for speed; edit freely
      sel = id; draw();
    };
    const inspector = () => {
      const box = $("#wf-inspector"); const nd = node(sel); if (!nd) { box.innerHTML = '<p class="muted">Select a node.</p>'; return; }
      box.innerHTML = `<p><code>${esc(nd.id)}</code> · ${esc(kinds[nd.kind]?.label)}</p><p class="muted">${esc(kinds[nd.kind]?.description)}</p>
        <label for="wn-label">Label</label><input id="wn-label" value="${esc(nd.label ?? "")}">
        <label for="wn-config">Config (JSON; required: ${esc(kinds[nd.kind]?.requires.join(", ") || "none")})</label><textarea id="wn-config" spellcheck="false">${esc(JSON.stringify(nd.config ?? {}, null, 2))}</textarea><span id="wn-cfgerr" role="status" aria-live="polite"></span>
        <label for="wn-retries">Retries (0-5)</label><input id="wn-retries" type="number" min="0" max="5" value="${nd.retries ?? 0}">
        <label for="wn-timeout">Timeout (ms)</label><input id="wn-timeout" type="number" min="0" value="${nd.timeoutMs ?? ""}">
        <label class="inline"><input id="wn-coe" type="checkbox" ${nd.continueOnError ? "checked" : ""}> Continue on error</label>
        <div class="row"><button id="wn-del" class="danger">Delete node</button></div>
        ${runId && status[nd.id] === "waiting_approval" ? `<div class="card"><p>Waiting for approval.</p><button id="wn-approve">Approve</button> <button id="wn-reject" class="secondary">Reject</button></div>` : ""}`;
    };
    // palette
    document.querySelectorAll("[data-add-node]").forEach(b => { b.addEventListener("click", () => add(b.dataset.addNode)); b.addEventListener("dragstart", e => e.dataTransfer.setData("text/apex-node", b.dataset.addNode)); });
    svg.addEventListener("dragover", e => e.preventDefault());
    svg.addEventListener("drop", e => { e.preventDefault(); const k = e.dataTransfer.getData("text/apex-node"); if (k) { const p = pt(e); add(k, Math.max(0, p.x - W / 2), Math.max(0, p.y - H / 2)); } });
    // pointer: move nodes; connect ports
    let drag = null;
    svg.addEventListener("pointerdown", e => {
      const out = e.target.closest("[data-port-out]"); const g = e.target.closest("[data-node]");
      if (out) { drag = { mode: "connect", from: out.dataset.portOut }; svg.setPointerCapture(e.pointerId); return; }
      if (g) { const nd = node(g.dataset.node); const p = pt(e); drag = { mode: "move", id: nd.id, dx: p.x - nd.x, dy: p.y - nd.y, moved: false }; sel = nd.id; svg.setPointerCapture(e.pointerId); }
    });
    svg.addEventListener("pointermove", e => {
      if (!drag) return; const p = pt(e);
      if (drag.mode === "move") { const nd = node(drag.id); nd.x = Math.round(Math.max(0, Math.min(900 - W, p.x - drag.dx))); nd.y = Math.round(Math.max(0, Math.min(460 - H, p.y - drag.dy))); drag.moved = true; svg.querySelector(`[data-node="${nd.id}"]`).setAttribute("transform", `translate(${nd.x},${nd.y})`); drawEdges(); }
      else { const a = node(drag.from); ghost.setAttribute("d", `M${a.x + W},${a.y + H / 2} L${p.x},${p.y}`); }
    });
    svg.addEventListener("pointerup", e => {
      if (!drag) return; const d = drag; drag = null; ghost.setAttribute("d", "");
      if (d.mode === "connect") {
        const hit = document.elementsFromPoint(e.clientX, e.clientY).map(x => x.closest?.("[data-node]")).find(Boolean);
        const to = hit?.dataset.node; if (to && to !== d.from && !wf.edges.some(x => x.from === d.from && x.to === to)) wf.edges.push({ from: d.from, to, when: "success" });
      }
      draw();
    });
    const cycle = i => { const order = ["success", "failure", "always"]; const e = wf.edges[i]; e.when = order[(order.indexOf(e.when ?? "success") + 1) % 3]; draw(); };
    gE.addEventListener("click", e => { const p = e.target.closest("[data-edge]"); if (p) cycle(Number(p.dataset.edge)); });
    svg.addEventListener("keydown", e => {
      const p = e.target.closest?.("[data-edge]"); if (p && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); cycle(Number(p.dataset.edge)); return; }
      const g = e.target.closest?.("[data-node]"); if (!g) return; const nd = node(g.dataset.node);
      const mv = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] }[e.key];
      if (mv) { e.preventDefault(); nd.x = Math.max(0, nd.x + mv[0]); nd.y = Math.max(0, nd.y + mv[1]); sel = nd.id; draw(); svg.querySelector(`[data-node="${nd.id}"]`).focus(); }
      if (e.key === "Enter") { sel = nd.id; draw(); $("#wn-label")?.focus(); }
      if (e.key === "Delete") { remove(nd.id); }
    });
    const remove = id => { wf.nodes = wf.nodes.filter(x => x.id !== id); wf.edges = wf.edges.filter(x => x.from !== id && x.to !== id); sel = null; draw(); };
    $("#wf-connect").addEventListener("click", () => { const from = $("#wf-from").value, to = $("#wf-to").value; if (from && to && from !== to && !wf.edges.some(x => x.from === from && x.to === to)) { wf.edges.push({ from, to, when: $("#wf-when").value }); draw(); } });
    $("#wf-edgelist").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return; if (b.dataset.cycleEdge) cycle(Number(b.dataset.cycleEdge)); if (b.dataset.delEdge) { wf.edges.splice(Number(b.dataset.delEdge), 1); draw(); } });
    $("#wf-triggers").addEventListener("click", e => { const b = e.target.closest("[data-del-trig]"); if (b) { wf.triggers.splice(Number(b.dataset.delTrig), 1); draw(); } });
    $("#wf-trig-add").addEventListener("click", () => { const type = $("#wf-trig-type").value; const v = $("#wf-trig-cron").value.trim();
      wf.triggers.push(type === "schedule" ? { type, cron: v || "0 6 * * 1-5" } : ["push", "pull_request"].includes(type) ? { type, branches: v ? v.split(",").map(s => s.trim()) : ["main"] } : { type }); draw(); });
    $("#wf-id").addEventListener("input", e => { wf.id = e.target.value; }); $("#wf-name").addEventListener("input", e => { wf.name = e.target.value; });
    $("#wf-inspector").addEventListener("input", e => { const nd = node(sel); if (!nd) return;
      if (e.target.id === "wn-label") { nd.label = e.target.value; svg.querySelector(`[data-node="${nd.id}"] .t1`).textContent = nd.label.slice(0, 22); }
      if (e.target.id === "wn-config") { try { nd.config = JSON.parse(e.target.value); $("#wn-cfgerr").textContent = ""; } catch { $("#wn-cfgerr").textContent = "Invalid JSON (not applied)"; } }
      if (e.target.id === "wn-retries") nd.retries = Number(e.target.value) || 0;
      if (e.target.id === "wn-timeout") { if (e.target.value) nd.timeoutMs = Number(e.target.value); else delete nd.timeoutMs; }
      if (e.target.id === "wn-coe") nd.continueOnError = e.target.checked; });
    $("#wf-inspector").addEventListener("click", async e => { if (e.target.id === "wn-del") remove(sel);
      if (e.target.id === "wn-approve" || e.target.id === "wn-reject") { await api(`/workflow-runs/${runId}/approvals/${sel}`, { method: "POST", body: JSON.stringify({ approve: e.target.id === "wn-approve" }) }).catch(err => { $("#wf-res").textContent = err.message; }); } });
    const issues = r => { $("#wf-issues").innerHTML = (r.issues || []).map(i => `<li><code>${esc(i.code)}</code> ${esc(i.nodeId || "")} ${esc(i.message)}</li>`).join(""); };
    $("#wf-validate").addEventListener("click", async () => { const r = await api("/workflows/validate", { method: "POST", body: JSON.stringify(wf) }); issues(r); $("#wf-res").textContent = r.valid ? `Valid · run order ${r.order.join(" → ")}` : `${r.issues.length} issue(s)`; });
    const save = async () => { try { const r = await api("/workflows", { method: "POST", body: JSON.stringify(wf) }); issues({ issues: [] }); $("#wf-res").textContent = `Saved v${r.version}` + (r.webhook?.secret ? ` · webhook secret (shown once): ${r.webhook.secret}` : ""); return r; } catch (err) { issues(err.body?.details ?? {}); $("#wf-res").textContent = "Not saved: " + err.message; } };
    $("#wf-save").addEventListener("click", save);
    $("#wf-export").addEventListener("click", async () => { if (!(await save())) return; const res = await fetch(`/v1/workflows/${encodeURIComponent(wf.id)}/export?target=${$("#wf-export-target").value}`, { headers: { "x-api-key": sessionStorage.getItem("apexKey") } }); const out = $("#wf-exportout"); out.hidden = false; out.textContent = await res.text(); });
    $("#wf-run").addEventListener("click", async () => {
      if (!(await save())) return; status = {}; draw();
      const r = await api(`/workflows/${encodeURIComponent(wf.id)}/runs`, { method: "POST", body: JSON.stringify({ inputs: {} }), headers: { "idempotency-key": crypto.randomUUID() } }); runId = r.id;
      $("#wf-runout").innerHTML = `<h2>Run <code>${esc(r.id)}</code> <span id="wf-runstate" class="pill running">running</span></h2><ol id="wf-log" class="timeline" aria-live="polite"></ol>`;
      const ctrl = new AbortController(); const res = await fetch(`/v1/workflow-runs/${r.id}/events`, { headers: { "x-api-key": sessionStorage.getItem("apexKey") }, signal: ctrl.signal });
      const rd = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
      for (;;) { const { value, done } = await rd.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf("\n\n")) >= 0) { const data = /^data: (.*)$/m.exec(buf.slice(0, i))?.[1]; buf = buf.slice(i + 2); if (!data) continue; const ev = JSON.parse(data);
          const nid = ev.data?.nodeId;
          if (ev.type === "node.started") status[nid] = "running"; if (ev.type === "node.waiting_approval") status[nid] = "waiting_approval"; if (ev.type === "node.completed") status[nid] = ev.data.status;
          if (nid) { const li = document.createElement("li"); li.innerHTML = `<code>${esc(nid)}</code><span>${esc(ev.type)}</span><span class="pill ${esc(status[nid])}">${esc(status[nid])}</span><span>${esc(ev.data?.error ?? "")}</span>`; $("#wf-log").appendChild(li); }
          if (ev.type === "workflow.completed") { $("#wf-runstate").className = `pill ${ev.data.status}`; $("#wf-runstate").textContent = ev.data.status; }
          draw(); } }
    });
    draw();
  };
  return { html, mount, get: () => wf };
}
