import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

export interface EventEnvelope<P = unknown> {
  eventId: string; eventType: string; schemaVersion: "1.0"; occurredAt: string;
  workspaceId: string; runId: string; attemptId: string; sequence: number; producer: string; payload: P;
  signature?: string;
}

export function makeEvent<P>(e: Omit<EventEnvelope<P>, "eventId" | "occurredAt" | "schemaVersion">): EventEnvelope<P> {
  return { eventId: randomUUID(), occurredAt: new Date().toISOString(), schemaVersion: "1.0", ...e };
}

const body = (e: EventEnvelope) => JSON.stringify({ ...e, signature: undefined });

export function sign(e: EventEnvelope, key: string): EventEnvelope {
  return { ...e, signature: createHmac("sha256", key).update(body(e)).digest("hex") };
}

export function verify(e: EventEnvelope, key: string): boolean {
  if (!e.signature) return false;
  const expect = Buffer.from(createHmac("sha256", key).update(body(e)).digest("hex"));
  const got = Buffer.from(e.signature);
  return expect.length === got.length && timingSafeEqual(expect, got);
}

/** Ingestion: verify signature + workspace ownership, dedupe by eventId, enforce per-attempt monotonic sequence. */
export class EvidenceIngest {
  private seen = new Set<string>();
  private lastSeq = new Map<string, number>();
  readonly accepted: EventEnvelope[] = [];
  private keyFor: (producer: string) => string | undefined;
  private ownsRun: (ws: string, run: string) => boolean;
  constructor(keyFor: (producer: string) => string | undefined, ownsRun: (ws: string, run: string) => boolean) { this.keyFor = keyFor; this.ownsRun = ownsRun; }

  ingest(e: EventEnvelope): "accepted" | "duplicate" | "rejected_signature" | "rejected_owner" | "rejected_sequence" {
    const key = this.keyFor(e.producer);
    if (!key || !verify(e, key)) return "rejected_signature";
    if (!this.ownsRun(e.workspaceId, e.runId)) return "rejected_owner";
    if (this.seen.has(e.eventId)) return "duplicate";
    const last = this.lastSeq.get(e.attemptId) ?? 0;
    if (e.sequence <= last) return "rejected_sequence";
    this.seen.add(e.eventId);
    this.lastSeq.set(e.attemptId, e.sequence);
    this.accepted.push(e);
    return "accepted";
  }
}
