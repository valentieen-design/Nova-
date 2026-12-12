// Contract engine: JSON Schema (draft 2020-12 core subset) validation, OpenAPI response-schema lookup and
// breaking-change detection between two OpenAPI documents (provider evolution checks for consumer safety).

export interface SchemaError { path: string; message: string }
type S = Record<string, any>;

export function resolveRef(doc: S, ref: string): S {
  if (!ref.startsWith("#/")) throw new Error(`External $ref not supported: ${ref}`);
  return ref.slice(2).split("/").reduce((o: any, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], doc);
}

export function validateSchema(value: unknown, schema: S, root: S = schema, path = "$", errs: SchemaError[] = []): SchemaError[] {
  if (schema.$ref) return validateSchema(value, resolveRef(root, schema.$ref), root, path, errs);
  const typeOf = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
  if (schema.allOf) for (const s of schema.allOf) validateSchema(value, s, root, path, errs);
  if (schema.anyOf && !schema.anyOf.some((s: S) => validateSchema(value, s, root, path).length === 0)) errs.push({ path, message: "does not match anyOf" });
  if (schema.oneOf && schema.oneOf.filter((s: S) => validateSchema(value, s, root, path).length === 0).length !== 1) errs.push({ path, message: "does not match exactly one of oneOf" });
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const t = typeOf(value);
    const ok = types.some((x: string) => x === t || (x === "number" && t === "integer") || (schema.nullable && t === "null"));
    if (!ok) { errs.push({ path, message: `expected ${types.join("|")}, got ${t}` }); return errs; }
  }
  if (schema.enum && !schema.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) errs.push({ path, message: `not in enum ${JSON.stringify(schema.enum)}` });
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) errs.push({ path, message: `must equal ${JSON.stringify(schema.const)}` });
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push({ path, message: `shorter than ${schema.minLength}` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push({ path, message: `longer than ${schema.maxLength}` });
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) errs.push({ path, message: `does not match ${schema.pattern}` });
    if (schema.format === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) errs.push({ path, message: "invalid email" });
    if (schema.format === "date-time" && isNaN(Date.parse(value))) errs.push({ path, message: "invalid date-time" });
    if (schema.format === "uuid" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) errs.push({ path, message: "invalid uuid" });
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push({ path, message: `< minimum ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) errs.push({ path, message: `> maximum ${schema.maximum}` });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errs.push({ path, message: `<= exclusiveMinimum ${schema.exclusiveMinimum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push({ path, message: `fewer than ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push({ path, message: `more than ${schema.maxItems} items` });
    if (schema.items) value.forEach((v, i) => validateSchema(v, schema.items, root, `${path}[${i}]`, errs));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in o)) errs.push({ path: `${path}.${r}`, message: "is required" });
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in o) validateSchema(o[k], s as S, root, `${path}.${k}`, errs);
    if (schema.additionalProperties === false) for (const k of Object.keys(o)) if (!(k in (schema.properties ?? {}))) errs.push({ path: `${path}.${k}`, message: "additional property not allowed" });
  }
  return errs;
}

/** Find the response schema for a concrete request in an OpenAPI 3.x document (path templates supported). */
export function responseSchema(doc: S, method: string, path: string, status: number): S | undefined {
  for (const [tpl, ops] of Object.entries(doc.paths ?? {})) {
    const re = new RegExp("^" + tpl.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{[^}]+\\?\}/g, "[^/]+") + "$");
    if (!re.test(path)) continue;
    const op = (ops as S)[method.toLowerCase()]; if (!op) continue;
    const resp = op.responses?.[String(status)] ?? op.responses?.[`${String(status)[0]}XX`] ?? op.responses?.default;
    const r = resp?.$ref ? resolveRef(doc, resp.$ref) : resp;
    return r?.content?.["application/json"]?.schema;
  }
  return undefined;
}

export interface Change { severity: "breaking" | "non_breaking"; rule: string; location: string; message: string }

/** Diff two OpenAPI documents. Breaking = removes or narrows something an existing consumer relies on. */
export function diffOpenApi(oldDoc: S, newDoc: S): Change[] {
  const out: Change[] = [];
  const deref = (d: S, s: S | undefined): S | undefined => s?.$ref ? deref(d, resolveRef(d, s.$ref)) : s;
  const cmpSchema = (a: S | undefined, b: S | undefined, loc: string, direction: "response" | "request") => {
    a = deref(oldDoc, a); b = deref(newDoc, b); if (!a || !b) return;
    if (a.type && b.type && JSON.stringify(a.type) !== JSON.stringify(b.type)) out.push({ severity: "breaking", rule: "type-changed", location: loc, message: `type ${JSON.stringify(a.type)} -> ${JSON.stringify(b.type)}` });
    for (const [k, s] of Object.entries(a.properties ?? {})) {
      if (!(k in (b.properties ?? {}))) { if (direction === "response") out.push({ severity: "breaking", rule: "response-property-removed", location: `${loc}.${k}`, message: `property '${k}' removed from response` }); }
      else cmpSchema(s as S, b.properties[k], `${loc}.${k}`, direction);
    }
    for (const k of Object.keys(b.properties ?? {})) if (!(k in (a.properties ?? {}))) out.push({ severity: "non_breaking", rule: "property-added", location: `${loc}.${k}`, message: `property '${k}' added` });
    if (direction === "request") for (const r of b.required ?? []) if (!(a.required ?? []).includes(r)) out.push({ severity: "breaking", rule: "request-property-now-required", location: `${loc}.${r}`, message: `request property '${r}' became required` });
    if (direction === "response") for (const r of a.required ?? []) if (!(b.required ?? []).includes(r)) out.push({ severity: "breaking", rule: "response-property-now-optional", location: `${loc}.${r}`, message: `response property '${r}' no longer guaranteed` });
    if (a.enum && b.enum && direction === "request") for (const e of a.enum) if (!b.enum.includes(e)) out.push({ severity: "breaking", rule: "enum-value-removed", location: loc, message: `enum value ${JSON.stringify(e)} removed` });
    if (a.items || b.items) cmpSchema(a.items, b.items, `${loc}[]`, direction);
  };
  for (const [p, ops] of Object.entries(oldDoc.paths ?? {})) {
    const nops = newDoc.paths?.[p];
    for (const m of Object.keys(ops as S).filter(k => ["get", "put", "post", "patch", "delete", "head", "options"].includes(k))) {
      const loc = `${m.toUpperCase()} ${p}`;
      if (!nops?.[m]) { out.push({ severity: "breaking", rule: "operation-removed", location: loc, message: "operation removed" }); continue; }
      const o = (ops as S)[m], n = nops[m];
      for (const prm of n.parameters ?? []) if (prm.required && !(o.parameters ?? []).some((x: S) => x.name === prm.name && x.in === prm.in)) out.push({ severity: "breaking", rule: "required-parameter-added", location: loc, message: `required ${prm.in} parameter '${prm.name}' added` });
      cmpSchema(o.requestBody?.content?.["application/json"]?.schema, n.requestBody?.content?.["application/json"]?.schema, `${loc} request`, "request");
      for (const [st, r] of Object.entries(o.responses ?? {})) {
        if (!n.responses?.[st]) { if (st.startsWith("2")) out.push({ severity: "breaking", rule: "success-response-removed", location: loc, message: `response ${st} removed` }); continue; }
        cmpSchema((deref(oldDoc, r as S) as S)?.content?.["application/json"]?.schema, deref(newDoc, n.responses[st])?.content?.["application/json"]?.schema, `${loc} ${st}`, "response");
      }
    }
  }
  for (const [p, ops] of Object.entries(newDoc.paths ?? {})) for (const m of Object.keys(ops as S)) if (!oldDoc.paths?.[p]?.[m] && ["get", "put", "post", "patch", "delete"].includes(m)) out.push({ severity: "non_breaking", rule: "operation-added", location: `${m.toUpperCase()} ${p}`, message: "operation added" });
  return out;
}
