// v5 end-to-end: the visual builders are exercised the way a person uses them (HTML5 drag-and-drop, pointer drags on the
// workflow canvas, keyboard alternatives), against the real core-api, a real Chrome and the fixture app.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { startFixture } from "../fixtures/app/server.ts";
import { runTest } from "../../packages/runtime-sdk/src/index.ts";
import { validate } from "../../packages/dsl-validator/src/index.ts";
import { BrowserAdapter } from "../../engines/browser/playwright-adapter/src/index.ts";
import { ApiAdapter } from "../../engines/api/src/index.ts";
import { createCoreApi } from "../../services/core-api/src/index.ts";
import { axeScan } from "../../engines/accessibility/src/index.ts";
import { parse as parseYaml } from "yaml";

const CHROME = process.env.APEX_CHROME ?? "/usr/bin/google-chrome";
const work = join(tmpdir(), "apex-v5-e2e-" + process.pid);
const shots = new URL("../../docs/screenshots/", import.meta.url).pathname;
let fx: Awaited<ReturnType<typeof startFixture>>;
before(async () => { fx = await startFixture(0); mkdirSync(work, { recursive: true }); mkdirSync(shots, { recursive: true }); });
after(() => { fx.server.close(); rmSync(work, { recursive: true, force: true }); });

test("download step: clicks a download link, saves the file as evidence, asserts name and size", async () => {
  const def = { schemaVersion: "4.0", test: { id: "t-dl", name: "Invoice download", type: "browser", objective: "The invoice PDF downloads", tags: [] },
    variables: [{ name: "baseUrl", type: "string", source: "environment" }],
    steps: [{ id: "s1", type: "navigate", target: "{{baseUrl}}/shop" },
      { id: "s2", type: "download", locator: { strategy: "role", role: "link", name: "Download invoice" }, target: "invoice", assertion: { kind: "download_name_matches", expected: "^invoice\\.pdf$" } },
      { id: "s3", type: "download", locator: { strategy: "text", value: "Download invoice" }, target: "invoice2", assertion: { kind: "download_min_bytes", expected: 200 } }] };
  assert.equal(validate(def as any).valid, true, JSON.stringify(validate(def as any).issues));
  const r = await runTest(def as any, new BrowserAdapter({ executablePath: CHROME }), { env: { baseUrl: fx.url } });
  assert.equal(r.status, "passed", JSON.stringify(r.steps.map(s => [s.stepId, s.status, s.message])));
  assert.match(r.steps[1].message ?? "", /invoice\.pdf/);
  assert.ok(r.steps[2].evidence?.some((p: string) => existsSync(p)), "downloaded file kept as evidence");
});

async function dragChipTo(page: Page, chip: string, target: string, pos?: { x: number; y: number }) { await page.locator(chip).dragTo(page.locator(target), pos ? { targetPosition: pos } : undefined); }

