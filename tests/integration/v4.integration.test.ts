// v4 integration tests: real HTTP servers, real SMTP, real child processes. No browser.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { startFixture } from "../fixtures/app/server.ts";
import { runTest } from "../../packages/runtime-sdk/src/index.ts";
import { ApiAdapter } from "../../engines/api/src/index.ts";
import { loadTest } from "../../engines/performance/src/index.ts";
import { crawl } from "../../engines/crawler/src/index.ts";
import { startChaosProxy } from "../../engines/chaos/src/index.ts";
import { MailboxService, sendMail } from "../../services/mailbox/src/index.ts";
import { createCoreApi } from "../../services/core-api/src/index.ts";
import { runPlan, planMetrics } from "../../services/plan-orchestrator/src/index.ts";
import { evaluateGate } from "../../services/quality-policy/src/index.ts";

let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => { fx = await startFixture(); });
after(() => fx.server.close());
const api = (steps: any[], extra: any = {}) => ({ schemaVersion: "4.0", test: { id: "t-int", name: "int", type: "api", objective: "integration" }, variables: [{ name: "baseUrl", type: "string", source: "environment" }], steps, ...extra });
const items = JSON.parse(readFileSync(new URL("../fixtures/tests/items.api.json", import.meta.url), "utf8"));

test("API v4: GraphQL, headers, query params, JSON schema, OpenAPI contract, wildcard JSONPath", async () => {
  const item = { type: "object", required: ["id", "name", "price"], properties: { id: { type: "integer" }, name: { type: "string" }, price: { type: "number" } } };
  const listSchema = { type: "object", required: ["items"], properties: { items: { type: "array", items: item } } };
  const openapi = { paths: { "/api/items": { get: { responses: { "200": { content: { "application/json": { schema: listSchema } } } } } } } };
  const def = api([
    { id: "g", type: "http_request", request: { method: "POST", url: "{{baseUrl}}/api/graphql", graphql: { query: "{ items { name } }" } } },
    { id: "g1", type: "assert", assertion: { kind: "json_path", path: "$.data.items[*].name", expected: ["Country Pack"] } },
    { id: "t", type: "http_request", request: { method: "POST", url: "{{baseUrl}}/api/token" }, extract: [{ name: "token", path: "$.token", secret: true }, { name: "ctype", path: "header:content-type" }] },
    { id: "t1", type: "assert", assertion: { kind: "header", header: "content-type", expected: "application/json" } },
    { id: "l", type: "http_request", request: { method: "GET", url: "{{baseUrl}}/api/items", query: { page: "1" }, headers: { authorization: "Bearer {{token}}" } } },
    { id: "l1", type: "assert", assertion: { kind: "json_schema" } },
    { id: "l2", type: "assert", assertion: { kind: "json_path_exists", path: "$.items[0].price" } },
    { id: "l3", type: "assert", assertion: { kind: "body_contains", expected: "Country Pack" } },
  ]);
  const r = await runTest(def as any, new ApiAdapter({ openapi }), { env: { baseUrl: fx.url } });
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1));
  assert.equal(r.variables.token, "[REDACTED]");
  assert.ok(!JSON.stringify(r).includes("tok_live_abc123secret"), "secret never leaves the runner");
});

test("API SSRF guard blocks metadata endpoints, non-HTTP schemes and private ranges when enabled", async () => {
  const run = (url: string, o: any) => runTest(api([{ id: "x", type: "http_request", request: { method: "GET", url } }, { id: "a", type: "assert", assertion: { kind: "status", expected: 200 } }]) as any, new ApiAdapter(o), { env: { baseUrl: fx.url } });
  assert.match((await run("http://169.254.169.254/latest/meta-data", {})).steps[0].message!, /metadata endpoint/);
  assert.match((await run("file:///etc/passwd", {})).steps[0].message!, /Scheme file: not allowed/);
  assert.match((await run(fx.url + "/api/prices", { blockPrivateNetworks: true })).steps[0].message!, /private address 127\.0\.0\.1/);
});

