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

/** v5 composite quality score per test, with every component and formula exposed.
 *  passRate = passed / runs; stability = 1 - flips / (runs - 1); reliability = 1 - (error + healed-without-review) / runs.
 *  score = round(100 * (0.5 passRate + 0.3 stability + 0.2 reliability)). Status: healthy >= 85, watch >= 60, else at_risk. */
export interface QualityScore { testId: string; runs: number; passRate: number; stability: number; reliability: number; score: number; status: "healthy" | "watch" | "at_risk" | "insufficient_data"; formula: string }
export function qualityScores(runs: StoredRun[], minRuns = 3): QualityScore[] {
  const by = new Map<string, StoredRun[]>(); for (const r of runs) (by.get(r.testId) ?? by.set(r.testId, []).get(r.testId)!).push(r);
  const formula = "100*(0.5*passRate + 0.3*stability + 0.2*reliability)";
  return [...by.entries()].map(([testId, rs]) => {
    const s = rs.sort((a, b) => a.at.localeCompare(b.at)).map(r => r.result);
    const n = s.length; const pass = s.filter(r => r.status === "passed").length;
    const flips = s.slice(1).filter((r, i) => (r.status === "passed") !== (s[i].status === "passed")).length;
    const unreliable = s.filter(r => r.status === "error" || r.steps.some(x => x.healed)).length;
    const passRate = pass / n, stability = n > 1 ? 1 - flips / (n - 1) : 1, reliability = 1 - unreliable / n;
    const score = Math.round(100 * (0.5 * passRate + 0.3 * stability + 0.2 * reliability));
    const status = n < minRuns ? "insufficient_data" : score >= 85 ? "healthy" : score >= 60 ? "watch" : "at_risk";
    return { testId, runs: n, passRate: +passRate.toFixed(3), stability: +stability.toFixed(3), reliability: +reliability.toFixed(3), score, status, formula } as QualityScore;
  }).sort((a, b) => a.score - b.score);
}
