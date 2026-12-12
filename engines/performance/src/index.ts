// Performance engine: (1) browser web-vitals collector; (2) HTTP load generator with VU ramp, percentiles and thresholds.

/** Runs in the page. Navigation timing + LCP + CLS via PerformanceObserver buffered entries. */
export const WEB_VITALS_JS = () => new Promise<Record<string, number>>(resolve => {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const out: Record<string, number> = {};
  if (nav) { out.ttfb = nav.responseStart; out.dcl = nav.domContentLoadedEventEnd; out.load = nav.loadEventEnd; out.transferBytes = nav.transferSize; }
  const fcp = performance.getEntriesByName("first-contentful-paint")[0]; if (fcp) out.fcp = fcp.startTime;
  let cls = 0; let lcp = 0;
  try { new PerformanceObserver(l => { for (const e of l.getEntries() as any[]) if (!e.hadRecentInput) cls += e.value; }).observe({ type: "layout-shift", buffered: true }); } catch {}
  try { new PerformanceObserver(l => { const es = l.getEntries(); lcp = es[es.length - 1]?.startTime ?? lcp; }).observe({ type: "largest-contentful-paint", buffered: true }); } catch {}
  setTimeout(() => { out.cls = +cls.toFixed(4); if (lcp) out.lcp = lcp; out.resources = performance.getEntriesByType("resource").length; resolve(out); }, 250);
});

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export interface LoadProfile { url: string; method?: string; headers?: Record<string, string>; body?: unknown; vus: number; durationMs: number; rampMs?: number; thinkMs?: number; timeoutMs?: number }
export interface LoadThresholds { p95Ms?: number; p99Ms?: number; errorRate?: number; minRps?: number }
export interface LoadReport { requests: number; errors: number; errorRate: number; rps: number; p50: number; p90: number; p95: number; p99: number; max: number; statusCounts: Record<string, number>; breaches: string[]; passed: boolean; timeline: Array<{ second: number; requests: number; p95: number }> }

export async function loadTest(p: LoadProfile, th: LoadThresholds = {}): Promise<LoadReport> {
  const lat: number[] = []; const status: Record<string, number> = {}; let errors = 0;
  const per = new Map<number, number[]>();
  const t0 = performance.now(); const end = t0 + p.durationMs;
  const vu = async (i: number) => {
    const start = t0 + ((p.rampMs ?? 0) * i) / Math.max(1, p.vus);   // linear ramp-up
    while (performance.now() < start) await new Promise(r => setTimeout(r, 5));
    while (performance.now() < end) {
      const s = performance.now();
      try {
        const res = await fetch(p.url, { method: p.method ?? "GET", headers: { "content-type": "application/json", ...(p.headers ?? {}) }, body: p.body === undefined ? undefined : JSON.stringify(p.body), signal: AbortSignal.timeout(p.timeoutMs ?? 10000) });
        await res.arrayBuffer();
        status[res.status] = (status[res.status] ?? 0) + 1; if (res.status >= 400) errors++;
      } catch { status["network_error"] = (status["network_error"] ?? 0) + 1; errors++; }
      const d = performance.now() - s; lat.push(d);
      const sec = Math.floor((s - t0) / 1000); (per.get(sec) ?? per.set(sec, []).get(sec)!).push(d);
      if (p.thinkMs) await new Promise(r => setTimeout(r, p.thinkMs));
    }
  };
  await Promise.all(Array.from({ length: p.vus }, (_, i) => vu(i)));
  const elapsed = (performance.now() - t0) / 1000; const sorted = [...lat].sort((a, b) => a - b);
  const r = { requests: lat.length, errors, errorRate: lat.length ? errors / lat.length : 1, rps: lat.length / elapsed,
    p50: percentile(sorted, 50), p90: percentile(sorted, 90), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: sorted.at(-1) ?? 0, statusCounts: status,
    timeline: [...per].sort((a, b) => a[0] - b[0]).map(([second, v]) => ({ second, requests: v.length, p95: +percentile(v.sort((a, b) => a - b), 95).toFixed(1) })) };
  const breaches: string[] = [];
  if (th.p95Ms !== undefined && r.p95 > th.p95Ms) breaches.push(`p95 ${r.p95.toFixed(1)}ms > ${th.p95Ms}ms`);
  if (th.p99Ms !== undefined && r.p99 > th.p99Ms) breaches.push(`p99 ${r.p99.toFixed(1)}ms > ${th.p99Ms}ms`);
  if (th.errorRate !== undefined && r.errorRate > th.errorRate) breaches.push(`error rate ${(r.errorRate * 100).toFixed(2)}% > ${(th.errorRate * 100).toFixed(2)}%`);
  if (th.minRps !== undefined && r.rps < th.minRps) breaches.push(`rps ${r.rps.toFixed(1)} < ${th.minRps}`);
  return { ...r, breaches, passed: breaches.length === 0 };
}

