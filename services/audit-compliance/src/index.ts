// Tamper-evident audit log: each entry carries sha256(prevHash + canonical entry). Any edit, deletion or reorder
// breaks verification from that point. Complements the database's append-only trigger (defence in depth).
import { createHash } from "node:crypto";
import { canonicalJson } from "../../../packages/dsl-validator/src/index.ts";

export interface AuditEntry { seq: number; at: string; actor: string; action: string; resource: string; workspaceId?: string; details?: Record<string, unknown>; prevHash: string; hash: string }

export class AuditChain {
  readonly entries: AuditEntry[] = [];
  static GENESIS = "sha256:" + "0".repeat(64);
  append(e: Omit<AuditEntry, "seq" | "at" | "prevHash" | "hash"> & { at?: string }): AuditEntry {
    const prevHash = this.entries.at(-1)?.hash ?? AuditChain.GENESIS;
    const body = { seq: this.entries.length + 1, at: e.at ?? new Date().toISOString(), actor: e.actor, action: e.action, resource: e.resource, workspaceId: e.workspaceId, details: e.details, prevHash };
    const entry = { ...body, hash: "sha256:" + createHash("sha256").update(prevHash + canonicalJson(body)).digest("hex") };
    this.entries.push(entry); return entry;
  }
  static verify(entries: AuditEntry[]): { valid: boolean; brokenAt?: number; reason?: string } {
    let prev = AuditChain.GENESIS;
    for (const [i, e] of entries.entries()) {
      if (e.seq !== i + 1) return { valid: false, brokenAt: e.seq, reason: "sequence gap or reorder" };
      if (e.prevHash !== prev) return { valid: false, brokenAt: e.seq, reason: "previous hash mismatch" };
      const { hash, ...body } = e;
      const h = "sha256:" + createHash("sha256").update(prev + canonicalJson(body)).digest("hex");
      if (h !== hash) return { valid: false, brokenAt: e.seq, reason: "entry content altered" };
      prev = hash;
    }
    return { valid: true };
  }
}
