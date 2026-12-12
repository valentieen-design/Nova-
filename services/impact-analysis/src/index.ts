// Change validation: map a diff to impacted tests through the knowledge graph, rank by risk, and report gaps.

export interface GraphEdge { from: string; to: string; kind: "file->component" | "component->route" | "route->test" | "component->test" | "endpoint->test" | "file->endpoint" }
export interface TestMeta { id: string; durationMs: number; failRate: number; critical: boolean }
export interface ImpactResult {
  impacted: Array<{ testId: string; score: number; via: string[] }>;
  uncovered: string[];                    // changed nodes that reach no test = coverage gaps
  selectedDurationMs: number;
}

export function analyseImpact(changedFiles: string[], edges: GraphEdge[], tests: Map<string, TestMeta>, budgetMs = Infinity): ImpactResult {
  const adj = new Map<string, string[]>();
  for (const e of edges) { if (!adj.has(e.from)) adj.set(e.from, []); adj.get(e.from)!.push(e.to); }
  const hits = new Map<string, { depth: number; via: string[] }>();
  const uncovered: string[] = [];
  for (const f of changedFiles) {
    const seen = new Set([f]); const queue: Array<[string, number, string[]]> = [[f, 0, [f]]]; let reached = false;
    while (queue.length) {
      const [n, d, path] = queue.shift()!;
      if (tests.has(n)) { reached = true; const prev = hits.get(n); if (!prev || d < prev.depth) hits.set(n, { depth: d, via: path }); continue; }
      for (const m of adj.get(n) ?? []) if (!seen.has(m)) { seen.add(m); queue.push([m, d + 1, [...path, m]]); }
    }
    if (!reached) uncovered.push(f);
  }
  // Risk score: closer in graph, critical, historically failing -> higher. Transparent formula.
  const ranked = [...hits].map(([id, h]) => {
    const t = tests.get(id)!;
    const score = +(1 / h.depth + (t.critical ? 0.5 : 0) + t.failRate).toFixed(3);
    return { testId: id, score, via: h.via, dur: t.durationMs };
  }).sort((a, b) => b.score - a.score);
  const impacted: ImpactResult["impacted"] = []; let total = 0;
  for (const r of ranked) { if (total + r.dur > budgetMs && !tests.get(r.testId)!.critical) continue; total += r.dur; impacted.push({ testId: r.testId, score: r.score, via: r.via }); }
  return { impacted, uncovered, selectedDurationMs: total };
}
