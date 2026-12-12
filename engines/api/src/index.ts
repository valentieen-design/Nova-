// API adapter v4: HTTP/JSON/GraphQL/form execution, extraction, assertions incl. JSON Schema and OpenAPI contract checks.
// SSRF guard: host allowlist plus a hard block on cloud metadata endpoints and (optionally) private address ranges.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { StepDefinition } from "../../../packages/test-schema/src/index.ts";
import { interpolate, interpolateDeep, type Adapter, type ExecContext } from "../../../packages/runtime-sdk/src/index.ts";
import { validateSchema, responseSchema } from "../../contract/src/index.ts";
import { parsePdf } from "../../pdf/src/index.ts";

/** JSONPath subset: $.a.b[0].c, $.items[*].name, $.items.length */
export function jsonPath(obj: unknown, path: string): unknown {
  if (!path.startsWith("$")) throw new Error(`Invalid path ${path}`);
  const parts = path.slice(1).match(/\.[A-Za-z_$][\w$-]*|\[\d+\]|\[\*\]|\['[^']+'\]/g) ?? [];
  let cur: any[] = [obj]; let multi = false;
  for (const p of parts) {
    const next: any[] = [];
    for (const c of cur) {
      if (c == null) continue;
      if (p === "[*]") { multi = true; if (Array.isArray(c)) next.push(...c); else next.push(...Object.values(c)); }
      else if (p.startsWith("['")) next.push(c[p.slice(2, -2)]);
      else if (p.startsWith("[")) next.push(c[Number(p.slice(1, -1))]);
      else if (p === ".length" && (Array.isArray(c) || typeof c === "string")) next.push(c.length);
      else next.push(c[p.slice(1)]);
    }
    cur = next;
  }
  return multi ? cur : cur[0];
}

const METADATA = new Set(["169.254.169.254", "fd00:ec2::254", "metadata.google.internal", "100.100.100.200"]);
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === "::1" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:127.") || l.startsWith("::ffff:10.") || l.startsWith("::ffff:192.168.");
}

export interface ApiAdapterOptions { allowHosts?: string[]; blockPrivateNetworks?: boolean; openapi?: Record<string, any>; maxBodyBytes?: number; traceparent?: string }

export class ApiAdapter implements Adapter {
  private last?: { status: number; json: unknown; text: string; ms: number; headers: Record<string, string>; method: string; path: string; bytes: Buffer };
  private opts: ApiAdapterOptions;
  readonly log: Array<{ method: string; url: string; status: number; ms: number }> = [];
  constructor(opts: ApiAdapterOptions = {}) { this.opts = opts; }

  private async guard(url: URL) {
    if (!/^https?:$/.test(url.protocol)) throw new Error(`Scheme ${url.protocol} not allowed (SSRF guard)`);
    if (METADATA.has(url.hostname)) throw new Error(`Host ${url.hostname} is a cloud metadata endpoint (SSRF guard)`);
    if (this.opts.allowHosts && !this.opts.allowHosts.includes(url.hostname)) throw new Error(`Host ${url.hostname} not in allowlist (SSRF guard)`);
    if (this.opts.blockPrivateNetworks) {
      const addrs = isIP(url.hostname) ? [url.hostname] : (await lookup(url.hostname, { all: true })).map(a => a.address);
      const bad = addrs.find(a => isPrivateAddress(a) || METADATA.has(a));
      if (bad) throw new Error(`Host ${url.hostname} resolves to private address ${bad} (SSRF guard)`);
    }
  }

  async inspect() { return { network: this.log.slice(-50).map(l => `${l.method} ${l.url} -> ${l.status} ${l.ms}ms`) }; }

