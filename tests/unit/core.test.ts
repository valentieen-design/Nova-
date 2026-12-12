import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validate, contentHash } from "../../packages/dsl-validator/src/index.ts";
import { Run } from "../../packages/run-state-machine/src/index.ts";
import { makeEvent, sign, EvidenceIngest } from "../../packages/event-contracts/src/index.ts";
import { Redactor } from "../../packages/secret-references/src/index.ts";
import { decide, score, similarity } from "../../engines/browser/locator-engine/src/index.ts";
import { classify, flakeRate } from "../../engines/flake-intel/src/index.ts";
import { FairScheduler } from "../../services/scheduler/src/index.ts";
import { analyseImpact } from "../../services/impact-analysis/src/index.ts";
import { evaluateGate } from "../../services/quality-policy/src/index.ts";
import { jsonPath } from "../../engines/api/src/index.ts";
import { junitXml } from "../../packages/reporting/src/index.ts";

const login = JSON.parse(readFileSync(new URL("../fixtures/tests/login.browser.json", import.meta.url), "utf8"));
const items = JSON.parse(readFileSync(new URL("../fixtures/tests/items.api.json", import.meta.url), "utf8"));

test("validator accepts fixture tests", () => {
  assert.equal(validate(login).valid, true);
  assert.equal(validate(items).valid, true);
});
test("validator rejects unknown steps, undeclared vars, unbounded loops, modality mismatch, duplicate ids", () => {
  const bad = structuredClone(login);
  bad.steps.push({ id: "s1", type: "teleport" });
  bad.steps.push({ id: "x2", type: "navigate", target: "{{nope}}" });
  bad.steps.push({ id: "x3", type: "loop", times: 100000, steps: [{ id: "x4", type: "reload" }] });
  bad.steps.push({ id: "x5", type: "http_request", request: { method: "GET", url: "http://a" } });
  const codes = validate(bad).issues.map(i => i.code);
  for (const c of ["DUPLICATE_ID", "UNKNOWN_STEP", "UNDECLARED_VAR", "UNBOUNDED_LOOP", "MODALITY"]) assert.ok(codes.includes(c), c);
});
test("validator requires an objective", () => {
  const d = structuredClone(login); d.test.objective = "";
  assert.ok(validate(d).issues.some(i => i.code === "NO_OBJECTIVE"));
});
test("content hash is key-order independent and change sensitive", () => {
  const rev = (v: any): any => Array.isArray(v) ? v.map(rev) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, rev(x)])) : v;
  const reordered = rev(login);
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(login));
  assert.equal(contentHash(login), contentHash(reordered));
  const changed = structuredClone(login); changed.steps[0].target = "x";
  assert.notEqual(contentHash(login), contentHash(changed));
});

test("run state machine enforces legal transitions and idempotent cancel", () => {
  const r = new Run({ testVersionId: "v1", environmentSnapshotId: "e1", runnerImage: "img@sha256:1" });
  assert.throws(() => r.transition("RUNNING"));
  r.transition("VALIDATING"); r.transition("QUEUED"); r.transition("CANCELLED"); r.transition("CANCELLED");
  assert.equal(r.state, "CANCELLED");
  assert.throws(() => (r.pinned as any).testVersionId = "v2");
  assert.deepEqual([r.newAttempt(), r.newAttempt()], [1, 2]);
});
test("outcome: unresolved or missing assertions never pass", () => {
  assert.equal(Run.outcome([]), "NEEDS_REVIEW");
  assert.equal(Run.outcome([{ id: "a", mandatory: true, status: "unresolved" }]), "NEEDS_REVIEW");
  assert.equal(Run.outcome([{ id: "a", mandatory: true, status: "passed" }, { id: "b", mandatory: false, status: "failed" }]), "PASSED");
  assert.equal(Run.outcome([{ id: "a", mandatory: true, status: "failed" }]), "FAILED");
});

