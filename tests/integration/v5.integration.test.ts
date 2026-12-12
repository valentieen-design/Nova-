// v5 integration: control-plane workflows over real HTTP (runs, approvals, separation of duties, SSE, signed webhooks,
// CI export), authoring, triage, guardrails, traceability; MCP streamable HTTP; db_query against real PostgreSQL;
// load generated from a functional test; the CLI workflow runner as CI executes it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { startFixture } from "../fixtures/app/server.ts";
import { createCoreApi } from "../../services/core-api/src/index.ts";
import { ApiAdapter } from "../../engines/api/src/index.ts";
import { signWebhookBody } from "../../services/workflow-engine/src/index.ts";
import { startHttp } from "../../apps/mcp-server/src/index.ts";
import { runTest } from "../../packages/runtime-sdk/src/index.ts";
import { pgQuery } from "../../engines/database/src/index.ts";
import { loadFromTest } from "../../engines/performance/src/index.ts";

let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => { fx = await startFixture(); });
after(() => fx.server.close());
const items = JSON.parse(readFileSync(new URL("../fixtures/tests/items.api.json", import.meta.url), "utf8"));
const ADMIN = "apex_v5_int_admin";

async function core() {
  const c = createCoreApi({ bootstrapKey: ADMIN, adapterFor: () => new ApiAdapter(), schedulerIntervalMs: 3_600_000 });
  const base = await c.listen();
  const call = async (method: string, path: string, body?: unknown, key = ADMIN, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { "content-type": "application/json", "x-api-key": key, ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    const t = await r.text(); let j: any; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j };
  };
  const key = async (scopes: string[]) => (await call("POST", "/v1/api-keys", { name: scopes.join("+"), scopes })).body.secret as string;
  return { c, base, call, key, close: () => c.server.close() };
}
const pipeline = (extra: any = {}) => ({ schemaVersion: "1.0", id: "wf-int", name: "Integration pipeline", triggers: [{ type: "manual" }],
  nodes: [{ id: "smoke", kind: "run_test", config: { testId: "t-items", env: { baseUrl: fx.url } } }, { id: "gate", kind: "gate", config: { policyId: "int-gate" } },
    { id: "ok", kind: "approval", config: { message: "Ship it?" } }, { id: "say", kind: "notify", config: { channel: "log", text: "shipped ${{ nodes.smoke.outputs.status }}" } }],
  edges: [{ from: "smoke", to: "gate" }, { from: "gate", to: "ok" }, { from: "ok", to: "say" }], ...extra });
const waitFor = async (f: () => Promise<boolean>, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return; await new Promise(r => setTimeout(r, 50)); } throw new Error("timed out"); };

test("control plane: workflow runs a real test, evaluates a gate, waits for approval with separation of duties, streams events, exports JUnit", async () => {
  const { call, key, base, close } = await core();
  try {
    assert.equal((await call("POST", "/v1/tests", items)).status, 201);
    await call("PUT", "/v1/gates/int-gate", { rules: [{ id: "pr", metric: "pass_rate", op: ">=", threshold: 0.9, blocking: true }] });
    const cat = await call("GET", "/v1/catalog"); assert.ok(cat.body.steps.db_query && cat.body.workflowNodes.approval && cat.body.assertions.includes("db_value"));
    assert.equal((await call("POST", "/v1/workflows", { ...pipeline(), edges: [{ from: "smoke", to: "nope" }] })).status, 422, "invalid graph rejected");
    assert.equal((await call("POST", "/v1/workflows", pipeline())).status, 201);
    assert.equal((await call("POST", "/v1/workflows", pipeline())).body.version, 2, "versioned on save");
    const runner = await key(["read", "run"]), approver = await key(["read", "approve"]);
    assert.equal((await call("POST", "/v1/workflows", pipeline(), runner)).status, 403, "scopes enforced");
    const run = await call("POST", "/v1/workflows/wf-int/runs", {}, runner); assert.equal(run.status, 202);
    const id = run.body.id;
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${id}`)).body.pendingApprovals.length === 1);
    const mid = (await call("GET", `/v1/workflow-runs/${id}`)).body;
    assert.equal(mid.nodes.smoke.status, "succeeded"); assert.equal(mid.nodes.gate.status, "succeeded");
    assert.equal((await call("POST", `/v1/workflow-runs/${id}/approvals/ok`, { approve: true }, runner)).status, 403, "runner key lacks approve scope");
    const selfKey = await key(["read", "run", "approve"]); const r2 = await call("POST", "/v1/workflows/wf-int/runs", {}, selfKey);
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${r2.body.id}`)).body.pendingApprovals.length === 1);
    const sod = await call("POST", `/v1/workflow-runs/${r2.body.id}/approvals/ok`, { approve: true }, selfKey);
    assert.equal(sod.status, 403); assert.equal(sod.body.code, "separation_of_duties");
    await call("POST", `/v1/workflow-runs/${r2.body.id}/cancel`, {});
    assert.equal((await call("POST", `/v1/workflow-runs/${id}/approvals/ok`, { approve: true, comment: "LGTM" }, approver)).status, 200);
    await waitFor(async () => (await call("GET", `/v1/workflow-runs/${id}`)).body.status !== "running");
    const done = (await call("GET", `/v1/workflow-runs/${id}`)).body; assert.equal(done.status, "succeeded"); assert.equal(done.nodes.say.status, "succeeded");
    const sse = await (await fetch(`${base}/v1/workflow-runs/${id}/events`, { headers: { "x-api-key": ADMIN } })).text();
    const types = [...sse.matchAll(/^event: (.+)$/gm)].map(m => m[1]);
    assert.equal(types[0], "workflow.started"); assert.ok(types.includes("node.waiting_approval")); assert.equal(types.at(-1), "workflow.completed");
    const junit = await call("GET", `/v1/workflow-runs/${id}/junit`); assert.match(junit.body, /<testsuite name="wf-int" tests="4" failures="0"/);
    const audit = (await call("GET", "/v1/audit")).body; assert.equal(audit.verification.valid, true);
    assert.ok(audit.items.some((e: any) => e.action === "workflow.approval.granted"));
    const exp = await call("GET", "/v1/workflows/wf-int/export?target=github"); assert.ok(parseYaml(exp.body).jobs);
    assert.equal((await call("GET", "/v1/workflows/wf-int/export?target=teamcity")).status, 422);
  } finally { close(); }
});

