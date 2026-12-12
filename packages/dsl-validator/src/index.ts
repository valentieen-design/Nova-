import { createHash } from "node:crypto";
import { STEP_REGISTRY, ASSERTION_KINDS, type TestDefinition, type StepDefinition, type FlowDefinition } from "../../test-schema/src/index.ts";

export interface ValidationIssue { stepId?: string; code: string; message: string }
export interface ValidationReport { valid: boolean; issues: ValidationIssue[]; stepCount: number; contentHash: string; schemaVersion: string }

const LIMITS = { maxDepth: 6, maxLoopTimes: 500, maxSteps: 2000, maxRetry: 5, maxDatasetRows: 1000 };
const VAR_REF = /\{\{\s*([a-zA-Z_][\w]*)(?:\.[\w.]+)?\s*\}\}/g;
const SUPPORTED = ["3.0", "4.0"];

/** Stable JSON: sorted keys so equal definitions hash equally. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v as object).sort().filter(k => (v as any)[k] !== undefined).map(k => JSON.stringify(k) + ":" + canonicalJson((v as any)[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

export function contentHash(def: TestDefinition): string {
  return "sha256:" + createHash("sha256").update(canonicalJson(def)).digest("hex");
}

/** Inline use_flow steps (flows from the test or a supplied library), prefixing child ids to keep them unique. */
export function expandFlows(def: TestDefinition, library: FlowDefinition[] = []): TestDefinition {
  const flows = new Map([...library, ...(def.flows ?? [])].map(f => [f.id, f]));
  const expand = (steps: StepDefinition[], stack: string[]): StepDefinition[] => steps.map(s => {
    if (s.type === "use_flow") {
      const f = flows.get(s.flow!);
      if (!f) throw new Error(`Unknown flow ${s.flow}`);
      if (stack.includes(f.id)) throw new Error(`Recursive flow ${[...stack, f.id].join(" -> ")}`);
      const prefix = (c: StepDefinition): StepDefinition => ({ ...c, id: `${s.id}/${c.id}`, steps: c.steps?.map(prefix) });
      const params = Object.entries(s.params ?? {}).map(([k, v], i) => ({ id: `${s.id}/param${i}`, type: "set_variable", target: k, value: v }));
      return { id: s.id, type: "group", description: `flow ${f.id}`, steps: [...params, ...expand(f.steps, [...stack, f.id]).map(prefix)] };
    }
    return s.steps ? { ...s, steps: expand(s.steps, stack) } : s;
  });
  return { ...def, steps: expand(def.steps, []) };
}

