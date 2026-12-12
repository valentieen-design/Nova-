// AI application evaluation: versioned golden cases, deterministic graders first, N-sample variance with Wilson intervals.
// A model-graded rubric is a pluggable grader; it is never the only grader for a gated case.
import { validateSchema } from "../../contract/src/index.ts";

export type Grader =
  | { kind: "exact"; expected: string; caseSensitive?: boolean }
  | { kind: "contains"; expected: string[] }
  | { kind: "not_contains"; forbidden: string[] }
  | { kind: "regex"; pattern: string }
  | { kind: "json_schema"; schema: Record<string, unknown> }
  | { kind: "numeric"; expected: number; tolerance: number }
  | { kind: "similarity"; reference: string; min: number }
  | { kind: "max_length"; chars: number }
  | { kind: "grounded"; sources: string[]; minOverlap: number }
  | { kind: "custom"; name: string; fn: (output: string) => { pass: boolean; score: number; reason: string } };

export interface EvalCase { id: string; input: string; graders: Grader[]; tags?: string[] }
export interface GradeResult { grader: string; pass: boolean; score: number; reason: string }

const tokens = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
export function tokenF1(a: string, b: string): number {
  const A = tokens(a), B = tokens(b); if (!A.length || !B.length) return A.length === B.length ? 1 : 0;
  const cb = new Map<string, number>(); for (const t of B) cb.set(t, (cb.get(t) ?? 0) + 1);
  let common = 0; for (const t of A) { const n = cb.get(t) ?? 0; if (n > 0) { common++; cb.set(t, n - 1); } }
  if (!common) return 0; const p = common / A.length, r = common / B.length; return (2 * p * r) / (p + r);
}

export function grade(output: string, g: Grader): GradeResult {
  switch (g.kind) {
    case "exact": { const ok = g.caseSensitive ? output.trim() === g.expected : output.trim().toLowerCase() === g.expected.toLowerCase(); return { grader: "exact", pass: ok, score: ok ? 1 : 0, reason: ok ? "match" : "differs" }; }
    case "contains": { const miss = g.expected.filter(e => !output.toLowerCase().includes(e.toLowerCase())); return { grader: "contains", pass: !miss.length, score: 1 - miss.length / g.expected.length, reason: miss.length ? `missing ${miss.join(", ")}` : "all present" }; }
    case "not_contains": { const hit = g.forbidden.filter(e => output.toLowerCase().includes(e.toLowerCase())); return { grader: "not_contains", pass: !hit.length, score: hit.length ? 0 : 1, reason: hit.length ? `forbidden ${hit.join(", ")}` : "clean" }; }
    case "regex": { const ok = new RegExp(g.pattern).test(output); return { grader: "regex", pass: ok, score: ok ? 1 : 0, reason: ok ? "matched" : `no match for ${g.pattern}` }; }
    case "json_schema": { let v: unknown; try { v = JSON.parse(output); } catch { return { grader: "json_schema", pass: false, score: 0, reason: "not JSON" }; } const e = validateSchema(v, g.schema as any); return { grader: "json_schema", pass: !e.length, score: e.length ? 0 : 1, reason: e.map(x => `${x.path} ${x.message}`).join("; ") || "valid" }; }
    case "numeric": { const n = Number(/-?\d+(\.\d+)?/.exec(output)?.[0]); const ok = Math.abs(n - g.expected) <= g.tolerance; return { grader: "numeric", pass: ok, score: ok ? 1 : 0, reason: `got ${n}` }; }
    case "similarity": { const s = tokenF1(output, g.reference); return { grader: "similarity", pass: s >= g.min, score: +s.toFixed(3), reason: `token F1 ${s.toFixed(3)}` }; }
    case "max_length": return { grader: "max_length", pass: output.length <= g.chars, score: output.length <= g.chars ? 1 : 0, reason: `${output.length} chars` };
    case "grounded": {
      // Fraction of output sentences that share >= minOverlap tokens with some source passage (unsupported-claim detector).
      const sents = output.split(/(?<=[.!?])\s+/).filter(s => tokens(s).length >= 3);
      const supported = sents.filter(s => g.sources.some(src => { const st = new Set(tokens(src)); const ts = tokens(s); return ts.filter(t => st.has(t)).length / ts.length >= g.minOverlap; }));
      const score = sents.length ? supported.length / sents.length : 1;
      return { grader: "grounded", pass: score === 1, score: +score.toFixed(3), reason: `${supported.length}/${sents.length} sentences supported` };
    }
    case "custom": { const r = g.fn(output); return { grader: g.name, ...r }; }
  }
}

/** Wilson score interval for a binomial pass rate (95% by default). */
export function wilson(passes: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = passes / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n);
  return [+((c - m) / d).toFixed(4), +((c + m) / d).toFixed(4)];
}

export interface CaseReport { id: string; samples: number; passes: number; passRate: number; ci95: [number, number]; meanScore: number; scoreStdDev: number; failures: string[] }
export interface SuiteReport { cases: CaseReport[]; passRate: number; ci95: [number, number]; gate: { minPassRate: number; passed: boolean; reason: string } }

export async function evaluate(cases: EvalCase[], model: (input: string) => Promise<string>, o: { samples?: number; minPassRate?: number } = {}): Promise<SuiteReport> {
  const N = o.samples ?? 5; const reports: CaseReport[] = []; let P = 0, T = 0;
  for (const c of cases) {
    let passes = 0; const scores: number[] = []; const failures: string[] = [];
    for (let i = 0; i < N; i++) {
      const out = await model(c.input);
      const gs = c.graders.map(g => grade(out, g));
      const ok = gs.every(g => g.pass); if (ok) passes++; else failures.push(gs.filter(g => !g.pass).map(g => `${g.grader}: ${g.reason}`).join(" | "));
      scores.push(gs.reduce((a, g) => a + g.score, 0) / gs.length);
    }
    const mean = scores.reduce((a, b) => a + b, 0) / N; const sd = Math.sqrt(scores.reduce((a, s) => a + (s - mean) ** 2, 0) / Math.max(1, N - 1));
    reports.push({ id: c.id, samples: N, passes, passRate: passes / N, ci95: wilson(passes, N), meanScore: +mean.toFixed(3), scoreStdDev: +sd.toFixed(3), failures: [...new Set(failures)] });
    P += passes; T += N;
  }
  const ci = wilson(P, T); const min = o.minPassRate ?? 0.9;
  // Gate on the LOWER bound of the interval: a lucky small sample cannot pass the gate.
  return { cases: reports, passRate: T ? P / T : 0, ci95: ci, gate: { minPassRate: min, passed: ci[0] >= min, reason: `lower 95% bound ${ci[0]} vs required ${min}` } };
}
