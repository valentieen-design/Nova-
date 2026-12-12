// Workflow engine: CI/CD-style quality pipelines as a validated DAG.
// - Nodes run as soon as their dependencies settle (maximal parallelism under a concurrency cap).
// - Edges carry conditions (success | failure | always); a node with no active incoming edge is skipped, and the skip propagates.
// - Per-node retries, timeouts and continueOnError. Human approval gates. Cancellation via AbortSignal.
// - Expressions use a small safe grammar (no eval): path op literal, joined with && / ||.
// - Workflows are data (JSON). The same definition runs from the console, the API, the CLI and exported CI files.
import { createHmac, timingSafeEqual } from "node:crypto";

export type NodeKind = "run_test" | "run_plan" | "impact" | "gate" | "approval" | "notify" | "http" | "condition" | "delay" | "set";
export type EdgeWhen = "success" | "failure" | "always";
export interface WorkflowNode { id: string; kind: NodeKind; label?: string; config?: Record<string, unknown>; retries?: number; timeoutMs?: number; continueOnError?: boolean; x?: number; y?: number }
export interface WorkflowEdge { from: string; to: string; when?: EdgeWhen }
export interface WorkflowTrigger { type: "manual" | "schedule" | "webhook" | "push" | "pull_request"; cron?: string; branches?: string[] }
export interface WorkflowDefinition { schemaVersion: "1.0"; id: string; name: string; description?: string; triggers: WorkflowTrigger[]; inputs?: Record<string, string>; nodes: WorkflowNode[]; edges: WorkflowEdge[]; concurrency?: number }

export interface WorkflowIssue { code: string; message: string; nodeId?: string }
export const NODE_KINDS: Record<NodeKind, { label: string; requires: string[]; description: string }> = {
  run_test:  { label: "Run test", requires: ["testId"], description: "Run one APEX test version against an environment" },
  run_plan:  { label: "Run test set", requires: ["testIds"], description: "Run several tests in parallel; fails unless all pass" },
  impact:    { label: "Impact analysis", requires: [], description: "Select tests affected by the changed files" },
  gate:      { label: "Quality gate", requires: ["policyId"], description: "Evaluate a release policy; blocks on failure" },
  approval:  { label: "Human approval", requires: [], description: "Pause until an authorised person approves or rejects" },
  notify:    { label: "Notify", requires: ["channel"], description: "Slack, Teams or signed webhook notification" },
  http:      { label: "HTTP / deploy hook", requires: ["url"], description: "Call a deploy or webhook endpoint (allowlisted hosts only)" },
  condition: { label: "Condition", requires: ["expression"], description: "Branch on outputs; false = failure edge" },
  delay:     { label: "Delay", requires: ["ms"], description: "Wait (soak, propagation, warm-up)" },
  set:       { label: "Set output", requires: ["values"], description: "Publish constant outputs for later nodes" },
};

