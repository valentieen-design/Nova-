// Locator fingerprints + policy-gated healing. Weights are illustrative defaults; calibrate on labelled repair data.

export interface ElementFeatures {
  role?: string; name?: string; testId?: string; label?: string; tag?: string; text?: string;
  attrs?: Record<string, string>; ancestors?: string[]; box?: { x: number; y: number; w: number; h: number };
}
export interface Candidate { ref: string; features: ElementFeatures }
export interface ScoredCandidate { ref: string; score: number; parts: Record<string, number> }
export type HealDecision =
  | { action: "heal"; candidate: ScoredCandidate; reason: string }
  | { action: "review"; candidate: ScoredCandidate; reason: string }
  | { action: "fail"; reason: string; top?: ScoredCandidate[] };

export const WEIGHTS = { role: 0.24, name: 0.20, testId: 0.18, label: 0.12, ancestors: 0.10, attrs: 0.08, text: 0.05, geometry: 0.03 };

/** Normalised similarity in [0,1] using bigram Dice coefficient. */
export function similarity(a = "", b = ""): number {
  a = a.toLowerCase().trim(); b = b.toLowerCase().trim();
  if (!a && !b) return 1; if (!a || !b) return 0; if (a === b) return 1;
  const grams = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
  const A = grams(a), B = grams(b); let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) ?? 0);
  const total = Math.max(1, a.length - 1 + b.length - 1);
  return (2 * inter) / total;
}

function jaccard(a: string[] = [], b: string[] = []): number {
  if (!a.length && !b.length) return 1;
  const A = new Set(a), B = new Set(b); let i = 0; for (const x of A) if (B.has(x)) i++;
  return i / (A.size + B.size - i);
}

function attrSim(a: Record<string, string> = {}, b: Record<string, string> = {}): number {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]); if (!keys.size) return 1;
  let s = 0; for (const k of keys) s += a[k] === b[k] ? 1 : 0; return s / keys.size;
}

function geo(a?: ElementFeatures["box"], b?: ElementFeatures["box"]): number {
  if (!a || !b) return 0.5;
  const d = Math.hypot(a.x - b.x, a.y - b.y); return Math.max(0, 1 - d / 500);
}

export function score(original: ElementFeatures, c: ElementFeatures): ScoredCandidate["parts"] & { total: number } {
  const parts = {
    role: original.role && c.role ? (original.role === c.role ? 1 : 0) : 0.5,
    name: similarity(original.name, c.name),
    testId: original.testId && c.testId ? (original.testId === c.testId ? 1 : 0) : 0.5,   // removed id is neutral; a different id is a mismatch
    label: similarity(original.label, c.label),
    ancestors: jaccard(original.ancestors, c.ancestors),
    attrs: attrSim(original.attrs, c.attrs),
    text: similarity(original.text, c.text),
    geometry: geo(original.box, c.box),
  };
  const total = (Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[]).reduce((t, k) => t + WEIGHTS[k] * parts[k], 0);
  return { ...parts, total };
}

export interface HealPolicy { mode: "allow" | "review" | "strict"; autoThreshold: number; reviewThreshold: number; ambiguityMargin: number; isAssertionTarget: boolean }
export const DEFAULT_POLICY: HealPolicy = { mode: "allow", autoThreshold: 0.90, reviewThreshold: 0.75, ambiguityMargin: 0.05, isAssertionTarget: false };

export function decide(original: ElementFeatures, candidates: Candidate[], policy: HealPolicy = DEFAULT_POLICY): HealDecision {
  if (policy.mode === "strict") return { action: "fail", reason: "Healing disabled by strict policy" };
  const ranked = candidates.map(c => { const s = score(original, c.features); const { total, ...parts } = s; return { ref: c.ref, score: +total.toFixed(4), parts }; })
    .sort((a, b) => b.score - a.score);
  const [top, second] = ranked;
  if (!top) return { action: "fail", reason: "No candidates" };
  if (second && top.score - second.score < policy.ambiguityMargin) return { action: "fail", reason: "Ambiguous: multiple close candidates", top: ranked.slice(0, 3) };
  // Semantic intent guard: an assertion target must keep its role.
  if (policy.isAssertionTarget && top.parts.role < 1) return { action: "fail", reason: "Repair would change assertion semantics (role mismatch)", top: [top] };
  if (top.score >= policy.autoThreshold && policy.mode === "allow" && !policy.isAssertionTarget) return { action: "heal", candidate: top, reason: "High-confidence unique match" };
  if (top.score >= policy.reviewThreshold) return { action: "review", candidate: top, reason: "Medium confidence: needs approval" };
  return { action: "fail", reason: `Best score ${top.score} below review threshold`, top: [top] };
}
