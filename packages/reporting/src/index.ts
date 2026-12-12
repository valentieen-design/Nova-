import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RunResult } from "../../runtime-sdk/src/index.ts";

const esc = (s: string) => s.replace(/[<>&"']/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]!));

export function junitXml(results: RunResult[]): string {
  const cases = results.flatMap(r => r.steps.map(s => {
    const body = s.status === "failed" ? `<failure message="${esc(s.message ?? "failed")}"/>` : s.status === "error" ? `<error message="${esc(s.message ?? "error")}"/>` : s.status === "skipped" ? "<skipped/>" : "";
    return `    <testcase classname="${esc(r.testName)}" name="${esc(s.stepId + " " + s.type)}" time="${(s.durationMs / 1000).toFixed(3)}">${body}</testcase>`;
  }));
  const fails = results.flatMap(r => r.steps).filter(s => s.status === "failed").length;
  const errs = results.flatMap(r => r.steps).filter(s => s.status === "error").length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="apex" tests="${cases.length}" failures="${fails}" errors="${errs}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`;
}

/** Evidence manifest: every artifact with its sha256 so bundles are tamper-evident. */
export function evidenceManifest(result: RunResult) {
  const items = result.steps.flatMap(s => s.evidence.map(p => ({ stepId: s.stepId, path: p, sha256: createHash("sha256").update(readFileSync(p)).digest("hex") })));
  return { test: result.testName, status: result.status, generatedAt: new Date().toISOString(), items };
}

import type { Finding } from "../../runtime-sdk/src/index.ts";

/** SARIF 2.1.0 for accessibility, security and visual findings (GitHub code scanning, Azure DevOps, IDEs). */
export function sarif(findings: Finding[], tool = "APEX Quality Engine", version = "4.0.0"): object {
  const rules = [...new Map(findings.map(f => [f.ruleId, f])).values()].map(f => ({ id: f.ruleId, shortDescription: { text: f.message }, helpUri: f.helpUrl, properties: { tags: f.tags ?? [f.kind] } }));
  const level = (s: Finding["severity"]) => s === "critical" || s === "serious" ? "error" : s === "moderate" ? "warning" : "note";
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0",
    runs: [{ tool: { driver: { name: tool, version, informationUri: "https://example.invalid/apex", rules } },
      results: findings.map(f => ({ ruleId: f.ruleId, level: level(f.severity), message: { text: `${f.message}${f.target ? ` (${f.target})` : ""}` },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.target?.startsWith("http") ? f.target : `apex://step/${f.stepId}` } } }],
        properties: { kind: f.kind, severity: f.severity, stepId: f.stepId } })) }],
  };
}

/** Self-contained HTML run report (no external assets) for sharing and archiving. */
export function htmlReport(results: RunResult[], title = "APEX run report"): string {
  const pill = (s: string) => `<span class="p ${s}">${s.toUpperCase()}</span>`;
  const rows = results.map(r => `<section><h2>${esc(r.testName)} ${pill(r.status)}</h2><p>${r.durationMs} ms · assertions ${r.assertions.filter(a => a.passed).length}/${r.assertions.length}${r.datasetRow !== undefined ? ` · dataset row ${r.datasetRow}` : ""}</p>
<table><tr><th>Step</th><th>Type</th><th>Status</th><th>ms</th><th>Detail</th></tr>${r.steps.map(s => `<tr><td>${esc(s.stepId)}</td><td>${esc(s.type)}</td><td>${pill(s.status)}</td><td>${s.durationMs}</td><td>${esc(s.message ?? "")}${s.healed ? ` <b>healed via ${esc((s.healed as any).via)}</b>` : ""}</td></tr>`).join("")}</table>
${(r.findings ?? []).length ? `<h3>Findings</h3><ul>${r.findings!.map(f => `<li>[${f.kind}/${f.severity}] ${esc(f.ruleId)}: ${esc(f.message)} ${esc(f.target ?? "")}</li>`).join("")}</ul>` : ""}</section>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px system-ui,sans-serif;margin:24px;color:#14213d}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e3e8ef;padding:4px 8px;text-align:left}
.p{border-radius:8px;padding:1px 8px;font-size:11px;font-weight:700}.passed{background:#d9f2e3;color:#14532d}.failed,.error{background:#fde2e1;color:#7f1d1d}.skipped,.cancelled{background:#eef1f5;color:#475569}</style></head>
<body><h1>${esc(title)}</h1><p>Generated ${new Date().toISOString()}</p>${rows}</body></html>`;
}
