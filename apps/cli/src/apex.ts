#!/usr/bin/env node
// apex CLI v5. Run `apex help` for the command list.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parse as parseYaml } from "yaml";
import { validate } from "../../../packages/dsl-validator/src/index.ts";
import { runTest, type StepResult, type RunResult, type DebugController } from "../../../packages/runtime-sdk/src/index.ts";
import { junitXml, evidenceManifest, sarif, htmlReport } from "../../../packages/reporting/src/index.ts";
import { BrowserAdapter } from "../../../engines/browser/playwright-adapter/src/index.ts";
import { ApiAdapter } from "../../../engines/api/src/index.ts";
import { analyseImpact } from "../../../services/impact-analysis/src/index.ts";
import { evaluateGate } from "../../../services/quality-policy/src/index.ts";
import { runPlan, planMetrics } from "../../../services/plan-orchestrator/src/index.ts";
import { crawl } from "../../../engines/crawler/src/index.ts";
import { loadTest } from "../../../engines/performance/src/index.ts";
import { diffOpenApi } from "../../../engines/contract/src/index.ts";
import { fromPostman, fromHar, toPlaywright } from "../../../packages/exporters/src/index.ts";
import { generate, GENERATORS } from "../../../services/test-data/src/index.ts";
import { totp } from "../../../packages/totp/src/index.ts";
import { createCoreApi } from "../../../services/core-api/src/index.ts";
import { correlate, fromOtlp } from "../../../engines/root-cause/src/index.ts";
import { proposeFixes } from "../../../engines/auto-fix/src/index.ts";
import { startChaosProxy } from "../../../engines/chaos/src/index.ts";
import { MailboxService } from "../../../services/mailbox/src/index.ts";
import { validateWorkflow, runWorkflow, toCi, workflowJunit, type WorkflowDefinition, type NodeHandler } from "../../../services/workflow-engine/src/index.ts";
import { compileIntent } from "../../../engines/authoring/src/index.ts";
import { triage, issuePayloads } from "../../../engines/flake-intel/src/index.ts";
import { loadFromTest } from "../../../engines/performance/src/index.ts";
import type { TestDefinition } from "../../../packages/test-schema/src/index.ts";

const [, , cmd, sub, ...rest] = process.argv;
const args = [sub, ...rest].filter(a => a !== undefined);
const flag = (n: string) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const has = (n: string) => args.includes(n);
const one = (n: string, d?: string) => flag(n)[0] ?? d;
const readDoc = (p: string) => { const t = readFileSync(p, "utf8"); return /\.ya?ml$/i.test(p) ? parseYaml(t) : JSON.parse(t); };
const icon = (s: string) => ({ passed: "PASS", failed: "FAIL", error: "ERR ", skipped: "SKIP" }[s] ?? s);
const out = (o: unknown) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

function envFromArgs(): Record<string, string> {
  const env = Object.fromEntries(flag("--env").map(kv => kv.split(/=(.*)/s).slice(0, 2)));
  for (const k of Object.keys(process.env)) if (k.startsWith("APEX_SECRET_")) env[k.slice(12)] = process.env[k]!;
  return env;
}
function adapterFor(def: TestDefinition, outDir: string) {
  if (def.test.type === "api") return new ApiAdapter({ allowHosts: flag("--allow-host").length ? flag("--allow-host") : undefined, blockPrivateNetworks: has("--block-private") });
  return new BrowserAdapter({ fingerprintStore: join(outDir, "..", ".apex", "fingerprints", `${def.test.id}.json`), browserName: one("--browser") as any, device: one("--device") ?? def.device,
    recordHar: has("--har") ? join(outDir, "evidence", def.test.id, "network.har") : undefined, baselineDir: one("--baselines", join(outDir, "..", ".apex", "baselines")), acceptNewBaselines: has("--accept-baselines") });
}
const live = (s: StepResult) => console.log(`  ${icon(s.status)} ${s.stepId.padEnd(8)} ${s.type.padEnd(16)} ${String(s.durationMs).padStart(5)}ms ${s.message ?? ""}${s.healed ? "  [HEALED " + JSON.stringify((s.healed as any).via) + "]" : ""}`);

