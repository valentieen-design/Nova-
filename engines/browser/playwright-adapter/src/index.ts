// Browser adapter v4: executes DSL leaf steps with Playwright. Records element fingerprints on success and uses them
// for policy-gated healing on failure (element history -> candidate scoring -> decision). Adds frames, tabs, network
// mocking, HAR, device emulation, axe-core accessibility, visual baselines, web vitals, passive DAST and PDF checks.
import { chromium, firefox, webkit, devices, type Browser, type BrowserContext, type Page, type Locator, type FrameLocator } from "playwright-core";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { StepDefinition, LocatorSpec } from "../../../../packages/test-schema/src/index.ts";
import { interpolate, interpolateDeep, type Adapter, type ExecContext, type Inspection, type Finding } from "../../../../packages/runtime-sdk/src/index.ts";
import { decide, DEFAULT_POLICY, type ElementFeatures, type Candidate } from "../../locator-engine/src/index.ts";
import { axeScan, countAtLeast } from "../../../accessibility/src/index.ts";
import { compare, BaselineStore, type Mask } from "../../../visual/src/index.ts";
import { WEB_VITALS_JS } from "../../../performance/src/index.ts";
import { passiveScan, type ObservedResponse } from "../../../security-dast/src/index.ts";
import { parsePdf } from "../../../pdf/src/index.ts";

export interface BrowserAdapterOptions {
  executablePath?: string; headless?: boolean; fingerprintStore?: string; viewport?: { width: number; height: number };
  browserName?: "chromium" | "firefox" | "webkit"; device?: string; recordHar?: string; baselineDir?: string; acceptNewBaselines?: boolean;
  locale?: string; timezoneId?: string; geolocation?: { latitude: number; longitude: number }; traceparent?: string;
}

const FEATURES_JS = (el: Element) => {
  const e = el as HTMLElement;
  const label = (e.id && document.querySelector(`label[for="${e.id}"]`)?.textContent) || e.closest("label")?.textContent || "";
  const r = e.getBoundingClientRect();
  const attrs: Record<string, string> = {};
  for (const a of ["type", "name", "placeholder", "href"]) { const v = e.getAttribute(a); if (v) attrs[a] = v; }
  const anc: string[] = []; let p = e.parentElement; while (p && anc.length < 4) { anc.push(p.tagName.toLowerCase() + (p.id ? "#" + p.id : "")); p = p.parentElement; }
  const tag = e.tagName.toLowerCase();
  const role = e.getAttribute("role") || (tag === "button" || (tag === "input" && ["submit", "button"].includes((e as HTMLInputElement).type)) ? "button" : tag === "a" ? "link" : tag === "input" || tag === "textarea" ? "textbox" : tag);
  return { role, name: (e.getAttribute("aria-label") || e.textContent || (e as HTMLInputElement).value || "").trim().slice(0, 80), testId: e.getAttribute("data-testid") || undefined,
    label: label.trim(), tag, text: (e.textContent || "").trim().slice(0, 80), attrs, ancestors: anc, box: { x: r.x, y: r.y, w: r.width, h: r.height } };
};

/** Most stable locator for a matched element: test id > label > role+name > placeholder. */
export function suggestLocator(f: ElementFeatures): LocatorSpec | undefined {
  if (f.testId) return { strategy: "test_id", value: f.testId };
  if (f.label) return { strategy: "label", value: f.label };
  if (f.role && f.name && ["button", "link", "checkbox", "radio", "tab", "menuitem"].includes(f.role)) return { strategy: "role", role: f.role, name: f.name };
  if (f.attrs?.placeholder) return { strategy: "placeholder", value: f.attrs.placeholder };
  return undefined;
}

