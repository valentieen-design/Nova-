// Auto-fix: turns runtime evidence (heals, fallbacks, stable new locators) into a PROPOSED test patch.
// Never applies or merges: output is a reviewable change set with rationale and a unified diff.
import type { TestDefinition, StepDefinition, LocatorSpec } from "../../../packages/test-schema/src/index.ts";
import type { RunResult } from "../../../packages/runtime-sdk/src/index.ts";
import { contentHash } from "../../../packages/dsl-validator/src/index.ts";

export interface Proposal { stepId: string; kind: "promote_fallback" | "replace_locator"; before: LocatorSpec; after: LocatorSpec; rationale: string; confidence: number }
export interface PatchSet { testId: string; baseHash: string; proposedHash: string; proposals: Proposal[]; proposed: TestDefinition; diff: string; requiresApproval: true }

const find = (steps: StepDefinition[], id: string): StepDefinition | undefined => {
  for (const s of steps) { if (s.id === id) return s; const c = s.steps && find(s.steps, id); if (c) return c; } return undefined;
};

export function proposeFixes(def: TestDefinition, run: RunResult): PatchSet {
  const proposed: TestDefinition = structuredClone(def); const proposals: Proposal[] = [];
  for (const r of run.steps) {
    const h = r.healed as any; if (!h || r.status !== "passed") continue;
    const step = find(proposed.steps, r.stepId); if (!step?.locator) continue;
    const before = structuredClone(step.locator);
    if (h.via === "fallback") {
      const fb = step.locator.fallbacks![h.index - 1];
      const rest = [step.locator, ...step.locator.fallbacks!.filter((_, i) => i !== h.index - 1)].map(({ fallbacks, ...l }) => l);
      step.locator = { ...fb, fallbacks: rest };
      proposals.push({ stepId: r.stepId, kind: "promote_fallback", before, after: step.locator, rationale: "Primary locator no longer matches; declared fallback matched uniquely. Promote it and keep the old primary as a fallback.", confidence: 0.95 });
    } else if (h.via === "fingerprint" && h.suggestedLocator) {
      const { fallbacks, ...prim } = step.locator;
      step.locator = { ...h.suggestedLocator, fallbacks: [prim, ...(fallbacks ?? [])] };
      proposals.push({ stepId: r.stepId, kind: "replace_locator", before, after: step.locator, rationale: `Healed by element history at score ${h.score}. Suggested a stable locator derived from the matched element.`, confidence: h.score });
    }
  }
  const diff = unifiedDiff(JSON.stringify(def, null, 2), JSON.stringify(proposed, null, 2), `${def.test.id}.json`);
  return { testId: def.test.id, baseHash: contentHash(def), proposedHash: contentHash(proposed), proposals, proposed, diff, requiresApproval: true };
}

/** Line-based unified diff (LCS), sufficient for reviewing JSON test changes. */
export function unifiedDiff(a: string, b: string, name: string, context = 2): string {
  const A = a.split("\n"), B = b.split("\n"); const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops: Array<[" " | "-" | "+", string]> = []; let i = 0, j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { ops.push([" ", A[i]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) ops.push(["-", A[i++]]); else ops.push(["+", B[j++]]); }
  while (i < n) ops.push(["-", A[i++]]); while (j < m) ops.push(["+", B[j++]]);
  const keep = ops.map((o, k) => o[0] !== " " || ops.slice(Math.max(0, k - context), k + context + 1).some(x => x[0] !== " "));
  const lines = [`--- a/${name}`, `+++ b/${name}`]; let gap = false;
  ops.forEach((o, k) => { if (keep[k]) { if (gap) lines.push("@@"); gap = false; lines.push(o[0] + o[1]); } else gap = true; });
  return lines.join("\n");
}
