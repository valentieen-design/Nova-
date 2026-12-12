// Notifications: Slack Block Kit, Microsoft Teams Adaptive Card (Workflows webhook) and generic signed webhooks.
// Delivery retries with exponential backoff; payloads are redacted upstream and never carry secrets.
import { createHmac } from "node:crypto";

export interface RunSummary { plan: string; status: "passed" | "failed" | "cancelled"; passed: number; failed: number; durationMs: number; url?: string; failures: Array<{ test: string; step?: string; reason: string; classification?: string }>; gate?: "pass" | "warn" | "block" }

const emoji = (s: string) => s === "passed" ? ":white_check_mark:" : s === "failed" ? ":x:" : ":warning:";

export function slackPayload(s: RunSummary) {
  return {
    text: `APEX ${s.plan}: ${s.status.toUpperCase()} (${s.passed} passed, ${s.failed} failed)`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: `APEX · ${s.plan}` } },
      { type: "section", fields: [
        { type: "mrkdwn", text: `*Status*\n${emoji(s.status)} ${s.status}` }, { type: "mrkdwn", text: `*Gate*\n${s.gate ?? "n/a"}` },
        { type: "mrkdwn", text: `*Passed / Failed*\n${s.passed} / ${s.failed}` }, { type: "mrkdwn", text: `*Duration*\n${(s.durationMs / 1000).toFixed(1)} s` }] },
      ...(s.failures.length ? [{ type: "section", text: { type: "mrkdwn", text: s.failures.slice(0, 8).map(f => `• *${f.test}*${f.step ? ` @ \`${f.step}\`` : ""}: ${f.reason}${f.classification ? ` _(${f.classification})_` : ""}`).join("\n") } }] : []),
      ...(s.url ? [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open run" }, url: s.url }] }] : []),
    ],
  };
}

export function teamsPayload(s: RunSummary) {
  return {
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.5",
      body: [
        { type: "TextBlock", size: "Large", weight: "Bolder", text: `APEX · ${s.plan}` },
        { type: "FactSet", facts: [{ title: "Status", value: s.status }, { title: "Gate", value: s.gate ?? "n/a" }, { title: "Passed", value: String(s.passed) }, { title: "Failed", value: String(s.failed) }] },
        ...s.failures.slice(0, 8).map(f => ({ type: "TextBlock", wrap: true, text: `**${f.test}** ${f.step ?? ""}: ${f.reason}` })),
      ],
      actions: s.url ? [{ type: "Action.OpenUrl", title: "Open run", url: s.url }] : [],
    } }],
  };
}

export function signWebhook(body: string, secret: string, ts = Math.floor(Date.now() / 1000)): Record<string, string> {
  return { "x-apex-timestamp": String(ts), "x-apex-signature": "v1=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex") };
}

export async function deliver(url: string, payload: unknown, o: { secret?: string; attempts?: number; baseDelayMs?: number; fetchImpl?: typeof fetch } = {}): Promise<{ ok: boolean; attempts: number; status?: number }> {
  const body = JSON.stringify(payload); const f = o.fetchImpl ?? fetch; let status: number | undefined;
  for (let a = 1; a <= (o.attempts ?? 4); a++) {
    try {
      const res = await f(url, { method: "POST", headers: { "content-type": "application/json", ...(o.secret ? signWebhook(body, o.secret) : {}) }, body, signal: AbortSignal.timeout(10000) });
      status = res.status;
      if (res.ok) return { ok: true, attempts: a, status };
      if (res.status < 500 && res.status !== 429) return { ok: false, attempts: a, status };   // client errors are not retried
    } catch {}
    await new Promise(r => setTimeout(r, (o.baseDelayMs ?? 250) * 2 ** (a - 1)));
  }
  return { ok: false, attempts: o.attempts ?? 4, status };
}