export class BrowserAdapter implements Adapter {
  private browser?: Browser; private context?: BrowserContext; private page?: Page; private fp: Record<string, ElementFeatures> = {};
  private opts: BrowserAdapterOptions;
  private consoleLog: string[] = []; private network: ObservedResponse[] = [];
  constructor(opts: BrowserAdapterOptions = {}) {
    this.opts = opts;
    if (opts.fingerprintStore && existsSync(opts.fingerprintStore)) this.fp = JSON.parse(readFileSync(opts.fingerprintStore, "utf8"));
  }

  private async ensure(): Promise<Page> {
    if (!this.page) {
      const name = this.opts.browserName ?? "chromium";
      const engine = { chromium, firefox, webkit }[name];
      const exe = this.opts.executablePath ?? (name === "chromium" ? process.env.APEX_CHROME ?? "/usr/bin/google-chrome" : undefined);
      this.browser = await engine.launch({ executablePath: exe, headless: this.opts.headless ?? true, args: name === "chromium" ? ["--no-sandbox"] : [] });
      const dev = this.opts.device ? devices[this.opts.device] : undefined;
      if (this.opts.device && !dev) throw new Error(`Unknown device profile '${this.opts.device}'`);
      if (this.opts.recordHar) mkdirSync(dirname(this.opts.recordHar), { recursive: true });
      this.context = await this.browser.newContext({
        ...(dev ?? { viewport: this.opts.viewport ?? { width: 1280, height: 800 } }), locale: this.opts.locale ?? "en-GB", timezoneId: this.opts.timezoneId ?? "UTC",
        geolocation: this.opts.geolocation, permissions: this.opts.geolocation ? ["geolocation"] : [], acceptDownloads: true,
        recordHar: this.opts.recordHar ? { path: this.opts.recordHar, content: "omit" } : undefined,
        extraHTTPHeaders: this.opts.traceparent ? { traceparent: this.opts.traceparent } : undefined,   // W3C trace context for root-cause
      });
      this.context.on("page", p => this.watch(p));
      this.page = await this.context.newPage();
    }
    return this.page;
  }

  private watch(p: Page) {
    p.on("console", m => { if (this.consoleLog.length < 500) this.consoleLog.push(`[${m.type()}] ${m.text()}`.slice(0, 300)); });
    p.on("pageerror", e => this.consoleLog.push(`[pageerror] ${e.message}`.slice(0, 300)));
    p.on("response", async r => {
      if (this.network.length > 2000) return;
      const h = await r.allHeaders().catch(() => ({} as Record<string, string>));
      const setCookies = (await r.headersArray().catch(() => [])).filter(x => x.name.toLowerCase() === "set-cookie").map(x => x.value);
      let body: string | undefined;
      if (r.status() >= 500) body = (await r.text().catch(() => "")).slice(0, 4000);
      this.network.push({ url: r.url(), status: r.status(), headers: h, setCookies, contentType: h["content-type"], body });
    });
  }

  private scope(page: Page, l: LocatorSpec): Page | FrameLocator { return l.frame ? page.frameLocator(l.frame) : page; }

  private resolve(page: Page, l: LocatorSpec): Locator {
    const s = this.scope(page, l) as Page;
    switch (l.strategy) {
      case "role": return s.getByRole(l.role as any, l.name ? { name: l.name, exact: true } : {});
      case "label": return s.getByLabel(l.value!, { exact: true });
      case "placeholder": return s.getByPlaceholder(l.value!);
      case "test_id": return s.getByTestId(l.value!);
      case "text": return s.getByText(l.value!, { exact: true });
      case "css": return s.locator(l.value!);
      case "xpath": return s.locator("xpath=" + l.value);
    }
  }