test("signed webhooks trigger workflows; bad signatures, replays and unknown workflows are refused", async () => {
  const { call, base, close } = await core();
  try {
    const def = { schemaVersion: "1.0", id: "wf-hook", name: "hook", triggers: [{ type: "webhook" }], nodes: [{ id: "s", kind: "set", config: { values: { ok: true } } }], edges: [] };
    const saved = await call("POST", "/v1/workflows", def); const secret = saved.body.webhook.secret; assert.match(secret, /^whsec_/);
    assert.equal((await call("POST", "/v1/workflows", def)).body.webhook.secret, undefined, "secret shown once");
    const body = JSON.stringify({ ref: "refs/heads/main" }); const post = (h: string | undefined, b = body, id = "wf-hook") => fetch(`${base}/v1/hooks/workflows/${id}`, { method: "POST", headers: { "content-type": "application/json", ...(h ? { "x-apex-signature": h } : {}) }, body: b });
    assert.equal((await post(signWebhookBody(secret, body))).status, 202);
    assert.equal((await post(signWebhookBody("wrong", body))).status, 401);
    assert.equal((await post(undefined)).status, 401);
    assert.equal((await post(signWebhookBody(secret, body, Math.floor(Date.now() / 1000) - 3600))).status, 401, "replay window");
    assert.equal((await post(signWebhookBody(secret, body), body, "nope")).status, 401, "unknown workflows look identical to bad signatures (no enumeration)");
    const runs = (await call("GET", "/v1/workflow-runs?workflowId=wf-hook")).body.items; assert.equal(runs.length, 1); assert.match(runs[0].trigger, /webhook/);
  } finally { close(); }
});