test("load engine: VUs, percentiles, timeline and threshold breaches", async () => {
  const ok = await loadTest({ url: fx.url + "/api/prices", vus: 8, durationMs: 1500, rampMs: 300 }, { p95Ms: 500, errorRate: 0 });
  assert.equal(ok.passed, true, ok.breaches.join()); assert.ok(ok.requests > 50); assert.ok(ok.p50 <= ok.p95 && ok.p95 <= ok.max); assert.ok(ok.timeline.length >= 1);
  const slow = await loadTest({ url: fx.url + "/api/slow?ms=120", vus: 3, durationMs: 800 }, { p95Ms: 50 });
  assert.equal(slow.passed, false); assert.match(slow.breaches[0], /p95/);
  const errs = await loadTest({ url: fx.url + "/api/flaky", vus: 2, durationMs: 400 }, { errorRate: 0.1 });
  assert.equal(errs.passed, false); assert.ok(errs.statusCounts["503"] > 0);
});

test("crawler finds broken links and missing assets with the pages they appear on", async () => {
  const r = await crawl(fx.url + "/links", { maxPages: 10 });
  const broken = r.broken.map(b => new URL(b.url).pathname).sort();
  assert.deepEqual(broken, ["/missing-page", "/missing.png"]);
  assert.ok(r.broken.every(b => b.foundOn.some(p => p.endsWith("/links"))));
  assert.ok(r.pagesCrawled >= 3);
});

test("chaos proxy injects deterministic errors and latency; refuses production", async () => {
  const p = await startChaosProxy(fx.url, [{ pathPattern: "^/api/prices", errorRate: 0.5, latencyMs: 20 }], { seed: 7 });
  const statuses: number[] = []; for (let i = 0; i < 20; i++) statuses.push((await fetch(p.url + "/api/prices")).status);
  p.server.close();
  assert.ok(statuses.includes(503) && statuses.includes(200)); assert.equal(p.stats.errored + p.stats.proxied, 20); assert.equal(p.stats.delayed, 20);
  assert.throws(() => startChaosProxy(fx.url, [], { environment: "production" }), /refused for production/);
});

test("mailbox: real SMTP delivery into isolated inboxes; relay denied; email_wait extracts and redacts the OTP", async () => {
  const mb = new MailboxService(); const port = await mb.listen();
  const fx2 = await startFixture(0, { smtpPort: port });
  try {
    const to = mb.address("signup", "run7");
    await sendMail(port, "a@b.test", to, "Hello", "Line one\n.leading dot");
    assert.equal(mb.list(to)[0].text, "Line one\n.leading dot");
    await assert.rejects(sendMail(port, "a@b.test", "victim@elsewhere.com", "x", "y"), /SMTP 550/);
    // Full journey over HTTP: request a code, read it from the inbox, verify.
    const def = { ...api([
      { id: "s", type: "http_request", request: { method: "POST", url: "{{baseUrl}}/signup", form: { email: to } } },
      { id: "w", type: "email_wait", target: "otp", value: to, timeoutMs: 5000, options: { subjectContains: "verification" } },
      { id: "v", type: "http_request", request: { method: "POST", url: "{{baseUrl}}/verify", form: { email: to, code: "{{otp}}" } } },
      { id: "a", type: "assert", assertion: { kind: "body_contains", expected: "Email verified" } },
    ]) };
    const r = await runTest(def as any, new ApiAdapter(), { env: { baseUrl: fx2.url }, mailbox: mb });
    assert.equal(r.status, "passed", JSON.stringify(r.steps)); assert.equal(r.variables.otp, "[REDACTED]");
  } finally { mb.close(); fx2.server.close(); }
});

