// Recorder (trainer): captures real user interactions in a live page and emits canonical DSL v4 steps.
// Locator inference prefers stable semantics (test id > label > role+name > placeholder > CSS path) and every recorded
// element's fingerprint seeds element history, so the very first replay can already heal.
import type { Page } from "playwright-core";
import type { TestDefinition, StepDefinition, LocatorSpec, VariableDef } from "../../../../packages/test-schema/src/index.ts";

export interface RecordedEvent { kind: "click" | "fill" | "select" | "check" | "press" | "navigate"; locator?: LocatorSpec; value?: string; secret?: boolean; features?: any; url?: string; at: number }

const RECORDER_JS = () => {
  const w = window as any; if (w.__apexRecorderInstalled) return; w.__apexRecorderInstalled = true;
  const cssPath = (el: Element): string => { const parts: string[] = []; let e: Element | null = el; while (e && e.nodeType === 1 && parts.length < 5) { let s = e.tagName.toLowerCase(); if ((e as HTMLElement).id) { parts.unshift(`${s}#${(e as HTMLElement).id}`); break; } const sib = e.parentElement ? [...e.parentElement.children].filter(c => c.tagName === e!.tagName) : []; if (sib.length > 1) s += `:nth-of-type(${sib.indexOf(e) + 1})`; parts.unshift(s); e = e.parentElement; } return parts.join(" > "); };
  const describe = (el: Element) => {
    const e = el as HTMLElement; const tag = e.tagName.toLowerCase();
    const label = (e.id && document.querySelector(`label[for="${e.id}"]`)?.textContent?.trim()) || e.closest("label")?.textContent?.trim() || e.getAttribute("aria-label") || "";
    const role = e.getAttribute("role") || (tag === "button" || (tag === "input" && ["submit", "button"].includes((e as HTMLInputElement).type)) ? "button" : tag === "a" ? "link" : "");
    const name = (e.getAttribute("aria-label") || e.textContent || (e as HTMLInputElement).value || "").trim().slice(0, 80);
    const testId = e.getAttribute("data-testid");
    const css = cssPath(e);
    const loc: any = testId ? { strategy: "test_id", value: testId } : label && /input|textarea|select/.test(tag) ? { strategy: "label", value: label } : role && name ? { strategy: "role", role, name } : e.getAttribute("placeholder") ? { strategy: "placeholder", value: e.getAttribute("placeholder") } : { strategy: "css", value: css };
    if (loc.strategy !== "css") loc.fallbacks = [{ strategy: "css", value: css }];
    const r = e.getBoundingClientRect(); const anc: string[] = []; let p = e.parentElement; while (p && anc.length < 4) { anc.push(p.tagName.toLowerCase() + (p.id ? "#" + p.id : "")); p = p.parentElement; }
    const attrs: Record<string, string> = {}; for (const a of ["type", "name", "placeholder", "href"]) { const v = e.getAttribute(a); if (v) attrs[a] = v; }
    return { loc, features: { role: role || (/input|textarea/.test(tag) ? "textbox" : tag), name, testId: testId || undefined, label, tag, text: (e.textContent || "").trim().slice(0, 80), attrs, ancestors: anc, box: { x: r.x, y: r.y, w: r.width, h: r.height } } };
  };
  const send = (kind: string, el: Element, extra: any = {}) => { const d = describe(el); w.__apexRecord({ kind, locator: d.loc, features: d.features, ...extra }); };
  document.addEventListener("click", ev => { const t = (ev.target as Element).closest("button, a, [role=button], [role=link], input[type=submit], input[type=checkbox], input[type=radio], [data-testid]"); if (!t) return; if ((t as HTMLInputElement).type === "checkbox" || (t as HTMLInputElement).type === "radio") return; send("click", t); }, true);
  document.addEventListener("input", ev => { const t = ev.target as HTMLInputElement; if (!/INPUT|TEXTAREA/.test(t.tagName) || ["checkbox", "radio"].includes(t.type)) return; send("fill", t, { value: t.value, secret: t.type === "password" }); }, true);
  document.addEventListener("change", ev => { const t = ev.target as HTMLInputElement; if (t.tagName === "SELECT") send("select", t, { value: (t as any).value }); else if (["checkbox", "radio"].includes(t.type)) send("check", t, { value: String(t.checked) }); }, true);
  document.addEventListener("keydown", ev => { if (ev.key === "Enter" && (ev.target as HTMLElement).tagName !== "TEXTAREA") w.__apexRecord({ kind: "press", value: "Enter" }); }, true);
};

export class Recorder {
  readonly events: RecordedEvent[] = [];
  private page: Page;
  constructor(page: Page) { this.page = page; }

  async start() {
    await this.page.exposeBinding("__apexRecord", (_src, e: Omit<RecordedEvent, "at">) => this.push({ ...e, at: Date.now() }));
    await this.page.addInitScript(RECORDER_JS);
    this.page.on("framenavigated", f => { if (f === this.page.mainFrame() && !this.events.some(e => e.kind === "navigate")) this.push({ kind: "navigate", url: f.url(), at: Date.now() }); });
    await this.page.evaluate(RECORDER_JS).catch(() => {});
  }

  private push(e: RecordedEvent) {
    const last = this.events.at(-1);
    // Coalesce keystrokes into one fill per field.
    if (e.kind === "fill" && last?.kind === "fill" && JSON.stringify(last.locator) === JSON.stringify(e.locator)) { last.value = e.value; return; }
    this.events.push(e);
  }

  /** Builds a DSL v4 test. Typed passwords become secret variables; recorded fingerprints are returned for seeding. */
  toTest(meta: { id: string; name: string; objective: string; baseUrlVar?: string }, assertions: StepDefinition[] = []): { test: TestDefinition; fingerprints: Record<string, unknown> } {
    const steps: StepDefinition[] = []; const variables: VariableDef[] = []; const fingerprints: Record<string, unknown> = {};
    let n = 0; const id = () => `r${++n}`;
    for (const e of this.events) {
      const sid = id();
      if (e.kind === "navigate") {
        const u = new URL(e.url!);
        if (meta.baseUrlVar) { variables.push({ name: meta.baseUrlVar, type: "string", source: "environment" }); steps.push({ id: sid, type: "navigate", target: `{{${meta.baseUrlVar}}}${u.pathname}${u.search}` }); }
        else steps.push({ id: sid, type: "navigate", target: e.url });
      } else if (e.kind === "press") steps.push({ id: sid, type: "press", value: e.value });
      else if (e.kind === "check") steps.push({ id: sid, type: e.value === "true" ? "check" : "uncheck", locator: e.locator });
      else {
        let value = e.value;
        if (e.secret) { const v = `secret${variables.filter(x => x.source === "secret").length + 1}`; variables.push({ name: v, type: "credential_ref", source: "secret" }); value = `{{${v}}}`; }
        steps.push({ id: sid, type: e.kind, locator: e.locator, ...(value !== undefined ? { value } : {}) });
      }
      if (e.features) fingerprints[sid] = e.features;
    }
    const uniq = [...new Map(variables.map(v => [v.name, v])).values()];
    return { test: { schemaVersion: "4.0", test: { id: meta.id, name: meta.name, type: "browser", objective: meta.objective, tags: ["recorded"] }, variables: uniq, steps: [...steps, ...assertions] }, fingerprints };
  }
}