  /** Primary -> fallbacks -> fingerprint healing. Returns locator plus healing record if used. */
  private async find(step: StepDefinition, page: Page, timeoutMs: number): Promise<{ loc: Locator; healed?: unknown }> {
    const specs = [step.locator!, ...(step.locator!.fallbacks ?? [])];
    for (const [i, spec] of specs.entries()) {
      const loc = this.resolve(page, spec);
      try { await loc.first().waitFor({ state: "visible", timeout: i === 0 ? (specs.length > 1 ? Math.min(timeoutMs, 1500) : timeoutMs) : 1000 }); if (await loc.count() === 1) return { loc, healed: i > 0 ? { via: "fallback", index: i } : undefined }; } catch {}
    }
    const original = this.fp[step.id];
    if (!original) throw new Error(`Element not found for ${step.id} and no element history to heal from`);
    const root = step.locator!.frame ? page.frameLocator(step.locator!.frame).locator(":root") : page.locator(":root");
    const handles = await root.locator("button, a, input, select, textarea, [role], [data-testid]").elementHandles();
    const candidates: Candidate[] = [];
    const feats: ElementFeatures[] = [];
    for (const [i, h] of handles.entries()) { if (await h.isVisible()) { const f = await h.evaluate(FEATURES_JS); feats[i] = f; candidates.push({ ref: String(i), features: f }); } }
    const policy = { ...DEFAULT_POLICY, mode: step.healing ?? "allow", isAssertionTarget: step.type === "assert" };
    const d = decide(original, candidates, policy);
    if (d.action !== "heal") throw new Error(`Healing ${d.action}: ${d.reason}`);
    const el = handles[Number(d.candidate.ref)];
    const tag = "apex-heal-" + step.id.replace(/[^\w-]/g, "_");
    await el.evaluate((e, t) => e.setAttribute("data-apex-heal", t), tag);
    const base = step.locator!.frame ? page.frameLocator(step.locator!.frame) : page;
    return { loc: base.locator(`[data-apex-heal="${tag}"]`), healed: { via: "fingerprint", score: d.candidate.score, parts: d.candidate.parts, reason: d.reason, suggestedLocator: suggestLocator(feats[Number(d.candidate.ref)]) } };
  }

  private async remember(stepId: string, loc: Locator) {
    try { this.fp[stepId] = await loc.first().evaluate(FEATURES_JS); } catch {}
  }

  async inspect(): Promise<Inspection> {
    const p = this.page; if (!p) return {};
    return { url: p.url(), title: await p.title().catch(() => ""), dom: (await p.content().catch(() => "")).slice(0, 20000),
      console: this.consoleLog.slice(-50), network: this.network.slice(-50).map(n => `${n.status} ${n.url}`) };
  }

