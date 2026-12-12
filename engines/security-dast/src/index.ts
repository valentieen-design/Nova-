// Passive DAST: inspects responses observed during functional journeys. Read-only: sends no attack traffic.
// Active scanning is DESIGNED only for environments marked non-production with written owner approval.
import type { Finding } from "../../../packages/runtime-sdk/src/index.ts";

export interface ObservedResponse { url: string; status: number; headers: Record<string, string>; setCookies?: string[]; body?: string; contentType?: string }

const HEADER_RULES: Array<{ id: string; header: string; severity: Finding["severity"]; message: string; htmlOnly?: boolean; httpsOnly?: boolean; test?: (v: string) => boolean }> = [
  { id: "APEX-SEC-001", header: "content-security-policy", severity: "serious", message: "Missing Content-Security-Policy header", htmlOnly: true },
  { id: "APEX-SEC-002", header: "x-content-type-options", severity: "moderate", message: "Missing X-Content-Type-Options: nosniff", test: v => v.toLowerCase() === "nosniff" },
  { id: "APEX-SEC-003", header: "x-frame-options", severity: "moderate", message: "Missing clickjacking protection (X-Frame-Options or CSP frame-ancestors)", htmlOnly: true },
  { id: "APEX-SEC-004", header: "strict-transport-security", severity: "serious", message: "Missing Strict-Transport-Security on HTTPS response", httpsOnly: true },
  { id: "APEX-SEC-005", header: "referrer-policy", severity: "minor", message: "Missing Referrer-Policy header", htmlOnly: true },
];

export function passiveScan(responses: ObservedResponse[], stepId: string): Finding[] {
  const out: Finding[] = []; const seen = new Set<string>();
  const add = (f: Omit<Finding, "kind" | "stepId">) => { const k = f.ruleId + "|" + f.target; if (!seen.has(k)) { seen.add(k); out.push({ kind: "security", stepId, ...f }); } };
  for (const r of responses) {
    const h = Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const html = (r.contentType ?? h["content-type"] ?? "").includes("text/html");
    const https = r.url.startsWith("https:");
    const origin = new URL(r.url).origin + new URL(r.url).pathname;
    for (const rule of HEADER_RULES) {
      if (rule.htmlOnly && !html) continue; if (rule.httpsOnly && !https) continue;
      const v = h[rule.header];
      if (rule.id === "APEX-SEC-003" && /frame-ancestors/i.test(h["content-security-policy"] ?? "")) continue;
      if (v === undefined || (rule.test && !rule.test(v))) add({ ruleId: rule.id, severity: rule.severity, message: rule.message, target: origin, tags: ["owasp-a05"] });
    }
    if (h["server"] && /\d/.test(h["server"])) add({ ruleId: "APEX-SEC-006", severity: "minor", message: `Server version disclosed: ${h["server"]}`, target: origin, tags: ["owasp-a05"] });
    if (h["x-powered-by"]) add({ ruleId: "APEX-SEC-007", severity: "minor", message: `Technology disclosed via X-Powered-By: ${h["x-powered-by"]}`, target: origin, tags: ["owasp-a05"] });
    if (h["access-control-allow-origin"] === "*" && /true/i.test(h["access-control-allow-credentials"] ?? "")) add({ ruleId: "APEX-SEC-008", severity: "serious", message: "CORS allows any origin with credentials", target: origin, tags: ["owasp-a01"] });
    for (const c of r.setCookies ?? []) {
      const name = c.split("=")[0];
      if (!/;\s*httponly/i.test(c)) add({ ruleId: "APEX-SEC-009", severity: "moderate", message: `Cookie '${name}' without HttpOnly`, target: origin, tags: ["owasp-a05"] });
      if (https && !/;\s*secure/i.test(c)) add({ ruleId: "APEX-SEC-010", severity: "moderate", message: `Cookie '${name}' without Secure`, target: origin, tags: ["owasp-a05"] });
      if (!/;\s*samesite=/i.test(c)) add({ ruleId: "APEX-SEC-011", severity: "minor", message: `Cookie '${name}' without SameSite`, target: origin, tags: ["owasp-a01"] });
    }
    if (r.status >= 500 && r.body && /(at \w+ \(|Traceback \(most recent|Exception in thread|SQLSTATE|ORA-\d{5})/.test(r.body))
      add({ ruleId: "APEX-SEC-012", severity: "serious", message: "Stack trace or database error exposed in response body", target: origin, tags: ["owasp-a05"] });
  }
  return out;
}