export function validateWorkflow(w: WorkflowDefinition): { valid: boolean; issues: WorkflowIssue[]; order: string[] } {
  const issues: WorkflowIssue[] = [];
  if (w?.schemaVersion !== "1.0") issues.push({ code: "SCHEMA_VERSION", message: "schemaVersion must be 1.0" });
  if (!w?.id || !/^[\w.-]{1,64}$/.test(w.id)) issues.push({ code: "ID", message: "id must be 1-64 chars [A-Za-z0-9_.-]" });
  if (!Array.isArray(w?.nodes) || !w.nodes.length) issues.push({ code: "EMPTY", message: "A workflow needs at least one node" });
  if (!Array.isArray(w?.triggers) || !w.triggers.length) issues.push({ code: "NO_TRIGGER", message: "Declare at least one trigger (manual, schedule, webhook, push, pull_request)" });
  for (const t of w?.triggers ?? []) {
    if (!["manual", "schedule", "webhook", "push", "pull_request"].includes(t.type)) issues.push({ code: "TRIGGER", message: `Unknown trigger ${t.type}` });
    if (t.type === "schedule") { try { parseCron(t.cron ?? ""); } catch (e: any) { issues.push({ code: "CRON", message: e.message }); } }
  }
  const ids = new Set<string>();
  for (const n of w?.nodes ?? []) {
    if (ids.has(n.id)) issues.push({ code: "DUPLICATE_NODE", message: `Duplicate node id ${n.id}`, nodeId: n.id });
    ids.add(n.id);
    const spec = NODE_KINDS[n.kind as NodeKind];
    if (!spec) { issues.push({ code: "UNKNOWN_KIND", message: `Unknown node kind ${n.kind}`, nodeId: n.id }); continue; }
    for (const r of spec.requires) if (n.config?.[r] === undefined || n.config?.[r] === "") issues.push({ code: "MISSING_CONFIG", message: `${n.kind} requires config.${r}`, nodeId: n.id });
    if ((n.retries ?? 0) > 5 || (n.retries ?? 0) < 0) issues.push({ code: "RETRIES", message: "retries must be 0-5", nodeId: n.id });
    if (n.kind === "condition" && typeof n.config?.expression === "string") { try { parseExpr(n.config.expression); } catch (e: any) { issues.push({ code: "EXPRESSION", message: e.message, nodeId: n.id }); } }
  }
  for (const e of w?.edges ?? []) {
    if (!ids.has(e.from) || !ids.has(e.to)) issues.push({ code: "DANGLING_EDGE", message: `Edge ${e.from} -> ${e.to} references a missing node` });
    if (e.from === e.to) issues.push({ code: "SELF_LOOP", message: `Node ${e.from} depends on itself`, nodeId: e.from });
    if (e.when && !["success", "failure", "always"].includes(e.when)) issues.push({ code: "EDGE_WHEN", message: `Invalid edge condition ${e.when}` });
  }
  const order = topo(w?.nodes ?? [], w?.edges ?? []);
  if (order.length !== (w?.nodes ?? []).length && !issues.some(i => i.code === "DANGLING_EDGE")) issues.push({ code: "CYCLE", message: "Workflow graph contains a cycle" });
  if ((w?.nodes?.length ?? 0) > 200) issues.push({ code: "TOO_LARGE", message: "Max 200 nodes" });
  return { valid: issues.length === 0, issues, order };
}

function topo(nodes: WorkflowNode[], edges: WorkflowEdge[]): string[] {
  const indeg = new Map(nodes.map(n => [n.id, 0])); for (const e of edges) if (indeg.has(e.to) && indeg.has(e.from)) indeg.set(e.to, indeg.get(e.to)! + 1);
  const q = nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id); const out: string[] = [];
  while (q.length) { const id = q.shift()!; out.push(id); for (const e of edges.filter(e => e.from === id && indeg.has(e.to))) { indeg.set(e.to, indeg.get(e.to)! - 1); if (indeg.get(e.to) === 0) q.push(e.to); } }
  return out;
}

// ---------- safe expressions ----------
type Tok = { t: "path" | "str" | "num" | "bool" | "op" | "and" | "or"; v: string };
function lex(s: string): Tok[] {
  const out: Tok[] = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (s.startsWith("&&", i)) { out.push({ t: "and", v: "&&" }); i += 2; continue; }
    if (s.startsWith("||", i)) { out.push({ t: "or", v: "||" }); i += 2; continue; }
    const op = ["==", "!=", ">=", "<=", ">", "<"].find(o => s.startsWith(o, i)); if (op) { out.push({ t: "op", v: op }); i += op.length; continue; }
    if (c === '"' || c === "'") { const j = s.indexOf(c, i + 1); if (j < 0) throw new Error("Unterminated string in expression"); out.push({ t: "str", v: s.slice(i + 1, j) }); i = j + 1; continue; }
    const m = /^-?\d+(\.\d+)?/.exec(s.slice(i)); if (m) { out.push({ t: "num", v: m[0] }); i += m[0].length; continue; }
    const p = /^[A-Za-z_][\w.-]*/.exec(s.slice(i)); if (p) { out.push(p[0] === "true" || p[0] === "false" ? { t: "bool", v: p[0] } : { t: "path", v: p[0] }); i += p[0].length; continue; }
    throw new Error(`Unexpected '${c}' in expression`);
  }
  return out;
}
type Cmp = { path: string; op: string; lit: unknown };
export function parseExpr(s: string): Cmp[][] {          // OR of ANDs
  const toks = lex(s); const ors: Cmp[][] = [[]]; let i = 0;
  if (!toks.length) throw new Error("Empty expression");
  while (i < toks.length) {
    const a = toks[i], o = toks[i + 1], b = toks[i + 2];
    if (a?.t !== "path" || o?.t !== "op" || !b || !["str", "num", "bool"].includes(b.t)) throw new Error("Expression must be: path op literal [&& | || ...]");
    ors.at(-1)!.push({ path: a.v, op: o.v, lit: b.t === "num" ? Number(b.v) : b.t === "bool" ? b.v === "true" : b.v });
    i += 3;
    if (i < toks.length) { if (toks[i].t === "or") ors.push([]); else if (toks[i].t !== "and") throw new Error("Expected && or ||"); i++; if (i >= toks.length) throw new Error("Dangling operator"); }
  }
  return ors;
}
const getPath = (o: any, p: string) => p.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
export function evalExpr(s: string, scope: Record<string, unknown>): boolean {
  return parseExpr(s).some(and => and.every(({ path, op, lit }) => {
    const v = getPath(scope, path); const x = typeof lit === "number" ? Number(v) : v;
    switch (op) { case "==": return x === lit; case "!=": return x !== lit; case ">": return (x as number) > (lit as number); case ">=": return (x as number) >= (lit as number); case "<": return (x as number) < (lit as number); default: return (x as number) <= (lit as number); }
  }));
}
/** ${{ inputs.x }} / ${{ nodes.a.outputs.y }} substitution in string config values (deep). */
export function render<T>(v: T, scope: Record<string, unknown>): T {
  if (typeof v === "string") return v.replace(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (_, p) => { const r = getPath(scope, p); return r === undefined ? "" : typeof r === "object" ? JSON.stringify(r) : String(r); }) as T;
  if (Array.isArray(v)) return v.map(x => render(x, scope)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, render(x, scope)])) as T;
  return v;
}