test("evidence ingest: signature, ownership, dedupe, sequence", () => {
  const ing = new EvidenceIngest(p => (p === "browser-worker" ? "k1" : undefined), (ws, run) => ws === "w1" && run === "r1");
  const base = { eventType: "run.step.completed", workspaceId: "w1", runId: "r1", attemptId: "at1", producer: "browser-worker", payload: {} };
  const e1 = sign(makeEvent({ ...base, sequence: 1 }), "k1");
  assert.equal(ing.ingest(e1), "accepted");
  assert.equal(ing.ingest(e1), "duplicate");
  assert.equal(ing.ingest(sign(makeEvent({ ...base, sequence: 1 }), "k1")), "rejected_sequence");
  assert.equal(ing.ingest({ ...sign(makeEvent({ ...base, sequence: 2 }), "k1"), payload: { tampered: true } }), "rejected_signature");
  assert.equal(ing.ingest(sign(makeEvent({ ...base, sequence: 3, workspaceId: "w2" }), "k1")), "rejected_owner");
  assert.equal(ing.ingest(sign(makeEvent({ ...base, sequence: 3 }), "wrong")), "rejected_signature");
});

test("redactor scrubs tracked secrets, bearer tokens, card numbers, JWTs, password fields", () => {
  const r = new Redactor(); r.track("Hunter2!xyz");
  const out = r.redact('pw=Hunter2!xyz Authorization: Bearer abc.def card 4111 1111 1111 1111 eyJhbGciOi.eyJzdWIi.sig {"password":"p@ss"}');
  for (const leak of ["Hunter2", "abc.def", "4111 1111", "eyJhbGciOi", "p@ss"]) assert.ok(!out.includes(leak), leak);
});

const orig = { role: "button", name: "Sign in", testId: "submit", label: "", tag: "button", text: "Sign in", attrs: { type: "submit" }, ancestors: ["form#login", "main#app", "body", "html"], box: { x: 8, y: 120, w: 60, h: 21 } };
test("healing: refactor with removed test id heals", () => {
  const d = decide(orig, [{ ref: "a", features: { ...orig, testId: undefined, box: { x: 8, y: 122, w: 60, h: 21 } } }, { ref: "b", features: { role: "textbox", name: "", label: "Email", ancestors: orig.ancestors } }]);
  assert.equal(d.action, "heal");
});
test("healing: changed intent (text) does not auto-heal", () => {
  const d = decide(orig, [{ ref: "a", features: { ...orig, testId: undefined, name: "Delete account", text: "Delete account" } }]);
  assert.notEqual(d.action, "heal");
});
test("healing: ambiguous candidates fail safe; strict mode never heals; assertion targets keep role", () => {
  const twin = { ...orig, testId: undefined };
  assert.equal(decide(orig, [{ ref: "a", features: twin }, { ref: "b", features: twin }]).action, "fail");
  assert.equal(decide(orig, [{ ref: "a", features: orig }], { mode: "strict", autoThreshold: 0.9, reviewThreshold: 0.75, ambiguityMargin: 0.05, isAssertionTarget: false }).action, "fail");
  assert.equal(decide(orig, [{ ref: "a", features: { ...orig, role: "link" } }], { mode: "allow", autoThreshold: 0.5, reviewThreshold: 0.4, ambiguityMargin: 0.05, isAssertionTarget: true }).action, "fail");
});
test("similarity bounds", () => {
  assert.equal(similarity("abc", "abc"), 1); assert.equal(similarity("", "x"), 0);
  assert.ok(score(orig, orig).total > 0.99);
});

