// Portability: export DSL to Playwright Test source; import Postman v2.1 collections and HAR files into DSL.
// No lock-in: every APEX test can leave the platform as plain code.
import type { TestDefinition, StepDefinition, LocatorSpec } from "../../test-schema/src/index.ts";

const q = (s: unknown) => JSON.stringify(s);
const tpl = (s: string | undefined) => s === undefined ? "undefined"
  : s.includes("{{") ? "`" + s.replace(/[`\\]/g, c => "\\" + c).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => "${v[" + q(k) + "]}") + "`" : q(s);

function loc(l: LocatorSpec): string { return chain(l) + ".first()"; }
function chain(l: LocatorSpec): string {
  const base = l.frame ? `page.frameLocator(${q(l.frame)})` : "page";
  const prim = (() => {
    switch (l.strategy) {
      case "role": return `${base}.getByRole(${q(l.role)}${l.name ? `, { name: ${tpl(l.name)}, exact: true }` : ""})`;
      case "label": return `${base}.getByLabel(${tpl(l.value)}, { exact: true })`;
      case "placeholder": return `${base}.getByPlaceholder(${tpl(l.value)})`;
      case "test_id": return `${base}.getByTestId(${tpl(l.value)})`;
      case "text": return `${base}.getByText(${tpl(l.value)}, { exact: true })`;
      case "css": return `${base}.locator(${tpl(l.value)})`;
      case "xpath": return `${base}.locator(${q("xpath=" + l.value)})`;
    }
  })();
  return (l.fallbacks ?? []).reduce((acc, f) => `${acc}.or(${chain(f)})`, prim);
}

/** Emits a self-contained Playwright Test spec. Variables come from process.env (APEX_VAR_<name>). */
export function toPlaywright(def: TestDefinition): string {
  const lines: string[] = [];
  const emit = (steps: StepDefinition[], ind: string) => {
    for (const s of steps) {
      const L = s.locator ? loc(s.locator) : "";
      const a = s.assertion;
      switch (s.type) {
        case "navigate": lines.push(`${ind}await page.goto(${tpl(s.target)});`); break;
        case "reload": lines.push(`${ind}await page.reload();`); break;
        case "go_back": lines.push(`${ind}await page.goBack();`); break;
        case "click": lines.push(`${ind}await ${L}.click();`); break;
        case "double_click": lines.push(`${ind}await ${L}.dblclick();`); break;
        case "hover": lines.push(`${ind}await ${L}.hover();`); break;
        case "fill": lines.push(`${ind}await ${L}.fill(${tpl(s.value)});`); break;
        case "select": lines.push(`${ind}await ${L}.selectOption(${tpl(s.value)});`); break;
        case "check": lines.push(`${ind}await ${L}.check();`); break;
        case "uncheck": lines.push(`${ind}await ${L}.uncheck();`); break;
        case "press": lines.push(`${ind}await page.keyboard.press(${q(s.value)});`); break;
        case "wait_for": lines.push(`${ind}await ${L}.waitFor({ state: "visible" });`); break;
        case "wait_not_present": lines.push(`${ind}await ${L}.waitFor({ state: "detached" });`); break;
        case "extract_text": lines.push(`${ind}v[${q(s.target)}] = ((await ${L}.textContent()) ?? "").trim();`); break;
        case "set_variable": lines.push(`${ind}v[${q(s.target)}] = ${tpl(s.value)};`); break;
        case "screenshot": lines.push(`${ind}await page.screenshot({ path: ${q(`${s.id}.png`)} });`); break;
        case "group": emit(s.steps!, ind); break;
        case "loop": lines.push(`${ind}for (let i = 0; i < ${s.times}; i++) { v.loopIndex = String(i);`); emit(s.steps!, ind + "  "); lines.push(`${ind}}`); break;
        case "if": lines.push(`${ind}if (v[${q(s.condition)}] && v[${q(s.condition)}] !== "false") {`); emit(s.steps!, ind + "  "); lines.push(`${ind}}`); break;
        case "assert": {
          const T = a?.target ? loc(a.target) : "";
          const exp = typeof a?.expected === "string" ? tpl(a.expected) : q(a?.expected);
          const map: Record<string, string> = {
            visible: `await expect(${T}).toBeVisible();`, hidden: `await expect(${T}).toBeHidden();`, text: `await expect(${T}).toHaveText(${exp});`,
            text_contains: `await expect(${T}).toContainText(${exp});`, count: `await expect(${T.replace(/\.first\(\)$/, "")}).toHaveCount(${exp});`,
            url_contains: `expect(page.url()).toContain(${exp});`, title: `await expect(page).toHaveTitle(${exp});`, value: `await expect(${T}).toHaveValue(${exp});`,
            enabled: `await expect(${T}).toBeEnabled();`, disabled: `await expect(${T}).toBeDisabled();`, checked: `await expect(${T}).toBeChecked();`,
            attribute: `await expect(${T}).toHaveAttribute(${q(a?.path)}, ${exp});`,
          };
          lines.push(ind + (map[a!.kind] ?? `// APEX assertion '${a!.kind}' has no Playwright equivalent; run it in APEX`)); break;
        }
        default: lines.push(`${ind}// step ${s.id} '${s.type}' is APEX-runtime only (healing, visual, a11y, security, email, totp)`);
      }
    }
  };
  emit(def.steps, "  ");
  const vars = (def.variables ?? []).map(x => `  ${q(x.name)}: process.env[${q("APEX_VAR_" + x.name)}] ?? ${x.value !== undefined ? q(x.value) : '""'},`).join("\n");
  return `// Generated by APEX Quality Engine from ${def.test.id} (schema ${def.schemaVersion}). Objective: ${def.test.objective}
import { test, expect } from "@playwright/test";

const v: Record<string, string> = {
${vars}
};

test(${q(def.test.name)}, async ({ page }) => {
${lines.join("\n")}
});
`;
}

/** Postman Collection v2.1 -> APEX API test. {{var}} syntax is shared, so references carry over. */
export function fromPostman(col: any, id = "t-postman"): TestDefinition {
  const steps: StepDefinition[] = []; const vars = new Set<string>(); let n = 0;
  const walk = (items: any[]) => {
    for (const it of items) {
      if (it.item) { walk(it.item); continue; }
      const r = it.request; if (!r) continue;
      const url = typeof r.url === "string" ? r.url : r.url?.raw ?? "";
      for (const m of JSON.stringify(r).matchAll(/\{\{\s*([\w]+)\s*\}\}/g)) vars.add(m[1]);
      const headers = Object.fromEntries((r.header ?? []).filter((h: any) => !h.disabled).map((h: any) => [h.key, h.value]));
      if (r.auth?.type === "bearer") { const tok = r.auth.bearer?.find((b: any) => b.key === "token")?.value; if (tok) headers["authorization"] = `Bearer ${tok}`; }
      let body: unknown; if (r.body?.mode === "raw" && r.body.raw) { try { body = JSON.parse(r.body.raw); } catch { body = r.body.raw; } }
      const form = r.body?.mode === "urlencoded" ? Object.fromEntries(r.body.urlencoded.map((p: any) => [p.key, p.value])) : undefined;
      const sid = `p${++n}`;
      steps.push({ id: sid, type: "http_request", description: it.name, request: { method: (r.method ?? "GET").toUpperCase(), url, ...(Object.keys(headers).length ? { headers } : {}), ...(body !== undefined ? { body } : {}), ...(form ? { form } : {}) } });
      // Translate the most common Postman test idiom: pm.response.to.have.status(N)
      const script = (it.event ?? []).filter((e: any) => e.listen === "test").flatMap((e: any) => e.script?.exec ?? []).join("\n");
      const st = /to\.have\.status\((\d{3})\)/.exec(script)?.[1] ?? /response\.code\)\.to\.(?:eql|equal)\((\d{3})\)/.exec(script)?.[1];
      steps.push({ id: `${sid}a`, type: "assert", assertion: { kind: "status", expected: st ? Number(st) : [200, 201, 202, 204] } });
    }
  };
  walk(col.item ?? []);
  return { schemaVersion: "4.0", test: { id, name: col.info?.name ?? "Imported collection", type: "api", objective: `Imported from Postman: ${col.info?.name ?? ""}`.trim(), tags: ["imported", "postman"] },
    variables: [...vars].map(name => ({ name, type: "string" as const, source: "environment" as const })), steps };
}

/** HAR -> API regression test of the recorded XHR/fetch calls (status + response-time budget). */
export function fromHar(har: any, id = "t-har", opts: { include?: RegExp; budgetMs?: number } = {}): TestDefinition {
  const steps: StepDefinition[] = []; let n = 0;
  for (const e of har.log?.entries ?? []) {
    const ct = e.response?.content?.mimeType ?? ""; if (!/json/.test(ct)) continue;
    if (opts.include && !opts.include.test(e.request.url)) continue;
    const sid = `h${++n}`;
    let body: unknown; if (e.request.postData?.text) { try { body = JSON.parse(e.request.postData.text); } catch { body = e.request.postData.text; } }
    steps.push({ id: sid, type: "http_request", request: { method: e.request.method, url: e.request.url, ...(body !== undefined ? { body } : {}) } });
    steps.push({ id: `${sid}s`, type: "assert", assertion: { kind: "status", expected: e.response.status } });
    steps.push({ id: `${sid}t`, type: "assert", severity: "minor", assertion: { kind: "response_time_lt", expected: opts.budgetMs ?? Math.max(1000, Math.round((e.time ?? 300) * 3)) } });
  }
  return { schemaVersion: "4.0", test: { id, name: `HAR replay (${n} calls)`, type: "api", objective: "Recorded API traffic keeps returning the same status within budget", tags: ["imported", "har"] }, steps };
}