// ---------- execution ----------
export type NodeStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled" | "waiting_approval";
export interface NodeRun { nodeId: string; kind: NodeKind; status: NodeStatus; attempts: number; startedAt?: string; finishedAt?: string; durationMs?: number; outputs?: Record<string, unknown>; error?: string; approvedBy?: string }
export interface WorkflowEvent { type: "workflow.started" | "node.started" | "node.retry" | "node.waiting_approval" | "node.completed" | "workflow.completed"; at: string; nodeId?: string; data?: unknown }
export interface WorkflowRunResult { workflowId: string; status: "succeeded" | "failed" | "cancelled"; nodes: Record<string, NodeRun>; durationMs: number; outputs: Record<string, unknown> }
export interface NodeContext { inputs: Record<string, unknown>; nodes: Record<string, NodeRun>; signal: AbortSignal }
export type NodeHandler = (config: Record<string, any>, ctx: NodeContext) => Promise<{ ok: boolean; outputs?: Record<string, unknown>; error?: string }>;
export interface WorkflowRunOptions {
  inputs?: Record<string, unknown>; handlers?: Partial<Record<NodeKind, NodeHandler>>; signal?: AbortSignal;
  onEvent?: (e: WorkflowEvent) => void; approvals?: (nodeId: string, config: Record<string, unknown>) => Promise<{ approved: boolean; by: string; comment?: string }>;
  httpAllowHosts?: string[]; clock?: { sleep(ms: number, signal: AbortSignal): Promise<void> };
}

const realSleep = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => { const t = setTimeout(res, ms); signal.addEventListener("abort", () => { clearTimeout(t); rej(new Error("cancelled")); }, { once: true }); });

export function builtinHandlers(o: WorkflowRunOptions): Partial<Record<NodeKind, NodeHandler>> {
  const sleep = o.clock?.sleep ?? realSleep;
  return {
    delay: async (c, ctx) => { await sleep(Math.min(Number(c.ms) || 0, 3_600_000), ctx.signal); return { ok: true, outputs: { waitedMs: Number(c.ms) } }; },
    set: async c => ({ ok: true, outputs: c.values as Record<string, unknown> }),
    condition: async (c, ctx) => { const r = evalExpr(String(c.expression), { inputs: ctx.inputs, nodes: ctx.nodes }); return { ok: r, outputs: { result: r }, error: r ? undefined : `Condition false: ${c.expression}` }; },
    http: async (c, ctx) => {
      const u = new URL(String(c.url));
      if (!["http:", "https:"].includes(u.protocol)) return { ok: false, error: `Scheme ${u.protocol} not allowed` };
      if (!(o.httpAllowHosts ?? []).includes(u.host) && !(o.httpAllowHosts ?? []).includes(u.hostname)) return { ok: false, error: `Host ${u.host} is not on the workflow allowlist` };
      const res = await fetch(u, { method: String(c.method ?? "POST"), headers: { "content-type": "application/json", ...(c.headers as Record<string, string> ?? {}) }, body: c.body === undefined ? undefined : JSON.stringify(c.body), signal: ctx.signal });
      const text = await res.text(); let json: unknown; try { json = JSON.parse(text); } catch { json = undefined; }
      const expect = Number(c.expectStatus ?? 0);
      const ok = expect ? res.status === expect : res.ok;
      return { ok, outputs: { status: res.status, body: json ?? text.slice(0, 2000) }, error: ok ? undefined : `HTTP ${res.status}` };
    },
  };
}