test("visual builders: author from plain language, drag-and-drop test steps, drag-and-drop CI/CD workflow with approval; axe-clean; screenshots", async () => {
  const core = createCoreApi({ bootstrapKey: "apex_v5_admin", schedulerIntervalMs: 3_600_000,
    adapterFor: def => def.test.type === "api" ? new ApiAdapter() : new BrowserAdapter({ executablePath: CHROME, fingerprintStore: join(work, def.test.id + ".json") }) });
  const base = await core.listen();
  const H = { "content-type": "application/json", "x-api-key": "apex_v5_admin" };
  await fetch(base + "/v1/gates/wf-gate", { method: "PUT", headers: H, body: JSON.stringify({ rules: [{ id: "pass-rate", metric: "pass_rate", op: ">=", threshold: 0.9, blocking: true }] }) });
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const errors: string[] = []; page.on("pageerror", e => errors.push(e.message)); page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  try {
    await page.goto(base + "/");
    await page.evaluate(env => sessionStorage.setItem("apexEnv", JSON.stringify(env)), { baseUrl: fx.url, password: "Hunter2!xyz" });
    await page.getByLabel("API key", { exact: true }).fill("apex_v5_admin"); await page.getByRole("button", { name: "Connect" }).click();
    await page.getByRole("heading", { name: "Quality dashboard" }).waitFor();

    // ---------- test builder ----------
    await page.getByRole("link", { name: "Test builder" }).click(); await page.getByRole("heading", { name: "Test builder" }).waitFor();
    await page.locator("#tb-intent").fill('Go to /?variant=a\nType "omar@blitzcreed.test" into Email\nType the password into Password\nClick the Sign in button\nVerify the page shows "omar@blitzcreed.test"');
    await page.getByRole("button", { name: "Build steps from text" }).click();
    await page.getByText(/5 step\(s\) built/).waitFor();
    await page.locator("#tb-id").fill("t-visual-login");
    // drag a screenshot step from the palette onto the list (HTML5 drag-and-drop)
    await dragChipTo(page, '[data-add-step="screenshot"]', "#tb-steps");
    assert.equal(await page.locator("#tb-steps li[data-i]").count(), 6);
    // drag an a11y scan onto the first step: it is inserted at that position
    await dragChipTo(page, '[data-add-step="a11y_scan"]', '#tb-steps li[data-i="1"]', { x: 30, y: 3 }); // upper half of step 2
    assert.equal(await page.locator("#tb-steps li[data-i]").count(), 7);
    // the drop position decides the insertion point
    const before = await page.locator("#tb-steps li[data-i] strong").allTextContents();
    assert.equal(before[0], "navigate"); assert.equal(before[1], "a11y_scan", "dropped onto step 2 → inserted at position 2"); assert.ok(before.includes("screenshot"));
    // reorder with the keyboard alternative: move the last step up one
    await page.getByRole("button", { name: /^Move s\d+ up$/ }).last().click();
    const types = await page.locator("#tb-steps li[data-i] strong").allTextContents();
    assert.deepEqual(types, [...before.slice(0, -2), before.at(-1)!, before.at(-2)!], "last two steps swapped");
    await page.locator(`#tb-steps li[data-i="${types.length - 2}"] [data-down]`).click();
    assert.deepEqual(await page.locator("#tb-steps li[data-i] strong").allTextContents(), before, "moved back down");
    // edit a step in the inspector; JSON stays in sync
    await page.locator('#tb-steps [data-sel="0"]').click();
    await page.locator("#f-description").fill("Open the sign-in page");
    assert.match(await page.locator("#tb-json").textContent() ?? "", /Open the sign-in page/);
    await page.getByRole("button", { name: "Validate" }).click(); await page.getByText(/Valid · 7 steps/).waitFor();
    await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: join(shots, "09-test-builder.png"), fullPage: true });
    assert.deepEqual((await axeScan(page, "builder")).map(f => f.ruleId), [], "test builder axe-clean");
    await page.getByRole("button", { name: "Save and run" }).click();
    await page.getByRole("heading", { name: /^Run run_/ }).waitFor();
    await page.locator("#rstate .pill.passed").waitFor({ timeout: 30000 }).catch(async e => { throw new Error(e.message + "\n" + await page.locator("#tl").innerText() + "\n" + await page.locator("#tb-json, main").first().innerText()); });

    // ---------- workflow builder ----------
    await page.getByRole("link", { name: "Workflows" }).click(); await page.getByRole("heading", { name: "Workflows" }).waitFor();
    await page.getByRole("link", { name: "New workflow" }).click(); await page.getByRole("heading", { name: "Workflow builder" }).waitFor();
    await page.locator("#wf-id").fill("wf-visual-release"); await page.locator("#wf-name").fill("Visual release pipeline");
    const svg = page.locator("#wf-svg"); const box = (await svg.boundingBox())!;
    const sx = box.width / 900, sy = box.height / 460; // viewBox → screen
    const drop = async (kind: string, x: number, y: number) => page.locator(`[data-add-node="${kind}"]`).dragTo(svg, { targetPosition: { x: x * sx, y: y * sy } });
    await drop("run_test", 120, 80); await drop("gate", 340, 80); await drop("approval", 560, 80); await drop("notify", 780, 200);
    assert.equal(await page.locator("#wf-nodes [data-node]").count(), 4);
    // nodes auto-chain on drop; remove gate→approval and re-create it by dragging from the gate's output port
    const edges = page.locator("#wf-edgelist li");
    assert.equal(await edges.count(), 3);
    await page.getByRole("button", { name: /Delete edge gate\d+ to approval\d+/ }).click(); assert.equal(await edges.count(), 2);
    const out = (await page.locator('[data-port-out^="gate"]').boundingBox())!; const appr = (await page.locator('[data-node^="approval"] rect').boundingBox())!;
    await page.mouse.move(out.x + out.width / 2, out.y + out.height / 2); await page.mouse.down();
    await page.mouse.move(appr.x + 40, appr.y + 20, { steps: 8 }); await page.mouse.up();
    assert.equal(await edges.count(), 3, "edge created by dragging between ports");
    // a failure path: run_test --failure--> notify, made with the keyboard alternative
    await page.locator("#wf-from").selectOption({ label: "Run test" }); await page.locator("#wf-to").selectOption({ label: "Notify" });
    await page.locator("#wf-when").selectOption("failure"); await page.getByRole("button", { name: "Add connection" }).click();
    assert.equal(await edges.count(), 4);
    // move a node by pointer drag
    const n1 = (await page.locator('[data-node^="notify"] rect').boundingBox())!;
    await page.mouse.move(n1.x + 60, n1.y + 20); await page.mouse.down(); await page.mouse.move(n1.x + 60, n1.y - 60 * sy, { steps: 6 }); await page.mouse.up();
    // configure nodes in the inspector
    const configure = async (prefix: string, cfg: unknown) => { await page.locator(`[data-node^="${prefix}"]`).focus(); await page.keyboard.press("Enter"); await page.locator("#wn-config").fill(JSON.stringify(cfg)); };
    await configure("run_test", { testId: "t-visual-login", env: { baseUrl: fx.url, password: "Hunter2!xyz" } });
    await configure("gate", { policyId: "wf-gate" });
    await page.getByRole("button", { name: "Validate" }).click(); await page.getByText(/Valid · run order/).waitFor();
    await page.screenshot({ path: join(shots, "10-workflow-builder.png") });
    { const f = await axeScan(page, "workflow-builder"); assert.deepEqual(f.map(x => x.ruleId), [], "workflow builder axe-clean " + JSON.stringify(f)); }
    // run: live node status, pause on approval, approve from the inspector
    await page.getByRole("button", { name: "Save and run" }).click();
    await page.locator('[data-node^="approval"].st-waiting_approval').waitFor({ timeout: 40000 });
    await page.locator('[data-node^="approval"]').focus(); await page.keyboard.press("Enter");
    await page.screenshot({ path: join(shots, "11-workflow-approval.png") });
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.locator("#wf-runstate.succeeded").waitFor({ timeout: 20000 });
    assert.equal(await page.locator('[data-node^="notify"].st-succeeded').count(), 1);
    await page.screenshot({ path: join(shots, "12-workflow-run.png") });
    // export to GitHub Actions: valid YAML that calls the APEX CLI
    await page.locator("#wf-export-target").selectOption("github"); await page.getByRole("button", { name: "Export CI file" }).click();
    await page.locator("#wf-exportout:not([hidden])").waitFor();
    const yml = parseYaml(await page.locator("#wf-exportout").textContent() ?? "");
    assert.ok(JSON.stringify(yml).includes("workflow run workflows/wf-visual-release.json"), "CI export runs the workflow");

    // ---------- governance views ----------
    await fetch(base + "/v1/requirements", { method: "POST", headers: H, body: JSON.stringify({ id: "REQ-1", title: "Customers can sign in" }) });
    for (const [link, heading, shot] of [["Quality scores", "Test quality scores", "13-quality-scores.png"], ["Traceability", "Requirements traceability", "14-traceability.png"], ["Agent guardrails", "AI agent guardrails", "15-guardrails.png"]] as const) {
      await page.getByRole("link", { name: link }).click(); await page.getByRole("heading", { name: heading }).waitFor();
      await page.screenshot({ path: join(shots, shot) });
      assert.deepEqual((await axeScan(page, link)).map(f => f.ruleId), [], `${link} axe-clean`);
    }
    assert.deepEqual(errors, [], "no console errors or CSP violations");
  } finally { await browser.close(); core.server.close(); }
});
