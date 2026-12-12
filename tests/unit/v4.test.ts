// v4 unit tests: pure logic, no network or browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { validate, expandFlows } from "../../packages/dsl-validator/src/index.ts";
import { runTest, runDataDriven, type Adapter } from "../../packages/runtime-sdk/src/index.ts";
import { totp, hotp, base32Decode } from "../../packages/totp/src/index.ts";
import { generate, luhnValid, mask } from "../../services/test-data/src/index.ts";
import { compare, BaselineStore } from "../../engines/visual/src/index.ts";
import { percentile } from "../../engines/performance/src/index.ts";
import { passiveScan } from "../../engines/security-dast/src/index.ts";
import { parsePdf, makePdf } from "../../engines/pdf/src/index.ts";
import { validateSchema, diffOpenApi, responseSchema } from "../../engines/contract/src/index.ts";
import { grade, wilson, evaluate, tokenF1 } from "../../engines/ai-evaluation/src/index.ts";
import { correlate, fromOtlp } from "../../engines/root-cause/src/index.ts";
import { proposeFixes, unifiedDiff } from "../../engines/auto-fix/src/index.ts";
import { AuditChain } from "../../services/audit-compliance/src/index.ts";
import { quarantineDecision } from "../../engines/flake-intel/src/index.ts";
import { slackPayload, teamsPayload, deliver, signWebhook } from "../../services/notification-service/src/index.ts";
import { fromPostman, fromHar, toPlaywright } from "../../packages/exporters/src/index.ts";
import { handle, TOOLS } from "../../apps/mcp-server/src/index.ts";
import { sarif } from "../../packages/reporting/src/index.ts";
import { jsonPath, isPrivateAddress } from "../../engines/api/src/index.ts";
import { parseMessage } from "../../services/mailbox/src/index.ts";
import { evaluateGate } from "../../services/quality-policy/src/index.ts";
import { summarize, releaseCoverage } from "../../services/results-analytics/src/index.ts";
import { suggestLocator } from "../../engines/browser/playwright-adapter/src/index.ts";

const login = JSON.parse(readFileSync(new URL("../fixtures/tests/login.browser.json", import.meta.url), "utf8"));
const v4 = (steps: any[], extra: any = {}) => ({ schemaVersion: "4.0", test: { id: "t", name: "t", type: "api", objective: "o" }, steps, ...extra });

/** Scripted adapter: per-step outcomes, counts calls. */
function fake(outcomes: Record<string, Array<"passed" | "failed" | "error">>): Adapter & { calls: string[] } {
  const calls: string[] = []; const n: Record<string, number> = {};
  return { calls, async exec(s, ctx) {
    calls.push(s.id); const id = s.id.split("#")[0]; const i = (n[id] = (n[id] ?? -1) + 1); const st = outcomes[id]?.[Math.min(i, (outcomes[id]?.length ?? 1) - 1)] ?? "passed";
    if (s.type === "assert") ctx.assertions.push({ stepId: s.id, kind: "x", passed: st === "passed", message: st, mandatory: true });
    if (st === "error") throw new Error("boom " + s.id);
    return { status: st, evidence: [], message: s.value ?? st };
  } };
}