export async function runWorkflow(w: WorkflowDefinition, o: WorkflowRunOptions = {}): Promise<WorkflowRunResult> {
  const v = validateWorkflow(w); if (!v.valid) throw new Error("Invalid workflow: " + v.issues.map(i => i.code).join(", "));
  const t0 = Date.now(); const ctl = new AbortController(); o.signal?.addEventListener("abort", () => ctl.abort(), { once: true });
  const emit = (e: Omit<WorkflowEvent, "at">) => o.onEvent?.({ ...e, at: new Date().toISOString() });
  const handlers = { ...builtinHandlers(o), ...o.handlers };
  const inputs = { ...(w.inputs ?? {}), ...(o.inputs ?? {}) };
  const runs: Record<string, NodeRun> = Object.fromEntries(w.nodes.map(n => [n.id, { nodeId: n.id, kind: n.kind, status: "pending" as NodeStatus, attempts: 0 }]));
  const incoming = (id: string) => w.edges.filter(e => e.to === id);
  const done = (s: NodeStatus) => ["succeeded", "failed", "skipped", "cancelled"].includes(s);
  const edgeActive = (e: WorkflowEdge) => { const s = runs[e.from].status; const when = e.when ?? "success"; return s !== "skipped" && s !== "cancelled" && (when === "always" || (when === "success" ? s === "succeeded" : s === "failed")); };
  const limit = Math.max(1, Math.min(w.concurrency ?? 8, 64));
  let active = 0;
  emit({ type: "workflow.started", data: { workflowId: w.id, inputs } });

  const exec = async (n: WorkflowNode) => {
    const r = runs[n.id]; r.status = "running"; r.startedAt = new Date().toISOString(); const st = Date.now();
    emit({ type: "node.started", nodeId: n.id });
    const scope = { inputs, nodes: runs };
    const config = render(n.config ?? {}, scope) as Record<string, any>;
    const maxAttempts = 1 + (n.retries ?? 0);
    for (let a = 1; a <= maxAttempts; a++) {
      r.attempts = a;
      try {
        if (ctl.signal.aborted) throw new Error("cancelled");
        let out: { ok: boolean; outputs?: Record<string, unknown>; error?: string };
        if (n.kind === "approval") {
          if (!o.approvals) throw new Error("No approval provider configured");
          r.status = "waiting_approval"; emit({ type: "node.waiting_approval", nodeId: n.id, data: { message: config.message ?? "Approval required" } });
          const d = await Promise.race([o.approvals(n.id, config), new Promise<never>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("cancelled")), { once: true }))]);
          r.status = "running"; r.approvedBy = d.by;
          out = { ok: d.approved, outputs: { approved: d.approved, by: d.by, comment: d.comment }, error: d.approved ? undefined : `Rejected by ${d.by}${d.comment ? ": " + d.comment : ""}` };
        } else {
          const h = handlers[n.kind]; if (!h) throw new Error(`No handler for node kind ${n.kind}`);
          const p = h(config, { inputs, nodes: runs, signal: ctl.signal });
          out = n.timeoutMs ? await Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`Timed out after ${n.timeoutMs} ms`)), n.timeoutMs))]) : await p;
        }
        r.outputs = out.outputs ?? {};
        if (out.ok) { r.status = "succeeded"; r.error = undefined; break; }
        r.status = "failed"; r.error = out.error ?? "Node reported failure";
        if (n.kind === "approval" || n.kind === "condition" || n.kind === "gate") break;   // decisions are not retried
      } catch (e: any) {
        r.status = ctl.signal.aborted ? "cancelled" : "failed"; r.error = String(e?.message ?? e);
        if (ctl.signal.aborted) break;
      }
      if (a < maxAttempts && r.status === "failed") emit({ type: "node.retry", nodeId: n.id, data: { attempt: a, error: r.error } });
    }
    r.finishedAt = new Date().toISOString(); r.durationMs = Date.now() - st;
    emit({ type: "node.completed", nodeId: n.id, data: { status: r.status, attempts: r.attempts, error: r.error, outputs: r.outputs } });
  };

  await new Promise<void>(resolve => {
    const pump = () => {
      if (ctl.signal.aborted) for (const r of Object.values(runs)) if (r.status === "pending") r.status = "cancelled";
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const n of w.nodes) {
          const r = runs[n.id]; if (r.status !== "pending") continue;
          const inc = incoming(n.id); if (!inc.every(e => done(runs[e.from].status))) continue;
          if (inc.length && !inc.some(edgeActive)) { r.status = "skipped"; emit({ type: "node.completed", nodeId: n.id, data: { status: "skipped", reason: "No active incoming edge" } }); progressed = true; continue; }
          if (active >= limit) continue;
          active++; progressed = true;
          exec(n).finally(() => { active--; pump(); });
        }
      }
      if (active === 0 && Object.values(runs).every(r => done(r.status))) resolve();
    };
    pump();
  });

  // A failed node only fails the workflow if nothing handled it: continueOnError, or an outgoing failure/always edge.
  const handled = (id: string) => w.nodes.find(n => n.id === id)!.continueOnError || w.edges.some(e => e.from === id && (e.when === "failure" || e.when === "always"));
  const failed = Object.values(runs).some(r => r.status === "failed" && !handled(r.nodeId));
  const status = ctl.signal.aborted ? "cancelled" : failed ? "failed" : "succeeded";
  const res: WorkflowRunResult = { workflowId: w.id, status, nodes: runs, durationMs: Date.now() - t0, outputs: Object.fromEntries(Object.entries(runs).map(([k, r]) => [k, r.outputs])) };
  emit({ type: "workflow.completed", data: { status, durationMs: res.durationMs } });
  return res;
}

