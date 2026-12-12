// Fair-share admission with tenant concurrency quotas, priority, leases and orphan reconciliation.

export interface Job { id: string; workspaceId: string; priority: number; modality: string; enqueuedAt: number }
export interface Lease { jobId: string; workerId: string; expiresAt: number }

export class FairScheduler {
  private queues = new Map<string, Job[]>();       // per workspace
  private running = new Map<string, number>();     // per workspace
  private leases = new Map<string, Lease & { job: Job }>();
  private rr: string[] = [];                         // round-robin order
  private quota: (ws: string) => number; private leaseMs: number; private now: () => number;
  constructor(quota: (ws: string) => number, leaseMs = 30_000, now = () => Date.now()) { this.quota = quota; this.leaseMs = leaseMs; this.now = now; }

  enqueue(job: Job) {
    if (!this.queues.has(job.workspaceId)) { this.queues.set(job.workspaceId, []); this.rr.push(job.workspaceId); }
    const q = this.queues.get(job.workspaceId)!;
    q.push(job); q.sort((a, b) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt);
  }

  /** Admit up to `capacity` jobs, rotating across workspaces so no tenant starves another. */
  admit(capacity: number, workerId: (j: Job) => string): Lease[] {
    const out: Lease[] = [];
    let idle = 0;
    while (out.length < capacity && idle < this.rr.length && this.rr.length) {
      const ws = this.rr.shift()!; this.rr.push(ws);
      const q = this.queues.get(ws)!;
      const running = this.running.get(ws) ?? 0;
      if (!q.length || running >= this.quota(ws)) { idle++; continue; }
      idle = 0;
      const job = q.shift()!;
      const lease = { jobId: job.id, workerId: workerId(job), expiresAt: this.now() + this.leaseMs };
      this.leases.set(job.id, { ...lease, job });
      this.running.set(ws, running + 1);
      out.push(lease);
    }
    return out;
  }

  heartbeat(jobId: string, workerId: string): boolean {
    const l = this.leases.get(jobId);
    if (!l || l.workerId !== workerId) return false;
    l.expiresAt = this.now() + this.leaseMs; return true;
  }

  complete(jobId: string) {
    const l = this.leases.get(jobId); if (!l) return;
    this.leases.delete(jobId);
    this.running.set(l.job.workspaceId, (this.running.get(l.job.workspaceId) ?? 1) - 1);
  }

  /** Expired leases go back to the queue head as new attempts. Returns requeued job IDs. */
  reconcile(): string[] {
    const t = this.now(); const requeued: string[] = [];
    for (const [id, l] of this.leases) if (l.expiresAt < t) { this.complete(id); this.enqueue({ ...l.job, priority: l.job.priority + 1 }); requeued.push(id); }
    return requeued;
  }

  depth(ws: string) { return this.queues.get(ws)?.length ?? 0; }
}
