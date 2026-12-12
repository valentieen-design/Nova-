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
import { classify } from "../../../engines/flake-intel/src/index.ts";

export type Scope = "read" | "write" | "run" | "approve" | "admin";
interface ApiKey { id: string; name: string; hash: string; scopes: Scope[]; workspaceId: string | null; createdAt: string }
interface TestVersion { id: string; testId: string; version: number; contentHash: string; definition: TestDefinition; createdAt: string; createdBy: string; authoredByAgent: boolean }
interface RunEvent { seq: number; type: string; at: string; data: unknown }
interface RunRecord { id: string; testId: string; versionId: string; state: string; result?: RunResult; events: RunEvent[]; createdAt: string; env: Record<string, string>; abort: AbortController; history: unknown[]; classification?: unknown }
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
}

class HttpError extends Error { status: number; code: string; details?: unknown; retryable: boolean; constructor(status: number, code: string, message: string, details?: unknown, retryable = false) { super(message); this.status = status; this.code = code; this.details = details; this.retryable = retryable; } }

export interface CoreApiOptions { adapterFor: (def: TestDefinition, runId: string) => Adapter; bootstrapKey?: string; rateLimitPerMin?: number; webRoot?: string; repo?: MemoryRepo }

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
    const run: RunRecord = { id: "run_" + randomUUID().slice(0, 12), testId, versionId: v.id, state: "CREATED", events: [], createdAt: new Date().toISOString(), env, abort: new AbortController(), history: [] };
    repo.runs.set(run.id, run);
    const sm = new RunMachine({ testVersionId: v.id, environmentSnapshotId: "env_" + createHash("sha256").update(JSON.stringify(Object.keys(env).sort())).digest("hex").slice(0, 12), runnerImage: "apex-runner@local" });
    const move = (to: any) => { sm.transition(to); run.state = to; emit(run, "run.state", { state: to }); };
    audit(actor, "run.created", run.id, { testId, versionId: v.id });
    queueMicrotask(async () => {
      try {
        move("VALIDATING"); move("QUEUED"); move("ADMITTED"); move("PROVISIONING"); move("RUNNING");
        const result = await runTest(v.definition, o.adapterFor(v.definition, run.id), { env, signal: run.abort.signal, onStep: (s: StepResult) => emit(run, "step.completed", s) });
        run.result = result;
        if (result.status === "cancelled") { run.state = "CANCELLED"; emit(run, "run.cancelled", { status: "cancelled" }); return; }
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
      }
    });
    return run;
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
      const existing = repo.versions.get(def.test.id) ?? [];
      if (existing.at(-1)?.contentHash === rep.contentHash) return [200, existing.at(-1)];          // identical content: no new version
      const v: TestVersion = { id: "tv_" + randomUUID().slice(0, 10), testId: def.test.id, version: existing.length + 1, contentHash: rep.contentHash, definition: Object.freeze(structuredClone(def)) as TestDefinition, createdAt: new Date().toISOString(), createdBy: key.id, authoredByAgent: req.headers["x-apex-agent-task"] !== undefined };
      repo.versions.set(def.test.id, [...existing, v]);
      repo.tests.set(def.test.id, { id: def.test.id, name: def.test.name, type: def.test.type, latestVersion: v.version, tags: def.test.tags ?? [], createdAt: repo.tests.get(def.test.id)?.createdAt ?? v.createdAt });
      audit(key.id, "test.version.created", v.id, { testId: def.test.id, version: v.version, contentHash: v.contentHash });
      return [201, v];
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
  ];

  const server: Server = createServer(async (req, res) => {
    const cid = (req.headers["x-correlation-id"] as string) ?? randomUUID();
    res.setHeader("x-correlation-id", cid);
    res.setHeader("x-content-type-options", "nosniff"); res.setHeader("referrer-policy", "no-referrer"); res.setHeader("x-frame-options", "DENY");
    const url = new URL(req.url!, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/v1/health") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ status: "ok", version: "4.0.0-alpha.1" })); }
      if (req.method === "GET" && !url.pathname.startsWith("/v1/")) {                 // web UI
        const f = url.pathname === "/" ? "index.html" : url.pathname.slice(1).replace(/\.\.+/g, "");
        const p = join(webRoot, f);
        if (!existsSync(p) || !p.startsWith(webRoot)) throw new HttpError(404, "not_found", "Not found");
        res.writeHead(200, { "content-type": MIME[extname(p)] ?? "application/octet-stream", "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
        return res.end(readFileSync(p));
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
  return { server, repo, bootstrapKey: bootstrap, listen: (port = 0) => new Promise<string>(r => server.listen(port, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as any).port}`))) };
}
