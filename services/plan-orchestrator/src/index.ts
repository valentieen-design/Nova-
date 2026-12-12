// Plan orchestrator: plans = ordered stages; tests inside a stage run in parallel under a concurrency cap.
// Supports per-plan environment, credentials override, data-driven expansion, retries with attempt history,
// stage gating (stop on failure) and a cancellation signal. Every attempt is kept as evidence.
import type { TestDefinition } from "../../../packages/test-schema/src/index.ts";
import { runTest, type Adapter, type RunResult, type RunOptions } from "../../../packages/runtime-sdk/src/index.ts";
import { classify, type Classification } from "../../../engines/flake-intel/src/index.ts";

export interface PlanStage { name: string; tests: string[]; continueOnFailure?: boolean }
export interface Plan { id: string; name: string; stages: PlanStage[]; concurrency?: number; retries?: number; environment: Record<string, string>; credentialsOverride?: Record<string, string>; quarantined?: string[] }
export interface TestOutcome { testId: string; stage: string; final: RunResult["status"]; attempts: RunResult[]; datasetRows?: number; classification?: Classification; quarantined: boolean }
export interface PlanResult { planId: string; status: "passed" | "failed" | "cancelled"; stages: Array<{ name: string; status: "passed" | "failed" | "skipped"; outcomes: TestOutcome[] }>; durationMs: number }

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

export async function runPlan(plan: Plan, tests: Map<string, TestDefinition>, makeAdapter: (t: TestDefinition) => Adapter, opts: Omit<RunOptions, "env" | "datasetRow"> & { history?: Map<string, Array<"passed" | "failed">> } = {}): Promise<PlanResult> {
  const t0 = Date.now(); const env = { ...plan.environment, ...(plan.credentialsOverride ?? {}) };
  const stages: PlanResult["stages"] = []; let halted = false;
  for (const st of plan.stages) {
    if (halted || opts.signal?.aborted) { stages.push({ name: st.name, status: "skipped", outcomes: [] }); continue; }
    const outcomes = await pool(st.tests, plan.concurrency ?? 4, async (id): Promise<TestOutcome> => {
      const def = tests.get(id); if (!def) throw new Error(`Plan ${plan.id} references unknown test ${id}`);
      const rows = def.dataset?.rows ?? [undefined];
      const attempts: RunResult[] = []; let final: RunResult["status"] = "passed";
      for (const [ri, row] of rows.entries()) {
        let r: RunResult | undefined;
        for (let a = 0; a <= (plan.retries ?? 0); a++) {
          r = await runTest(def, makeAdapter(def), { ...opts, env, datasetRow: row, runNamespace: `${plan.id}-${id}-${ri}-${a}`.replace(/[^\w-]/g, "") });
          if (row) r.datasetRow = ri;
          attempts.push(r); if (r.status === "passed" || r.status === "cancelled") break;
        }
        if (r!.status !== "passed") final = r!.status === "cancelled" ? "cancelled" : final === "error" ? "error" : r!.status;
      }
      const quarantined = (plan.quarantined ?? []).includes(id);
      const classification = final !== "passed" || attempts.length > rows.length
        ? classify(attempts.map(x => ({ status: x.status === "passed" ? "passed" : x.status === "error" ? "error" : "failed", message: x.steps.find(s => s.status !== "passed" && s.status !== "skipped")?.message, stepId: x.steps.find(s => s.status !== "passed" && s.status !== "skipped")?.stepId })), opts.history?.get(id) ?? [])
        : undefined;
      return { testId: id, stage: st.name, final, attempts, datasetRows: def.dataset?.rows.length, classification, quarantined };
    });
    const failed = outcomes.some(o => o.final !== "passed" && !o.quarantined);   // quarantined tests report but never block
    stages.push({ name: st.name, status: failed ? "failed" : "passed", outcomes });
    if (failed && !st.continueOnFailure) halted = true;
  }
  const status = opts.signal?.aborted ? "cancelled" : stages.some(s => s.status === "failed") ? "failed" : "passed";
  return { planId: plan.id, status, stages, durationMs: Date.now() - t0 };
}

/** Metrics consumed by quality gates. Each value has an explicit numerator/denominator. */
export function planMetrics(r: PlanResult, healsUnreviewed = 0): Record<string, number> {
  const outs = r.stages.flatMap(s => s.outcomes).filter(o => !o.quarantined);
  const passed = outs.filter(o => o.final === "passed").length;
  const multi = outs.filter(o => o.attempts.length > (o.datasetRows ?? 1));
  const flaky = multi.filter(o => o.final === "passed").length;
  const findings = outs.flatMap(o => o.attempts.at(-1)?.findings ?? []);
  return {
    pass_rate: outs.length ? passed / outs.length : 0, tests_total: outs.length, flake_rate: multi.length ? flaky / Math.max(1, outs.length) : 0,
    a11y_critical: findings.filter(f => f.kind === "a11y" && f.severity === "critical").length,
    security_serious: findings.filter(f => f.kind === "security" && (f.severity === "serious" || f.severity === "critical")).length,
    unreviewed_heals: healsUnreviewed + outs.flatMap(o => o.attempts.at(-1)?.steps ?? []).filter(s => s.healed).length,
  };
}
