// Failure classification across attempts and history. Rules are transparent; every label carries its evidence.

export type FailureClass = "app_regression" | "test_defect" | "environment" | "infrastructure" | "flaky" | "unknown";
export interface AttemptRecord { status: "passed" | "failed" | "error"; message?: string; stepId?: string }
export interface Classification { label: FailureClass; confidence: "high" | "medium" | "low"; evidence: string[] }

const INFRA = /(ECONNRESET|worker lost|runner lost|browser has been closed|Target closed|OOM|out of memory|lease expired)/i;
const ENV = /(ENOTFOUND|ECONNREFUSED|net::ERR_(?:CONNECTION|NAME_NOT_RESOLVED|ADDRESS|INTERNET|NETWORK|TIMED_OUT|SSL|CERT)[A-Z_]*|5\d\d|gateway|timeout.*navigat|certificate|DNS)/i;
const TEST = /(no element history|Unresolved variable|not implemented|Invalid path|strict mode violation|Ambiguous)/i;

export function classify(attempts: AttemptRecord[], history: Array<"passed" | "failed">): Classification {
  const fails = attempts.filter(a => a.status !== "passed");
  if (fails.length === 0) return { label: "unknown", confidence: "low", evidence: ["No failing attempt"] };
  const msgs = fails.map(f => f.message ?? "");
  const ev: string[] = [];
  if (msgs.some(m => INFRA.test(m))) { ev.push("Infrastructure signature in error"); return { label: "infrastructure", confidence: "high", evidence: ev }; }
  if (attempts.some(a => a.status === "passed") && fails.length > 0) {
    ev.push(`Mixed outcome across ${attempts.length} attempts on identical inputs`);
    return { label: "flaky", confidence: "high", evidence: ev };
  }
  if (msgs.some(m => ENV.test(m))) { ev.push("Environment/network signature"); return { label: "environment", confidence: "medium", evidence: ev }; }
  if (msgs.some(m => TEST.test(m))) { ev.push("Test-definition signature"); return { label: "test_defect", confidence: "medium", evidence: ev }; }
  const recent = history.slice(-10);
  const passRate = recent.length ? recent.filter(h => h === "passed").length / recent.length : 0;
  const sameStep = new Set(fails.map(f => f.stepId)).size === 1;
  if (passRate >= 0.9 && sameStep) { ev.push(`Stable history (${(passRate * 100).toFixed(0)}% pass, last ${recent.length}) now fails consistently at ${fails[0].stepId}`); return { label: "app_regression", confidence: "medium", evidence: ev }; }
  if (recent.length >= 5 && passRate > 0.2 && passRate < 0.9) { ev.push(`Unstable history: ${(passRate * 100).toFixed(0)}% pass`); return { label: "flaky", confidence: "medium", evidence: ev }; }
  return { label: "unknown", confidence: "low", evidence: ["Insufficient signal; needs triage"] };
}

/** Flake rate with explicit denominator: runs with mixed attempt outcomes / runs with >1 attempt. */
export function flakeRate(runs: AttemptRecord[][]): { rate: number; numerator: number; denominator: number } {
  const multi = runs.filter(r => r.length > 1);
  const mixed = multi.filter(r => r.some(a => a.status === "passed") && r.some(a => a.status !== "passed"));
  return { rate: multi.length ? mixed.length / multi.length : 0, numerator: mixed.length, denominator: multi.length };
}

/** v4 quarantine policy: flaky tests stop blocking releases but keep running and reporting; quarantine expires. */
export interface QuarantineEntry { testId: string; since: string; expires: string; reason: string; owner?: string }
export function quarantineDecision(testId: string, history: Array<"passed" | "failed">, existing: QuarantineEntry[], now = new Date(), o = { minRuns: 10, flakyLow: 0.2, flakyHigh: 0.95, days: 14 }):
  { action: "quarantine" | "release" | "keep" | "none"; entry?: QuarantineEntry; evidence: string } {
  const cur = existing.find(e => e.testId === testId && new Date(e.expires) > now);
  const recent = history.slice(-20); const pr = recent.length ? recent.filter(h => h === "passed").length / recent.length : 0;
  const flips = recent.slice(1).filter((h, i) => h !== recent[i]).length;
  if (cur) {
    if (recent.slice(-o.minRuns).length >= o.minRuns && recent.slice(-o.minRuns).every(h => h === "passed")) return { action: "release", evidence: `${o.minRuns} consecutive passes` };
    return { action: "keep", entry: cur, evidence: `pass rate ${(pr * 100).toFixed(0)}%, ${flips} flips` };
  }
  if (recent.length >= o.minRuns && pr > o.flakyLow && pr < o.flakyHigh && flips >= 3) {
    const entry = { testId, since: now.toISOString(), expires: new Date(now.getTime() + o.days * 86400000).toISOString(), reason: `flaky: ${(pr * 100).toFixed(0)}% pass, ${flips} flips in ${recent.length} runs` };
    return { action: "quarantine", entry, evidence: entry.reason };
  }
  return { action: "none", evidence: `pass rate ${(pr * 100).toFixed(0)}%, ${flips} flips` };
}

