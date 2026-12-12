// v4 end-to-end: real Chrome against the fixture app, plus the web console served by core-api.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startFixture, MFA_SECRET } from "../fixtures/app/server.ts";
import { validate } from "../../packages/dsl-validator/src/index.ts";
import { runTest } from "../../packages/runtime-sdk/src/index.ts";
import { BrowserAdapter } from "../../engines/browser/playwright-adapter/src/index.ts";
import { ApiAdapter } from "../../engines/api/src/index.ts";
import { Recorder } from "../../engines/browser/recorder/src/index.ts";
import { MailboxService } from "../../services/mailbox/src/index.ts";
import { createCoreApi } from "../../services/core-api/src/index.ts";
import { axeScan } from "../../engines/accessibility/src/index.ts";
import { sarif } from "../../packages/reporting/src/index.ts";

const CHROME = process.env.APEX_CHROME ?? "/usr/bin/google-chrome";
const work = join(tmpdir(), "apex-e2e4-" + process.pid);
const shots = new URL("../../docs/screenshots/", import.meta.url).pathname;
let fx: Awaited<ReturnType<typeof startFixture>>; let mb: MailboxService;
before(async () => { mb = new MailboxService(); const port = await mb.listen(); fx = await startFixture(0, { smtpPort: port }); mkdirSync(work, { recursive: true }); mkdirSync(shots, { recursive: true }); });
after(() => { fx.server.close(); mb.close(); rmSync(work, { recursive: true, force: true }); });
const B = (id: string, steps: any[], extra: any = {}) => ({ schemaVersion: "4.0", test: { id, name: id, type: "browser", objective: `e2e ${id}` }, variables: [{ name: "baseUrl", type: "string", source: "environment" }], steps, ...extra });
const run = async (def: any, o: any = {}, env: any = {}) => { const v = validate(def); assert.ok(v.valid, JSON.stringify(v.issues)); return runTest(def, new BrowserAdapter({ executablePath: CHROME, baselineDir: join(work, "baselines"), ...o }), { env: { baseUrl: fx.url, ...env }, evidenceDir: join(work, "ev", def.test.id), ...(o.runOpts ?? {}) }); };

test("interactions: network mock, hover, select, check, upload, iframe, new tab, extract, evaluate", async () => {
  const upload = join(work, "invoice.txt"); writeFileSync(upload, "hello");
  const r = await run(B("t-shop", [
    { id: "m", type: "mock_route", mock: { urlPattern: "**/api/prices", status: 200, body: { price: 99, currency: "EUR" } } },
    { id: "n", type: "navigate", target: "{{baseUrl}}/shop" },
    { id: "p", type: "assert", assertion: { kind: "text", target: { strategy: "test_id", value: "prices" }, expected: "Price: 99 EUR" } },
    { id: "h", type: "hover", locator: { strategy: "role", role: "button", name: "Account" } },
    { id: "h1", type: "assert", assertion: { kind: "visible", target: { strategy: "role", role: "link", name: "Orders" } } },
    { id: "s", type: "select", locator: { strategy: "label", value: "Size" }, value: "m" },
    { id: "c", type: "check", locator: { strategy: "label", value: "Gift wrap" } },
    { id: "u", type: "upload", locator: { strategy: "label", value: "Attachment" }, files: ["{{file}}"] },
    { id: "a", type: "click", locator: { strategy: "test_id", value: "add" } },
    { id: "a1", type: "assert", assertion: { kind: "text_contains", target: { strategy: "test_id", value: "summary" }, expected: "m + gift + invoice.txt" } },
    { id: "x", type: "extract_text", locator: { strategy: "test_id", value: "summary" }, target: "summary" },
    { id: "e", type: "evaluate", script: "return document.querySelectorAll('option').length", target: "options" },
    { id: "e1", type: "assert", assertion: { kind: "variable_equals", path: "options", expected: "3" } },
    { id: "f", type: "fill", locator: { strategy: "test_id", value: "card", frame: "#pay" }, value: "4111111111111111" },
    { id: "f1", type: "click", locator: { strategy: "role", role: "button", name: "Pay", frame: "#pay" } },
    { id: "f2", type: "assert", assertion: { kind: "visible", target: { strategy: "text", value: "Payment accepted", frame: "#pay" } } },
    { id: "t", type: "click", locator: { strategy: "role", role: "link", name: "Help centre" } },
    { id: "t1", type: "switch_tab", value: "1" },
    { id: "t2", type: "assert", assertion: { kind: "title", expected: "Help" } },
  ], { variables: [{ name: "baseUrl", type: "string", source: "environment" }, { name: "file", type: "string", source: "environment" }] }), {}, { file: upload });
  assert.equal(r.status, "passed", JSON.stringify(r.steps.filter(s => s.status !== "passed"), null, 1));
  assert.equal(r.variables.summary, "Basket: m + gift + invoice.txt");
  assert.ok(!JSON.stringify(r.steps).includes("4111111111111111"), "card number redacted from step messages");
});