// ---------- cron (5 fields, UTC) ----------
export interface Cron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }
export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/); if (f.length !== 5) throw new Error(`Cron needs 5 fields, got ${f.length}: '${expr}'`);
  const field = (s: string, lo: number, hi: number, name: string) => {
    const out = new Set<number>();
    for (const part of s.split(",")) {
      const [range, stepS] = part.split("/"); const step = stepS === undefined ? 1 : Number(stepS);
      if (!Number.isInteger(step) || step < 1) throw new Error(`Bad step in ${name}: ${part}`);
      let a: number, b: number;
      if (range === "*") { a = lo; b = hi; } else if (range.includes("-")) { [a, b] = range.split("-").map(Number); } else { a = Number(range); b = stepS === undefined ? a : hi; }
      if (![a, b].every(Number.isInteger) || a < lo || b > hi || a > b) throw new Error(`Out of range in ${name}: ${part} (${lo}-${hi})`);
      for (let x = a; x <= b; x += step) out.add(name === "day-of-week" && x === 7 ? 0 : x);
    }
    return out;
  };
  return { minute: field(f[0], 0, 59, "minute"), hour: field(f[1], 0, 23, "hour"), dom: field(f[2], 1, 31, "day-of-month"), month: field(f[3], 1, 12, "month"), dow: field(f[4], 0, 7, "day-of-week"), domStar: f[2] === "*", dowStar: f[4] === "*" };
}
export function cronMatches(c: Cron, d: Date): boolean {
  const dom = c.dom.has(d.getUTCDate()), dow = c.dow.has(d.getUTCDay());
  const day = c.domStar || c.dowStar ? dom && dow : dom || dow;             // POSIX: either day field matches when both restricted
  return c.minute.has(d.getUTCMinutes()) && c.hour.has(d.getUTCHours()) && c.month.has(d.getUTCMonth() + 1) && day;
}
export function nextRun(expr: string, from: Date): Date {
  const c = parseCron(expr); const d = new Date(Math.floor(from.getTime() / 60000) * 60000 + 60000);
  for (let i = 0; i < 366 * 24 * 60; i++, d.setTime(d.getTime() + 60000)) if (cronMatches(c, d)) return new Date(d);
  throw new Error(`No run within a year for '${expr}'`);
}

