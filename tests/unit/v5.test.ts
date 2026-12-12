// v5 unit tests: workflow engine, scheduling, webhooks, CI export, guardrails, triage, quality scores, traceability,
// intent compiler, learned waits, recovery autonomy, read-only SQL guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parse as parseYaml } from "yaml";
import { validateWorkflow, runWorkflow, evalExpr, parseExpr, render, parseCron, cronMatches, nextRun, WorkflowScheduler, signWebhookBody, verifyWebhookBody, toCi, workflowJunit, NODE_KINDS, type WorkflowDefinition } from "../../services/workflow-engine/src/index.ts";
import { decide, AgentGateway, DEFAULT_POLICY, instructionsFor } from "../../services/agent-orchestrator/src/index.ts";
import { triage, issuePayloads } from "../../engines/flake-intel/src/index.ts";
import { qualityScores } from "../../services/results-analytics/src/index.ts";
import { traceabilityMatrix, testRailResults, xrayExecution, zephyrExecutions } from "../../services/test-management/src/index.ts";
import { compileIntent, compileWithModel, authorAndVerify } from "../../engines/authoring/src/index.ts";
import { LearnedWaits } from "../../engines/browser/wait-engine/src/index.ts";
import { assertReadOnly } from "../../engines/database/src/index.ts";
import { runTest, type Adapter } from "../../packages/runtime-sdk/src/index.ts";
import { validate } from "../../packages/dsl-validator/src/index.ts";