/** v5: reuse a functional test as a load scenario. Each virtual user replays the whole DSL test (with a fresh adapter and
 *  optional dataset row), so assertions keep running under load. SLAs: flow duration p95, test failure rate, error rate. */
import type { TestDefinition } from "../../../packages/test-schema/src/index.ts";
import { runTest, type Adapter } from "../../../packages/runtime-sdk/src/index.ts";
export interface FlowLoadOptions { vus: number; durationMs: number; rampMs?: number; env?: Record<string, string>; rows?: Array<Record<string, string>>; maxIterations?: number }
export interface FlowSla { flowP95Ms?: number; failureRate?: number; stepP95Ms?: Record<string, number> }
export interface FlowLoadReport { iterations: number; passed: number; failed: number; failureRate: number; flowP50: number; flowP95: number; flowP99: number; perStepP95: Record<string, number>; failures: Record<string, number>; breaches: string[]; passedSla: boolean }
export async function loadFromTest(def: TestDefinition, makeAdapter: () => Adapter, o: FlowLoadOptions, sla: FlowSla = {}): Promise<FlowLoadReport> {
  const durs: number[] = []; const steps = new Map<string, number[]>(); const failures: Record<string, number> = {}; let passed = 0, failed = 0, it = 0;
  const t0 = performance.now(); const end = t0 + o.durationMs;
  const vu = async (i: number) => {
    const start = t0 + ((o.rampMs ?? 0) * i) / Math.max(1, o.vus); while (performance.now() < start) await new Promise(r => setTimeout(r, 5));
    while (performance.now() < end && it < (o.maxIterations ?? Infinity)) {
      const row = o.rows?.length ? o.rows[it % o.rows.length] : undefined; it++;
      const r = await runTest(def, makeAdapter(), { env: o.env, datasetRow: row, runNamespace: `load-${i}-${it}` });
      durs.push(r.durationMs);
      for (const s of r.steps) if (s.status === "passed") (steps.get(s.stepId) ?? steps.set(s.stepId, []).get(s.stepId)!).push(s.durationMs);
      if (r.status === "passed") passed++; else { failed++; const f = r.steps.find(s => s.status === "failed" || s.status === "error"); const k = `${f?.stepId ?? "?"}: ${(f?.message ?? r.status).slice(0, 80)}`; failures[k] = (failures[k] ?? 0) + 1; }
    }
  };
  await Promise.all(Array.from({ length: o.vus }, (_, i) => vu(i)));
  const s = [...durs].sort((a, b) => a - b);
  const perStepP95 = Object.fromEntries([...steps].map(([k, v]) => [k, +percentile(v.sort((a, b) => a - b), 95).toFixed(1)]));
  const n = passed + failed; const failureRate = n ? failed / n : 1;
  const breaches: string[] = [];
  if (sla.flowP95Ms !== undefined && percentile(s, 95) > sla.flowP95Ms) breaches.push(`flow p95 ${percentile(s, 95).toFixed(0)}ms > ${sla.flowP95Ms}ms`);
  if (sla.failureRate !== undefined && failureRate > sla.failureRate) breaches.push(`test failure rate ${(failureRate * 100).toFixed(1)}% > ${(sla.failureRate * 100).toFixed(1)}%`);
  for (const [k, lim] of Object.entries(sla.stepP95Ms ?? {})) if ((perStepP95[k] ?? Infinity) > lim) breaches.push(`step ${k} p95 ${perStepP95[k] ?? "n/a"}ms > ${lim}ms`);
  if (n === 0) breaches.push("no iterations completed");
  return { iterations: n, passed, failed, failureRate, flowP50: percentile(s, 50), flowP95: percentile(s, 95), flowP99: percentile(s, 99), perStepP95, failures, breaches, passedSla: breaches.length === 0 };
}