/** Fires scheduled workflows. tick() is driven by a timer in production and by a fake clock in tests. */
export class WorkflowScheduler {
  private last = new Map<string, number>();
  workflows: WorkflowDefinition[] = [];
  fire: (w: WorkflowDefinition, trigger: WorkflowTrigger) => void;
  constructor(fire: (w: WorkflowDefinition, trigger: WorkflowTrigger) => void) { this.fire = fire; }
  tick(now: Date): string[] {
    const minute = Math.floor(now.getTime() / 60000); const fired: string[] = [];
    for (const w of this.workflows) for (const t of w.triggers.filter(t => t.type === "schedule")) {
      const key = `${w.id}|${t.cron}`;
      if (this.last.get(key) === minute) continue;                          // at most once per minute per trigger
      if (cronMatches(parseCron(t.cron!), new Date(minute * 60000))) { this.last.set(key, minute); this.fire(w, t); fired.push(w.id); }
    }
    return fired;
  }
}

// ---------- webhooks ----------
export function signWebhookBody(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): string {
  return `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
}
export function verifyWebhookBody(secret: string, body: string, header: string | undefined, now = Math.floor(Date.now() / 1000), toleranceS = 300): boolean {
  const m = /t=(\d+),v1=([0-9a-f]{64})/.exec(header ?? ""); if (!m) return false;
  if (Math.abs(now - Number(m[1])) > toleranceS) return false;              // replay window
  const expected = Buffer.from(createHmac("sha256", secret).update(`${m[1]}.${body}`).digest("hex")); const got = Buffer.from(m[2]);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

// ---------- workflow-as-code: export to CI systems ----------
export type CiTarget = "github" | "gitlab" | "jenkins" | "azure" | "circleci" | "bitbucket";
export function toCi(w: WorkflowDefinition, target: CiTarget, o: { path?: string } = {}): string {
  const file = o.path ?? `workflows/${w.id}.json`;
  const cmd = `node apps/cli/src/apex.ts workflow run ${file} --junit apex-results/workflow-junit.xml`;
  const t = (k: WorkflowTrigger["type"]) => w.triggers.filter(x => x.type === k);
  const branches = (k: WorkflowTrigger["type"]) => [...new Set(t(k).flatMap(x => x.branches ?? ["main"]))];
  const crons = t("schedule").map(x => x.cron!);
  const q = (s: string) => JSON.stringify(s);
  switch (target) {
    case "github": {
      const on: string[] = [];
      if (t("push").length) on.push(`  push:\n    branches: [${branches("push").map(q).join(", ")}]`);
      if (t("pull_request").length) on.push(`  pull_request:\n    branches: [${branches("pull_request").map(q).join(", ")}]`);
      if (crons.length) on.push(`  schedule:\n${crons.map(c => `    - cron: ${q(c)}`).join("\n")}`);
      if (t("manual").length || t("webhook").length) on.push(`  workflow_dispatch: {}`);
      return `# Generated by APEX from ${file}. Edit the workflow in APEX, not this file.\nname: ${q("APEX: " + w.name)}\non:\n${on.join("\n")}\njobs:\n  apex:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 60\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: "22" }\n      - run: npm ci\n      - run: ${cmd}\n        env:\n          APEX_API_KEY: \${{ secrets.APEX_API_KEY }}\n      - if: always()\n        uses: actions/upload-artifact@v4\n        with: { name: apex-results, path: apex-results }\n`;
    }
    case "gitlab": {
      const rules: string[] = [];
      if (t("push").length) rules.push(...branches("push").map(b => `    - if: '$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == ${q(b)}'`));
      if (t("pull_request").length) rules.push(`    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'`);
      if (crons.length) rules.push(`    - if: '$CI_PIPELINE_SOURCE == "schedule"'   # create the schedule (${crons.join("; ")}) in CI/CD > Schedules`);
      if (t("manual").length || t("webhook").length) rules.push(`    - if: '$CI_PIPELINE_SOURCE == "web" || $CI_PIPELINE_SOURCE == "trigger"'`);
      return `# Generated by APEX from ${file}\napex:\n  image: mcr.microsoft.com/playwright:v1.56.0-noble\n  rules:\n${rules.join("\n")}\n  script:\n    - npm ci\n    - ${cmd}\n  artifacts:\n    when: always\n    paths: [apex-results/]\n    reports:\n      junit: apex-results/workflow-junit.xml\n`;
    }
    case "jenkins": {
      const triggers = [crons.length ? `cron(${q(crons.join("\n"))})` : "", t("push").length ? "pollSCM('H/5 * * * *')" : ""].filter(Boolean);
      return `// Generated by APEX from ${file}\npipeline {\n  agent any\n${triggers.length ? `  triggers { ${triggers.join("; ")} }\n` : ""}  stages {\n    stage('Install') { steps { sh 'npm ci' } }\n    stage('APEX workflow ${w.id}') {\n      steps { withCredentials([string(credentialsId: 'apex-api-key', variable: 'APEX_API_KEY')]) { sh '${cmd}' } }\n    }\n  }\n  post { always { junit 'apex-results/workflow-junit.xml'; archiveArtifacts artifacts: 'apex-results/**', allowEmptyArchive: true } }\n}\n`;
    }
    case "azure": {
      return `# Generated by APEX from ${file}\ntrigger:\n${t("push").length ? `  branches:\n    include: [${branches("push").join(", ")}]` : "  none"}\npr:\n${t("pull_request").length ? `  branches:\n    include: [${branches("pull_request").join(", ")}]` : "  none"}\n${crons.length ? `schedules:\n${crons.map(c => `  - cron: ${q(c)}\n    displayName: APEX scheduled\n    branches: { include: [main] }\n    always: true`).join("\n")}\n` : ""}pool:\n  vmImage: ubuntu-24.04\nsteps:\n  - task: NodeTool@0\n    inputs: { versionSpec: "22.x" }\n  - script: npm ci\n  - script: ${cmd}\n    env: { APEX_API_KEY: $(APEX_API_KEY) }\n  - task: PublishTestResults@2\n    condition: always()\n    inputs: { testResultsFiles: apex-results/workflow-junit.xml }\n`;
    }
    case "circleci": {
      return `# Generated by APEX from ${file}\nversion: 2.1\njobs:\n  apex:\n    docker:\n      - image: cimg/node:22.11-browsers\n    steps:\n      - checkout\n      - run: npm ci\n      - run: ${cmd}\n      - store_test_results: { path: apex-results }\n      - store_artifacts: { path: apex-results }\nworkflows:\n  apex:\n    jobs: [apex]\n${crons.length ? crons.map((c, i) => `  apex-scheduled-${i + 1}:\n    triggers:\n      - schedule:\n          cron: ${q(c)}\n          filters: { branches: { only: [main] } }\n    jobs: [apex]`).join("\n") + "\n" : ""}`;
    }
    case "bitbucket": {
      return `# Generated by APEX from ${file}${crons.length ? `\n# Schedules (${crons.join("; ")}) are configured in Repository settings > Pipelines > Schedules, targeting the 'custom: apex' pipeline.` : ""}\nimage: mcr.microsoft.com/playwright:v1.56.0-noble\npipelines:\n${t("push").length ? `  branches:\n${branches("push").map(b => `    ${q(b)}:\n      - step: &apex\n          name: APEX ${w.id}\n          script: [npm ci, ${q(cmd)}]\n          artifacts: [apex-results/**]`).join("\n")}\n` : ""}${t("pull_request").length ? `  pull-requests:\n    '**':\n      - step:\n          name: APEX ${w.id}\n          script: [npm ci, ${q(cmd)}]\n` : ""}  custom:\n    apex:\n      - step:\n          name: APEX ${w.id}\n          script: [npm ci, ${q(cmd)}]\n`;
    }
  }
}

/** JUnit XML for a workflow run, so any CI shows node-level results. */
export function workflowJunit(r: WorkflowRunResult): string {
  const x = (s: string) => s.replace(/[<>&"']/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]!));
  const nodes = Object.values(r.nodes);
  const cases = nodes.map(n => `  <testcase classname="workflow.${x(r.workflowId)}" name="${x(n.nodeId)} (${n.kind})" time="${((n.durationMs ?? 0) / 1000).toFixed(3)}">${n.status === "failed" ? `<failure message="${x(n.error ?? "failed")}"/>` : n.status === "skipped" || n.status === "cancelled" ? "<skipped/>" : ""}</testcase>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${x(r.workflowId)}" tests="${nodes.length}" failures="${nodes.filter(n => n.status === "failed").length}" skipped="${nodes.filter(n => n.status === "skipped" || n.status === "cancelled").length}" time="${(r.durationMs / 1000).toFixed(3)}">\n${cases.join("\n")}\n</testsuite>\n`;
}
