// core-api: the control-plane HTTP API (OpenAPI contracts/openapi/apex.v1.yaml) plus the web UI host.
// Modular monolith over a repository interface. This build ships the in-memory repository; the PostgreSQL repository
// targets database/migrations (DESIGNED). Security: scoped API keys (sha256-hashed), per-key rate limit,
// Idempotency-Key replay, correlation ids, uniform error envelope, tamper-evident audit chain.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createHash, randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import type { TestDefinition } from "../../../packages/test-schema/src/index.ts";
import { validate } from "../../../packages/dsl-validator/src/index.ts";
import { runTest, type Adapter, type RunResult, type StepResult } from "../../../packages/runtime-sdk/src/index.ts";
import { Run as RunMachine } from "../../../packages/run-state-machine/src/index.ts";
import { analyseImpact } from "../../impact-analysis/src/index.ts";
import { evaluateGate, type GatePolicy } from "../../quality-policy/src/index.ts";
import { AuditChain } from "../../audit-compliance/src/index.ts";
import { summarize, trend } from "../../results-analytics/src/index.ts";
import { proposeFixes } from "../../../engines/auto-fix/src/index.ts";
import { classify, triage, issuePayloads } from "../../../engines/flake-intel/src/index.ts";
import { validateWorkflow, runWorkflow, toCi, verifyWebhookBody, WorkflowScheduler, workflowJunit, NODE_KINDS, type WorkflowDefinition, type WorkflowRunResult, type WorkflowEvent, type CiTarget } from "../../workflow-engine/src/index.ts";
import { compileIntent } from "../../../engines/authoring/src/index.ts";
import { qualityScores } from "../../results-analytics/src/index.ts";
import { traceabilityMatrix, type Requirement } from "../../test-management/src/index.ts";
import { AgentGateway, DEFAULT_POLICY as DEFAULT_GUARDRAILS, type GuardrailPolicy, type ActionRequest } from "../../agent-orchestrator/src/index.ts";
import { STEP_REGISTRY, ASSERTION_KINDS } from "../../../packages/test-schema/src/index.ts";

export type Scope = "read" | "write" | "run" | "approve" | "admin";
interface ApiKey { id: string; name: string; hash: string; scopes: Scope[]; workspaceId: string | null; createdAt: string }
interface TestVersion { id: string; testId: string; version: number; contentHash: string; definition: TestDefinition; createdAt: string; createdBy: string; authoredByAgent: boolean }
interface RunEvent { seq: number; type: string; at: string; data: unknown }
interface RunRecord { id: string; testId: string; versionId: string; state: string; result?: RunResult; events: RunEvent[]; createdAt: string; env: Record<string, string>; abort: AbortController; history: unknown[]; classification?: unknown; done: Promise<void> }
interface WorkflowRecord { id: string; version: number; definition: WorkflowDefinition; webhookSecretHash?: string; webhookSecret?: string; createdAt: string; updatedAt: string; createdBy: string }
interface WorkflowRunRecord { id: string; workflowId: string; version: number; status: "running" | "succeeded" | "failed" | "cancelled"; trigger: string; startedBy: string; createdAt: string; events: RunEvent[]; result?: WorkflowRunResult; abort: AbortController; pendingApprovals: Map<string, { resolve: (d: { approved: boolean; by: string; comment?: string }) => void; message: string }> }
interface HealReview { id: string; runId: string; testId: string; stepId: string; healed: unknown; status: "pending" | "approved" | "rejected"; decidedBy?: string; decidedAt?: string }

export class MemoryRepo {
  workspaces = new Map<string, { id: string; name: string; defaultBranch: string; createdAt: string }>();
  applications = new Map<string, { id: string; workspaceId: string; name: string; createdAt: string }>();
  environments = new Map<string, { id: string; applicationId: string; name: string; variables: Record<string, string>; production: boolean }>();
  tests = new Map<string, { id: string; name: string; type: string; latestVersion: number; tags: string[]; createdAt: string }>();
  versions = new Map<string, TestVersion[]>();
  runs = new Map<string, RunRecord>();
  heals = new Map<string, HealReview>();
  gates = new Map<string, GatePolicy>();
  keys = new Map<string, ApiKey>();
  audit = new AuditChain();
  workflows = new Map<string, WorkflowRecord>();
  workflowRuns = new Map<string, WorkflowRunRecord>();
  requirements = new Map<string, Requirement>();
  guardrails: GuardrailPolicy = DEFAULT_GUARDRAILS;
}

class HttpError extends Error { status: number; code: string; details?: unknown; retryable: boolean; constructor(status: number, code: string, message: string, details?: unknown, retryable = false) { super(message); this.status = status; this.code = code; this.details = details; this.retryable = retryable; } }

export interface CoreApiOptions { adapterFor: (def: TestDefinition, runId: string) => Adapter; bootstrapKey?: string; rateLimitPerMin?: number; webRoot?: string; repo?: MemoryRepo; httpAllowHosts?: string[]; schedulerIntervalMs?: number; publicUrl?: string }

const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };

