// End-to-end: real Chrome + real HTTP against the fixture app. Proves author -> validate -> execute -> heal -> evidence -> report.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFixture } from "../fixtures/app/server.ts";
import { validate } from "../../packages/dsl-validator/src/index.ts";
import { runTest } from "../../packages/runtime-sdk/src/index.ts";
import { BrowserAdapter } from "../../engines/browser/playwright-adapter/src/index.ts";
import { ApiAdapter } from "../../engines/api/src/index.ts";
import { evidenceManifest, junitXml } from "../../packages/reporting/src/index.ts";

const login = JSON.parse(readFileSync(new URL("../fixtures/tests/login.browser.json", import.meta.url), "utf8"));
const items = JSON.parse(readFileSync(new URL("../fixtures/tests/items.api.json", import.meta.url), "utf8"));
const work = join(tmpdir(), "apex-e2e-" + process.pid);
const store = join(work, "fp.json");
let fx: Awaited<ReturnType<typeof startFixture>>;
const env = (variant: string) => ({ baseUrl: fx.url, variant, password: "Hunter2!xyz" });

before(async () => { fx = await startFixture(); });
after(() => { fx.server.close(); rmSync(work, { recursive: true, force: true }); });

test("baseline browser run passes, captures evidence and element history", async () => {
  assert.ok(validate(login).valid);
  const r = await runTest(login, new BrowserAdapter({ fingerprintStore: store }), { env: env("a"), evidenceDir: join(work, "ev") });
  assert.equal(r.status, "passed", JSON.stringify(r.steps));
  assert.equal(r.assertions.length, 3);
  assert.ok(existsSync(store));
  const m = evidenceManifest(r);
  assert.ok(m.items.length >= 4 && m.items.every(i => /^[a-f0-9]{64}$/.test(i.sha256)));
  assert.ok(!JSON.stringify(r).includes("Hunter2"), "secret leaked into result");
});

test("DOM refactor (test IDs changed) is recovered: fallback + fingerprint healing, recorded", async () => {
  const r = await runTest(login, new BrowserAdapter({ fingerprintStore: store }), { env: env("b") });
  assert.equal(r.status, "passed", JSON.stringify(r.steps));
  const healed = r.steps.filter(s => s.healed).map(s => [s.stepId, (s.healed as any).via]);
  assert.deepEqual(healed, [["s3", "fallback"], ["s5", "fingerprint"]]);
  assert.ok((r.steps.find(s => s.stepId === "s5")!.healed as any).score >= 0.9);
});

test("intent change (button text changed) is NOT auto-healed: fails safe", async () => {
  const r = await runTest(login, new BrowserAdapter({ fingerprintStore: store }), { env: env("c") });
  assert.equal(r.status, "error");
  const s5 = r.steps.find(s => s.stepId === "s5")!;
  assert.match(s5.message!, /Healing (fail|review)/);
  assert.ok(r.steps.filter(s => s.status === "skipped").length === 2);
});

test("API run: token extraction, loop, JSONPath, latency; extracted secret redacted", async () => {
  const r = await runTest(items, new ApiAdapter({ allowHosts: ["127.0.0.1"] }), { env: { baseUrl: fx.url } });
  assert.equal(r.status, "passed", JSON.stringify(r.steps));
  assert.equal(r.assertions.length, 5);
  assert.ok(!JSON.stringify(r).includes("tok_live"), "token leaked");
  assert.ok(junitXml([r]).includes('failures="0"'));
});

test("SSRF guard blocks non-allowlisted host", async () => {
  const r = await runTest(items, new ApiAdapter({ allowHosts: ["api.example.com"] }), { env: { baseUrl: fx.url } });
  assert.equal(r.status, "error");
  assert.match(r.steps[0].message!, /allowlist/);
});