export function validate(def: TestDefinition, opts: { flows?: FlowDefinition[] } = {}): ValidationReport {
  const issues: ValidationIssue[] = [];
  if (!SUPPORTED.includes(def.schemaVersion)) issues.push({ code: "SCHEMA_VERSION", message: `Unsupported schemaVersion ${def.schemaVersion}` });
  if (!def.test?.objective) issues.push({ code: "NO_OBJECTIVE", message: "Test objective is required (used by objective checks and agents)" });

  const declared = new Set((def.variables ?? []).map(v => v.name));
  for (const k of Object.keys(def.dataset?.rows?.[0] ?? {})) declared.add(k);
  if ((def.dataset?.rows.length ?? 0) > LIMITS.maxDatasetRows) issues.push({ code: "DATASET_TOO_LARGE", message: `Dataset exceeds ${LIMITS.maxDatasetRows} rows` });
  const ids = new Set<string>();
  let count = 0;
  const flowIds = new Set([...(def.flows ?? []), ...(opts.flows ?? [])].map(f => f.id));
  const flowParams = new Map([...(def.flows ?? []), ...(opts.flows ?? [])].map(f => [f.id, f.params ?? []]));

  const walk = (steps: StepDefinition[], depth: number, scope: Set<string>) => {
    if (depth > LIMITS.maxDepth) { issues.push({ code: "NESTING", message: `Nesting exceeds ${LIMITS.maxDepth}` }); return; }
    for (const s of steps) {
      count++;
      if (ids.has(s.id)) issues.push({ stepId: s.id, code: "DUPLICATE_ID", message: "Step IDs must be unique" });
      ids.add(s.id);
      const reg = STEP_REGISTRY[s.type];
      if (!reg) { issues.push({ stepId: s.id, code: "UNKNOWN_STEP", message: `Unknown step type '${s.type}'` }); continue; }
      if (reg.since === "4.0" && def.schemaVersion === "3.0") issues.push({ stepId: s.id, code: "SCHEMA_FEATURE", message: `'${s.type}' requires schemaVersion 4.0` });
      if (!reg.modalities.includes(def.test.type)) issues.push({ stepId: s.id, code: "MODALITY", message: `'${s.type}' not supported for ${def.test.type}` });
      for (const f of reg.requires) if ((s as any)[f] === undefined) issues.push({ stepId: s.id, code: "MISSING_FIELD", message: `'${s.type}' requires '${f}'` });
      if (s.type === "assert" && s.assertion && !(ASSERTION_KINDS as readonly string[]).includes(s.assertion.kind))
        issues.push({ stepId: s.id, code: "ASSERTION_KIND", message: `Unknown assertion '${s.assertion.kind}'` });
      if ((s.type === "loop") && (s.times ?? 0) > LIMITS.maxLoopTimes) issues.push({ stepId: s.id, code: "UNBOUNDED_LOOP", message: `Loop exceeds ${LIMITS.maxLoopTimes} iterations` });
      if (s.type === "retry_block" && (s.times ?? 0) > LIMITS.maxRetry) issues.push({ stepId: s.id, code: "UNBOUNDED_RETRY", message: `Retry exceeds ${LIMITS.maxRetry} attempts` });
      if (s.type === "use_flow" && !flowIds.has(s.flow!)) issues.push({ stepId: s.id, code: "UNKNOWN_FLOW", message: `Flow '${s.flow}' is not defined` });
      if (s.type === "mock_route" && s.mock && !s.mock.urlPattern) issues.push({ stepId: s.id, code: "MISSING_FIELD", message: "mock_route requires mock.urlPattern" });
      // variable references must be declared or produced by an earlier extract/set_variable
      const text = JSON.stringify({ t: s.target, v: s.value, r: s.request, a: s.assertion?.expected, sc: s.script, p: s.params });
      const produces = ["set_variable", "extract_text", "totp", "generate_data", "email_wait", "evaluate", "download"].includes(s.type);
      for (const m of text.matchAll(VAR_REF)) if (!scope.has(m[1]) && !(produces && s.target === m[1] && s.type !== "set_variable")) issues.push({ stepId: s.id, code: "UNDECLARED_VAR", message: `Variable '${m[1]}' is not declared` });
      for (const e of s.extract ?? []) scope.add(e.name);
      if (produces && s.target) scope.add(s.target);
      if (s.type === "use_flow") for (const p of [...Object.keys(s.params ?? {}), ...(flowParams.get(s.flow!) ?? [])]) scope.add(p);
      if (s.type === "loop") scope.add("loopIndex");   // implicit loop counter
      if (s.type === "retry_block") scope.add("attempt");
      if (s.steps) walk(s.steps, depth + 1, scope);
    }
  };
  walk(def.steps ?? [], 1, declared);
  for (const f of def.flows ?? []) {
    const fs = new Set([...declared, ...(f.params ?? [])]);
    walk(f.steps, 2, fs);
  }
  if (count > LIMITS.maxSteps) issues.push({ code: "TOO_MANY_STEPS", message: `More than ${LIMITS.maxSteps} steps` });
  if (count === 0) issues.push({ code: "EMPTY", message: "Test has no steps" });
  return { valid: issues.length === 0, issues, stepCount: count, contentHash: contentHash(def), schemaVersion: def.schemaVersion };
}