export function createCoreApi(o: CoreApiOptions) {
  const repo = o.repo ?? new MemoryRepo();
  const webRoot = o.webRoot ?? new URL("../../../apps/web/public/", import.meta.url).pathname;
  const idem = new Map<string, { status: number; body: unknown }>();
  const buckets = new Map<string, { tokens: number; at: number }>();
  const listeners = new Map<string, Set<ServerResponse>>();
  const bootstrap = o.bootstrapKey ?? "apex_" + randomBytes(18).toString("hex");
  repo.keys.set("key_bootstrap", { id: "key_bootstrap", name: "bootstrap admin", hash: hashKey(bootstrap), scopes: ["read", "write", "run", "approve", "admin"], workspaceId: null, createdAt: new Date().toISOString() });

  const audit = (actor: string, action: string, resource: string, details?: Record<string, unknown>) => repo.audit.append({ actor, action, resource, details });

  const auth = (req: IncomingMessage): ApiKey => {
    const k = (req.headers["x-api-key"] as string) ?? (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined);
    if (!k) throw new HttpError(401, "unauthenticated", "Missing X-Api-Key or Bearer token");
    const h = Buffer.from(hashKey(k));
    for (const key of repo.keys.values()) { const kh = Buffer.from(key.hash); if (kh.length === h.length && timingSafeEqual(kh, h)) return key; }
    throw new HttpError(401, "unauthenticated", "Unknown API key");
  };
  const need = (key: ApiKey, s: Scope) => { if (!key.scopes.includes(s) && !key.scopes.includes("admin")) throw new HttpError(403, "forbidden", `Scope '${s}' required`); };
  const limit = (key: ApiKey) => {
    const cap = o.rateLimitPerMin ?? 600; const now = Date.now(); const b = buckets.get(key.id) ?? { tokens: cap, at: now };
    b.tokens = Math.min(cap, b.tokens + ((now - b.at) / 60000) * cap); b.at = now;
    if (b.tokens < 1) throw new HttpError(429, "rate_limited", "Rate limit exceeded", undefined, true);
    b.tokens -= 1; buckets.set(key.id, b);
  };
  const body = async (req: IncomingMessage): Promise<any> => {
    let s = ""; for await (const c of req) { s += c; if (s.length > 5_000_000) throw new HttpError(413, "payload_too_large", "Body exceeds 5 MB"); }
    if (!s) return {}; try { return JSON.parse(s); } catch { throw new HttpError(400, "invalid_json", "Request body is not valid JSON"); }
  };

  const emit = (run: RunRecord, type: string, data: unknown) => {
    const ev = { seq: run.events.length + 1, type, at: new Date().toISOString(), data }; run.events.push(ev);
    for (const res of listeners.get(run.id) ?? []) res.write(`id: ${ev.seq}\nevent: ${type}\ndata: ${JSON.stringify(ev)}\n\n`);
    if (["run.completed", "run.cancelled"].includes(type)) for (const res of listeners.get(run.id) ?? []) res.end();
  };

  const startRun = (testId: string, env: Record<string, string>, actor: string): RunRecord => {
    const vs = repo.versions.get(testId); if (!vs) throw new HttpError(404, "not_found", `Test ${testId} not found`);
    const v = vs.at(-1)!;
    let finish!: () => void;
    const run: RunRecord = { id: "run_" + randomUUID().slice(0, 12), testId, versionId: v.id, state: "CREATED", events: [], createdAt: new Date().toISOString(), env, abort: new AbortController(), history: [], done: new Promise<void>(r => (finish = r)) };
    repo.runs.set(run.id, run);
    const sm = new RunMachine({ testVersionId: v.id, environmentSnapshotId: "env_" + createHash("sha256").update(JSON.stringify(Object.keys(env).sort())).digest("hex").slice(0, 12), runnerImage: "apex-runner@local" });
    const move = (to: any) => { sm.transition(to); run.state = to; emit(run, "run.state", { state: to }); };
    audit(actor, "run.created", run.id, { testId, versionId: v.id });
    queueMicrotask(async () => {
      try {
        move("VALIDATING"); move("QUEUED"); move("ADMITTED"); move("PROVISIONING"); move("RUNNING");
        const result = await runTest(v.definition, o.adapterFor(v.definition, run.id), { env, signal: run.abort.signal, onStep: (s: StepResult) => emit(run, "step.completed", s) });
        run.result = result;
        if (result.status === "cancelled") { run.state = "CANCELLED"; emit(run, "run.cancelled", { status: "cancelled" }); finish(); return; }
        move("COLLECTING"); move("PROCESSING");
        for (const s of result.steps.filter(s => s.healed && s.status === "passed")) {
          const h: HealReview = { id: "heal_" + randomUUID().slice(0, 10), runId: run.id, testId, stepId: s.stepId, healed: s.healed, status: "pending" };
          repo.heals.set(h.id, h); emit(run, "heal.proposed", h);
        }
        if (result.status !== "passed") {
          const f = result.steps.find(s => s.status === "failed" || s.status === "error");
          run.classification = classify([{ status: result.status === "error" ? "error" : "failed", message: f?.message, stepId: f?.stepId }], [...repo.runs.values()].filter(r => r.testId === testId && r.result).map(r => r.result!.status === "passed" ? "passed" : "failed"));
        }
        move(result.status === "passed" ? "PASSED" : result.status === "error" ? "ERROR" : "FAILED");
        emit(run, "run.completed", { status: result.status, classification: run.classification });
      } catch (e: any) {
        run.state = "ERROR"; emit(run, "run.completed", { status: "error", message: String(e?.message ?? e) });
      } finally { finish(); }
    });
    return run;
  };

  // ---------- workflows ----------
  const wfListeners = new Map<string, Set<ServerResponse>>();
  const wfEmit = (r: WorkflowRunRecord, type: string, data: unknown) => {
    const ev = { seq: r.events.length + 1, type, at: new Date().toISOString(), data }; r.events.push(ev);
    for (const res of wfListeners.get(r.id) ?? []) { res.write(`id: ${ev.seq}\nevent: ${type}\ndata: ${JSON.stringify(ev)}\n\n`); if (type === "workflow.completed") res.end(); }
  };
  const metricsNow = () => { const runs = [...repo.runs.values()].filter(r => r.result).map(r => ({ testId: r.testId, at: r.createdAt, result: r.result! }));
    const m = Object.fromEntries(summarize(runs).map(x => [x.name, x.value])); return { ...m, unreviewed_heals: [...repo.heals.values()].filter(h => h.status === "pending").length }; };
  const startWorkflow = (w: WorkflowRecord, trigger: string, actor: string, inputs: Record<string, unknown> = {}): WorkflowRunRecord => {
    const r: WorkflowRunRecord = { id: "wfr_" + randomUUID().slice(0, 12), workflowId: w.id, version: w.version, status: "running", trigger, startedBy: actor, createdAt: new Date().toISOString(), events: [], abort: new AbortController(), pendingApprovals: new Map() };
    repo.workflowRuns.set(r.id, r); audit(actor, "workflow.run.started", r.id, { workflowId: w.id, version: w.version, trigger });
    const runOne = async (testId: string, env: Record<string, string>) => { const tr = startRun(testId, env, `workflow:${r.id}`); await tr.done; return tr; };
    queueMicrotask(async () => {
      try {
        r.result = await runWorkflow(w.definition, { inputs, signal: r.abort.signal, httpAllowHosts: o.httpAllowHosts ?? [],
          onEvent: (e: WorkflowEvent) => wfEmit(r, e.type, { nodeId: e.nodeId, ...(e.data as object ?? {}) }),
          approvals: (nodeId, cfg) => new Promise(resolve => { r.pendingApprovals.set(nodeId, { resolve, message: String(cfg.message ?? "Approval required") }); }),
          handlers: {
            run_test: async c => { const tr = await runOne(String(c.testId), (c.env as Record<string, string>) ?? {});
              return { ok: tr.result?.status === "passed", outputs: { runId: tr.id, status: tr.result?.status ?? tr.state.toLowerCase(), durationMs: tr.result?.durationMs }, error: tr.result?.status === "passed" ? undefined : `Test ${c.testId} ${tr.result?.status ?? tr.state}` }; },
            run_plan: async c => { const ids = (c.testIds as string[] | undefined) ?? []; if (!ids.length) return { ok: false, error: "run_plan needs config.testIds[]" };
              const rs = await Promise.all(ids.map(id => runOne(id, (c.env as Record<string, string>) ?? {}))); const passed = rs.filter(x => x.result?.status === "passed").length;
              return { ok: passed === rs.length, outputs: { passed, total: rs.length, passRate: rs.length ? passed / rs.length : 0, runs: rs.map(x => ({ testId: x.testId, runId: x.id, status: x.result?.status })) }, error: passed === rs.length ? undefined : `${rs.length - passed}/${rs.length} tests failed` }; },
            gate: async c => { const g = repo.gates.get(String(c.policyId)); if (!g) return { ok: false, error: `Gate policy ${c.policyId} not found` };
              const metrics = { ...metricsNow(), ...((c.metrics as Record<string, number>) ?? {}) }; const d = evaluateGate(g, metrics); audit(`workflow:${r.id}`, "quality_gate.evaluated", g.id, { decision: d.decision });
              return { ok: d.decision !== "block", outputs: d as unknown as Record<string, unknown>, error: d.decision === "block" ? "Quality gate blocked" : undefined }; },
            impact: async c => { const g = (c.graph ?? inputs.graph) as any; const files = (c.changedFiles ?? inputs.changedFiles ?? []) as string[];
              if (!g) return { ok: false, error: "impact needs a graph (config.graph or inputs.graph)" };
              const a = analyseImpact(files, g.edges, new Map(Object.entries(g.tests)), Number(c.budgetMs ?? Infinity)); return { ok: true, outputs: { testIds: a.impacted.map(i => i.testId), uncovered: a.uncovered, impacted: a.impacted } }; },
            notify: async c => { audit(`workflow:${r.id}`, "notification.queued", String(c.channel), { text: String(c.text ?? "").slice(0, 200) }); return { ok: true, outputs: { channel: c.channel, queued: true, text: c.text } }; },
          } });
        r.status = r.result.status;
      } catch (e: any) { r.status = "failed"; wfEmit(r, "workflow.completed", { status: "failed", error: String(e?.message ?? e) }); }
      audit(actor, "workflow.run.completed", r.id, { status: r.status });
    });
    return r;
  };
  const publicWfRun = (r: WorkflowRunRecord) => ({ id: r.id, workflowId: r.workflowId, version: r.version, status: r.status, trigger: r.trigger, startedBy: r.startedBy, createdAt: r.createdAt,
    nodes: r.result?.nodes ?? Object.fromEntries(r.events.filter(e => e.type === "node.completed" || e.type === "node.started" || e.type === "node.waiting_approval").map(e => [(e.data as any).nodeId, { status: e.type === "node.started" ? "running" : e.type === "node.waiting_approval" ? "waiting_approval" : (e.data as any).status }])),
    pendingApprovals: [...r.pendingApprovals.entries()].map(([nodeId, p]) => ({ nodeId, message: p.message })), durationMs: r.result?.durationMs });
  const scheduler = new WorkflowScheduler((w, t) => { const rec = repo.workflows.get(w.id); if (rec) startWorkflow(rec, `schedule:${t.cron}`, "scheduler"); });
  const syncScheduler = () => { scheduler.workflows = [...repo.workflows.values()].map(w => w.definition); };
  const timer = setInterval(() => scheduler.tick(new Date()), o.schedulerIntervalMs ?? 30000); timer.unref();
  const gateway = new AgentGateway(async (q: ActionRequest) => {
    if (q.action === "run_test") { const p = q.payload as any; return publicRun(startRun(p.testId, p.env ?? {}, `agent:${q.agentId}`)); }
    if (q.action === "create_test" || q.action === "edit_test" || q.action === "publish_version") { const def = (q.payload as any)?.definition as TestDefinition; const rep2 = validate(def); if (!rep2.valid) throw new HttpError(422, "validation_failed", "Agent test is invalid", rep2); return saveVersion(def, `agent:${q.agentId}`, true); }
    return { recorded: true };
  }, repo.guardrails);
  const saveVersion = (def: TestDefinition, actor: string, byAgent: boolean) => {
    const rep = validate(def); const existing = repo.versions.get(def.test.id) ?? [];
    if (existing.at(-1)?.contentHash === rep.contentHash) return existing.at(-1)!;
    const v: TestVersion = { id: "tv_" + randomUUID().slice(0, 10), testId: def.test.id, version: existing.length + 1, contentHash: rep.contentHash, definition: Object.freeze(structuredClone(def)) as TestDefinition, createdAt: new Date().toISOString(), createdBy: actor, authoredByAgent: byAgent };
    repo.versions.set(def.test.id, [...existing, v]);
    repo.tests.set(def.test.id, { id: def.test.id, name: def.test.name, type: def.test.type, latestVersion: v.version, tags: def.test.tags ?? [], createdAt: repo.tests.get(def.test.id)?.createdAt ?? v.createdAt });
    audit(actor, "test.version.created", v.id, { testId: def.test.id, version: v.version, contentHash: v.contentHash, authoredByAgent: byAgent });
    return v;
  };

  const publicRun = (r: RunRecord) => ({ id: r.id, testId: r.testId, versionId: r.versionId, state: r.state, createdAt: r.createdAt, status: r.result?.status, durationMs: r.result?.durationMs,
    steps: r.result?.steps, assertions: r.result?.assertions, findings: r.result?.findings, classification: r.classification, eventCount: r.events.length });

  type H = (ctx: { req: IncomingMessage; res: ServerResponse; key: ApiKey; params: string[]; url: URL }) => Promise<[number, unknown] | void>;
  const routes: Array<[string, RegExp, Scope, H]> = [
    ["GET", /^\/v1\/workspaces$/, "read", async () => [200, { items: [...repo.workspaces.values()] }]],
    ["POST", /^\/v1\/workspaces$/, "admin", async ({ req, key }) => { const b = await body(req); if (!b.name) throw new HttpError(422, "validation", "name is required");
      const w = { id: "ws_" + randomUUID().slice(0, 8), name: String(b.name), defaultBranch: "main", createdAt: new Date().toISOString() }; repo.workspaces.set(w.id, w); audit(key.id, "workspace.created", w.id); return [201, w]; }],
    ["GET", /^\/v1\/applications$/, "read", async () => [200, { items: [...repo.applications.values()], nextCursor: null }]],
    ["POST", /^\/v1\/applications$/, "write", async ({ req, key }) => { const b = await body(req); if (!b.name || !b.workspaceId || !repo.workspaces.has(b.workspaceId)) throw new HttpError(422, "validation", "name and an existing workspaceId are required");
      const a = { id: "app_" + randomUUID().slice(0, 8), workspaceId: b.workspaceId, name: String(b.name), createdAt: new Date().toISOString() }; repo.applications.set(a.id, a); audit(key.id, "application.created", a.id); return [201, a]; }],
    ["GET", /^\/v1\/environments$/, "read", async () => [200, { items: [...repo.environments.values()].map(e => ({ ...e, variables: Object.keys(e.variables) })) }]],
    ["POST", /^\/v1\/environments$/, "write", async ({ req, key }) => { const b = await body(req); if (!b.name || !repo.applications.has(b.applicationId)) throw new HttpError(422, "validation", "name and an existing applicationId are required");
      const e = { id: "env_" + randomUUID().slice(0, 8), applicationId: b.applicationId, name: String(b.name), variables: b.variables ?? {}, production: !!b.production }; repo.environments.set(e.id, e); audit(key.id, "environment.created", e.id); return [201, { ...e, variables: Object.keys(e.variables) }]; }],
    ["GET", /^\/v1\/tests$/, "read", async () => [200, { items: [...repo.tests.values()] }]],
    ["POST", /^\/v1\/tests$/, "write", async ({ req, key }) => {
      const def = (await body(req)) as TestDefinition; const rep = validate(def);
      if (!rep.valid) throw new HttpError(422, "validation_failed", "Test definition is invalid", rep);
      const before = repo.versions.get(def.test.id)?.at(-1);
      const v = saveVersion(def, key.id, req.headers["x-apex-agent-task"] !== undefined);
      return [before?.id === v.id ? 200 : 201, v];                                     // identical content: no new version
    }],
    ["GET", /^\/v1\/tests\/([\w.-]+)$/, "read", async ({ params }) => { const t = repo.tests.get(params[0]); if (!t) throw new HttpError(404, "not_found", "Test not found"); return [200, { ...t, latest: repo.versions.get(params[0])!.at(-1) }]; }],
    ["GET", /^\/v1\/tests\/([\w.-]+)\/versions$/, "read", async ({ params }) => [200, { items: (repo.versions.get(params[0]) ?? []).map(({ definition, ...v }) => v) }]],
    ["POST", /^\/v1\/tests\/([\w.-]+)\/validate$/, "read", async ({ req }) => [200, validate(await body(req))]],
    ["POST", /^\/v1\/tests\/([\w.-]+)\/runs$/, "run", async ({ req, key, params }) => { const b = await body(req); const r = startRun(params[0], b.env ?? {}, key.id); return [202, publicRun(r)]; }],
    ["GET", /^\/v1\/runs$/, "read", async ({ url }) => { const t = url.searchParams.get("testId"); return [200, { items: [...repo.runs.values()].filter(r => !t || r.testId === t).reverse().slice(0, 100).map(publicRun) }]; }],
    ["GET", /^\/v1\/runs\/([\w-]+)$/, "read", async ({ params }) => { const r = repo.runs.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Run not found"); return [200, publicRun(r)]; }],
    ["GET", /^\/v1\/runs\/([\w-]+)\/events$/, "read", async ({ req, res, params, url }) => {
      const r = repo.runs.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Run not found");
      const from = Number(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? 0);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const ev of r.events.filter(e => e.seq > from)) res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);   // resumable replay
      if (["PASSED", "FAILED", "ERROR", "CANCELLED"].includes(r.state) && r.events.some(e => e.type === "run.completed" || e.type === "run.cancelled")) { res.end(); return; }
      (listeners.get(r.id) ?? listeners.set(r.id, new Set()).get(r.id)!).add(res);
      req.on("close", () => listeners.get(r.id)?.delete(res));
    }],
    ["POST", /^\/v1\/runs\/([\w-]+)\/cancel$/, "run", async ({ key, params }) => { const r = repo.runs.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Run not found");
      if (!["PASSED", "FAILED", "ERROR", "CANCELLED"].includes(r.state)) { r.abort.abort(); audit(key.id, "run.cancel_requested", r.id); } return [202, publicRun(r)]; }],
    ["POST", /^\/v1\/runs\/([\w-]+)\/auto-fix$/, "write", async ({ params }) => { const r = repo.runs.get(params[0]); if (!r?.result) throw new HttpError(409, "not_ready", "Run has no result yet");
      const v = repo.versions.get(r.testId)!.find(x => x.id === r.versionId)!; const p = proposeFixes(v.definition, r.result); return [200, { ...p, proposed: undefined, proposedDefinition: p.proposed }]; }],
    ["GET", /^\/v1\/heals$/, "read", async ({ url }) => { const s = url.searchParams.get("status"); return [200, { items: [...repo.heals.values()].filter(h => !s || h.status === s) }]; }],
    ["POST", /^\/v1\/heals\/([\w-]+)\/(approve|reject)$/, "approve", async ({ key, params }) => { const h = repo.heals.get(params[0]); if (!h) throw new HttpError(404, "not_found", "Heal not found");
      if (h.status !== "pending") throw new HttpError(409, "already_decided", `Heal already ${h.status}`);
      h.status = params[1] === "approve" ? "approved" : "rejected"; h.decidedBy = key.id; h.decidedAt = new Date().toISOString(); audit(key.id, `heal.${h.status}`, h.id, { runId: h.runId, stepId: h.stepId }); return [200, h]; }],
    ["POST", /^\/v1\/change-validations$/, "run", async ({ req }) => { const b = await body(req); if (!Array.isArray(b.changedFiles) || !b.graph) throw new HttpError(422, "validation", "changedFiles[] and graph are required");
      return [200, analyseImpact(b.changedFiles, b.graph.edges, new Map(Object.entries(b.graph.tests)), b.budgetMs ?? Infinity)]; }],
    ["PUT", /^\/v1\/gates\/([\w-]+)$/, "admin", async ({ req, key, params }) => { const p = await body(req); if (!Array.isArray(p.rules)) throw new HttpError(422, "validation", "rules[] required");
      const prev = repo.gates.get(params[0]); const g = { ...p, id: params[0], version: (prev?.version ?? 0) + 1 }; repo.gates.set(g.id, g); audit(key.id, "policy.changed", g.id, { version: g.version }); return [200, g]; }],
    ["GET", /^\/v1\/gates$/, "read", async () => [200, { items: [...repo.gates.values()] }]],
    ["POST", /^\/v1\/gates\/([\w-]+)\/evaluate$/, "run", async ({ req, key, params }) => { const g = repo.gates.get(params[0]); if (!g) throw new HttpError(404, "not_found", "Gate policy not found");
      const r = evaluateGate(g, (await body(req)).metrics ?? {}); audit(key.id, "quality_gate.evaluated", g.id, { decision: r.decision }); return [200, r]; }],
    ["GET", /^\/v1\/findings$/, "read", async () => [200, { items: [...repo.runs.values()].flatMap(r => (r.result?.findings ?? []).map(f => ({ ...f, runId: r.id, testId: r.testId }))) }]],
    ["GET", /^\/v1\/analytics\/summary$/, "read", async () => { const runs = [...repo.runs.values()].filter(r => r.result).map(r => ({ testId: r.testId, at: r.createdAt, result: r.result! }));
      return [200, { metrics: summarize(runs), trend: trend(runs), pendingHeals: [...repo.heals.values()].filter(h => h.status === "pending").length, tests: repo.tests.size }]; }],
    ["GET", /^\/v1\/audit$/, "admin", async () => [200, { verification: AuditChain.verify(repo.audit.entries), items: repo.audit.entries.slice(-200) }]],
    ["POST", /^\/v1\/api-keys$/, "admin", async ({ req, key }) => { const b = await body(req); const scopes = (b.scopes ?? ["read"]).filter((s: string) => ["read", "write", "run", "approve", "admin"].includes(s));
      const secret = "apex_" + randomBytes(18).toString("hex"); const k: ApiKey = { id: "key_" + randomUUID().slice(0, 8), name: b.name ?? "key", hash: hashKey(secret), scopes, workspaceId: b.workspaceId ?? null, createdAt: new Date().toISOString() };
      repo.keys.set(k.id, k); audit(key.id, "api_key.created", k.id, { scopes }); return [201, { id: k.id, name: k.name, scopes, workspaceId: k.workspaceId, secret }]; }],
    // ---- v5: catalogue for visual builders ----
    ["GET", /^\/v1\/catalog$/, "read", async () => [200, { steps: STEP_REGISTRY, assertions: ASSERTION_KINDS, workflowNodes: NODE_KINDS }]],
    // ---- v5: workflows (CI/CD quality pipelines) ----
    ["GET", /^\/v1\/workflows$/, "read", async () => [200, { items: [...repo.workflows.values()].map(w => ({ id: w.id, name: w.definition.name, version: w.version, nodes: w.definition.nodes.length, triggers: w.definition.triggers.map(t => t.type), updatedAt: w.updatedAt })) }]],
    ["POST", /^\/v1\/workflows\/validate$/, "read", async ({ req }) => [200, validateWorkflow(await body(req))]],
    ["POST", /^\/v1\/workflows$/, "write", async ({ req, key }) => {
      const def = (await body(req)) as WorkflowDefinition; const v = validateWorkflow(def); if (!v.valid) throw new HttpError(422, "validation_failed", "Workflow is invalid", v);
      const prev = repo.workflows.get(def.id); const now = new Date().toISOString();
      const needsHook = def.triggers.some(t => t.type === "webhook"); const secret = needsHook && !prev?.webhookSecret ? "whsec_" + randomBytes(24).toString("hex") : prev?.webhookSecret;
      const rec: WorkflowRecord = { id: def.id, version: (prev?.version ?? 0) + 1, definition: structuredClone(def), webhookSecret: secret, createdAt: prev?.createdAt ?? now, updatedAt: now, createdBy: key.id };
      repo.workflows.set(def.id, rec); syncScheduler(); audit(key.id, "workflow.saved", def.id, { version: rec.version });
      return [prev ? 200 : 201, { id: rec.id, version: rec.version, webhook: needsHook ? { url: `/v1/hooks/workflows/${def.id}`, ...(secret !== prev?.webhookSecret ? { secret } : {}) } : undefined }];
    }],
    ["GET", /^\/v1\/workflows\/([\w.-]+)$/, "read", async ({ params }) => { const w = repo.workflows.get(params[0]); if (!w) throw new HttpError(404, "not_found", "Workflow not found"); return [200, { id: w.id, version: w.version, definition: w.definition, updatedAt: w.updatedAt }]; }],
    ["GET", /^\/v1\/workflows\/([\w.-]+)\/export$/, "read", async ({ params, url, res }) => { const w = repo.workflows.get(params[0]); if (!w) throw new HttpError(404, "not_found", "Workflow not found");
      const target = (url.searchParams.get("target") ?? "github") as CiTarget; if (!["github", "gitlab", "jenkins", "azure", "circleci", "bitbucket"].includes(target)) throw new HttpError(422, "validation", "target must be github|gitlab|jenkins|azure|circleci|bitbucket");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end(toCi(w.definition, target)); }],
    ["POST", /^\/v1\/workflows\/([\w.-]+)\/runs$/, "run", async ({ req, key, params }) => { const w = repo.workflows.get(params[0]); if (!w) throw new HttpError(404, "not_found", "Workflow not found");
      const b = await body(req); return [202, publicWfRun(startWorkflow(w, "manual", key.id, b.inputs ?? {}))]; }],
    ["GET", /^\/v1\/workflow-runs$/, "read", async ({ url }) => { const w = url.searchParams.get("workflowId"); return [200, { items: [...repo.workflowRuns.values()].filter(r => !w || r.workflowId === w).reverse().slice(0, 100).map(publicWfRun) }]; }],
    ["GET", /^\/v1\/workflow-runs\/([\w-]+)$/, "read", async ({ params }) => { const r = repo.workflowRuns.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Workflow run not found"); return [200, publicWfRun(r)]; }],
    ["GET", /^\/v1\/workflow-runs\/([\w-]+)\/junit$/, "read", async ({ params, res }) => { const r = repo.workflowRuns.get(params[0]); if (!r?.result) throw new HttpError(409, "not_ready", "Workflow run has not finished"); res.writeHead(200, { "content-type": "application/xml" }); res.end(workflowJunit(r.result)); }],
    ["GET", /^\/v1\/workflow-runs\/([\w-]+)\/events$/, "read", async ({ req, res, params, url }) => {
      const r = repo.workflowRuns.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Workflow run not found");
      const from = Number(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? 0);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const ev of r.events.filter(e => e.seq > from)) res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      if (r.status !== "running") { res.end(); return; }
      (wfListeners.get(r.id) ?? wfListeners.set(r.id, new Set()).get(r.id)!).add(res); req.on("close", () => wfListeners.get(r.id)?.delete(res));
    }],
    ["POST", /^\/v1\/workflow-runs\/([\w-]+)\/cancel$/, "run", async ({ key, params }) => { const r = repo.workflowRuns.get(params[0]); if (!r) throw new HttpError(404, "not_found", "Workflow run not found");
      if (r.status === "running") { r.abort.abort(); audit(key.id, "workflow.run.cancel_requested", r.id); } return [202, publicWfRun(r)]; }],
    ["POST", /^\/v1\/workflow-runs\/([\w-]+)\/approvals\/([\w.-]+)$/, "approve", async ({ req, key, params }) => {
      const r = repo.workflowRuns.get(params[0]); const p = r?.pendingApprovals.get(params[1]); if (!r || !p) throw new HttpError(404, "not_found", "No pending approval for that node");
      if (r.startedBy === key.id && !key.scopes.includes("admin")) throw new HttpError(403, "separation_of_duties", "The key that started this run cannot approve it");
      const b = await body(req); if (typeof b.approve !== "boolean") throw new HttpError(422, "validation", "approve (boolean) is required");
      r.pendingApprovals.delete(params[1]); p.resolve({ approved: b.approve, by: key.id, comment: b.comment }); audit(key.id, b.approve ? "workflow.approval.granted" : "workflow.approval.rejected", `${r.id}/${params[1]}`, { comment: b.comment });
      return [200, { nodeId: params[1], approved: b.approve, by: key.id }]; }],
    // ---- v5: authoring, triage, quality, traceability ----
    ["POST", /^\/v1\/authoring\/compile$/, "write", async ({ req }) => { const b = await body(req); if (typeof b.text !== "string" || !b.text.trim()) throw new HttpError(422, "validation", "text is required"); return [200, compileIntent(b.text, { name: b.name, type: b.type, id: b.id })]; }],
    ["GET", /^\/v1\/runs\/([\w-]+)\/triage$/, "read", async ({ params, url }) => { const r = repo.runs.get(params[0]); if (!r?.result) throw new HttpError(409, "not_ready", "Run has no result yet");
      const hist = [...repo.runs.values()].filter(x => x.testId === r.testId && x.result && x.id !== r.id).map(x => x.result!.status === "passed" ? "passed" as const : "failed" as const);
      const t = triage(r.result, hist); return [200, { ...t, issues: issuePayloads(t, { project: url.searchParams.get("project") ?? "QA", runUrl: `${o.publicUrl ?? ""}/#/run/${r.id}`, testId: r.testId }) }]; }],
    ["GET", /^\/v1\/analytics\/quality-scores$/, "read", async () => [200, { items: qualityScores([...repo.runs.values()].filter(r => r.result).map(r => ({ testId: r.testId, at: r.createdAt, result: r.result! }))) }]],
    ["GET", /^\/v1\/requirements$/, "read", async () => [200, { items: [...repo.requirements.values()] }]],
    ["POST", /^\/v1\/requirements$/, "write", async ({ req, key }) => { const b = await body(req); if (!b.id || !b.title) throw new HttpError(422, "validation", "id and title are required");
      const q: Requirement = { id: String(b.id), title: String(b.title), source: b.source, priority: b.priority }; repo.requirements.set(q.id, q); audit(key.id, "requirement.saved", q.id); return [201, q]; }],
    ["GET", /^\/v1\/traceability$/, "read", async () => {
      const links = [...repo.versions.values()].map(vs => vs.at(-1)!).map(v => ({ testId: v.testId, requirements: v.definition.test.requirements ?? [] }));
      const runs = [...repo.runs.values()].filter(r => r.result).map(r => ({ testId: r.testId, status: r.result!.status, runId: r.id, at: r.createdAt }));
      return [200, traceabilityMatrix([...repo.requirements.values()], links, runs)]; }],
    // ---- v5: agent guardrails ----
    ["GET", /^\/v1\/guardrails$/, "read", async () => [200, repo.guardrails]],
    ["PUT", /^\/v1\/guardrails$/, "admin", async ({ req, key }) => { const b = await body(req); if (!Array.isArray(b.rules) || b.rules.some((r: any) => !["allow", "approval", "block"].includes(r.decision))) throw new HttpError(422, "validation", "rules[] with decision allow|approval|block required");
      repo.guardrails = { id: "workspace", version: repo.guardrails.version + 1, rules: b.rules }; gateway.policy = repo.guardrails; audit(key.id, "guardrails.changed", "guardrails", { version: repo.guardrails.version }); return [200, repo.guardrails]; }],
    ["POST", /^\/v1\/agent-actions$/, "write", async ({ req, key }) => { const b = await body(req); if (!b.action || !b.agentId) throw new HttpError(422, "validation", "action and agentId are required");
      const p = await gateway.submit({ ...b, summary: String(b.summary ?? b.action) }); audit(key.id, `agent.action.${p.status}`, p.id, { action: b.action, agentId: b.agentId, reason: p.reason }); return [p.status === "blocked" ? 403 : p.status === "pending" ? 202 : 200, p]; }],
    ["GET", /^\/v1\/agent-actions$/, "read", async ({ url }) => { const s = url.searchParams.get("status"); return [200, { items: gateway.log.filter(p => !s || p.status === s).slice(-200).reverse() }]; }],
    ["POST", /^\/v1\/agent-actions\/([\w-]+)\/(approve|reject)$/, "approve", async ({ key, params }) => { const p = await gateway.decideAction(params[0], params[1] === "approve", key.id).catch((e: Error) => { throw e instanceof HttpError ? e : new HttpError(404, "not_found", e.message); });
      audit(key.id, `agent.action.${p.status}`, p.id, { action: p.request.action }); return [200, p]; }],
  ];

  const server: Server = createServer(async (req, res) => {
    const cid = (req.headers["x-correlation-id"] as string) ?? randomUUID();
    res.setHeader("x-correlation-id", cid);
    res.setHeader("x-content-type-options", "nosniff"); res.setHeader("referrer-policy", "no-referrer"); res.setHeader("x-frame-options", "DENY");
    const url = new URL(req.url!, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/v1/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ status: "ok", version: "5.0.0-alpha.1" })); }
      if (req.method === "GET" && !url.pathname.startsWith("/v1/")) {                 // web UI
        const f = url.pathname === "/" ? "index.html" : url.pathname.slice(1).replace(/\.\.+/g, "");
        const p = join(webRoot, f);
        if (!existsSync(p) || !p.startsWith(webRoot)) throw new HttpError(404, "not_found", "Not found");
        res.writeHead(200, { "content-type": MIME[extname(p)] ?? "application/octet-stream", "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
        return res.end(readFileSync(p));
      }
      const hook = /^\/v1\/hooks\/workflows\/([\w.-]+)$/.exec(url.pathname);
      if (hook && req.method === "POST") {                                            // signed inbound trigger (no API key; HMAC + replay window)
        const w = repo.workflows.get(hook[1]); let raw = ""; for await (const c of req) { raw += c; if (raw.length > 1_000_000) throw new HttpError(413, "payload_too_large", "Body exceeds 1 MB"); }
        if (!w?.webhookSecret || !w.definition.triggers.some(t => t.type === "webhook") || !verifyWebhookBody(w.webhookSecret, raw, req.headers["x-apex-signature"] as string)) throw new HttpError(401, "invalid_signature", "Webhook signature missing, invalid or expired");
        let inputs: Record<string, unknown> = {}; try { inputs = raw ? JSON.parse(raw) : {}; } catch { throw new HttpError(400, "invalid_json", "Body is not JSON"); }
        const r = startWorkflow(w, "webhook", "webhook", inputs); res.writeHead(202, { "content-type": "application/json" }); return res.end(JSON.stringify(publicWfRun(r)));
      }
      const match = routes.map(([m, re, scope, h]) => ({ m, scope, h, p: re.exec(url.pathname) })).filter(r => r.p);
      if (!match.length) throw new HttpError(404, "not_found", `No route ${url.pathname}`);
      const route = match.find(r => r.m === req.method); if (!route) throw new HttpError(405, "method_not_allowed", `${req.method} not allowed`);
      const key = auth(req); limit(key); need(key, route.scope);
      const ik = req.headers["idempotency-key"] as string | undefined; const ikey = ik && `${key.id}:${req.method}:${url.pathname}:${ik}`;
      if (ikey && idem.has(ikey)) { const c = idem.get(ikey)!; res.writeHead(c.status, { "content-type": "application/json", "idempotent-replayed": "true" }); return res.end(JSON.stringify(c.body)); }
      const out = await route.h({ req, res, key, params: route.p!.slice(1), url });
      if (!out) return;                                                               // streamed
      if (ikey) idem.set(ikey, { status: out[0], body: out[1] });
      res.writeHead(out[0], { "content-type": "application/json" }); res.end(JSON.stringify(out[1]));
    } catch (e: any) {
      const he = e instanceof HttpError ? e : new HttpError(500, "internal", "Internal error", undefined, true);
      if (!(e instanceof HttpError)) console.error(cid, e);
      if (!res.headersSent) { res.writeHead(he.status, { "content-type": "application/json" }); res.end(JSON.stringify({ code: he.code, message: he.message, retryable: he.retryable, details: he.details, correlationId: cid })); }
    }
  });
  server.on("close", () => clearInterval(timer));
  return { server, repo, scheduler, bootstrapKey: bootstrap, listen: (port = 0) => new Promise<string>(r => server.listen(port, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as any).port}`))) };
}