test("authoring, triage, quality scores, traceability, guardrails and the agent action queue over HTTP", async () => {
  const { call, key, close } = await core();
  try {
    const comp = await call("POST", "/v1/authoring/compile", { text: "GET /api/items\nstatus is 200", id: "t-auth" });
    assert.equal(comp.status, 200); assert.equal(comp.body.validation.valid, true); assert.equal(comp.body.definition.test.type, "api");
    assert.equal((await call("POST", "/v1/authoring/compile", { text: "  " })).status, 422);
    const bad = { ...items, test: { ...items.test, id: "t-bad", requirements: ["REQ-2"] }, steps: [...items.steps, { id: "zz", type: "assert", assertion: { kind: "status", expected: 418 } }] };
    await call("POST", "/v1/tests", { ...items, test: { ...items.test, requirements: ["REQ-1"] } }); await call("POST", "/v1/tests", bad);
    for (const r of ["REQ-1", "REQ-2", "REQ-3"]) assert.equal((await call("POST", "/v1/requirements", { id: r, title: r })).status, 201);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) for (const t of ["t-items", "t-bad"]) ids.push((await call("POST", `/v1/tests/${t}/runs`, { env: { baseUrl: fx.url } })).body.id);
    await waitFor(async () => (await Promise.all(ids.map(id => call("GET", `/v1/runs/${id}`)))).every(r => ["PASSED", "FAILED", "ERROR"].includes(r.body.state)));
    const tri = await call("GET", `/v1/runs/${ids[1]}/triage?project=PAY`); assert.equal(tri.status, 200); assert.ok(tri.body.verdict && tri.body.issues.jira.fields.project.key === "PAY");
    const q = Object.fromEntries((await call("GET", "/v1/analytics/quality-scores")).body.items.map((x: any) => [x.testId, x]));
    assert.equal(q["t-items"].status, "healthy"); assert.equal(q["t-bad"].status, "at_risk");
    const tr = (await call("GET", "/v1/traceability")).body; assert.deepEqual(tr.rows.map((r: any) => r.status), ["verified", "failing", "uncovered"]);
    // guardrails: agents are allowed to read and run, need approval to edit, are blocked from deleting; humans decide
    const agent = await key(["read", "write"]), human = await key(["read", "approve"]);
    assert.equal((await call("POST", "/v1/agent-actions", { action: "delete_test", agentId: "ide-agent", summary: "remove flaky test" }, agent)).status, 403);
    const pend = await call("POST", "/v1/agent-actions", { action: "edit_test", agentId: "ide-agent", summary: "tighten assertion", payload: { definition: items } }, agent);
    assert.equal(pend.status, 202);
    assert.equal((await call("POST", `/v1/agent-actions/${pend.body.id}/approve`, {}, agent)).status, 403, "agents cannot approve");
    assert.equal((await call("POST", `/v1/agent-actions/${pend.body.id}/approve`, {}, human)).body.status, "executed");
    assert.equal((await call("PUT", "/v1/guardrails", { rules: [{ action: "delete_test", decision: "allow" }] }, human)).status, 403, "only admins change guardrails");
    assert.equal((await call("PUT", "/v1/guardrails", { rules: [{ action: "*", decision: "maybe" }] })).status, 422);
  } finally { close(); }
});

test("MCP streamable HTTP: bearer token, origin check, session ids, tool calls including author_test and validate_workflow", async () => {
  const h = await startHttp({ port: 0, token: "mcp-secret", allowOrigins: ["https://ide.example"] });
  try {
    const post = (body: unknown, headers: Record<string, string> = {}) => fetch(h.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer mcp-secret", ...headers }, body: JSON.stringify(body) });
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer nope" })).status, 401);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 400, "session required");
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const sid = init.headers.get("mcp-session-id")!; assert.ok(sid); assert.equal((await init.json()).result.serverInfo.name.length > 0, true);
    const S = { "mcp-session-id": sid };
    assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" }, S)).status, 202);
    const tools = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, S)).json()).result.tools.map((t: any) => t.name);
    for (const t of ["author_test", "triage_failure", "validate_workflow", "export_ci", "validate_test"]) assert.ok(tools.includes(t), t);
    const a = (await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "author_test", arguments: { text: "Go to /\nVerify the page shows \"Store\"" } } }, S)).json()).result;
    assert.equal(a.structuredContent.validation.valid, true);
    const v = (await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "validate_workflow", arguments: { workflow: pipeline() } } }, S)).json()).result;
    assert.equal(v.structuredContent.valid, true);
    assert.equal((await fetch(h.url, { method: "DELETE", headers: { authorization: "Bearer mcp-secret", ...S } })).status, 204);
    assert.equal((await post({ jsonrpc: "2.0", id: 5, method: "tools/list" }, S)).status, 400, "session ended");
  } finally { h.close(); }
});

const PG = process.env.APEX_TEST_PG_URL;
test("db_query step against real PostgreSQL: read-only transaction, parameters, extract and assertions; writes refused", { skip: PG ? false : "set APEX_TEST_PG_URL (CI sets it)" }, async () => {
  await pgQuery(PG!, "create temp table if not exists x(a int)", [], { allowWrite: true });
  const r = await pgQuery(PG!, "select $1::int + 1 as n, current_setting('transaction_read_only') as ro", [41]);
  assert.equal(r.rows[0].n, 42); assert.equal(r.rows[0].ro, "on");
  await assert.rejects(pgQuery(PG!, "delete from pg_class"), /read-only/);
  const def: any = { schemaVersion: "4.0", test: { id: "t-db", name: "db", type: "api", objective: "database state", tags: [] }, variables: [{ name: "dbUrl", type: "credential_ref", source: "secret" }],
    steps: [{ id: "s1", type: "db_query", value: "select count(*)::int as n, max(datname) as db from pg_database where datname = $1", options: { connection: "dbUrl", params: ["postgres"] }, extract: [{ name: "dbName", path: "db" }], assertion: { kind: "db_value", path: "n", expected: "1" } },
      { id: "s2", type: "db_query", value: "select 1 as one union all select 2", options: { connection: "dbUrl" }, assertion: { kind: "db_row_count", expected: 2 } }] };
  const res = await runTest(def, new ApiAdapter(), { env: { dbUrl: PG! } });
  assert.equal(res.status, "passed", JSON.stringify(res.steps.map(s => [s.stepId, s.status, s.message])));
  assert.equal(res.variables.dbName, "postgres");
  assert.ok(!JSON.stringify(res).includes(PG!.split("@")[0].split(":").at(-1)!), "connection secret redacted from results");
});

