// Shared interpreter: control flow, variables, timing, results, live debugging and data-driven runs.
// Modality adapters execute leaf steps only, so every runner shares the same semantics.
import type { TestDefinition, StepDefinition, FlowDefinition } from "../../test-schema/src/index.ts";
import { Redactor } from "../../secret-references/src/index.ts";
import { expandFlows } from "../../dsl-validator/src/index.ts";
import { totp } from "../../totp/src/index.ts";
import { generate } from "../../../services/test-data/src/index.ts";

export interface AssertionResult { stepId: string; kind: string; passed: boolean; message: string; mandatory: boolean }
export interface StepResult {
  stepId: string; type: string; status: "passed" | "failed" | "error" | "skipped";
  startedAt: string; durationMs: number; message?: string; evidence: string[]; healed?: unknown; data?: unknown; attempt?: number;
}
export interface RunResult {
  testName: string; testId?: string; status: "passed" | "failed" | "error" | "cancelled"; steps: StepResult[]; assertions: AssertionResult[];
  durationMs: number; variables: Record<string, string>; datasetRow?: number; findings?: Finding[];
}
export interface Finding { kind: "a11y" | "security" | "visual" | "performance"; ruleId: string; severity: "critical" | "serious" | "moderate" | "minor" | "info"; message: string; stepId: string; target?: string; helpUrl?: string; tags?: string[] }

export interface Mailbox { waitFor(address: string, opts: { timeoutMs: number; subjectContains?: string }): Promise<{ subject: string; text: string; html?: string } | undefined> }

export interface ExecContext {
  vars: Record<string, string>;
  redactor: Redactor;
  assertions: AssertionResult[];
  findings: Finding[];
  evidenceDir?: string;
  runNamespace: string;
  testId: string;
}

export interface Inspection { url?: string; title?: string; dom?: string; console?: string[]; network?: string[] }

export interface Adapter {
  exec(step: StepDefinition, ctx: ExecContext): Promise<Omit<StepResult, "stepId" | "type" | "startedAt" | "durationMs">>;
  inspect?(): Promise<Inspection>;
  close?(): Promise<void>;
}

/** Live debugger contract. The controller decides what happens at every pause. */
export type DebugCommand = { action: "continue" } | { action: "step" } | { action: "skip" } | { action: "abort" } | { action: "retry"; patch?: Partial<StepDefinition> };
export interface DebugPause { reason: "breakpoint" | "step" | "failure"; step: StepDefinition; vars: Record<string, string>; last?: StepResult; inspect: () => Promise<Inspection> }
export interface DebugController { breakpoints?: string[]; pauseOnFailure?: boolean; onPause(p: DebugPause): Promise<DebugCommand> }

export interface RunOptions {
  env?: Record<string, string>; evidenceDir?: string; onStep?: (r: StepResult) => void;
  debug?: DebugController; flows?: FlowDefinition[]; mailbox?: Mailbox; signal?: AbortSignal; runNamespace?: string; datasetRow?: Record<string, string>;
  autonomy?: "off" | "try-and-fail" | "try-and-pass";   // v5 recovery autonomy (default try-and-pass)
  waitModel?: WaitModel;                                  // v5 learned waits from historical step durations
}
export interface WaitModel { timeoutFor(key: string): number | undefined; record(key: string, ms: number): void }
const WAIT_STEPS = new Set(["navigate", "click", "fill", "wait_for", "wait_not_present", "select", "check", "hover", "double_click", "extract_text"]);

export function interpolate(s: string | undefined, vars: Record<string, string>): string | undefined {
  if (s === undefined) return s;
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(`Unresolved variable ${k}`);
    return vars[k];
  });
}

export function interpolateDeep<T>(v: T, vars: Record<string, string>): T {
  if (typeof v === "string") return interpolate(v, vars) as T;
  if (Array.isArray(v)) return v.map(x => interpolateDeep(x, vars)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, interpolateDeep(x, vars)])) as T;
  return v;
}

class Aborted extends Error {}