test("accessibility: axe-core finds WCAG violations on the bad page; SARIF exported; clean page passes", async () => {
  const bad = await run(B("t-a11y", [{ id: "n", type: "navigate", target: "{{baseUrl}}/shop?a11y=bad" }, { id: "a", type: "a11y_scan", assertion: { kind: "a11y_violations_max", expected: 0 } }]));
  assert.equal(bad.status, "failed");
  const rules = new Set(bad.findings!.map(f => f.ruleId));
  for (const r of ["image-alt", "button-name", "label"]) assert.ok(rules.has(r), r);
  assert.ok(bad.findings!.every(f => f.tags!.some(t => t.startsWith("wcag"))));
  writeFileSync(join(work, "a11y.sarif"), JSON.stringify(sarif(bad.findings!)));
  const good = await run(B("t-a11y-ok", [{ id: "n", type: "navigate", target: "{{baseUrl}}/shop" }, { id: "a", type: "a11y_scan", assertion: { kind: "a11y_violations_max", expected: 0 } }]));
  assert.equal(good.status, "passed", JSON.stringify(good.findings));
});

test("passive security scan: insecure variant flagged, hardened variant clean of serious findings", async () => {
  const steps = (q: string) => [{ id: "n", type: "navigate", target: `{{baseUrl}}/shop${q}` }, { id: "s", type: "security_scan", options: { minSeverity: "serious" }, assertion: { kind: "security_findings_max", expected: 0 } }];
  const bad = await run(B("t-sec", steps("")));
  assert.equal(bad.status, "failed"); const ids = new Set(bad.findings!.map(f => f.ruleId));
  for (const id of ["APEX-SEC-001", "APEX-SEC-007", "APEX-SEC-009"]) assert.ok(ids.has(id), id);
  const good = await run(B("t-sec-ok", steps("?secure=1")));
  assert.equal(good.status, "passed", JSON.stringify(good.findings));
});

test("visual: baseline created, unchanged page passes with dynamic region masked, colour change fails with diff evidence", async () => {
  const steps = (shade: string) => [{ id: "n", type: "navigate", target: `{{baseUrl}}/visual?shade=${shade}` }, { id: "v", type: "visual_check", value: "visual-home", options: { maskSelectors: ["#clock"] }, assertion: { kind: "visual_diff_max", expected: 0.001 } }];
  const first = await run(B("t-vis", steps("a"))); assert.match(first.steps[1].message!, /baseline created/);
  const same = await run(B("t-vis", steps("a"))); assert.equal(same.status, "passed", same.steps[1].message);
  const changed = await run(B("t-vis", steps("b"))); assert.equal(changed.status, "failed");
  assert.match(changed.steps[1].message!, /diffRatio=0\.0[1-9]/); assert.ok(changed.steps[1].evidence.some(e => e.endsWith("-diff.png") && existsSync(e)));
});

test("web vitals, PDF from the browser session, device emulation and HAR capture", async () => {
  const har = join(work, "net.har");
  const r = await run(B("t-perf", [
    { id: "n", type: "navigate", target: "{{baseUrl}}/shop" },
    { id: "w", type: "perf_metrics", assertion: { kind: "web_vital_lt", path: "load", expected: 5000 } },
    { id: "d", type: "pdf_check", target: "/report.pdf", assertion: { kind: "pdf_text_contains", expected: "Invoice INV-2026-001" } },
    { id: "d2", type: "pdf_check", target: "/report.pdf", assertion: { kind: "pdf_page_count", expected: 2 } },
    { id: "vp", type: "evaluate", script: "return String(screen.width) + '|' + navigator.userAgent", target: "vw" },
  ]), { device: "iPhone 15", recordHar: har });
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1));
  assert.ok(Number(r.variables.vw.split("|")[0]) < 500 && /iPhone/.test(r.variables.vw), "mobile device profile: " + r.variables.vw); assert.ok(Number(r.variables.perf_load) > 0);
  const h = JSON.parse(readFileSync(har, "utf8")); assert.ok(h.log.entries.some((e: any) => e.request.url.endsWith("/shop")));
});

test("email OTP journey: browser signs up, APEX mailbox receives the code, browser verifies", async () => {
  const addr = mb.address("signup", "e2e" + Date.now());
  const r = await run(B("t-email", [
    { id: "n", type: "navigate", target: "{{baseUrl}}/signup" },
    { id: "e", type: "fill", locator: { strategy: "label", value: "Email" }, value: "{{inbox}}" },
    { id: "s", type: "click", locator: { strategy: "role", role: "button", name: "Send code" } },
    { id: "w", type: "email_wait", target: "otp", value: "{{inbox}}", timeoutMs: 5000 },
    { id: "c", type: "fill", locator: { strategy: "label", value: "Verification code" }, value: "{{otp}}" },
    { id: "v", type: "click", locator: { strategy: "role", role: "button", name: "Verify" } },
    { id: "a", type: "assert", assertion: { kind: "text", target: { strategy: "css", value: "#result" }, expected: "Email verified" } },
  ], { variables: [{ name: "baseUrl", type: "string", source: "environment" }, { name: "inbox", type: "string", source: "environment" }] }), { runOpts: { mailbox: mb } }, { inbox: addr });
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1));
});