test("load from a functional test: the same API journey runs under concurrency with SLA evaluation", async () => {
  const r = await loadFromTest(items, () => new ApiAdapter(), { vus: 4, durationMs: 1500, env: { baseUrl: fx.url } }, { flowP95Ms: 2000, failureRate: 0.01 });
  assert.ok(r.iterations >= 8, String(r.iterations)); assert.equal(r.failed, 0); assert.equal(r.passedSla, true, r.breaches.join());
  const strict = await loadFromTest(items, () => new ApiAdapter(), { vus: 2, durationMs: 400, env: { baseUrl: fx.url } }, { flowP95Ms: 0.001 });
  assert.equal(strict.passedSla, false); assert.ok(strict.breaches.length >= 1);
});

// The fixture server lives in this process, so the CLI must be spawned asynchronously (spawnSync would block it).
const spawnAsync = (args: string[], cwd?: string) => new Promise<{ status: number | null; stdout: string; stderr: string }>(res => {
  const p = spawn(process.execPath, args, { cwd }); let stdout = "", stderr = "";
  p.stdout.on("data", d => stdout += d); p.stderr.on("data", d => stderr += d); p.on("close", status => res({ status, stdout, stderr })); });
test("CLI: workflow run executes the exported pipeline as CI would, writes JUnit and exits non-zero on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apex-cli-wf-")); mkdirSync(join(dir, "apex-tests")); mkdirSync(join(dir, "apex-policies"));
  writeFileSync(join(dir, "apex-tests", "items.json"), JSON.stringify(items));
  writeFileSync(join(dir, "apex-policies", "int-gate.json"), JSON.stringify({ id: "int-gate", version: 1, rules: [{ id: "pr", metric: "pass_rate", op: ">=", threshold: 1, blocking: true }] }));
  const wfFile = join(dir, "wf.json"); writeFileSync(wfFile, JSON.stringify(pipeline({ nodes: pipeline().nodes.map((n: any) => n.kind === "run_test" ? { ...n, config: { testId: "t-items" } } : n) })));
  const cli = new URL("../../apps/cli/src/apex.ts", import.meta.url).pathname;
  const run = (extra: string[]) => spawnAsync([cli, "workflow", "run", wfFile, "--tests", join(dir, "apex-tests"), "--policies", join(dir, "apex-policies"), "--out", join(dir, "out"), "--env", `baseUrl=${fx.url}`, ...extra], dir);
  const ok = await run(["--approve", "ok", "--junit", join(dir, "j.xml")]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.match(ok.stdout, /WORKFLOW SUCCEEDED/);
  assert.match(readFileSync(join(dir, "j.xml"), "utf8"), /tests="4" failures="0"/);
  const no = await run([]); assert.equal(no.status, 1); assert.match(no.stdout, /needs --approve ok/);
  const exp = await spawnAsync([cli, "workflow", "export", wfFile, "--target", "gitlab"]);
  assert.equal(exp.status, 0); assert.ok(parseYaml(exp.stdout).apex);
});

test("OpenAPI v1 contract declares every v5 route", () => {
  const doc = parseYaml(readFileSync(new URL("../../contracts/openapi/apex.v1.yaml", import.meta.url), "utf8"));
  for (const p of ["/catalog", "/workflows", "/workflows/validate", "/workflows/{workflowId}", "/workflows/{workflowId}/export", "/workflows/{workflowId}/runs", "/workflow-runs", "/workflow-runs/{runId}",
    "/workflow-runs/{runId}/events", "/workflow-runs/{runId}/junit", "/workflow-runs/{runId}/cancel", "/workflow-runs/{runId}/approvals/{nodeId}", "/hooks/workflows/{workflowId}", "/authoring/compile",
    "/runs/{runId}/triage", "/analytics/quality-scores", "/requirements", "/traceability", "/guardrails", "/agent-actions", "/agent-actions/{actionId}/{decision}"]) assert.ok(doc.paths[p], p);
});
