// Results analytics: declared-formula metrics with numerator/denominator, trends and release coverage.
import type { RunResult } from "../../../packages/runtime-sdk/src/index.ts";

export interface Metric { name: string; value: number; numerator: number; denominator: number; formula: string }
export interface StoredRun { testId: string; at: string; result: RunResult }

export function summarize(runs: StoredRun[]): Metric[] {
  const n = runs.length; const pass = runs.filter(r => r.result.status === "passed").length;
  const steps = runs.flatMap(r => r.result.steps); const healed = steps.filter(s => s.healed).length;
  const durs = runs.map(r => r.result.durationMs).sort((a, b) => a - b);
  const p = (q: number) => durs.length ? durs[Math.min(durs.length - 1, Math.ceil(q * durs.length) - 1)] : 0;
  return [
    { name: "pass_rate", value: n ? pass / n : 0, numerator: pass, denominator: n, formula: "passed runs / all runs" },
    { name: "heal_rate", value: steps.length ? healed / steps.length : 0, numerator: healed, denominator: steps.length, formula: "healed steps / executed steps" },
    { name: "p50_duration_ms", value: p(0.5), numerator: p(0.5), denominator: 1, formula: "median run duration" },
    { name: "p95_duration_ms", value: p(0.95), numerator: p(0.95), denominator: 1, formula: "95th percentile run duration" },
  ];
}

/** Daily pass-rate trend for dashboards. */
export function trend(runs: StoredRun[]): Array<{ day: string; runs: number; passRate: number }> {
  const by = new Map<string, StoredRun[]>();
  for (const r of runs) { const d = r.at.slice(0, 10); (by.get(d) ?? by.set(d, []).get(d)!).push(r); }
  return [...by].sort().map(([day, rs]) => ({ day, runs: rs.length, passRate: rs.filter(r => r.result.status === "passed").length / rs.length }));
}

/** Release coverage: share of tests in scope with at least one run on the release build, and how many passed. */
export function releaseCoverage(scope: string[], runs: StoredRun[]): { covered: number; passed: number; total: number; missing: string[] } {
  const latest = new Map<string, StoredRun>(); for (const r of runs) if (!latest.has(r.testId) || latest.get(r.testId)!.at < r.at) latest.set(r.testId, r);
  const missing = scope.filter(t => !latest.has(t));
  return { covered: scope.length - missing.length, passed: scope.filter(t => latest.get(t)?.result.status === "passed").length, total: scope.length, missing };
}