const wf = (nodes: WorkflowDefinition["nodes"], edges: WorkflowDefinition["edges"], extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition =>
  ({ schemaVersion: "1.0", id: "wf", name: "wf", triggers: [{ type: "manual" }], nodes, edges, ...extra });
const ms = (n: number) => new Promise(r => setTimeout(r, n));

// ---------------------------------------------------------------- workflow validation
test("workflow validation: catches cycles, dangling edges, unknown kinds, missing config, bad cron and expressions", () => {
  assert.equal(validateWorkflow(wf([{ id: "a", kind: "delay", config: { ms: 1 } }], [])).valid, true);
  const codes = (w: WorkflowDefinition) => validateWorkflow(w).issues.map(i => i.code);
  assert.ok(codes(wf([{ id: "a", kind: "set" }, { id: "b", kind: "set" }], [{ from: "a", to: "b" }, { from: "b", to: "a" }])).includes("CYCLE"));
  assert.ok(codes(wf([{ id: "a", kind: "set" }], [{ from: "a", to: "zz" }])).includes("DANGLING_EDGE"));
  assert.ok(codes(wf([{ id: "a", kind: "nope" as any }], [])).includes("UNKNOWN_KIND"));
  assert.ok(codes(wf([{ id: "a", kind: "run_test", config: {} }], [])).includes("MISSING_CONFIG"));
  assert.ok(codes(wf([{ id: "a", kind: "set" }], [], { triggers: [{ type: "schedule", cron: "61 * * * *" }] })).includes("CRON"));
  assert.ok(codes(wf([{ id: "a", kind: "condition", config: { expression: "inputs.x === 1; process.exit()" } }], [])).includes("EXPRESSION"));
  assert.ok(codes(wf([{ id: "a", kind: "set" }, { id: "a", kind: "set" }], [])).includes("DUPLICATE_NODE"));
  assert.ok(codes(wf([{ id: "a", kind: "set", retries: 9 }], [])).includes("RETRIES"));
  assert.deepEqual(validateWorkflow(wf([{ id: "b", kind: "set" }, { id: "a", kind: "set" }], [{ from: "a", to: "b" }])).order, ["a", "b"]);
  assert.ok(Object.keys(NODE_KINDS).length >= 10);
});

test("expression grammar is a safe subset: paths, comparisons, && and ||; no code execution", () => {
  const scope = { inputs: { env: "prod", n: 3 }, nodes: { g: { status: "succeeded" } } };
  assert.equal(evalExpr('inputs.env == "prod" && inputs.n >= 3', scope), true);
  assert.equal(evalExpr('nodes.g.status != "succeeded" || inputs.n < 2', scope), false);
  assert.throws(() => parseExpr("constructor.constructor('x')()"));
  assert.equal(render("deploy ${{ inputs.env }} after ${{ nodes.g.status }}", scope), "deploy prod after succeeded");
});

// ---------------------------------------------------------------- workflow execution
test("runWorkflow: parallel branches respect concurrency, outputs flow between nodes, events are ordered", async () => {
  let live = 0, peak = 0; const events: string[] = [];
  const work = async (c: any) => { live++; peak = Math.max(peak, live); await ms(30); live--; return { ok: true, outputs: { v: c.v } }; };
  const def = wf([{ id: "start", kind: "set", config: { values: { env: "staging" } } }, ...["a", "b", "c", "d"].map(id => ({ id, kind: "run_test" as const, config: { testId: id, v: id } })),
    { id: "end", kind: "notify", config: { channel: "log", text: "env=${{ nodes.start.outputs.env }} a=${{ nodes.a.outputs.v }}" } }],
    [...["a", "b", "c", "d"].flatMap(id => [{ from: "start", to: id }, { from: id, to: "end" }])], { concurrency: 2 });
  let text = ""; const r = await runWorkflow(def, { handlers: { run_test: work, notify: async c => { text = c.text; return { ok: true } } }, onEvent: e => events.push(e.type) });
  assert.equal(r.status, "succeeded"); assert.equal(peak, 2, "concurrency cap honoured");
  assert.equal(text, "env=staging a=a"); assert.equal(events[0], "workflow.started"); assert.equal(events.at(-1), "workflow.completed");
});

test("runWorkflow: failure edges, skip propagation, retries and continueOnError", async () => {
  let tries = 0;
  const def = wf([{ id: "t", kind: "run_test", config: { testId: "x" } }, { id: "deploy", kind: "notify", config: { channel: "log", text: "go" } }, { id: "alert", kind: "notify", config: { channel: "log", text: "fail" } }, { id: "after", kind: "set", config: { values: {} } }],
    [{ from: "t", to: "deploy" }, { from: "t", to: "alert", when: "failure" }, { from: "deploy", to: "after" }]);
  const r = await runWorkflow(def, { handlers: { run_test: async () => ({ ok: false, error: "boom" }), notify: async () => ({ ok: true }) } });
  assert.equal(r.nodes.t.status, "failed"); assert.equal(r.nodes.alert.status, "succeeded"); assert.equal(r.nodes.deploy.status, "skipped"); assert.equal(r.nodes.after.status, "skipped");
  assert.equal(r.status, "succeeded", "a failure handled by a failure edge does not fail the workflow");
  const r2 = await runWorkflow(wf([{ id: "t", kind: "run_test", config: { testId: "x" }, retries: 2 }], []), { handlers: { run_test: async () => ({ ok: ++tries >= 3 }) } });
  assert.equal(r2.status, "succeeded"); assert.equal(r2.nodes.t.attempts, 3);
  const r3 = await runWorkflow(wf([{ id: "t", kind: "run_test", config: { testId: "x" } }], []), { handlers: { run_test: async () => ({ ok: false, error: "x" }) } });
  assert.equal(r3.status, "failed", "an unhandled failure fails the workflow");
  const r4 = await runWorkflow(wf([{ id: "t", kind: "run_test", config: { testId: "x" }, continueOnError: true }], []), { handlers: { run_test: async () => ({ ok: false }) } });
  assert.equal(r4.status, "succeeded");
});

test("runWorkflow: approvals pause, condition routes, cancellation stops, timeouts fail; http is allowlisted", async () => {
  const def = wf([{ id: "gate", kind: "approval", config: { message: "ship?" } }, { id: "c", kind: "condition", config: { expression: 'inputs.env == "prod"' } }, { id: "p", kind: "notify", config: { channel: "log", text: "prod" } }],
    [{ from: "gate", to: "c" }, { from: "c", to: "p" }]);
  const seen: string[] = [];
  const ok = await runWorkflow(def, { inputs: { env: "prod" }, handlers: { notify: async () => ({ ok: true }) }, onEvent: e => seen.push(e.type), approvals: async () => { await ms(10); return { approved: true, by: "alice" }; } });
  assert.equal(ok.status, "succeeded"); assert.ok(seen.includes("node.waiting_approval")); assert.equal(ok.nodes.p.status, "succeeded");
  const dev = await runWorkflow(def, { inputs: { env: "dev" }, handlers: { notify: async () => ({ ok: true }) }, approvals: async () => ({ approved: true, by: "a" }) });
  assert.equal(dev.nodes.p.status, "skipped", "false condition skips downstream");
  const rej = await runWorkflow(def, { approvals: async () => ({ approved: false, by: "bob", comment: "not today" }) });
  assert.equal(rej.status, "failed"); assert.match(rej.nodes.gate.error ?? "", /bob: not today/);
  const ac = new AbortController(); setTimeout(() => ac.abort(), 20);
  const can = await runWorkflow(wf([{ id: "d", kind: "delay", config: { ms: 5000 } }], []), { signal: ac.signal });
  assert.equal(can.status, "cancelled");
  const to = await runWorkflow(wf([{ id: "t", kind: "run_test", config: { testId: "x" }, timeoutMs: 20 }], []), { handlers: { run_test: async () => { await ms(200); return { ok: true }; } } });
  assert.equal(to.nodes.t.status, "failed"); assert.match(to.nodes.t.error ?? "", /timeout|timed out/i);
  const http = await runWorkflow(wf([{ id: "h", kind: "http", config: { url: "https://evil.example/x" } }], []), { httpAllowHosts: ["deploy.example"] });
  assert.equal(http.nodes.h.status, "failed"); assert.match(http.nodes.h.error ?? "", /allow/i);
  assert.match(workflowJunit(rej), /<failure/);
});

// ---------------------------------------------------------------- scheduling, webhooks, CI export
test("cron: POSIX fields, ranges, steps, lists and day-of-month OR day-of-week; nextRun; scheduler fires once per minute", () => {
  const c = parseCron("*/15 9-17 * * 1-5");
  assert.equal(cronMatches(c, new Date("2026-12-14T09:30:00Z")), true);   // Monday
  assert.equal(cronMatches(c, new Date("2026-12-13T09:30:00Z")), false);  // Sunday
  assert.equal(cronMatches(parseCron("0 0 1 * 1"), new Date("2026-12-07T00:00:00Z")), true, "dom OR dow when both restricted");
  assert.equal(nextRun("0 6 * * 1", new Date("2026-12-12T10:00:00Z")).toISOString(), "2026-12-14T06:00:00.000Z");
  assert.throws(() => parseCron("* * *"));
  const fired: string[] = []; const s = new WorkflowScheduler(w => fired.push(w.id));
  s.workflows = [wf([{ id: "a", kind: "set" }], [], { id: "nightly", triggers: [{ type: "schedule", cron: "0 2 * * *" }] })];
  s.tick(new Date("2026-12-12T02:00:05Z")); s.tick(new Date("2026-12-12T02:00:40Z")); s.tick(new Date("2026-12-12T02:01:00Z"));
  assert.deepEqual(fired, ["nightly"]);
});

test("webhooks: HMAC-SHA256 signature with timestamp; tampering, wrong secret and replay are rejected", () => {
  const body = '{"ref":"main"}', now = 1_800_000_000; const h = signWebhookBody("s3cret", body, now);
  assert.match(h, /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(verifyWebhookBody("s3cret", body, h, now + 10), true);
  assert.equal(verifyWebhookBody("s3cret", body + " ", h, now), false);
  assert.equal(verifyWebhookBody("other", body, h, now), false);
  assert.equal(verifyWebhookBody("s3cret", body, h, now + 301), false, "outside the replay window");
  assert.equal(verifyWebhookBody("s3cret", body, undefined, now), false);
});

test("CI export: every target is generated from one workflow; YAML targets parse and call the APEX CLI", () => {
  const w = wf([{ id: "a", kind: "set" }], [], { id: "release", triggers: [{ type: "push", branches: ["main"] }, { type: "pull_request" }, { type: "schedule", cron: "0 6 * * 1-5" }] });
  for (const t of ["github", "gitlab", "azure", "circleci", "bitbucket"] as const) {
    const y = toCi(w, t); const doc = parseYaml(y); assert.ok(doc && typeof doc === "object", t);
    assert.ok(y.includes("workflow run workflows/release.json"), `${t} runs the workflow`); assert.ok(y.includes("apex-results"), `${t} keeps evidence`);
  }
  const gh = parseYaml(toCi(w, "github")); assert.ok(gh.on.push && gh.on.pull_request && gh.on.schedule[0].cron === "0 6 * * 1-5");
  const jf = toCi(w, "jenkins"); assert.match(jf, /pipeline \{/); assert.match(jf, /junit/); assert.match(jf, /cron\(["']0 6 \* \* 1-5["']\)/);
});

// ---------------------------------------------------------------- agent guardrails
test("guardrails: most specific rule wins, block wins ties, unmatched needs approval, agents cannot approve themselves", async () => {
  const q = (action: any, extra = {}) => ({ action, agentId: "agent-1", summary: "x", ...extra });
  assert.equal(decide(DEFAULT_POLICY, q("run_test")).decision, "allow");
  assert.equal(decide(DEFAULT_POLICY, q("run_test", { environment: "production" })).decision, "approval");
  assert.equal(decide(DEFAULT_POLICY, q("delete_test")).decision, "block");
  assert.equal(decide(DEFAULT_POLICY, q("change_gate")).decision, "block");
  assert.equal(decide({ id: "p", version: 1, rules: [] }, q("run_test")).decision, "approval", "fail closed");
  assert.equal(decide({ id: "p", version: 1, rules: [{ action: "*", decision: "allow" }, { action: "*", decision: "block" }] }, q("run_test")).decision, "block");
  const done: string[] = []; const gw = new AgentGateway(async r => { done.push(r.action); return "ok"; });
  assert.equal((await gw.submit(q("delete_test"))).status, "blocked");
  const p = await gw.submit(q("edit_test")); assert.equal(p.status, "pending"); assert.deepEqual(done, []);
  await assert.rejects(gw.decideAction(p.id, true, "agent-1", "agent-1"), /own action/);
  assert.equal((await gw.decideAction(p.id, true, "human-1", "human-1")).status, "executed"); assert.deepEqual(done, ["edit_test"]);
  assert.equal((await gw.submit(q("read"))).status, "executed");
  const ins = instructionsFor([{ id: "1", scope: "application", scopeId: "shop", text: "Use test ids", version: 1 }], { workspaceId: "w", applicationId: "shop" });
  assert.ok(ins.some(i => /Use test ids/.test(i)) && ins.length > 1, "platform rules always come first");
});

// ---------------------------------------------------------------- triage, scores, traceability, TMS
const failing = { testName: "Checkout", steps: [{ stepId: "s1", type: "navigate", status: "passed" }, { stepId: "s2", type: "assert", status: "failed", message: "expected 'Paid' got 'Pending'" }] };
test("triage: assertion failures on a stable test are regressions; timeouts on flaky history route to infra; issue payloads carry evidence", () => {
  const t = triage(failing, ["passed", "passed", "passed", "passed"]); assert.equal(t.verdict, "regression"); assert.equal(t.nextStep, "file_bug");
  const env = triage({ testName: "X", steps: [{ stepId: "s1", type: "navigate", status: "failed", message: "net::ERR_CONNECTION_REFUSED" }] }, ["passed", "failed", "passed"]);
  assert.equal(env.verdict, "environment");
  const iss = issuePayloads(t, { project: "PAY", runUrl: "https://apex/run/1", testId: "t-checkout" });
  assert.equal(iss.jira.fields.project.key, "PAY"); assert.match(JSON.stringify(iss.jira), /run\/1/); assert.match(iss.github.body, /s2/);
});

test("quality scores: weighted formula, status bands, minimum runs", () => {
  const mk = (testId: string, statuses: string[]) => statuses.map((s, i) => ({ testId, at: `2026-12-0${i + 1}T00:00:00Z`, result: { testName: testId, status: s, steps: [], assertions: [], durationMs: 1, variables: {} } as any }));
  const s = qualityScores([...mk("good", ["passed", "passed", "passed", "passed"]), ...mk("flaky", ["passed", "failed", "passed", "failed"]), ...mk("new", ["passed"])]);
  const by = Object.fromEntries(s.map(x => [x.testId, x]));
  assert.equal(by.good.score, 100); assert.equal(by.good.status, "healthy");
  assert.ok(by.flaky.score < 60, String(by.flaky.score)); assert.equal(by.flaky.status, "at_risk");
  assert.equal(by.new.status, "insufficient_data");
});

test("traceability and test-management exports: matrix status, TestRail worst-status-wins, Xray and Zephyr", () => {
  const runs = [{ testId: "t1", status: "passed" as const, runId: "r1", at: "2026-12-01" }, { testId: "t2", status: "failed" as const, runId: "r2", at: "2026-12-01" }];
  const m = traceabilityMatrix([{ id: "R1", title: "a" }, { id: "R2", title: "b" }, { id: "R3", title: "c" }, { id: "R4", title: "d" }],
    [{ testId: "t1", requirements: ["R1", "R2"] }, { testId: "t2", requirements: ["R2"] }, { testId: "t3", requirements: ["R3"] }], runs);
  assert.deepEqual(m.rows.map(r => r.status), ["verified", "failing", "not_run", "uncovered"]);
  assert.deepEqual(m.coverage, { covered: 3, verified: 1, total: 4, ratio: 0.25 });
  const tr = testRailResults(runs, { t1: [11, 12], t2: [12] }, r => `https://apex/${r.runId}`);
  assert.equal(tr.results.find(r => r.case_id === 12)!.status_id, 5, "worst status wins"); assert.equal(tr.results.find(r => r.case_id === 11)!.status_id, 1);
  assert.equal(xrayExecution(runs, { t1: "PAY-T1" }, { summary: "nightly" }).tests.length, 1);
  assert.equal(zephyrExecutions(runs, { t2: "PAY-T2" }, { projectKey: "PAY", testCycleKey: "PAY-R1" })[0].statusName, "Fail");
});

// ---------------------------------------------------------------- intent compiler
test("intent compiler: deterministic grammar for browser and API, secrets become variables, unknown lines are reported", async () => {
  const b = compileIntent('Go to /login\nType "a@b.test" into Email\nType the password into Password\nSelect "Large" from Size\nCheck Gift wrap\nClick the Sign in button\nPress Enter\nVerify the page shows "Welcome"\nThe title is "Home"\nCheck accessibility\nDance a jig', { id: "t1" });
  assert.deepEqual(b.definition.steps.map(s => s.type), ["navigate", "fill", "fill", "select", "check", "click", "press", "assert", "assert", "a11y_scan"]);
  assert.equal(b.definition.steps[2].value, "{{password}}"); assert.ok(b.definition.variables!.some(v => v.name === "password" && v.source === "secret"));
  assert.deepEqual(b.unrecognised, ["Dance a jig"]); assert.equal(b.validation.valid, true);
  const a = compileIntent('POST /api/items with {"name":"x"} returns 201\nGET /api/items\nstatus is 200\n$.items[0].name is "x"\nresponds under 500 ms', { id: "t2" });
  assert.equal(a.definition.test.type, "api"); assert.deepEqual(a.definition.steps.map(s => s.type), ["http_request", "assert", "http_request", "assert", "assert", "assert"]); assert.equal(a.validation.valid, true, JSON.stringify(a.validation.issues));
  // a model only handles lines the grammar did not understand; its output is validated and restricted
  const model = { name: "fake", complete: async () => JSON.stringify([{ type: "evaluate", value: "alert(1)" }, { type: "hover", locator: { strategy: "text", value: "Menu" } }]) };
  const m = await compileWithModel("Go to /\nPoint at the menu", model, { id: "t3" });
  assert.equal(m.modelUsed, true); assert.ok(!m.definition.steps.some(s => s.type === "evaluate"), "restricted step types"); assert.ok(m.definition.steps.some(s => s.type === "hover"));
});

test("author and verify: a compiled test is accepted only after it replays green", async () => {
  const text = 'Go to /\nVerify the page shows "Store"';
  const pass: Adapter = { exec: async (s, ctx) => { if (s.type === "assert") ctx.assertions.push({ stepId: s.id, kind: "visible", passed: true, mandatory: true }); return { status: "passed", evidence: [] }; } };
  const fail: Adapter = { exec: async s => s.type === "assert" ? { status: "failed", evidence: [], message: "not visible" } : { status: "passed", evidence: [] } };
  const ok = await authorAndVerify(text, () => pass, { id: "t-av", env: { baseUrl: "http://app.test" } }); assert.equal(ok.accepted, true); assert.match(ok.reason, /Replayed green/);
  const no = await authorAndVerify(text, () => fail, { id: "t-av", env: { baseUrl: "http://app.test" } }); assert.equal(no.accepted, false); assert.match(no.reason, /Replay failed at s2/);
  const unclear = await authorAndVerify("Go to /\nDo the thing", () => pass, { id: "t-av" }); assert.equal(unclear.accepted, false); assert.equal(unclear.replay, undefined, "never replayed when not understood");
});

// ---------------------------------------------------------------- learned waits + recovery autonomy
test("learned waits: timeout = clamp(p95 x 2) after 5 samples; the runtime applies and records it", async () => {
  const w = new LearnedWaits(); for (const x of [100, 120, 110, 900, 130]) w.record("k", x);
  assert.equal(w.timeoutFor("k"), 1800); assert.equal(new LearnedWaits().timeoutFor("k"), undefined);
  w.record("k2", 20000); for (let i = 0; i < 5; i++) w.record("k2", 20000); assert.equal(w.timeoutFor("k2"), 30000, "capped");
  const seen: Array<number | undefined> = [];
  const adapter: Adapter = { exec: async s => { seen.push(s.timeoutMs); return { status: "passed", evidence: [] }; } };
  const def: any = { schemaVersion: "4.0", test: { id: "lw", name: "lw", type: "browser", objective: "o", tags: [] }, steps: [{ id: "s1", type: "click", locator: { strategy: "text", value: "x" } }, { id: "s2", type: "assert", assertion: { kind: "url_contains", expected: "/" } }] };
  const model = LearnedWaits.from({ "lw:s1": [400, 400, 400, 400, 400] });
  const r = await runTest(def, adapter, { waitModel: model });
  assert.equal(seen[0], 1000, "floor applied"); assert.equal((r.steps[0].data as any).learnedTimeoutMs, 1000);
  assert.equal(model.explain("lw:s1").samples, 6, "successful run recorded");
});

test("recovery autonomy: off forces strict locators, try-and-fail fails a healed step, try-and-pass accepts it", async () => {
  const def: any = { schemaVersion: "4.0", test: { id: "ra", name: "ra", type: "browser", objective: "o", tags: [] }, steps: [{ id: "s1", type: "click", locator: { strategy: "test_id", value: "buy" } }, { id: "s2", type: "assert", assertion: { kind: "url_contains", expected: "/" } }] };
  const healing: string[] = [];
  const adapter: Adapter = { exec: async (s, ctx) => { healing.push(s.healing ?? "default"); if (s.type === "assert") ctx.assertions.push({ stepId: s.id, kind: "url_contains", passed: true, mandatory: true });
    return s.type === "click" ? { status: "passed", evidence: [], healed: { via: "fingerprint", score: 0.93 } } : { status: "passed", evidence: [] }; } };
  assert.equal((await runTest(def, adapter, { autonomy: "try-and-pass" })).status, "passed");
  const f = await runTest(def, adapter, { autonomy: "try-and-fail" }); assert.equal(f.status, "failed"); assert.match(f.steps[0].message ?? "", /try-and-fail/);
  healing.length = 0; await runTest(def, adapter, { autonomy: "off" }); assert.equal(healing[0], "strict");
});

// ---------------------------------------------------------------- database guard + schema
test("db_query: only single read-only statements are accepted; the step validates", () => {
  for (const ok of ["select 1", "  WITH x AS (select 1) SELECT * FROM x;", "select ';drop table t' as s"]) assert.doesNotThrow(() => assertReadOnly(ok), ok);
  for (const bad of ["select 1; -- x\n drop table t", "delete from t", "select 1; drop table t", "update t set a=1", "with d as (delete from t returning *) select * from d", "insert into t values (1)", "select * into t2 from t", "select * from t for update", "select nextval('s')"]) assert.throws(() => assertReadOnly(bad), bad);
  const def: any = { schemaVersion: "4.0", test: { id: "db", name: "db", type: "api", objective: "o", tags: [] }, variables: [{ name: "dbUrl", type: "credential_ref", source: "secret" }],
    steps: [{ id: "s1", type: "db_query", value: "select count(*) as n from orders where id = $1", options: { connection: "dbUrl", params: ["7"] }, assertion: { kind: "db_value", path: "n", expected: "1" } }] };
  assert.equal(validate(def).valid, true, JSON.stringify(validate(def).issues));
});
