// Root-cause correlation: join a failing step's time window (+ W3C trace id when propagated) with backend spans.
// Output is UNKNOWN when there is no telemetry: the engine never guesses a service.
export interface Span { traceId: string; spanId: string; parentSpanId?: string; name: string; service: string; startMs: number; endMs: number; error: boolean; errorMessage?: string; attributes?: Record<string, string | number> }
export interface StepWindow { stepId: string; startMs: number; endMs: number; traceIds?: string[] }
export interface RootCause { status: "identified" | "candidates" | "unknown"; service?: string; span?: string; message?: string; confidence: "high" | "medium" | "low"; chain: string[]; evidence: string[] }

/** Converts OTLP/JSON resourceSpans into flat spans. */
export function fromOtlp(otlp: any): Span[] {
  const out: Span[] = [];
  for (const rs of otlp.resourceSpans ?? []) {
    const service = rs.resource?.attributes?.find((a: any) => a.key === "service.name")?.value?.stringValue ?? "unknown";
    for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) out.push({
      traceId: s.traceId, spanId: s.spanId, parentSpanId: s.parentSpanId || undefined, name: s.name, service,
      startMs: Number(BigInt(s.startTimeUnixNano) / 1000000n), endMs: Number(BigInt(s.endTimeUnixNano) / 1000000n),
      error: s.status?.code === 2, errorMessage: s.status?.message,
      attributes: Object.fromEntries((s.attributes ?? []).map((a: any) => [a.key, a.value?.stringValue ?? a.value?.intValue])),
    });
  }
  return out;
}

export function correlate(win: StepWindow, spans: Span[], slackMs = 250): RootCause {
  if (!spans.length) return { status: "unknown", confidence: "low", chain: [], evidence: ["No backend telemetry available for this run"] };
  const inWin = spans.filter(s => (win.traceIds?.length ? win.traceIds.includes(s.traceId) : true) && s.endMs >= win.startMs - slackMs && s.startMs <= win.endMs + slackMs);
  const errors = inWin.filter(s => s.error || Number(s.attributes?.["http.response.status_code"] ?? s.attributes?.["http.status_code"] ?? 0) >= 500);
  if (!errors.length) return { status: "unknown", confidence: "low", chain: [], evidence: [`${inWin.length} spans in window, none errored`] };
  const byId = new Map(spans.map(s => [s.spanId, s]));
  // Deepest errored span with no errored children is the origin; walk parents for the propagation chain.
  const leaves = errors.filter(e => !errors.some(c => c.parentSpanId === e.spanId));
  const depth = (s: Span) => { let d = 0, p = s.parentSpanId; while (p && byId.has(p)) { d++; p = byId.get(p)!.parentSpanId; } return d; };
  leaves.sort((a, b) => depth(b) - depth(a));
  const origin = leaves[0];
  const chain: string[] = []; let cur: Span | undefined = origin;
  while (cur) { chain.unshift(`${cur.service}:${cur.name}`); cur = cur.parentSpanId ? byId.get(cur.parentSpanId) : undefined; }
  const services = new Set(leaves.map(l => l.service));
  return {
    status: services.size === 1 ? "identified" : "candidates", service: origin.service, span: origin.name, message: origin.errorMessage,
    confidence: win.traceIds?.length && services.size === 1 ? "high" : services.size === 1 ? "medium" : "low",
    chain, evidence: leaves.slice(0, 5).map(l => `${l.service} ${l.name} ${l.errorMessage ?? "error"} [trace ${l.traceId.slice(0, 8)}]`),
  };
}