test("v4 validator: new steps, schema-version gating, flows, dataset vars, bounded retry", () => {
  const def = v4([{ id: "f", type: "use_flow", flow: "auth", params: { user: "u1" } }, { id: "x", type: "http_request", request: { method: "GET", url: "{{base}}/{{user}}/{{sku}}" } }, { id: "a", type: "assert", assertion: { kind: "header", header: "x" } }],
    { variables: [{ name: "base", type: "string", source: "environment" }], dataset: { name: "d", rows: [{ sku: "1" }] }, flows: [{ id: "auth", params: ["user"], steps: [{ id: "t1", type: "set_variable", target: "token", value: "{{user}}" }] }] });
  const r = validate(def as any); assert.equal(r.valid, true, JSON.stringify(r.issues));
  const old = { ...def, schemaVersion: "3.0" }; assert.ok(validate(old as any).issues.some(i => i.code === "SCHEMA_FEATURE"));
  const bad = v4([{ id: "u", type: "use_flow", flow: "nope" }, { id: "r", type: "retry_block", times: 99, steps: [{ id: "r1", type: "assert", assertion: { kind: "status", expected: 200 } }] }]);
  const codes = validate(bad as any).issues.map(i => i.code); assert.ok(codes.includes("UNKNOWN_FLOW")); assert.ok(codes.includes("UNBOUNDED_RETRY"));
  assert.equal(validate(login).valid, true, "v3 documents stay valid");
});

test("flows expand with prefixed ids and refuse recursion", () => {
  const d = expandFlows(v4([{ id: "u", type: "use_flow", flow: "f" }], { flows: [{ id: "f", steps: [{ id: "a", type: "set_variable", target: "x", value: "1" }] }] }) as any);
  assert.equal(d.steps[0].type, "group"); assert.equal(d.steps[0].steps![0].id, "u/a");
  assert.throws(() => expandFlows(v4([{ id: "u", type: "use_flow", flow: "f" }], { flows: [{ id: "f", steps: [{ id: "a", type: "use_flow", flow: "f" }] }] }) as any), /Recursive flow/);
});

test("live debugger: breakpoint, skip, abort, and edit-and-continue retry", async () => {
  const def = v4([{ id: "s1", type: "http_request", request: { method: "GET", url: "x" } }, { id: "s2", type: "assert", assertion: { kind: "status", expected: 1 } }, { id: "s3", type: "assert", assertion: { kind: "status", expected: 1 } }]);
  const pauses: string[] = [];
  const r = await runTest(def as any, fake({ s2: ["failed", "passed"] }), { debug: { breakpoints: ["s1"], pauseOnFailure: true, async onPause(p) { pauses.push(`${p.reason}:${p.step.id}`); return p.reason === "failure" ? { action: "retry", patch: { value: "patched" } } : { action: "continue" }; } } });
  assert.deepEqual(pauses, ["breakpoint:s1", "failure:s2"]);
  assert.equal(r.status, "passed"); const s2 = r.steps.find(s => s.stepId === "s2")!;
  assert.equal(s2.attempt, 2); assert.deepEqual((s2.data as any).supersededAttempts, ["failed: failed"]); assert.equal(s2.message, "patched");
  const k = await runTest(def as any, fake({}), { debug: { breakpoints: ["s2"], async onPause() { return { action: "skip" }; } } });
  assert.equal(k.steps.find(s => s.stepId === "s2")!.status, "skipped");
  const q = await runTest(def as any, fake({}), { debug: { breakpoints: ["s2"], async onPause() { return { action: "abort" }; } } });
  assert.equal(q.status, "cancelled");
});

test("retry_block records every attempt and only the final attempt's assertions are mandatory", async () => {
  const def = v4([{ id: "rb", type: "retry_block", times: 3, steps: [{ id: "c", type: "assert", assertion: { kind: "status", expected: 1 } }] }]);
  const r = await runTest(def as any, fake({ c: ["failed", "failed", "passed"] }), {});
  assert.equal(r.status, "passed"); assert.deepEqual(r.steps.map(s => s.stepId), ["c", "c#2", "c#3"]);
  assert.equal(r.assertions.filter(a => a.mandatory).length, 1);
  const f = await runTest(def as any, fake({ c: ["failed"] }), {}); assert.equal(f.status, "failed");
});

