// Requirements traceability and test-management sync payloads (TestRail, Xray, Zephyr Scale).
// Payloads are built deterministically from run results; sending them is a separate, credentialed connector step.
export interface Requirement { id: string; title: string; source?: string; priority?: "high" | "medium" | "low" }
export interface LinkedTest { testId: string; requirements: string[] }
export interface RunSummary { testId: string; status: "passed" | "failed" | "error" | "cancelled"; runId: string; at: string; failingStep?: string; message?: string }

export interface TraceRow { requirement: Requirement; tests: Array<{ testId: string; lastStatus: string; lastRunId?: string; lastAt?: string }>; status: "verified" | "failing" | "not_run" | "uncovered" }
export function traceabilityMatrix(reqs: Requirement[], links: LinkedTest[], runs: RunSummary[]): { rows: TraceRow[]; coverage: { covered: number; verified: number; total: number; ratio: number } } {
  const latest = new Map<string, RunSummary>(); for (const r of [...runs].sort((a, b) => a.at.localeCompare(b.at))) latest.set(r.testId, r);
  const rows = reqs.map(req => {
    const tests = links.filter(l => l.requirements.includes(req.id)).map(l => { const r = latest.get(l.testId); return { testId: l.testId, lastStatus: r?.status ?? "not_run", lastRunId: r?.runId, lastAt: r?.at }; });
    const status: TraceRow["status"] = !tests.length ? "uncovered" : tests.some(t => ["failed", "error"].includes(t.lastStatus)) ? "failing" : tests.every(t => t.lastStatus === "passed") ? "verified" : "not_run";
    return { requirement: req, tests, status };
  });
  const covered = rows.filter(r => r.status !== "uncovered").length, verified = rows.filter(r => r.status === "verified").length;
  return { rows, coverage: { covered, verified, total: rows.length, ratio: rows.length ? +(verified / rows.length).toFixed(3) : 0 } };
}

/** TestRail add_results_for_cases. Multiple APEX tests on one case collapse to the worst status (5 failed beats 1 passed). */
export function testRailResults(runs: RunSummary[], caseMap: Record<string, number[]>, runUrl: (r: RunSummary) => string) {
  const status = (s: RunSummary["status"]) => (s === "passed" ? 1 : s === "cancelled" ? 2 : 5);   // 1 Passed, 2 Blocked, 5 Failed
  const per = new Map<number, { case_id: number; status_id: number; comment: string[] }>();
  for (const r of runs) for (const c of caseMap[r.testId] ?? []) {
    const cur = per.get(c) ?? { case_id: c, status_id: 1, comment: [] };
    cur.status_id = Math.max(cur.status_id, status(r.status));
    cur.comment.push(`${r.testId}: ${r.status}${r.failingStep ? ` at ${r.failingStep}: ${r.message ?? ""}` : ""} (${runUrl(r)})`);
    per.set(c, cur);
  }
  const skipped = runs.filter(r => !(caseMap[r.testId] ?? []).length).map(r => ({ testId: r.testId, reason: "No TestRail case linked" }));
  return { results: [...per.values()].map(p => ({ case_id: p.case_id, status_id: p.status_id, comment: p.comment.join("\n") })), skipped };
}

/** Xray (Jira) Test Execution import (JSON format). */
export function xrayExecution(runs: RunSummary[], testKeys: Record<string, string>, o: { summary: string; testPlanKey?: string }) {
  return { info: { summary: o.summary, ...(o.testPlanKey ? { testPlanKey: o.testPlanKey } : {}), startDate: runs[0]?.at, finishDate: runs.at(-1)?.at },
    tests: runs.filter(r => testKeys[r.testId]).map(r => ({ testKey: testKeys[r.testId], status: r.status === "passed" ? "PASSED" : r.status === "cancelled" ? "ABORTED" : "FAILED", comment: r.message ?? "", finish: r.at })) };
}

/** Zephyr Scale test executions (one per linked case) for a cycle. */
export function zephyrExecutions(runs: RunSummary[], caseKeys: Record<string, string>, o: { projectKey: string; testCycleKey: string }) {
  return runs.filter(r => caseKeys[r.testId]).map(r => ({ projectKey: o.projectKey, testCycleKey: o.testCycleKey, testCaseKey: caseKeys[r.testId], statusName: r.status === "passed" ? "Pass" : r.status === "cancelled" ? "Blocked" : "Fail", actualEndDate: r.at, comment: r.message ?? "" }));
}