function terminalDebugger(breaks: string[]): DebugController {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    breakpoints: breaks, pauseOnFailure: true,
    async onPause(p) {
      console.log(`\n⏸  ${p.reason.toUpperCase()} at ${p.step.id} (${p.step.type})${p.last ? ` -> ${p.last.status}: ${p.last.message ?? ""}` : ""}`);
      for (;;) {
        const a = (await rl.question("debug [c]ontinue [s]tep s[k]ip [r]etry [e]dit <json> [v]ars [i]nspect [q]uit > ")).trim();
        if (a === "c") return { action: "continue" }; if (a === "s") return { action: "step" }; if (a === "k") return { action: "skip" };
        if (a === "q") { rl.close(); return { action: "abort" }; } if (a === "r") return { action: "retry" };
        if (a.startsWith("e ")) { try { return { action: "retry", patch: JSON.parse(a.slice(2)) }; } catch (e: any) { console.log("invalid JSON:", e.message); continue; } }
        if (a === "v") { console.log(p.vars); continue; }
        if (a === "i") { const i = await p.inspect(); console.log({ ...i, dom: i.dom ? i.dom.slice(0, 1500) + (i.dom.length > 1500 ? "…" : "") : undefined }); continue; }
      }
    },
  };
}

const HELP = `apex — APEX Quality Engine CLI v5

  test validate <file>                         validate a DSL 3.0/4.0 test (exit 2 on issues)
  test run <file> [--env k=v] [--out dir]      run a test; live step stream, JUnit, SARIF, HTML, manifest
       [--browser chromium|firefox|webkit] [--device "iPhone 15"] [--har] [--baselines dir] [--accept-baselines]
       [--allow-host h] [--block-private] [--retries n] [--all-rows] [--autonomy off|try-and-fail|try-and-pass]
  test debug <file> [--break id] [--env k=v]   live debugger: breakpoints, step, skip, retry, edit-and-continue, inspect
  plan run <plan.json> --tests <dir>           staged, parallel plan with retries, classification and gate metrics
  impact <graph.json> <changed files...>       change validation (impacted tests, risk, gaps)
  gate <policy.json> <metrics.json>            evaluate a quality gate (exit 1 on block)
  crawl <url> [--max-pages n]                  broken-link and asset crawler (exit 1 if broken)
  load <url> --vus n --duration ms [--p95 ms] [--error-rate r]   HTTP load test with thresholds
  contract diff <old.yaml> <new.yaml>          OpenAPI breaking-change detection (exit 1 on breaking)
  import postman <collection.json> [--id id]   Postman v2.1 -> APEX API test
  import har <file.har> [--id id]              HAR -> API regression test
  export playwright <test.json>                APEX test -> Playwright Test source
  data <generator> [count]                     synthetic test data (${GENERATORS.join(", ")})
  totp <base32-secret>                         current RFC 6238 code
  autofix <test.json> <result.json>            propose a reviewable patch from heal evidence
  rootcause <window.json> <otlp.json>          correlate a failing step with backend spans
  serve [--port 4100] [--key k]                control-plane API + web console
  chaos <target-url> [--latency ms] [--error-rate r] [--port p]  fault-injection proxy (non-production)
  mailbox [--port 2525]                        SMTP inbox for email / OTP journeys
  mcp [--http --port 4200]                     MCP server on stdio, or streamable HTTP (token from APEX_MCP_TOKEN)
  workflow validate <wf.json>                  validate a workflow graph (exit 2 on issues)
  workflow run <wf.json> [--tests dir] [--policies dir] [--approve id,id] [--input k=v] [--junit file] [--env k=v]
                                               run a CI/CD workflow locally or in any CI system (exit 1 on failure)
  workflow export <wf.json> --target github|gitlab|jenkins|azure|circleci|bitbucket   generate the CI pipeline file
  author "<plain-language steps>" [--id id] [--type browser|api]   compile intent to a validated APEX test
  triage <result.json> [--history passed,failed,...] [--project KEY]  verdict, next step and issue payloads
  load-test <test.json> --vus n --duration ms [--flow-p95 ms] [--failure-rate r] [--env k=v]  load from a functional test`;