test("data-driven runs one isolated run per row; cancellation via AbortSignal", async () => {
  const def = v4([{ id: "s", type: "set_variable", target: "y", value: "{{sku}}" }, { id: "a", type: "assert", assertion: { kind: "variable_equals", path: "y", expected: "{{sku}}" } }], { dataset: { name: "d", rows: [{ sku: "A" }, { sku: "B" }] } });
  const rs = await runDataDriven(def as any, () => fake({}));
  assert.deepEqual(rs.map(r => [r.datasetRow, r.variables.y, r.status]), [[0, "A", "passed"], [1, "B", "passed"]]);
  const ac = new AbortController(); ac.abort();
  assert.equal((await runTest(def as any, fake({}), { signal: ac.signal, datasetRow: { sku: "A" } })).status, "cancelled");
});

test("TOTP matches RFC 6238 vectors; base32 decode; totp step redacts the code", async () => {
  const key = "raw:12345678901234567890";
  for (const [t, code] of [[59, "94287082"], [1111111109, "07081804"], [1234567890, "89005924"], [2000000000, "69279037"]] as const) assert.equal(totp(key, { time: t * 1000, digits: 8 }), code);
  assert.equal(hotp(Buffer.from("12345678901234567890"), 0), "755224");                         // RFC 4226 Appendix D
  assert.equal(base32Decode("JBSWY3DPEHPK3PXP").toString("hex"), "48656c6c6f21deadbeef");
  const r = await runTest(v4([{ id: "m", type: "totp", target: "code", value: "JBSWY3DPEHPK3PXP" }, { id: "a", type: "assert", assertion: { kind: "variable_equals", path: "code", expected: "{{code}}" } }]) as any, fake({}));
  assert.equal(r.variables.code, "[REDACTED]");
});