test("TOTP MFA journey: authenticator code generated in-run and accepted", async () => {
  const r = await run(B("t-mfa", [
    { id: "n", type: "navigate", target: "{{baseUrl}}/mfa" },
    { id: "g", type: "totp", target: "code", value: "{{mfaSecret}}" },
    { id: "f", type: "fill", locator: { strategy: "label", value: "Authenticator code" }, value: "{{code}}" },
    { id: "c", type: "click", locator: { strategy: "role", role: "button", name: "Confirm" } },
    { id: "a", type: "assert", assertion: { kind: "text", target: { strategy: "css", value: "#result" }, expected: "Signed in with MFA" } },
  ], { variables: [{ name: "baseUrl", type: "string", source: "environment" }, { name: "mfaSecret", type: "credential_ref", source: "secret" }] }), {}, { mfaSecret: MFA_SECRET });
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1));
  assert.ok(!JSON.stringify(r).includes(MFA_SECRET));
});

test("recorder: real interactions -> DSL v4 -> validates -> replays green with seeded element history", async () => {
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const rec = new Recorder(page); await rec.start();
  await page.goto(fx.url + "/?variant=a");
  await page.getByLabel("Email").fill("rec@blitzcreed.test");
  await page.getByLabel("Password").fill("s3cret-pass");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForTimeout(150); await browser.close();
  const { test: t, fingerprints } = rec.toTest({ id: "t-recorded", name: "Recorded login", objective: "Recorded sign-in shows the welcome banner", baseUrlVar: "baseUrl" },
    [{ id: "ra", type: "assert", assertion: { kind: "text", target: { strategy: "test_id", value: "who" }, expected: "rec@blitzcreed.test" } }]);
  assert.deepEqual(t.steps.map(s => s.type), ["navigate", "fill", "fill", "click", "assert"]);
  assert.equal(t.steps[2].value, "{{secret1}}", "typed password becomes a secret variable"); assert.equal(t.steps[3].locator!.strategy, "test_id");
  assert.ok(Object.keys(fingerprints).length >= 3);
  const store = join(work, "rec-fp.json"); writeFileSync(store, JSON.stringify(fingerprints));
  const r = await runTest(t, new BrowserAdapter({ executablePath: CHROME, fingerprintStore: store }), { env: { baseUrl: fx.url, secret1: "s3cret-pass" } });
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1));
  const healed = await runTest({ ...t, steps: [{ ...t.steps[0], target: "{{baseUrl}}/?variant=b" }, ...t.steps.slice(1)] }, new BrowserAdapter({ executablePath: CHROME, fingerprintStore: store }), { env: { baseUrl: fx.url, secret1: "x" } });
  assert.ok(healed.steps.some(s => s.healed), "first replay against a refactored DOM heals from recorded history");
});

test("live debugger in a real browser: failure pause, DOM inspection, edit-and-continue fixes the locator", async () => {
  const def = B("t-dbg", [
    { id: "n", type: "navigate", target: "{{baseUrl}}/?variant=a" },
    { id: "f", type: "fill", locator: { strategy: "label", value: "E-mail address" }, value: "dbg@x.test", timeoutMs: 800 },
    { id: "a", type: "assert", assertion: { kind: "value", target: { strategy: "label", value: "Email" }, expected: "dbg@x.test" } },
  ]);
  let dom = "";
  const r = await run(def, { runOpts: { debug: { pauseOnFailure: true, async onPause(p: any) { dom = (await p.inspect()).dom ?? ""; return { action: "retry", patch: { locator: { strategy: "label", value: "Email" } } }; } } } });
  assert.match(dom, /<label for="email">Email<\/label>/);
  assert.equal(r.status, "passed", JSON.stringify(r.steps, null, 1)); assert.equal(r.steps[1].attempt, 2); assert.equal((r.steps[1].data as any).patched, true);
});