test("flake intelligence classifies by evidence", () => {
  assert.equal(classify([{ status: "failed", message: "x" }, { status: "passed" }], []).label, "flaky");
  assert.equal(classify([{ status: "error", message: "runner lost heartbeat" }], []).label, "infrastructure");
  assert.equal(classify([{ status: "error", message: "net::ERR ENOTFOUND api.local" }], []).label, "environment");
  assert.equal(classify([{ status: "failed", stepId: "s6", message: "text=Hi" }], Array(10).fill("passed")).label, "app_regression");
  assert.deepEqual(flakeRate([[{ status: "failed" }, { status: "passed" }], [{ status: "passed" }], [{ status: "failed" }, { status: "failed" }]]), { rate: 0.5, numerator: 1, denominator: 2 });
});

test("scheduler: fair share across tenants, quotas, lease expiry requeues", () => {
  let now = 0;
  const s = new FairScheduler(ws => (ws === "big" ? 2 : 1), 1000, () => now);
  for (let i = 0; i < 5; i++) s.enqueue({ id: "big" + i, workspaceId: "big", priority: 0, modality: "browser", enqueuedAt: i });
  s.enqueue({ id: "small0", workspaceId: "small", priority: 0, modality: "browser", enqueuedAt: 9 });
  const leases = s.admit(10, () => "w");
  assert.deepEqual(leases.map(l => l.jobId).sort(), ["big0", "big1", "small0"]);   // quota caps big at 2, small not starved
  now = 2000;
  assert.deepEqual(s.reconcile().sort(), ["big0", "big1", "small0"]);
  assert.equal(s.depth("big"), 5);
});

test("impact analysis ranks impacted tests and reports gaps", () => {
  const edges = [
    { from: "src/checkout.tsx", to: "cmp:Checkout", kind: "file->component" as const },
    { from: "cmp:Checkout", to: "route:/checkout", kind: "component->route" as const },
    { from: "route:/checkout", to: "t-checkout", kind: "route->test" as const },
    { from: "cmp:Checkout", to: "t-smoke", kind: "component->test" as const },
  ];
  const tests = new Map([["t-checkout", { id: "t-checkout", durationMs: 60000, failRate: 0.1, critical: true }], ["t-smoke", { id: "t-smoke", durationMs: 10000, failRate: 0, critical: false }]]);
  const r = analyseImpact(["src/checkout.tsx", "src/unmapped.ts"], edges, tests);
  assert.deepEqual(r.impacted.map(i => i.testId), ["t-checkout", "t-smoke"]);
  assert.deepEqual(r.uncovered, ["src/unmapped.ts"]);
  const budget = analyseImpact(["src/checkout.tsx"], edges, tests, 61000);
  assert.deepEqual(budget.impacted.map(i => i.testId), ["t-checkout"]);
});

test("quality gate: missing metric blocks; warn on non-blocking", () => {
  const policy = { id: "release", version: 3, rules: [
    { id: "pass", metric: "pass_rate", op: ">=" as const, threshold: 0.98, blocking: true },
    { id: "a11y", metric: "a11y_critical", op: "<=" as const, threshold: 0, blocking: true },
    { id: "p95", metric: "p95_ms", op: "<=" as const, threshold: 800, blocking: false }] };
  assert.equal(evaluateGate(policy, { pass_rate: 0.99, a11y_critical: 0, p95_ms: 700 }).decision, "pass");
  assert.equal(evaluateGate(policy, { pass_rate: 0.99, a11y_critical: 0, p95_ms: 900 }).decision, "warn");
  assert.equal(evaluateGate(policy, { pass_rate: 0.99, p95_ms: 700 }).decision, "block");
});

test("jsonPath and JUnit escaping", () => {
  assert.equal(jsonPath({ a: { b: [{ c: 5 }] } }, "$.a.b[0].c"), 5);
  const xml = junitXml([{ testName: "T<&>", status: "failed", durationMs: 1, assertions: [], variables: {}, steps: [{ stepId: "s1", type: "assert", status: "failed", startedAt: "", durationMs: 1, evidence: [], message: 'bad "x" <y>' }] }]);
  assert.ok(xml.includes("T&lt;&amp;&gt;") && xml.includes("&quot;x&quot;") && xml.includes('failures="1"'));
});