test("synthetic data: deterministic per seed, namespaced, Luhn-valid cards, masking", () => {
  assert.equal(generate("full_name", { seed: "x" }), generate("full_name", { seed: "x" }));
  assert.match(generate("email", { namespace: "run42", seed: "s" }), /\+run42@example\.test$/);
  for (let i = 0; i < 50; i++) assert.ok(luhnValid(generate("test_card", { seed: String(i) })));
  assert.match(generate("uuid", { seed: "a" }), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(mask("4111111111111111", "card"), "**** **** **** 1111");
  assert.throws(() => generate("nope"), /Unknown generator/);
});

function png(w: number, h: number, fill: (x: number, y: number) => [number, number, number]) {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = fill(x, y); p.data.set([r, g, b, 255], (y * w + x) * 4); }
  return PNG.sync.write(p);
}
test("visual: identical = 0 diff / ssim 1; change detected; masks hide region; expired masks stop hiding; baselines keep lineage", () => {
  const a = png(64, 64, () => [20, 80, 140]); const b = png(64, 64, (x, y) => (x < 16 && y < 16 ? [220, 30, 30] : [20, 80, 140]));
  const same = compare(a, a); assert.equal(same.diffPixels, 0); assert.equal(same.ssim, 1);
  const d = compare(a, b); assert.equal(d.diffPixels, 256); assert.ok(d.ssim < 1);
  assert.equal(compare(a, b, { masks: [{ name: "logo", x: 0, y: 0, w: 16, h: 16 }] }).diffPixels, 0);
  const exp = compare(a, b, { masks: [{ name: "logo", x: 0, y: 0, w: 16, h: 16, expires: "2020-01-01" }] }); assert.equal(exp.diffPixels, 256); assert.deepEqual(exp.expiredMasks, ["logo"]);
  assert.equal(compare(a, png(32, 32, () => [0, 0, 0])).sizeMismatch, true);
  const store = new BaselineStore(mkdtempSync(join(tmpdir(), "apex-bl-"))); store.accept("t", "home", a); store.accept("t", "home", b, "reviewer");
  assert.equal(readFileSync(store.path("t", "home").replace(".png", ".lineage.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("percentile uses nearest-rank", () => { const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]; assert.equal(percentile(s, 50), 5); assert.equal(percentile(s, 95), 10); assert.equal(percentile([], 50), 0); });

test("passive DAST flags headers, cookies, disclosure, CORS and stack traces; clean response is clean", () => {
  const f = passiveScan([
    { url: "https://a.test/", status: 200, headers: { "content-type": "text/html", "x-powered-by": "Express", server: "nginx/1.25.3" }, setCookies: ["sid=1; Path=/"] },
    { url: "https://a.test/api", status: 500, headers: { "content-type": "text/plain", "access-control-allow-origin": "*", "access-control-allow-credentials": "true" }, body: "Error\n    at x (/a.js:1:1)" },
  ], "s");
  const ids = new Set(f.map(x => x.ruleId));
  for (const id of ["APEX-SEC-001", "APEX-SEC-002", "APEX-SEC-003", "APEX-SEC-004", "APEX-SEC-006", "APEX-SEC-007", "APEX-SEC-008", "APEX-SEC-009", "APEX-SEC-010", "APEX-SEC-011", "APEX-SEC-012"]) assert.ok(ids.has(id), id);
  const clean = passiveScan([{ url: "https://a.test/", status: 200, headers: { "content-type": "text/html", "content-security-policy": "default-src 'self'; frame-ancestors 'none'", "x-content-type-options": "nosniff", "strict-transport-security": "max-age=63072000", "referrer-policy": "no-referrer" }, setCookies: ["sid=1; HttpOnly; Secure; SameSite=Lax"] }], "s");
  assert.deepEqual(clean, []);
});

test("PDF: generated document round-trips; FlateDecode streams are read; non-PDF rejected", () => {
  const info = parsePdf(makePdf([["Invoice INV-1", "Total (GBP): 24.00"], ["Second page"]], "Invoice"));
  assert.equal(info.pages, 2); assert.match(info.text, /Invoice INV-1/); assert.match(info.text, /Total \(GBP\): 24.00/); assert.equal(info.title, "Invoice");
  const content = "BT /F1 12 Tf 72 700 Td (Compressed hello) Tj ET"; const z = deflateSync(Buffer.from(content));
  const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, Buffer.from("\nendstream\nendobj\n%%EOF")]);
  assert.match(parsePdf(pdf).text, /Compressed hello/);
  assert.throws(() => parsePdf(Buffer.from("hello")), /Not a PDF/);
});

test("contract: JSON Schema subset, OpenAPI response lookup, breaking-change diff", () => {
  const schema = { type: "object", required: ["id", "name"], properties: { id: { type: "integer", minimum: 1 }, name: { type: "string", minLength: 1 }, tags: { type: "array", items: { type: "string" } }, kind: { enum: ["a", "b"] } }, additionalProperties: false };
  assert.deepEqual(validateSchema({ id: 1, name: "x", tags: ["t"], kind: "a" }, schema), []);
  const errs = validateSchema({ id: 0, tags: [1], kind: "z", extra: 1 }, schema).map(e => e.path + " " + e.message);
  for (const s of ["$.name is required", "$.id < minimum 1", "$.tags[0] expected string, got integer", "$.kind not in enum", "$.extra additional property not allowed"]) assert.ok(errs.some(e => e.startsWith(s)), s);
  const oldDoc = { paths: { "/items/{id}": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } } } }, "/legacy": { get: { responses: { "200": {} } } } },
    components: { schemas: { Item: { type: "object", required: ["id", "name"], properties: { id: { type: "integer" }, name: { type: "string" } } } } } };
  assert.equal(responseSchema(oldDoc, "GET", "/items/42", 200)?.$ref, "#/components/schemas/Item");
  const newDoc = structuredClone(oldDoc) as any; delete newDoc.paths["/legacy"]; newDoc.components.schemas.Item = { type: "object", required: ["id"], properties: { id: { type: "string" }, price: { type: "number" } } };
  const rules = diffOpenApi(oldDoc, newDoc).map(c => `${c.severity}:${c.rule}`);
  for (const r of ["breaking:operation-removed", "breaking:type-changed", "breaking:response-property-removed", "breaking:response-property-now-optional", "non_breaking:property-added"]) assert.ok(rules.includes(r), r);
});