/** v5 triage verdict: the three answers a team needs from a failure, with the next step and the evidence behind it. */
export type Verdict = "regression" | "test_issue" | "environment" | "needs_review";
export interface Triage { verdict: Verdict; nextStep: "file_bug" | "update_test" | "retry_or_route_to_infra" | "investigate"; summary: string; classification: Classification; evidence: string[]; failingStep?: string }
export function triage(r: { testName: string; steps: Array<{ stepId: string; type: string; status: string; message?: string; healed?: unknown }> }, history: Array<"passed" | "failed">, attempts?: AttemptRecord[]): Triage {
  const f = r.steps.find(s => s.status === "failed" || s.status === "error");
  const at = attempts ?? (f ? [{ status: f.status === "error" ? "error" as const : "failed" as const, message: f.message, stepId: f.stepId }] : []);
  const c = classify(at, history);
  const healReview = r.steps.some(s => s.healed && /review|below/i.test(s.message ?? ""));
  const ev = [...c.evidence, ...(f ? [`First failure at ${f.stepId} (${f.type}): ${f.message ?? "no message"}`] : [])];
  if (c.label === "environment" || c.label === "infrastructure" || c.label === "flaky")
    return { verdict: "environment", nextStep: "retry_or_route_to_infra", summary: `${r.testName}: ${c.label} signal; nothing to change in code or test yet`, classification: c, evidence: ev, failingStep: f?.stepId };
  if (c.label === "test_defect" || healReview || /Healing fail|locator|not found|strict mode/i.test(f?.message ?? ""))
    return { verdict: "test_issue", nextStep: "update_test", summary: `${r.testName}: the app changed or the test is stale at ${f?.stepId}; propose a test update (auto-fix) and confirm intent`, classification: c, evidence: ev, failingStep: f?.stepId };
  if (c.label === "app_regression" || (f?.type === "assert" && history.length >= 3))
    return { verdict: "regression", nextStep: "file_bug", summary: `${r.testName}: behaviour changed against known-good intent at ${f?.stepId}; file a bug for the product`, classification: c, evidence: ev, failingStep: f?.stepId };
  return { verdict: "needs_review", nextStep: "investigate", summary: `${r.testName}: insufficient signal; needs a human`, classification: c, evidence: ev, failingStep: f?.stepId };
}

/** Issue payloads (Jira REST v3 ADF and GitHub Issues) built from a triage. Never sent without a human action. */
export function issuePayloads(t: Triage, o: { project: string; runUrl: string; testId: string; labels?: string[] }) {
  const lines = [t.summary, "", `Verdict: ${t.verdict} (${t.classification.label}, ${t.classification.confidence} confidence)`, `Next step: ${t.nextStep}`, "", "Evidence:", ...t.evidence.map(e => `- ${e}`), "", `Run: ${o.runUrl}`];
  return {
    jira: { fields: { project: { key: o.project }, issuetype: { name: t.verdict === "regression" ? "Bug" : "Task" }, summary: `[APEX] ${t.summary}`.slice(0, 254), labels: ["apex", t.verdict, ...(o.labels ?? [])],
      description: { type: "doc", version: 1, content: lines.map(l => ({ type: "paragraph", content: l ? [{ type: "text", text: l }] : [] })) } } },
    github: { title: `[APEX] ${t.summary}`.slice(0, 250), body: lines.join("\n"), labels: ["apex", t.verdict, ...(o.labels ?? [])] },
  };
}