test("web console: connect, create test, run with live stream, review heal, audit verified, axe-clean UI; screenshots", async () => {
  const fp = join(work, "ui-fp");
  const core = createCoreApi({ bootstrapKey: "apex_ui_admin", adapterFor: (def) => def.test.type === "api" ? new ApiAdapter() : new BrowserAdapter({ executablePath: CHROME, fingerprintStore: join(fp, def.test.id + ".json") }) });
  const base = await core.listen();
  const H = { "content-type": "application/json", "x-api-key": "apex_ui_admin" };
  const login = JSON.parse(readFileSync(new URL("../fixtures/tests/login.browser.json", import.meta.url), "utf8"));
  const items = JSON.parse(readFileSync(new URL("../fixtures/tests/items.api.json", import.meta.url), "utf8"));
  for (const t of [login, items]) assert.equal((await fetch(base + "/v1/tests", { method: "POST", headers: H, body: JSON.stringify(t) })).status, 201);
  await fetch(base + "/v1/gates/release-default", { method: "PUT", headers: H, body: readFileSync(new URL("../fixtures/gate/release.policy.json", import.meta.url)) });
  const wait = async (id: string) => { for (let i = 0; i < 200; i++) { const r = await (await fetch(`${base}/v1/runs/${id}`, { headers: H })).json(); if (["PASSED", "FAILED", "ERROR"].includes(r.state)) return r; await new Promise(z => setTimeout(z, 100)); } };
  const env = { baseUrl: fx.url, password: "Hunter2!xyz" };
  for (const v of ["a", "b"]) { const r = await (await fetch(`${base}/v1/tests/t-login/runs`, { method: "POST", headers: H, body: JSON.stringify({ env: { ...env, variant: v } }) })).json(); await wait(r.id); }
  const ar = await (await fetch(`${base}/v1/tests/t-items/runs`, { method: "POST", headers: H, body: JSON.stringify({ env: { baseUrl: fx.url } }) })).json(); await wait(ar.id);

  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const errors: string[] = []; page.on("pageerror", e => errors.push(e.message)); page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  try {
    await page.goto(base + "/");
    await page.getByLabel("API key", { exact: true }).fill("apex_ui_admin"); await page.getByRole("button", { name: "Connect" }).click();
    await page.getByRole("heading", { name: "Quality dashboard" }).waitFor();
    await page.screenshot({ path: join(shots, "01-dashboard.png") });
    const a11y = await axeScan(page, "ui"); assert.deepEqual(a11y.map(f => f.ruleId), [], "dashboard is axe-clean");
    await page.getByRole("link", { name: "Tests" }).click(); await page.getByRole("heading", { name: "Tests" }).waitFor();
    await page.locator("#dsl").fill(JSON.stringify({ ...items, test: { ...items.test, objective: "" } }));
    await page.getByRole("button", { name: "Validate" }).click(); await page.getByText("NO_OBJECTIVE").waitFor();
    await page.screenshot({ path: join(shots, "02-tests-validation.png") });
    await page.locator("#runenv").fill(JSON.stringify({ ...env, variant: "b" }));
    await page.locator('button[data-run="t-login"]').click();
    await page.getByRole("heading", { name: /^Run run_/ }).waitFor();
    await page.locator("#tl li").nth(6).waitFor({ timeout: 30000 });
    await page.locator("#rstate .pill.passed").waitFor({ timeout: 30000 });
    assert.ok(await page.getByText(/healed via fingerprint/).count() >= 1, "healing visible in live stream");
    await page.screenshot({ path: join(shots, "03-run-live-stream.png") });
    await page.getByRole("button", { name: "Propose auto-fix" }).click(); await page.getByText(/Proposed patch/).waitFor();
    await page.screenshot({ path: join(shots, "04-auto-fix.png"), fullPage: true });
    await page.getByRole("link", { name: "Healing review" }).click(); await page.getByRole("heading", { name: "Healing review" }).waitFor();
    await page.screenshot({ path: join(shots, "05-heal-review.png") });
    await page.getByRole("button", { name: "Approve" }).first().click(); await page.getByText("approved").first().waitFor();
    await page.getByRole("link", { name: "Change impact" }).click();
    await page.locator("#graph").fill(readFileSync(new URL("../fixtures/graph.json", import.meta.url), "utf8"));
    await page.locator("#changed").fill("src/auth/login.tsx\nsrc/billing/new.ts"); await page.getByRole("button", { name: "Analyse" }).click();
    await page.getByRole("heading", { name: "Coverage gaps" }).waitFor();
    await page.screenshot({ path: join(shots, "06-impact.png") });
    await page.getByRole("link", { name: "Quality gates" }).click(); await page.getByRole("heading", { name: "Quality gates" }).waitFor();
    await page.screenshot({ path: join(shots, "07-gates.png") });
    await page.getByRole("link", { name: "Audit log" }).click(); await page.getByText("verified").waitFor();
    await page.screenshot({ path: join(shots, "08-audit.png") });
    const runA11y = await axeScan(page, "ui-audit"); assert.deepEqual(runA11y.map(f => f.ruleId), []);
    assert.deepEqual(errors, [], "no console errors or CSP violations");
  } finally { await browser.close(); core.server.close(); }
});