test("AI evaluation: graders, Wilson interval, gate on lower bound", async () => {
  assert.equal(grade("Paris", { kind: "exact", expected: "paris" }).pass, true);
  assert.equal(grade('{"a":1}', { kind: "json_schema", schema: { type: "object", required: ["a"] } }).pass, true);
  assert.equal(grade("contact admin@x.com", { kind: "not_contains", forbidden: ["@x.com"] }).pass, false);
  assert.equal(grade("The refund window is 30 days. Mars is blue.", { kind: "grounded", sources: ["Our refund window is 30 days from delivery."], minOverlap: 0.5 }).score, 0.5);
  assert.ok(tokenF1("a b c", "a b c") === 1);
  const [lo, hi] = wilson(9, 10); assert.ok(lo > 0.55 && lo < 0.6 && hi > 0.98);
  let i = 0; const flaky = async () => (i++ % 5 === 0 ? "wrong" : "42");
  const rep = await evaluate([{ id: "c1", input: "6*7?", graders: [{ kind: "numeric", expected: 42, tolerance: 0 }] }], flaky, { samples: 10, minPassRate: 0.8 });
  assert.equal(rep.cases[0].passes, 8); assert.equal(rep.gate.passed, false, "80% observed must not pass an 80% gate on 10 samples");
});

test("root cause: deepest errored span identified via trace id; no telemetry -> UNKNOWN", () => {
  const ns = (ms: number) => String(BigInt(ms) * 1000000n);
  const otlp = { resourceSpans: [
    { resource: { attributes: [{ key: "service.name", value: { stringValue: "web-bff" } }] }, scopeSpans: [{ spans: [{ traceId: "t1", spanId: "a", name: "POST /checkout", startTimeUnixNano: ns(1000), endTimeUnixNano: ns(1400), status: { code: 2 } }] }] },
    { resource: { attributes: [{ key: "service.name", value: { stringValue: "payments" } }] }, scopeSpans: [{ spans: [{ traceId: "t1", spanId: "b", parentSpanId: "a", name: "charge", startTimeUnixNano: ns(1100), endTimeUnixNano: ns(1300), status: { code: 2, message: "card processor timeout" } }] }] },
    { resource: { attributes: [{ key: "service.name", value: { stringValue: "catalog" } }] }, scopeSpans: [{ spans: [{ traceId: "t9", spanId: "c", name: "list", startTimeUnixNano: ns(1100), endTimeUnixNano: ns(1200), status: { code: 2 } }] }] },
  ] };
  const rc = correlate({ stepId: "s5", startMs: 1000, endMs: 1500, traceIds: ["t1"] }, fromOtlp(otlp));
  assert.equal(rc.status, "identified"); assert.equal(rc.service, "payments"); assert.equal(rc.confidence, "high"); assert.deepEqual(rc.chain, ["web-bff:POST /checkout", "payments:charge"]);
  assert.equal(correlate({ stepId: "s", startMs: 0, endMs: 1 }, []).status, "unknown");
});

test("auto-fix proposes reviewable patches from heals and never applies them", () => {
  const def = structuredClone(login);
  const run: any = { testName: "x", status: "passed", assertions: [], durationMs: 1, variables: {}, steps: [
    { stepId: "s3", type: "fill", status: "passed", evidence: [], startedAt: "", durationMs: 1, healed: { via: "fallback", index: 1 } },
    { stepId: "s5", type: "click", status: "passed", evidence: [], startedAt: "", durationMs: 1, healed: { via: "fingerprint", score: 0.91, suggestedLocator: { strategy: "role", role: "button", name: "Sign in" } } }] };
  const p = proposeFixes(def, run);
  assert.equal(p.proposals.length, 2); assert.equal(p.requiresApproval, true); assert.notEqual(p.baseHash, p.proposedHash);
  assert.equal(p.proposed.steps[2].locator.strategy, "label"); assert.equal(p.proposed.steps[4].locator.strategy, "role");
  assert.equal(def.steps[4].locator.strategy, "test_id", "original is untouched"); assert.match(p.diff, /^\+.*"role"/m);
  assert.equal(unifiedDiff("a\nb", "a\nb", "f"), "--- a/f\n+++ b/f");
});