  async exec(step: StepDefinition, ctx: ExecContext) {
    const page = await this.ensure();
    const pg = this.page!;
    const t = step.timeoutMs ?? 5000;
    const evidence: string[] = [];
    const ok = (extra: Record<string, unknown> = {}) => ({ status: "passed" as const, evidence, ...extra });
    const shot = async (suffix = "") => { if (ctx.evidenceDir) { mkdirSync(ctx.evidenceDir, { recursive: true }); const p = join(ctx.evidenceDir, `${step.id.replace(/[^\w.-]/g, "_")}${suffix}.png`); await pg.screenshot({ path: p }); evidence.push(p); } };
    const assertRecord = (kind: string, passed: boolean, msg: string) => {
      ctx.assertions.push({ stepId: step.id, kind, passed, message: msg, mandatory: step.severity !== "minor" });
      return { status: passed ? "passed" as const : "failed" as const, evidence, message: msg };
    };
    const opt = step.options ?? {};
    switch (step.type) {
      case "navigate": await pg.goto(interpolate(step.target, ctx.vars)!, { timeout: t }); await shot(); return ok();
      case "reload": await pg.reload(); return ok();
      case "go_back": await pg.goBack(); return ok();
      case "switch_tab": {
        const pages = this.context!.pages(); const i = Number(step.value);
        if (!pages[i]) throw new Error(`No tab at index ${i} (open: ${pages.length})`);
        this.page = pages[i]; await this.page.bringToFront(); await this.page.waitForLoadState(); return ok({ message: `tab ${i}: ${this.page.url()}` });
      }
      case "press": await pg.keyboard.press(step.value!); return ok();
      case "screenshot": await shot(); return ok();
      case "mock_route": {
        const m = interpolateDeep(step.mock!, ctx.vars);
        await this.context!.route(m.urlPattern, async route => {
          if (m.delayMs) await new Promise(r => setTimeout(r, m.delayMs));
          if (m.abort) return route.abort();
          return route.fulfill({ status: m.status ?? 200, headers: { "content-type": "application/json", ...(m.headers ?? {}) }, body: typeof m.body === "string" ? m.body : JSON.stringify(m.body ?? {}) });
        });
        return ok({ message: `mocked ${m.urlPattern} -> ${m.abort ? "abort" : m.status ?? 200}` });
      }
      case "evaluate": {
        const v = await pg.evaluate(new Function(`return (async () => { ${interpolate(step.script, ctx.vars)} })()`) as any);
        if (step.target) ctx.vars[step.target] = typeof v === "string" ? v : JSON.stringify(v);
        return ok({ message: `evaluate -> ${String(ctx.vars[step.target ?? ""] ?? v).slice(0, 80)}` });
      }
      case "download": {
        // Click something that downloads a file; save it as evidence; assert on its name and size.
        const { loc } = await this.find(step, pg, t);
        const [dl] = await Promise.all([pg.waitForEvent("download", { timeout: t }), loc.first().click({ timeout: t })]);
        const dir = ctx.evidenceDir ?? join(tmpdir(), "apex-downloads"); mkdirSync(dir, { recursive: true });
        const name = dl.suggestedFilename(); const path = join(dir, `${step.id.replace(/[^\w.-]/g, "_")}-${name.replace(/[^\w.-]/g, "_")}`);
        await dl.saveAs(path); const bytes = statSync(path).size; evidence.push(path);
        ctx.vars[step.target!] = path; ctx.vars[step.target! + "_name"] = name;
        const a = step.assertion;
        if (a?.kind === "download_name_matches") return assertRecord(a.kind, new RegExp(String(a.expected)).test(name), `download ${name} (${bytes} B)`);
        if (a?.kind === "download_min_bytes") return assertRecord(a.kind, bytes >= Number(a.expected), `download ${name} ${bytes} B >= ${a.expected}`);
        return ok({ message: `download ${name} (${bytes} B)` });
      }
      case "click": case "fill": case "double_click": case "hover": case "select": case "check": case "uncheck": case "upload": case "scroll_to": case "extract_text": case "drag_to": {
        const { loc, healed } = await this.find(step, pg, t);
        if (!healed) await this.remember(step.id, loc);   // capture BEFORE acting: the action may hide or move the element
        const el = loc.first(); const val = interpolate(step.value, ctx.vars);
        switch (step.type) {
          case "click": await el.click({ timeout: t }); break;
          case "double_click": await el.dblclick({ timeout: t }); break;
          case "hover": await el.hover({ timeout: t }); break;
          case "fill": await el.fill(val!, { timeout: t }); break;
          case "select": await el.selectOption(val!, { timeout: t }); break;
          case "check": await el.check({ timeout: t }); break;
          case "uncheck": await el.uncheck({ timeout: t }); break;
          case "upload": await el.setInputFiles(step.files!.map(f => interpolate(f, ctx.vars)!), { timeout: t }); break;
          case "scroll_to": await el.scrollIntoViewIfNeeded({ timeout: t }); break;
          case "drag_to": await el.dragTo(pg.locator(interpolate(step.target, ctx.vars)!), { timeout: t }); break;
          case "extract_text": ctx.vars[step.target!] = ((await el.textContent({ timeout: t })) ?? (await el.inputValue().catch(() => ""))).trim(); break;
        }
        if (!["hover", "scroll_to", "extract_text"].includes(step.type)) await shot();
        return { status: "passed" as const, evidence, healed, message: healed ? "Recovered via healing; review recommended" : step.type === "extract_text" ? `${step.target}=${ctx.redactor.redact(ctx.vars[step.target!])}` : undefined };
      }
      case "wait_for": await this.resolve(pg, step.locator!).first().waitFor({ state: "visible", timeout: t }); return ok();
      case "wait_not_present": await this.resolve(pg, step.locator!).first().waitFor({ state: "detached", timeout: t }); return ok();
      case "assert": {
        const a = step.assertion!; let passed = false; let msg = "";
        const exp = typeof a.expected === "string" ? interpolate(a.expected, ctx.vars) : a.expected;
        if (a.kind === "url_contains") { passed = pg.url().includes(String(exp)); msg = `url=${pg.url()}`; }
        else if (a.kind === "title") { const tt = await pg.title(); passed = tt === exp; msg = `title=${tt}`; }
        else {
          const loc = this.resolve(pg, a.target!);
          const text = async () => (await loc.first().textContent({ timeout: t }))?.trim() ?? "";
          switch (a.kind) {
            case "visible": try { await loc.first().waitFor({ state: "visible", timeout: t }); passed = true; } catch { passed = false; } msg = "visible check"; break;
            case "hidden": passed = (await loc.count()) === 0 || !(await loc.first().isVisible()); msg = "hidden check"; break;
            case "text": { const tx = await text(); passed = tx === String(exp); msg = `text=${tx}`; break; }
            case "text_contains": { const tx = await text(); passed = tx.includes(String(exp)); msg = `text=${tx.slice(0, 120)}`; break; }
            case "text_matches": { const tx = await text(); passed = new RegExp(String(exp)).test(tx); msg = `text=${tx.slice(0, 120)}`; break; }
            case "count": { const n = await loc.count(); passed = n === a.expected; msg = `count=${n}`; break; }
            case "attribute": { const v = await loc.first().getAttribute(a.path!, { timeout: t }); passed = v === exp; msg = `${a.path}=${v}`; break; }
            case "value": { const v = await loc.first().inputValue({ timeout: t }); passed = v === exp; msg = `value=${v}`; break; }
            case "enabled": passed = await loc.first().isEnabled({ timeout: t }); msg = `enabled=${passed}`; break;
            case "disabled": passed = await loc.first().isDisabled({ timeout: t }); msg = `disabled=${passed}`; break;
            case "checked": passed = await loc.first().isChecked({ timeout: t }); msg = `checked=${passed}`; break;
            default: throw new Error(`Browser adapter does not implement assertion '${a.kind}'`);
          }
        }
        const r = assertRecord(a.kind, passed, ctx.redactor.redact(msg));
        if (!passed) await shot("-fail");
        return r;
      }
      case "a11y_scan": {
        const findings = await axeScan(pg, step.id, { tags: opt.tags as string[] | undefined, include: opt.include as string[] | undefined, exclude: opt.exclude as string[] | undefined, disableRules: opt.disableRules as string[] | undefined });
        ctx.findings.push(...findings);
        const n = countAtLeast(findings, (opt.minSeverity as Finding["severity"]) ?? "minor");
        const max = Number(step.assertion?.expected ?? 0);
        const rules = [...new Set(findings.map(f => f.ruleId))];
        return assertRecord("a11y_violations_max", n <= max, `violations=${n} [${rules.join(",")}] (axe-core)`);
      }
      case "visual_check": {
        if (!this.opts.baselineDir) throw new Error("visual_check requires baselineDir");
        await pg.evaluate(() => document.fonts?.ready);
        const maskLocs = ((opt.maskSelectors as string[]) ?? []).map(s => pg.locator(s));
        const png = await pg.screenshot({ fullPage: !!opt.fullPage, animations: "disabled", caret: "hide", mask: maskLocs, maskColor: "#FF00FF" });
        const store = new BaselineStore(this.opts.baselineDir); const name = step.value!;
        const base = store.get(ctx.testId, name);
        if (ctx.evidenceDir) { mkdirSync(ctx.evidenceDir, { recursive: true }); const p = join(ctx.evidenceDir, `${step.id}-visual.png`); writeFileSync(p, png); evidence.push(p); }
        if (!base || this.opts.acceptNewBaselines) { store.accept(ctx.testId, name, png, base ? "accept-flag" : "first-run"); return ok({ message: `baseline ${base ? "replaced" : "created"}: ${name}` }); }
        const res = compare(base, png, { threshold: Number(opt.pixelThreshold ?? 0.1), masks: (opt.masks as Mask[]) ?? [] });
        if (ctx.evidenceDir && res.diffPng) { const p = join(ctx.evidenceDir, `${step.id}-diff.png`); writeFileSync(p, res.diffPng); evidence.push(p); }
        const max = Number(step.assertion?.expected ?? 0.001);
        const passed = !res.sizeMismatch && res.diffRatio <= max;
        if (!passed) ctx.findings.push({ kind: "visual", ruleId: "visual-diff", severity: "moderate", message: `diff ${(res.diffRatio * 100).toFixed(3)}% (ssim ${res.ssim})`, stepId: step.id, target: name });
        return assertRecord("visual_diff_max", passed, `diffRatio=${res.diffRatio.toFixed(5)} ssim=${res.ssim} pixels=${res.diffPixels}${res.expiredMasks.length ? " expiredMasks=" + res.expiredMasks.join(",") : ""}`);
      }
      case "perf_metrics": {
        const m = await pg.evaluate(WEB_VITALS_JS);
        for (const [k, v] of Object.entries(m)) ctx.vars[`perf_${k}`] = String(Math.round(v * 1000) / 1000);
        if (step.assertion) {
          const metric = step.assertion.path ?? "load"; const v = m[metric];
          return assertRecord("web_vital_lt", v !== undefined && v < Number(step.assertion.expected), `${metric}=${v?.toFixed(1)} (limit ${step.assertion.expected})`);
        }
        return ok({ message: Object.entries(m).map(([k, v]) => `${k}=${Math.round(v)}`).join(" "), data: m });
      }
      case "security_scan": {
        await pg.waitForLoadState("networkidle").catch(() => {});
        const findings = passiveScan(this.network, step.id);
        ctx.findings.push(...findings);
        const n = countAtLeast(findings, (opt.minSeverity as Finding["severity"]) ?? "serious");
        return assertRecord("security_findings_max", n <= Number(step.assertion?.expected ?? 0), `findings>=${opt.minSeverity ?? "serious"}: ${n} [${[...new Set(findings.map(f => f.ruleId))].join(",")}] of ${this.network.length} responses`);
      }
      case "pdf_check": {
        const url = new URL(interpolate(step.target, ctx.vars)!, pg.url() === "about:blank" ? undefined : pg.url()).toString();
        const res = await this.context!.request.get(url, { timeout: t });
        const info = parsePdf(Buffer.from(await res.body()));
        if (ctx.evidenceDir) { mkdirSync(ctx.evidenceDir, { recursive: true }); const p = join(ctx.evidenceDir, `${step.id}.pdf`); writeFileSync(p, await res.body()); evidence.push(p); }
        const a = step.assertion!;
        if (a.kind === "pdf_page_count") return assertRecord(a.kind, info.pages === a.expected, `pages=${info.pages}`);
        return assertRecord("pdf_text_contains", info.text.includes(String(interpolate(String(a.expected), ctx.vars))), `pdf text (${info.text.length} chars, ${info.pages} pages)`);
      }
      default: throw new Error(`Browser adapter does not implement '${step.type}'`);
    }
  }

  observedResponses(): ObservedResponse[] { return this.network; }

  async close() {
    if (this.opts.fingerprintStore) { mkdirSync(join(this.opts.fingerprintStore, ".."), { recursive: true }); writeFileSync(this.opts.fingerprintStore, JSON.stringify(this.fp, null, 2)); }
    await this.context?.close();   // flushes HAR
    await this.browser?.close();
  }
}