async function main() {
  if (cmd === "test" && sub === "validate") { const r = validate(readDoc(rest[0])); out(r); process.exit(r.valid ? 0 : 2); }
  if (cmd === "test" && (sub === "run" || sub === "debug")) {
    const file = rest[0]; const def = readDoc(file) as TestDefinition;
    const v = validate(def); if (!v.valid) { console.error("Validation failed:", v.issues); process.exit(2); }
    const env = envFromArgs(); const outDir = resolve(one("--out", "apex-results")!); mkdirSync(outDir, { recursive: true });
    console.log(`APEX run  ${def.test.name}  [${v.contentHash.slice(0, 19)}]  schema ${def.schemaVersion}`);
    const rows = has("--all-rows") && def.dataset ? def.dataset.rows : [undefined];
    const results: RunResult[] = [];
    for (const [ri, row] of rows.entries()) {
      if (row) console.log(`  -- dataset row ${ri}: ${JSON.stringify(row)}`);
      let r: RunResult | undefined;
      for (let a = 0; a <= Number(one("--retries", "0")); a++) {
        if (a) console.log(`  -- retry ${a}`);
        r = await runTest(def, adapterFor(def, outDir), { env, datasetRow: row, evidenceDir: join(outDir, "evidence", def.test.id, row ? `row-${ri}` : ""), onStep: live, autonomy: one("--autonomy") as any, debug: sub === "debug" ? terminalDebugger(flag("--break")) : undefined });
        if (r.status === "passed") break;
      }
      results.push({ ...r!, datasetRow: row ? ri : undefined });
    }
    const id = def.test.id;
    writeFileSync(join(outDir, `${id}.result.json`), JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
    writeFileSync(join(outDir, `${id}.junit.xml`), junitXml(results));
    writeFileSync(join(outDir, `${id}.report.html`), htmlReport(results, `APEX · ${def.test.name}`));
    writeFileSync(join(outDir, `${id}.manifest.json`), JSON.stringify(results.map(evidenceManifest), null, 2));
    const findings = results.flatMap(r => r.findings ?? []);
    if (findings.length) writeFileSync(join(outDir, `${id}.sarif`), JSON.stringify(sarif(findings), null, 2));
    for (const r of results) console.log(`RESULT ${r.status.toUpperCase()}  assertions ${r.assertions.filter(a => a.passed).length}/${r.assertions.length}  findings ${(r.findings ?? []).length}  ${r.durationMs}ms  -> ${outDir}`);
    process.exit(results.every(r => r.status === "passed") ? 0 : 1);
  }
  if (cmd === "plan" && sub === "run") {
    const plan = readDoc(rest[0]); const dir = one("--tests")!;
    const tests = new Map<string, TestDefinition>(readdirSync(dir).filter(f => /\.json$/.test(f)).map(f => readDoc(join(dir, f))).filter((t: any) => t.test).map((t: any) => [t.test.id, t]));
    const outDir = resolve(one("--out", "apex-results")!);
    const r = await runPlan(plan, tests, d => adapterFor(d, outDir));
    for (const s of r.stages) { console.log(`STAGE ${s.name}: ${s.status.toUpperCase()}`); for (const o of s.outcomes) console.log(`  ${icon(o.final)} ${o.testId} attempts=${o.attempts.length}${o.classification ? ` class=${o.classification.label}` : ""}${o.quarantined ? " [quarantined]" : ""}`); }
    const metrics = planMetrics(r); console.log("METRICS", JSON.stringify(metrics));
    mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, `${plan.id}.plan.json`), JSON.stringify({ ...r, metrics }, null, 2));
    writeFileSync(join(outDir, `${plan.id}.junit.xml`), junitXml(r.stages.flatMap(s => s.outcomes.map(o => o.attempts.at(-1)!))));
    if (one("--gate")) { const g = evaluateGate(readDoc(one("--gate")!), metrics); out(g); process.exit(g.decision === "block" ? 1 : 0); }
    process.exit(r.status === "passed" ? 0 : 1);
  }
  if (cmd === "impact") { const g = readDoc(sub); out(analyseImpact(rest, g.edges, new Map(Object.entries(g.tests)), g.budgetMs ?? Infinity)); return; }
  if (cmd === "gate") { const r = evaluateGate(readDoc(sub), readDoc(rest[0])); out(r); process.exit(r.decision === "block" ? 1 : 0); }
  if (cmd === "crawl") { const r = await crawl(sub, { maxPages: Number(one("--max-pages", "50")) }); out({ pagesCrawled: r.pagesCrawled, linksChecked: r.linksChecked, broken: r.broken }); process.exit(r.broken.length ? 1 : 0); }
  if (cmd === "load") {
    const r = await loadTest({ url: sub, vus: Number(one("--vus", "5")), durationMs: Number(one("--duration", "5000")), rampMs: Number(one("--ramp", "0")) },
      { p95Ms: one("--p95") ? Number(one("--p95")) : undefined, errorRate: one("--error-rate") ? Number(one("--error-rate")) : undefined });
    out(r); process.exit(r.passed ? 0 : 1);
  }
  if (cmd === "contract" && sub === "diff") { const c = diffOpenApi(readDoc(rest[0]), readDoc(rest[1])); out(c); process.exit(c.some(x => x.severity === "breaking") ? 1 : 0); }
  if (cmd === "import" && sub === "postman") { const t = fromPostman(readDoc(rest[0]), one("--id")); out(t); return; }
  if (cmd === "import" && sub === "har") { const t = fromHar(readDoc(rest[0]), one("--id")); out(t); return; }
  if (cmd === "export" && sub === "playwright") { out(toPlaywright(readDoc(rest[0]))); return; }
  if (cmd === "data") { const n = Number(rest[0] ?? 1); for (let i = 0; i < n; i++) console.log(generate(sub, { namespace: "cli" })); return; }
  if (cmd === "totp") { console.log(totp(sub)); return; }
  if (cmd === "autofix") { const p = proposeFixes(readDoc(sub), readDoc(rest[0])); console.log(p.diff); console.error(`${p.proposals.length} proposal(s); requires approval`); return; }
  if (cmd === "rootcause") { const w = readDoc(sub); out(correlate(w, fromOtlp(readDoc(rest[0])))); return; }
  if (cmd === "serve") {
    const dataDir = resolve(one("--data", ".apex")!);
    const api = createCoreApi({ bootstrapKey: one("--key") ?? process.env.APEX_BOOTSTRAP_KEY, adapterFor: (def, runId) => def.test.type === "api" ? new ApiAdapter() : new BrowserAdapter({ fingerprintStore: join(dataDir, "fingerprints", `${def.test.id}.json`), baselineDir: join(dataDir, "baselines") }) });
    const url = await api.listen(Number(one("--port", "4100")));
    console.log(`APEX control plane + web console on ${url}\nBootstrap admin key: ${api.bootstrapKey}`); return;
  }
  if (cmd === "chaos") {
    const p = await startChaosProxy(sub, [{ latencyMs: Number(one("--latency", "0")), errorRate: Number(one("--error-rate", "0")) }], { port: Number(one("--port", "0")), environment: one("--environment", "test") });
    console.log(`chaos proxy ${p.url} -> ${sub}`); setInterval(() => console.log(JSON.stringify(p.stats)), 10000); return;
  }
  if (cmd === "mailbox") { const m = new MailboxService(); const port = await m.listen(Number(one("--port", "2525"))); console.log(`SMTP inbox on 127.0.0.1:${port} for *@${m.domain}`); m.on("mail", (to, e) => console.log(`mail -> ${to}: ${e.subject}`)); return; }
  if (cmd === "mcp") { const m = await import("../../mcp-server/src/index.ts");
    if (has("--http")) { const token = process.env.APEX_MCP_TOKEN; if (!token) { console.error("Set APEX_MCP_TOKEN"); process.exit(64); }
      const h = await m.startHttp({ port: Number(one("--port", "4200")), token }); console.error(`MCP streamable HTTP on ${h.url}`); return; }
    m.startStdio(); return; }
  if (cmd === "workflow" && sub === "validate") { const r = validateWorkflow(readDoc(rest[0])); out(r); process.exit(r.valid ? 0 : 2); }
  if (cmd === "workflow" && sub === "export") { const t = one("--target", "github") as any; process.stdout.write(toCi(readDoc(rest[0]), t, { path: rest[0] })); return; }
  if (cmd === "workflow" && sub === "run") {
    const wf = readDoc(rest[0]) as WorkflowDefinition; const v = validateWorkflow(wf); if (!v.valid) { console.error("Workflow invalid:", v.issues); process.exit(2); }
    const outDir = resolve(one("--out", "apex-results")!); mkdirSync(outDir, { recursive: true });
    const testsDir = one("--tests", "apex-tests")!; const policiesDir = one("--policies", "apex-policies")!; const env = envFromArgs();
    const findTest = (c: Record<string, any>): TestDefinition => { if (c.file) return readDoc(String(c.file));
      try { for (const f of readdirSync(testsDir)) if (/\.(json|ya?ml)$/.test(f)) { const d = readDoc(join(testsDir, f)); if (d?.test?.id === c.testId) return d; } } catch {}
      throw new Error(`test ${c.testId} not found in ${testsDir} (set config.file or --tests)`); };
    const results: RunResult[] = [];
    const runOne = async (def: TestDefinition, extra: Record<string, string> = {}) => { const r = await runTest(def, adapterFor(def, outDir), { env: { ...env, ...extra }, evidenceDir: join(outDir, "evidence", def.test.id), onStep: live }); results.push(r); return r; };
    const passRate = () => results.length ? results.filter(r => r.status === "passed").length / results.length : 0;
    const handlers: Partial<Record<string, NodeHandler>> = {
      run_test: async c => { const d = findTest(c); const r = await runOne(d, c.env ?? {}); return { ok: r.status === "passed", outputs: { status: r.status, durationMs: r.durationMs }, error: r.status === "passed" ? undefined : `${d.test.id} ${r.status}` }; },
      run_plan: async c => { const rs = await Promise.all((c.testIds ?? []).map((id: string) => runOne(findTest({ testId: id }), c.env ?? {}))); const ok = rs.filter(r => r.status === "passed").length;
        return { ok: ok === rs.length && rs.length > 0, outputs: { passed: ok, total: rs.length }, error: ok === rs.length ? undefined : `${rs.length - ok}/${rs.length} failed` }; },
      gate: async c => { const pol = c.policy ?? readDoc(c.policyFile ?? join(policiesDir, `${c.policyId}.json`)); const d = evaluateGate(pol, { pass_rate: passRate(), ...(c.metrics ?? {}) });
        return { ok: d.decision !== "block", outputs: d as any, error: d.decision === "block" ? "Quality gate blocked" : undefined }; },
      impact: async c => { const g = c.graph ?? (c.graphFile ? readDoc(c.graphFile) : undefined); if (!g) return { ok: false, error: "impact needs config.graph or config.graphFile" };
        const a = analyseImpact(c.changedFiles ?? [], g.edges, new Map(Object.entries(g.tests)), Number(c.budgetMs ?? Infinity)); return { ok: true, outputs: { testIds: a.impacted.map(i => i.testId), uncovered: a.uncovered } }; },
      notify: async c => { console.log(`NOTIFY [${c.channel ?? "log"}] ${c.text ?? ""}`); return { ok: true, outputs: { channel: c.channel } }; },
    };
    const approved = new Set((one("--approve") ?? process.env.APEX_APPROVE ?? "").split(",").map(x => x.trim()).filter(Boolean));
    console.log(`APEX workflow ${wf.name} (${wf.nodes.length} nodes) order ${v.order.join(" -> ")}`);
    const r = await runWorkflow(wf, { inputs: Object.fromEntries(flag("--input").map(kv => kv.split(/=(.*)/s).slice(0, 2))), handlers: handlers as any,
      httpAllowHosts: flag("--allow-host"),
      approvals: async id => approved.has(id) ? { approved: true, by: "cli:--approve" } : { approved: false, by: "cli", comment: `approval node ${id} needs --approve ${id} (or run it through the control plane)` },
      onEvent: e => { if (e.type === "node.completed") console.log(`  ${icon(String((e.data as any)?.status) === "succeeded" ? "passed" : String((e.data as any)?.status))} node ${e.nodeId} ${(e.data as any)?.error ?? ""}`); } });
    writeFileSync(one("--junit", join(outDir, "workflow-junit.xml"))!, workflowJunit(r)); writeFileSync(join(outDir, `${wf.id}.workflow.json`), JSON.stringify(r, null, 2));
    console.log(`WORKFLOW ${r.status.toUpperCase()} ${r.durationMs}ms`); process.exit(r.status === "succeeded" ? 0 : 1);
  }
  if (cmd === "author") { const r = compileIntent(sub ?? "", { id: one("--id"), type: one("--type") as any }); out(r.definition); console.error(r.decisions.join("\n")); if (r.unrecognised.length) console.error("NOT UNDERSTOOD:\n" + r.unrecognised.join("\n")); process.exit(r.validation.valid && !r.unrecognised.length ? 0 : 2); }
  if (cmd === "triage") { const res = readDoc(sub); const hist = (one("--history") ?? "").split(",").filter(Boolean) as Array<"passed" | "failed">;
    const t = triage({ testName: res.testName ?? res.testId, steps: res.steps }, hist); out({ ...t, issue: issuePayloads(t, { project: one("--project", "QA")!, runUrl: one("--run-url", "")!, testId: res.testId }) }); return; }
  if (cmd === "load-test") { const def = readDoc(sub) as TestDefinition; const outDir = resolve(one("--out", "apex-results")!);
    const r = await loadFromTest(def, () => adapterFor(def, outDir), { vus: Number(one("--vus", "2")), durationMs: Number(one("--duration", "10000")), rampMs: Number(one("--ramp", "0")), env: envFromArgs() },
      { flowP95Ms: one("--flow-p95") ? Number(one("--flow-p95")) : undefined, failureRate: one("--failure-rate") ? Number(one("--failure-rate")) : undefined });
    out(r); process.exit(r.passedSla ? 0 : 1); }
  console.log(HELP); process.exit(cmd === "help" || cmd === undefined ? 0 : 64);
}
main().catch(e => { console.error(e); process.exit(1); });