test("audit chain detects edits, deletions and reorders", () => {
  const c = new AuditChain(); for (let i = 0; i < 5; i++) c.append({ actor: "u", action: "a" + i, resource: "r" });
  assert.equal(AuditChain.verify(c.entries).valid, true);
  const edited = structuredClone(c.entries); edited[2].action = "tampered"; assert.deepEqual(AuditChain.verify(edited), { valid: false, brokenAt: 3, reason: "entry content altered" });
  const removed = structuredClone(c.entries); removed.splice(1, 1); assert.equal(AuditChain.verify(removed).valid, false);
});

test("quarantine: flaky tests quarantine with expiry, release after consecutive passes", () => {
  const h: Array<"passed" | "failed"> = ["passed", "failed", "passed", "failed", "passed", "passed", "failed", "passed", "passed", "failed", "passed", "passed"];
  const q = quarantineDecision("t", h, []); assert.equal(q.action, "quarantine");
  assert.equal(quarantineDecision("t", [...h, ...Array(10).fill("passed")], [q.entry!]).action, "release");
  assert.equal(quarantineDecision("t", Array(12).fill("passed"), []).action, "none");
});

test("notifications: Slack and Teams payloads; signed webhooks; retry on 5xx, no retry on 4xx", async () => {
  const s = { plan: "nightly", status: "failed" as const, passed: 9, failed: 1, durationMs: 4200, url: "https://apex.test/r/1", failures: [{ test: "login", step: "s5", reason: "Healing fail", classification: "app_regression" }], gate: "block" as const };
  assert.match(JSON.stringify(slackPayload(s)), /Healing fail/); assert.equal(teamsPayload(s).attachments[0].content.type, "AdaptiveCard");
  assert.match(signWebhook("{}", "k", 1)["x-apex-signature"], /^v1=[0-9a-f]{64}$/);
  let n = 0; const f5 = (async () => { n++; return new Response("", { status: n < 3 ? 503 : 200 }); }) as typeof fetch;
  assert.deepEqual(await deliver("http://x", {}, { fetchImpl: f5, baseDelayMs: 1 }), { ok: true, attempts: 3, status: 200 });
  let m = 0; const f4 = (async () => { m++; return new Response("", { status: 400 }); }) as typeof fetch;
  assert.equal((await deliver("http://x", {}, { fetchImpl: f4, baseDelayMs: 1 })).attempts, 1);
});

test("importers/exporters: Postman, HAR and Playwright export produce valid output", () => {
  const col = { info: { name: "Shop" }, item: [{ name: "folder", item: [{ name: "Create", request: { method: "POST", url: { raw: "{{baseUrl}}/api/items" }, header: [{ key: "x-a", value: "1" }], auth: { type: "bearer", bearer: [{ key: "token", value: "{{token}}" }] }, body: { mode: "raw", raw: '{"name":"a"}' } }, event: [{ listen: "test", script: { exec: ["pm.response.to.have.status(201);"] } }] }] }] };
  const t = fromPostman(col); assert.equal(validate(t).valid, true, JSON.stringify(validate(t).issues));
  assert.deepEqual(t.variables!.map(v => v.name).sort(), ["baseUrl", "token"]); assert.equal(t.steps[1].assertion!.expected, 201); assert.equal(t.steps[0].request!.headers!.authorization, "Bearer {{token}}");
  const har = { log: { entries: [{ time: 50, request: { method: "GET", url: "http://h/api/x" }, response: { status: 200, content: { mimeType: "application/json" } } }, { request: { method: "GET", url: "http://h/a.png" }, response: { status: 200, content: { mimeType: "image/png" } } }] } };
  const h = fromHar(har); assert.equal(h.steps.length, 3); assert.equal(validate(h).valid, true);
  const code = toPlaywright(login);
  assert.match(code, /page\.getByTestId\("email"\)\.or\(page\.getByLabel\("Email", \{ exact: true \}\)\)\.first\(\)\.fill\(`\$\{v\["email"\]\}`\)/);
  assert.match(code, /await expect\(page\.locator\("#login"\)\.first\(\)\)\.toBeHidden\(\);/);
});

