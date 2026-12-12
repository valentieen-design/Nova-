// Learned waits: each step's timeout comes from how long that step actually took in past passing runs,
// instead of a hard-coded constant. timeout = clamp(p95 * factor, floor, cap); below minSamples the default applies.
import type { WaitModel } from "../../../../packages/runtime-sdk/src/index.ts";

export class LearnedWaits implements WaitModel {
  private h = new Map<string, number[]>();
  o: { floorMs: number; capMs: number; factor: number; minSamples: number; window: number };
  constructor(o: Partial<LearnedWaits["o"]> = {}) { this.o = { floorMs: 1000, capMs: 30000, factor: 2, minSamples: 5, window: 50, ...o }; }
  record(key: string, ms: number) { const a = this.h.get(key) ?? []; a.push(ms); if (a.length > this.o.window) a.shift(); this.h.set(key, a); }
  timeoutFor(key: string): number | undefined {
    const a = [...(this.h.get(key) ?? [])].sort((x, y) => x - y); if (a.length < this.o.minSamples) return undefined;
    const p95 = a[Math.min(a.length - 1, Math.ceil(0.95 * a.length) - 1)];
    return Math.round(Math.min(this.o.capMs, Math.max(this.o.floorMs, p95 * this.o.factor)));
  }
  explain(key: string) { const a = this.h.get(key) ?? []; return { samples: a.length, timeoutMs: this.timeoutFor(key), rule: `clamp(p95 x ${this.o.factor}, ${this.o.floorMs}, ${this.o.capMs}) after ${this.o.minSamples} samples` }; }
  toJSON() { return Object.fromEntries(this.h); }
  static from(j: Record<string, number[]>, o?: Partial<LearnedWaits["o"]>) { const w = new LearnedWaits(o); for (const [k, v] of Object.entries(j)) for (const x of v) w.record(k, x); return w; }
}
