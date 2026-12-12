// Versioned release gates. Each rule states its metric, operator and threshold. Missing data blocks; it never passes.

export interface GateRule { id: string; metric: string; op: "<=" | ">=" | "=="; threshold: number; blocking: boolean }
export interface GatePolicy { id: string; version: number; rules: GateRule[] }
export interface GateResult { policy: string; version: number; decision: "pass" | "block" | "warn"; rules: Array<GateRule & { actual: number | null; ok: boolean; note?: string }> }

export function evaluateGate(policy: GatePolicy, metrics: Record<string, number | undefined>): GateResult {
  const rules = policy.rules.map(r => {
    const actual = metrics[r.metric];
    if (actual === undefined || Number.isNaN(actual)) return { ...r, actual: null, ok: false, note: "metric missing" };
    const ok = r.op === "<=" ? actual <= r.threshold : r.op === ">=" ? actual >= r.threshold : actual === r.threshold;
    return { ...r, actual, ok };
  });
  const blocked = rules.some(r => !r.ok && r.blocking);
  const warned = rules.some(r => !r.ok && !r.blocking);
  return { policy: policy.id, version: policy.version, decision: blocked ? "block" : warned ? "warn" : "pass", rules };
}
