// Accessibility engine: real axe-core (MPL-2.0) injected into the page. WCAG 2.0/2.1/2.2 A+AA rule tags.
// Automated checks find a subset of WCAG failures; they never replace a manual audit.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Page } from "playwright-core";
import type { Finding } from "../../../packages/runtime-sdk/src/index.ts";

const require = createRequire(import.meta.url);
let AXE_SOURCE: string | undefined;
const axeSource = () => (AXE_SOURCE ??= readFileSync(require.resolve("axe-core/axe.min.js"), "utf8"));
export const axeVersion = (): string => require("axe-core/package.json").version;

export const DEFAULT_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];   // add "best-practice" per step via options.tags
const SEV: Record<string, Finding["severity"]> = { critical: "critical", serious: "serious", moderate: "moderate", minor: "minor" };

export interface A11yOptions { tags?: string[]; include?: string[]; exclude?: string[]; disableRules?: string[] }

export async function axeScan(page: Page, stepId: string, o: A11yOptions = {}): Promise<Finding[]> {
  // Inject through the DevTools protocol, not a <script> tag: strict-CSP applications block inline scripts (found by
  // dogfooding on the APEX console). Evaluation does not modify the page's CSP or DOM.
  if (!(await page.evaluate(() => !!(window as any).axe))) await page.evaluate(axeSource());
  const res: any = await page.evaluate(async (opts) => {
    const ctx: any = {}; if (opts.include?.length) ctx.include = opts.include; if (opts.exclude?.length) ctx.exclude = opts.exclude;
    return (window as any).axe.run(Object.keys(ctx).length ? ctx : document, {
      runOnly: { type: "tag", values: opts.tags }, resultTypes: ["violations"],
      rules: Object.fromEntries((opts.disableRules ?? []).map((r: string) => [r, { enabled: false }])),
    });
  }, { tags: o.tags ?? DEFAULT_TAGS, include: o.include, exclude: o.exclude, disableRules: o.disableRules });
  return res.violations.flatMap((v: any) => v.nodes.map((n: any) => ({
    kind: "a11y" as const, ruleId: v.id, severity: SEV[v.impact] ?? "moderate", message: v.help, stepId,
    target: n.target.join(" "), helpUrl: v.helpUrl, tags: v.tags.filter((t: string) => /^wcag|^best/.test(t)),
  })));
}

/** Severity gate: counts violations at or above `minSeverity`. */
export function countAtLeast(findings: Finding[], minSeverity: Finding["severity"] = "minor"): number {
  const order = ["info", "minor", "moderate", "serious", "critical"];
  return findings.filter(f => order.indexOf(f.severity) >= order.indexOf(minSeverity)).length;
}
