// Run lifecycle with enforced invariants. Retries create new attempts; evidence is never overwritten.

export type RunState = "CREATED" | "VALIDATING" | "QUEUED" | "ADMITTED" | "PROVISIONING" | "RUNNING" | "COLLECTING"
  | "PROCESSING" | "PASSED" | "FAILED" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "NEEDS_REVIEW";

const TERMINAL: RunState[] = ["PASSED", "FAILED", "ERROR", "CANCELLED", "TIMED_OUT"];

const ALLOWED: Record<RunState, RunState[]> = {
  CREATED: ["VALIDATING"], VALIDATING: ["QUEUED", "ERROR"], QUEUED: ["ADMITTED"], ADMITTED: ["PROVISIONING"],
  PROVISIONING: ["RUNNING", "ERROR"], RUNNING: ["COLLECTING", "TIMED_OUT"], COLLECTING: ["PROCESSING"],
  PROCESSING: ["PASSED", "FAILED", "ERROR", "NEEDS_REVIEW"], NEEDS_REVIEW: ["PASSED", "FAILED"],
  PASSED: [], FAILED: [], ERROR: [], CANCELLED: [], TIMED_OUT: [],
};

export interface Transition { from: RunState; to: RunState; at: string; reason?: string }
export interface AssertionOutcome { id: string; mandatory: boolean; status: "passed" | "failed" | "unresolved" }

export class Run {
  state: RunState = "CREATED";
  readonly history: Transition[] = [];
  readonly attempts: number[] = [];
  readonly pinned: Readonly<{ testVersionId: string; environmentSnapshotId: string; runnerImage: string }>;

  constructor(pinned: { testVersionId: string; environmentSnapshotId: string; runnerImage: string }) {
    this.pinned = Object.freeze({ ...pinned });
  }

  transition(to: RunState, reason?: string): void {
    if (to === "CANCELLED") {                       // idempotent cancel from any non-terminal state
      if (this.state === "CANCELLED") return;
      if (TERMINAL.includes(this.state)) throw new Error(`Cannot cancel terminal run (${this.state})`);
    } else if (!ALLOWED[this.state].includes(to)) {
      throw new Error(`Illegal transition ${this.state} -> ${to}`);
    }
    this.history.push({ from: this.state, to, at: new Date().toISOString(), reason });
    this.state = to;
  }

  newAttempt(): number {
    const n = (this.attempts.at(-1) ?? 0) + 1;
    this.attempts.push(n);
    return n;
  }

  /** PASSED only if every mandatory assertion passed; unresolved evidence is never a pass. */
  static outcome(assertions: AssertionOutcome[]): "PASSED" | "FAILED" | "NEEDS_REVIEW" {
    const mandatory = assertions.filter(a => a.mandatory);
    if (mandatory.length === 0) return "NEEDS_REVIEW";
    if (mandatory.some(a => a.status === "failed")) return "FAILED";
    if (mandatory.some(a => a.status === "unresolved")) return "NEEDS_REVIEW";
    return "PASSED";
  }
}