test("core-api: auth, scopes, validation 422, immutable versions, idempotency, async run with SSE replay, heals, gates, audit chain", async () => {
  const fixtureForApi = fx.url;
  const core = createCoreApi({ bootstrapKey: "apex_test_admin", adapterFor: () => new ApiAdapter(), rateLimitPerMin: 1000 });
  const base = await core.listen();
  const call = async (method: string, path: string, body?: unknown, key = "apex_test_admin", headers: Record<string, string> = {}) => {
    const res = await fetch(base + "/v1" + path, { method, headers: { "content-type": "application/json", "x-api-key": key, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text(), headers: res.headers };
  };
  try {
    assert.equal((await fetch(base + "/v1/health")).status, 200);
    assert.equal((await call("GET", "/tests", undefined, "wrong")).status, 401);
    const ro = await call("POST", "/api-keys", { name: "viewer", scopes: ["read"] }); assert.equal(ro.status, 201);
    assert.equal((await call("POST", "/tests", items, ro.body.secret)).status, 403, "read-only key cannot write");
    const bad = await call("POST", "/tests", { ...items, test: { ...items.test, objective: "" } }); assert.equal(bad.status, 422); assert.equal(bad.body.code, "validation_failed"); assert.ok(bad.body.correlationId);
    const v1 = await call("POST", "/tests", items, undefined, { "idempotency-key": "k1" }); assert.equal(v1.status, 201); assert.equal(v1.body.version, 1);
    const replay = await call("POST", "/tests", items, undefined, { "idempotency-key": "k1" }); assert.equal(replay.headers.get("idempotent-replayed"), "true"); assert.equal(replay.body.id, v1.body.id);
    assert.equal((await call("POST", "/tests", items)).body.id, v1.body.id, "identical content does not create a version");
    const v2 = await call("POST", "/tests", { ...items, test: { ...items.test, tags: ["api", "v2"] } }); assert.equal(v2.body.version, 2);
    assert.equal((await call("GET", `/tests/${items.test.id}/versions`)).body.items.length, 2);
    const run = await call("POST", `/tests/${items.test.id}/runs`, { env: { baseUrl: fixtureForApi } }); assert.equal(run.status, 202);
    const sse = await (await fetch(`${base}/v1/runs/${run.body.id}/events`, { headers: { "x-api-key": "apex_test_admin" } })).text();
    assert.match(sse, /event: step\.completed/); assert.match(sse, /event: run\.completed/);
    const resumed = await (await fetch(`${base}/v1/runs/${run.body.id}/events`, { headers: { "x-api-key": "apex_test_admin", "last-event-id": "6" } })).text();
    assert.ok(!resumed.includes("id: 6\n") && resumed.includes("id: 7\n"), "Last-Event-ID resumes after the given sequence");
    const done = await call("GET", `/runs/${run.body.id}`); assert.equal(done.body.state, "PASSED"); assert.equal(done.body.status, "passed");
    const g = await call("PUT", "/gates/release", { rules: [{ id: "pr", metric: "pass_rate", op: ">=", threshold: 0.98, blocking: true }] }); assert.equal(g.body.version, 1);
    assert.equal((await call("POST", "/gates/release/evaluate", { metrics: { pass_rate: 0.9 } })).body.decision, "block");
    const ana = await call("GET", "/analytics/summary"); assert.equal(ana.body.metrics[0].name, "pass_rate");
    const aud = await call("GET", "/audit"); assert.equal(aud.body.verification.valid, true); assert.ok(aud.body.items.some((e: any) => e.action === "quality_gate.evaluated"));
    assert.equal((await call("GET", "/audit", undefined, ro.body.secret)).status, 403);
    const ui = await fetch(base + "/"); assert.equal(ui.status, 200); assert.match(ui.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
    assert.equal((await fetch(base + "/..%2f..%2fpackage.json")).status, 404, "no path traversal out of the web root");
  } finally { core.server.close(); }
});

test("plan orchestrator: stages, parallelism, retries with attempt history, flaky classification, gate metrics", async () => {
  const flaky = { schemaVersion: "4.0", test: { id: "t-flaky", name: "flaky", type: "api", objective: "warm-up endpoint eventually answers" }, variables: [{ name: "baseUrl", type: "string", source: "environment" }],
    steps: [{ id: "f", type: "http_request", request: { method: "GET", url: "{{baseUrl}}/api/flaky" } }, { id: "fa", type: "assert", assertion: { kind: "status", expected: 200 } }] };
  const data = { ...api([{ id: "p", type: "http_request", request: { method: "GET", url: "{{baseUrl}}/api/slow?ms={{ms}}" } }, { id: "pa", type: "assert", assertion: { kind: "status", expected: 200 } }]), test: { id: "t-rows", name: "rows", type: "api", objective: "data-driven" }, dataset: { name: "lat", rows: [{ ms: "5" }, { ms: "10" }, { ms: "15" }] } };
  fx.flakyCounter.n = 0;
  const tests = new Map<string, any>([[items.test.id, items], [flaky.test.id, flaky], [data.test.id, data]]);
  const plan = { id: "pr-smoke", name: "PR smoke", environment: { baseUrl: fx.url }, retries: 1, concurrency: 3, stages: [{ name: "smoke", tests: ["t-flaky", "t-rows"] }, { name: "regression", tests: [items.test.id] }] };
  const r = await runPlan(plan, tests, () => new ApiAdapter());
  assert.equal(r.status, "passed");
  const fl = r.stages[0].outcomes.find(o => o.testId === "t-flaky")!; assert.equal(fl.attempts.length, 2); assert.equal(fl.classification?.label, "flaky");
  assert.equal(r.stages[0].outcomes.find(o => o.testId === "t-rows")!.attempts.length, 3);
  const m = planMetrics(r); assert.equal(m.pass_rate, 1); assert.ok(m.flake_rate > 0);
  assert.equal(evaluateGate({ id: "g", version: 1, rules: [{ id: "flake", metric: "flake_rate", op: "<=", threshold: 0.05, blocking: false }, { id: "pass", metric: "pass_rate", op: ">=", threshold: 0.98, blocking: true }] }, m).decision, "warn");
  const failing = await runPlan({ ...plan, retries: 0, stages: [{ name: "s1", tests: ["t-flaky"] }, { name: "s2", tests: [items.test.id] }] }, tests, () => new ApiAdapter());
  fx.flakyCounter.n = 0;
  assert.equal(failing.stages[1].status, "skipped", "later stages are skipped after a failed stage");
});

test("MCP server over real stdio: initialize + tools/call validate_test", async () => {
  const p = spawn(process.execPath, [new URL("../../apps/mcp-server/src/index.ts", import.meta.url).pathname], { stdio: ["pipe", "pipe", "inherit"] });
  const lines: any[] = []; let buf = "";
  p.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "validate_test", arguments: { test: items } } }) + "\n");
  p.stdin.write("not json\n");
  const deadline = Date.now() + 8000; while (lines.length < 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  p.kill();
  assert.equal(lines.find(l => l.id === 1).result.protocolVersion, "2025-06-18");
  assert.equal(lines.find(l => l.id === 2).result.structuredContent.valid, true);
  assert.equal(lines.find(l => l.id === null).error.code, -32700);
});

test("OpenAPI v1 contract is parseable and declares every v4 control-plane route", () => {
  const doc = parseYaml(readFileSync(new URL("../../contracts/openapi/apex.v1.yaml", import.meta.url), "utf8"));
  for (const p of ["/workspaces", "/tests", "/runs/{runId}/events", "/heals/{healId}/approve", "/gates/{policyId}", "/audit", "/api-keys", "/runs/{runId}/auto-fix", "/findings", "/analytics/summary"]) assert.ok(doc.paths[p], p);
});