export async function runTest(input: TestDefinition, adapter: Adapter, opts: RunOptions = {}): Promise<RunResult> {
  const t0 = Date.now();
  const def = expandFlows(input, opts.flows);
  const ns = opts.runNamespace ?? Math.random().toString(36).slice(2, 10);
  const ctx: ExecContext = { vars: {}, redactor: new Redactor(), assertions: [], findings: [], evidenceDir: opts.evidenceDir, runNamespace: ns, testId: def.test.id };
  for (const v of def.variables ?? []) {
    if (v.source === "literal" && v.value !== undefined) ctx.vars[v.name] = v.value;
    if (v.source === "generated") ctx.vars[v.name] = generate(v.generator ?? "uuid", { namespace: ns, seed: `${ns}:${v.name}` });
    if (v.source === "environment" || v.source === "secret") {
      const val = opts.env?.[v.name];
      if (val === undefined) throw new Error(`Variable ${v.name} missing from environment`);
      ctx.vars[v.name] = val;
      if (v.source === "secret") ctx.redactor.track(val);
    }
  }
  for (const [k, v] of Object.entries(opts.datasetRow ?? {})) ctx.vars[k] = v;

  const results: StepResult[] = [];
  const push = (r: StepResult) => { results.push(r); opts.onStep?.(r); };   // real-time stream for live debugger / UI / SSE
  const stopOnFail = (def.failurePolicy?.onFailure ?? "stop") === "stop";
  const dbg = opts.debug;
  let stepping = false;
  let halted = false;
  let cancelled = false;

  const pause = async (reason: DebugPause["reason"], step: StepDefinition, last?: StepResult): Promise<DebugCommand> => {
    if (!dbg) return { action: "continue" };
    const cmd = await dbg.onPause({ reason, step, last, vars: Object.fromEntries(Object.entries(ctx.vars).map(([k, v]) => [k, ctx.redactor.redact(v)])),
      inspect: async () => (await adapter.inspect?.()) ?? {} });
    stepping = cmd.action === "step";
    if (cmd.action === "abort") throw new Aborted("Aborted from debugger");
    return cmd;
  };

  const leaf = async (s: StepDefinition): Promise<StepResult> => {
    const started = new Date(); const st = Date.now();
    const base = { stepId: s.id, type: s.type, startedAt: started.toISOString() };
    try {
      if (s.type === "set_variable") { ctx.vars[s.target!] = interpolate(s.value, ctx.vars)!; return { ...base, status: "passed", durationMs: 0, evidence: [] }; }
      if (s.type === "totp") {
        const secret = interpolate(s.value, ctx.vars)!; ctx.redactor.track(secret);
        const code = totp(secret); ctx.vars[s.target!] = code; ctx.redactor.track(code);
        return { ...base, status: "passed", durationMs: Date.now() - st, evidence: [], message: "TOTP generated" };
      }
      if (s.type === "generate_data") { ctx.vars[s.target!] = generate(s.value!, { namespace: ns, seed: `${ns}:${s.id}` }); return { ...base, status: "passed", durationMs: 0, evidence: [], message: `${s.value} -> ${ctx.vars[s.target!]}` }; }
      if (s.type === "email_wait") {
        if (!opts.mailbox) throw new Error("email_wait requires a mailbox service");
        const addr = interpolate(s.value, ctx.vars)!;
        const msg = await opts.mailbox.waitFor(addr, { timeoutMs: s.timeoutMs ?? 10000, subjectContains: s.options?.subjectContains as string | undefined });
        if (!msg) return { ...base, status: "failed", durationMs: Date.now() - st, evidence: [], message: `No email for ${addr}` };
        const otp = /\b(\d{6})\b/.exec(msg.text)?.[1];
        const link = /https?:\/\/[^\s"'<>]+/.exec(msg.text)?.[0];
        ctx.vars[s.target!] = otp ?? link ?? msg.text;
        if (otp) ctx.redactor.track(otp);
        ctx.vars[s.target! + "_subject"] = msg.subject;
        return { ...base, status: "passed", durationMs: Date.now() - st, evidence: [], message: ctx.redactor.redact(`email "${msg.subject}" received`) };
      }
      if (s.type === "db_query") {
        // Built-in so every modality can verify the system of record. Connection comes from a (secret) variable.
        const connVar = String(s.options?.connection ?? "dbUrl"); const conn = ctx.vars[connVar];
        if (!conn) throw new Error(`db_query needs variable '${connVar}' (declare it as a secret)`);
        ctx.redactor.track(conn);
        const { pgQuery } = await import("../../../engines/database/src/index.ts");
        const params = ((s.options?.params as string[] | undefined) ?? []).map(p => interpolate(String(p), ctx.vars));
        const r = await pgQuery(conn, s.value!, params, { allowWrite: !!s.options?.allowWrite, timeoutMs: s.timeoutMs });
        for (const e of s.extract ?? []) { const v = r.rows[0]?.[e.path]; ctx.vars[e.name] = v == null ? "" : String(v); if (e.secret) ctx.redactor.track(ctx.vars[e.name]); }
        let status: "passed" | "failed" = "passed"; let msg = `${r.rowCount} row(s) in ${r.ms.toFixed(0)} ms`;
        const a = s.assertion;
        if (a?.kind === "db_row_count") { const passed = r.rowCount === Number(a.expected); ctx.assertions.push({ stepId: s.id, kind: a.kind, passed, message: `rows=${r.rowCount}`, mandatory: s.severity !== "minor" }); if (!passed) status = "failed"; msg = `rows=${r.rowCount} expected ${a.expected}`; }
        if (a?.kind === "db_value") { const actual = r.rows[0]?.[a.path ?? ""]; const exp = interpolate(String(a.expected), ctx.vars); const passed = String(actual) === exp; ctx.assertions.push({ stepId: s.id, kind: a.kind, passed, message: ctx.redactor.redact(`${a.path}=${actual}`), mandatory: s.severity !== "minor" }); if (!passed) status = "failed"; msg = ctx.redactor.redact(`${a.path}=${actual} expected ${exp}`); }
        return { ...base, status, durationMs: Date.now() - st, evidence: [], message: msg, data: { rowCount: r.rowCount, fields: r.fields } };
      }
      if (s.type === "assert" && s.assertion?.kind === "variable_equals") {
        const actual = ctx.vars[s.assertion.path ?? ""]; const exp = interpolate(String(s.assertion.expected), ctx.vars);
        const passed = actual === exp;
        ctx.assertions.push({ stepId: s.id, kind: "variable_equals", passed, message: ctx.redactor.redact(`${s.assertion.path}=${actual}`), mandatory: s.severity !== "minor" });
        return { ...base, status: passed ? "passed" : "failed", durationMs: 0, evidence: [], message: ctx.redactor.redact(`${s.assertion.path}=${actual}`) };
      }
      // v5 recovery autonomy: off = only author-declared fallbacks (no fingerprint healing); try-and-fail = heal to gather evidence,
      // but fail the step so a human reviews; try-and-pass = heal within policy thresholds (default).
      const autonomy = opts.autonomy ?? "try-and-pass";
      const learned = opts.waitModel && s.timeoutMs === undefined && WAIT_STEPS.has(s.type) ? opts.waitModel.timeoutFor(`${def.test.id}:${s.id}`) : undefined;
      const execStep = { ...s, ...(autonomy === "off" && s.healing !== "strict" ? { healing: "strict" as const } : {}), ...(learned ? { timeoutMs: learned } : {}) };
      const r = await adapter.exec(execStep, ctx);
      const dur = Date.now() - st;
      if (r.status === "passed") opts.waitModel?.record(`${def.test.id}:${s.id}`, dur);
      const fp = (r.healed as any)?.via === "fingerprint";
      if (autonomy === "try-and-fail" && fp && r.status === "passed")
        return { ...base, durationMs: dur, ...r, status: "failed", message: "Recovered via healing, but recovery autonomy is try-and-fail: failing so the change is reviewed" };
      return { ...base, durationMs: dur, ...r, message: r.message && ctx.redactor.redact(r.message), ...(learned ? { data: { ...(r.data as object ?? {}), learnedTimeoutMs: learned } } : {}) };
    } catch (err: any) {
      if (err instanceof Aborted) throw err;
      return { ...base, status: "error", durationMs: Date.now() - st, message: ctx.redactor.redact(String(err?.message ?? err)), evidence: [] };
    }
  };

  const runSteps = async (steps: StepDefinition[]): Promise<boolean> => {
    let ok = true;
    for (let s of steps) {
      if (opts.signal?.aborted) { cancelled = true; halted = true; }
      if (halted) { push({ stepId: s.id, type: s.type, status: "skipped", startedAt: new Date().toISOString(), durationMs: 0, evidence: [] }); continue; }
      if (s.type === "group") { ok = (await runSteps(s.steps!)) && ok; continue; }
      if (s.type === "loop") { for (let i = 0; i < s.times! && !halted; i++) { ctx.vars["loopIndex"] = String(i); ok = (await runSteps(s.steps!)) && ok; } continue; }
      if (s.type === "if") { if (ctx.vars[s.condition!] && ctx.vars[s.condition!] !== "false") ok = (await runSteps(s.steps!)) && ok; continue; }
      if (s.type === "retry_block") {
        // Bounded retry of a block. Every attempt is recorded; nothing is hidden.
        let passed = false;
        for (let a = 1; a <= s.times! && !passed; a++) {
          ctx.vars["attempt"] = String(a);
          const before = ctx.assertions.length; const savedHalt = halted; const firstResult = results.length;
          const blockOk = await runSteps(s.steps!.map(c => ({ ...c, id: a === 1 ? c.id : `${c.id}#${a}` })));
          const assertOk = ctx.assertions.slice(before).every(x => x.passed || !x.mandatory);
          passed = blockOk && assertOk;
          if (!passed && a < s.times!) {
            // Superseded attempt: kept in the stream and results, marked, and excluded from the outcome.
            for (const x of ctx.assertions.slice(before)) x.mandatory = false;
            for (const r of results.slice(firstResult)) r.data = { ...(r.data as object ?? {}), superseded: true, retryAttempt: a };
            halted = savedHalt;
          }
        }
        ok = passed && ok; continue;
      }
      if (dbg && (stepping || s.breakpoint || dbg.breakpoints?.includes(s.id))) {
        const c = await pause(stepping ? "step" : "breakpoint", s);
        if (c.action === "skip") { push({ stepId: s.id, type: s.type, status: "skipped", startedAt: new Date().toISOString(), durationMs: 0, evidence: [], message: "Skipped from debugger" }); continue; }
      }
      const before = ctx.assertions.length;
      let r = await leaf(s);
      const superseded: string[] = [];
      while (dbg?.pauseOnFailure && r.status !== "passed") {
        const c = await pause("failure", s, r);
        if (c.action !== "retry") break;
        if (c.patch) s = { ...s, ...c.patch };                                 // edit-and-continue
        superseded.push(`${r.status}: ${r.message ?? ""}`);
        ctx.assertions.splice(before);                                         // the retry's assertions replace the failed attempt's
        r = await leaf(s);
        r.attempt = superseded.length + 1;
        r.data = { supersededAttempts: superseded, patched: !!c.patch };       // the failed attempts stay visible in the result
      }
      push(r);
      if (r.status !== "passed") { ok = false; if (stopOnFail) halted = true; }
    }
    return ok;
  };
  try { await runSteps(def.steps); }
  catch (e) { if (!(e instanceof Aborted)) throw e; cancelled = true; }
  finally { await adapter.close?.(); }

  const live = results.filter(r => !(r.data as any)?.superseded);
  const anyError = live.some(r => r.status === "error");
  const anyFail = live.some(r => r.status === "failed") || ctx.assertions.some(a => a.mandatory && !a.passed);
  const noAssertions = ctx.assertions.length === 0;
  return {
    testName: def.test.name, testId: def.test.id,
    status: cancelled ? "cancelled" : anyError ? "error" : anyFail || noAssertions ? "failed" : "passed",   // no assertions = not a pass
    steps: results, assertions: ctx.assertions, durationMs: Date.now() - t0, findings: ctx.findings,
    variables: Object.fromEntries(Object.entries(ctx.vars).map(([k, v]) => [k, ctx.redactor.redact(v)])),
  };
}

/** Data-driven execution: one isolated run per dataset row (fresh adapter each time). */
export async function runDataDriven(def: TestDefinition, makeAdapter: () => Adapter, opts: RunOptions = {}): Promise<RunResult[]> {
  const rows = def.dataset?.rows ?? [{}];
  const out: RunResult[] = [];
  for (const [i, row] of rows.entries()) {
    const r = await runTest(def, makeAdapter(), { ...opts, datasetRow: row, evidenceDir: opts.evidenceDir && `${opts.evidenceDir}/row-${i}` });
    out.push({ ...r, datasetRow: i });
  }
  return out;
}