  async exec(step: StepDefinition, ctx: ExecContext) {
    if (step.type === "http_request") {
      const req = interpolateDeep(step.request!, ctx.vars);
      const url = new URL(req.url);
      for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
      await this.guard(url);
      let body: string | undefined; const headers: Record<string, string> = { ...(this.opts.traceparent ? { traceparent: this.opts.traceparent } : {}) };
      if (req.graphql) { body = JSON.stringify(req.graphql); headers["content-type"] = "application/json"; }
      else if (req.form) { body = new URLSearchParams(req.form).toString(); headers["content-type"] = "application/x-www-form-urlencoded"; }
      else if (req.body !== undefined) { body = typeof req.body === "string" ? req.body : JSON.stringify(req.body); headers["content-type"] = "application/json"; }
      const method = req.graphql ? "POST" : req.method;
      const t0 = performance.now();
      const res = await fetch(url, { method, headers: { ...headers, ...(req.headers ?? {}) }, body, redirect: "manual", signal: AbortSignal.timeout(step.timeoutMs ?? 10000) });
      const bytes = Buffer.from(await res.arrayBuffer()); const ms = performance.now() - t0;
      if (bytes.length > (this.opts.maxBodyBytes ?? 20_000_000)) throw new Error("Response body exceeds limit");
      const text = bytes.toString("utf8");
      let json: unknown; try { json = JSON.parse(text); } catch { json = undefined; }
      this.last = { status: res.status, json, text, ms, headers: Object.fromEntries(res.headers), method, path: url.pathname, bytes };
      this.log.push({ method, url: ctx.redactor.redact(url.toString()), status: res.status, ms: Math.round(ms) });
      if (req.graphql && (json as any)?.errors?.length) ctx.vars["graphql_errors"] = JSON.stringify((json as any).errors);
      for (const e of step.extract ?? []) {
        const v = e.path.startsWith("header:") ? res.headers.get(e.path.slice(7)) ?? undefined : jsonPath(json, e.path);
        if (v === undefined) throw new Error(`Extract ${e.name}: ${e.path} not found`);
        ctx.vars[e.name] = typeof v === "string" ? v : JSON.stringify(v);
        if (e.secret) ctx.redactor.track(String(ctx.vars[e.name]));   // extracted credentials never leave the runner
      }
      return { status: "passed" as const, evidence: [], message: ctx.redactor.redact(`${method} ${url.pathname} -> ${res.status} in ${ms.toFixed(0)}ms`) };
    }
    if (step.type === "pdf_check") {
      const url = new URL(interpolate(step.target, ctx.vars)!); await this.guard(url);
      const info = parsePdf(Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(step.timeoutMs ?? 10000) })).arrayBuffer()));
      const a = step.assertion!;
      const passed = a.kind === "pdf_page_count" ? info.pages === a.expected : info.text.includes(String(interpolate(String(a.expected), ctx.vars)));
      const msg = `pdf pages=${info.pages} chars=${info.text.length}`;
      ctx.assertions.push({ stepId: step.id, kind: a.kind, passed, message: msg, mandatory: step.severity !== "minor" });
      return { status: passed ? "passed" as const : "failed" as const, evidence: [], message: msg };
    }
    if (step.type === "assert") {
      const a = step.assertion!; const r = this.last;
      if (!r) throw new Error("No response to assert against");
      const exp = typeof a.expected === "string" ? interpolate(a.expected, ctx.vars) : a.expected;
      let passed = false; let msg = "";
      switch (a.kind) {
        case "status": passed = Array.isArray(exp) ? exp.includes(r.status) : r.status === exp; msg = `status=${r.status}`; break;
        case "json_path": { const v = jsonPath(r.json, a.path!); passed = JSON.stringify(v) === JSON.stringify(exp); msg = `${a.path}=${JSON.stringify(v)}`; break; }
        case "json_path_exists": { const v = jsonPath(r.json, a.path!); passed = v !== undefined && !(Array.isArray(v) && v.length === 0); msg = `${a.path} ${passed ? "exists" : "missing"}`; break; }
        case "response_time_lt": passed = r.ms < Number(exp); msg = `time=${r.ms.toFixed(0)}ms`; break;
        case "header": { const v = r.headers[(a.header ?? a.path ?? "").toLowerCase()]; passed = exp === undefined ? v !== undefined : v === exp || (typeof exp === "string" && !!v?.includes(exp)); msg = `${a.header}=${v}`; break; }
        case "body_contains": passed = r.text.includes(String(exp)); msg = `body ${passed ? "contains" : "lacks"} '${String(exp).slice(0, 40)}'`; break;
        case "json_schema": {
          let schema = a.schema as Record<string, any> | undefined;
          if (!schema && this.opts.openapi) schema = responseSchema(this.opts.openapi, r.method, r.path, r.status);   // contract from OpenAPI
          if (!schema) { passed = false; msg = `no schema for ${r.method} ${r.path} ${r.status}`; break; }
          const errs = validateSchema(r.json, schema, a.schema ? schema : this.opts.openapi);
          passed = errs.length === 0; msg = passed ? "schema valid" : errs.slice(0, 5).map(e => `${e.path} ${e.message}`).join("; ");
          break;
        }
        default: throw new Error(`API adapter does not implement assertion '${a.kind}'`);
      }
      ctx.assertions.push({ stepId: step.id, kind: a.kind, passed, message: ctx.redactor.redact(msg), mandatory: step.severity !== "minor" });
      return { status: passed ? "passed" as const : "failed" as const, evidence: [], message: ctx.redactor.redact(msg) };
    }
    throw new Error(`API adapter does not implement '${step.type}'`);
  }
}