test("MCP: initialize, tools/list, tools/call, unknown method, run tool gated by policy", async () => {
  assert.equal((await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).result.serverInfo.name, "apex-quality-engine");
  const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }); assert.equal(list.result.tools.length, TOOLS.length); assert.ok(list.result.tools.length >= 10);
  const v = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "validate_test", arguments: { test: login } } }); assert.equal(v.result.structuredContent.valid, true);
  assert.equal((await handle({ jsonrpc: "2.0", id: 4, method: "nope" })).error.code, -32601);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  delete process.env.APEX_MCP_ALLOW_RUN;
  const run = await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "run_api_test", arguments: { test: login, allowHosts: ["x"] } } });
  assert.equal(run.result.isError, true); assert.match(run.result.content[0].text, /disabled/);
});

test("SARIF 2.1.0 output, extended JSONPath, private-address SSRF classifier, MIME parsing, gate + analytics", () => {
  const s: any = sarif([{ kind: "a11y", ruleId: "image-alt", severity: "critical", message: "Images must have alt", stepId: "s2", target: "img" }]);
  assert.equal(s.version, "2.1.0"); assert.equal(s.runs[0].results[0].level, "error"); assert.equal(s.runs[0].tool.driver.rules[0].id, "image-alt");
  const doc = { items: [{ name: "a", tags: ["x"] }, { name: "b" }] };
  assert.deepEqual(jsonPath(doc, "$.items[*].name"), ["a", "b"]); assert.equal(jsonPath(doc, "$.items.length"), 2); assert.equal(jsonPath(doc, "$.items[0].tags[0]"), "x");
  for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "172.20.0.1", "::1", "fd00::1"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2001:4860::8888"]) assert.equal(isPrivateAddress(ip), false, ip);
  const m = parseMessage("Subject: Code\r\nContent-Type: multipart/alternative; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nYour code is 123=\r\n456\r\n--b1\r\nContent-Type: text/html\r\n\r\n<p>Your code is <b>123456</b></p>\r\n--b1--");
  assert.equal(m.subject, "Code"); assert.equal(m.text, "Your code is 123456"); assert.match(m.html!, /<b>123456/);
  assert.equal(evaluateGate({ id: "g", version: 1, rules: [{ id: "sec", metric: "security_serious", op: "<=", threshold: 0, blocking: true }] }, {}).decision, "block");
  const runs: any = [{ testId: "a", at: "2026-12-11T00:00:00Z", result: { status: "passed", steps: [{ healed: {} }, {}], durationMs: 10 } }, { testId: "b", at: "2026-12-12T00:00:00Z", result: { status: "failed", steps: [{}], durationMs: 30 } }];
  assert.deepEqual(summarize(runs).find(x => x.name === "heal_rate"), { name: "heal_rate", value: 1 / 3, numerator: 1, denominator: 3, formula: "healed steps / executed steps" });
  assert.deepEqual(releaseCoverage(["a", "b", "c"], runs), { covered: 2, passed: 1, total: 3, missing: ["c"] });
  assert.deepEqual(suggestLocator({ role: "button", name: "Pay", label: "" } as any), { strategy: "role", role: "button", name: "Pay" });
});
