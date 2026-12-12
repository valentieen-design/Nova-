// Visual engine: baseline lineage, pixel diff with anti-alias tolerance, named masks, structural similarity (SSIM).
import { PNG } from "pngjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

export interface Mask { name: string; x: number; y: number; w: number; h: number; owner?: string; expires?: string }
export interface VisualResult { width: number; height: number; diffPixels: number; diffRatio: number; ssim: number; sizeMismatch: boolean; diffPng?: Buffer; maskedPixels: number; expiredMasks: string[] }

const lum = (d: Buffer, i: number) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

export function compare(baseline: Buffer, current: Buffer, opts: { threshold?: number; masks?: Mask[]; now?: Date } = {}): VisualResult {
  const a = PNG.sync.read(baseline), b = PNG.sync.read(current);
  const now = opts.now ?? new Date();
  const expiredMasks = (opts.masks ?? []).filter(m => m.expires && new Date(m.expires) < now).map(m => m.name);
  const masks = (opts.masks ?? []).filter(m => !expiredMasks.includes(m.name));   // expired masks stop hiding regressions
  if (a.width !== b.width || a.height !== b.height)
    return { width: b.width, height: b.height, diffPixels: b.width * b.height, diffRatio: 1, ssim: 0, sizeMismatch: true, maskedPixels: 0, expiredMasks };
  const { width: w, height: h } = a;
  const masked = (x: number, y: number) => masks.some(m => x >= m.x && x < m.x + m.w && y >= m.y && y < m.y + m.h);
  const tol = (opts.threshold ?? 0.1) * 255;
  const out = new PNG({ width: w, height: h });
  let diff = 0, maskedPx = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (masked(x, y)) { maskedPx++; out.data.set([255, 255, 0, 60], i); continue; }
    const delta = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    if (delta > tol) { diff++; out.data.set([255, 0, 64, 255], i); }
    else { const g = lum(a.data, i) * 0.3 + 178; out.data.set([g, g, g, 255], i); }
  }
  return { width: w, height: h, diffPixels: diff, diffRatio: diff / Math.max(1, w * h - maskedPx), ssim: ssim(a, b, 8), sizeMismatch: false, diffPng: PNG.sync.write(out), maskedPixels: maskedPx, expiredMasks };
}

/** Mean SSIM over 8x8 windows on luminance (Wang et al. 2004 constants). */
export function ssim(a: PNG, b: PNG, win = 8): number {
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2; let total = 0, n = 0;
  for (let y = 0; y + win <= a.height; y += win) for (let x = 0; x + win <= a.width; x += win) {
    let ma = 0, mb = 0; const N = win * win; const va: number[] = [], vb: number[] = [];
    for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) { const k = ((y + j) * a.width + x + i) * 4; const p = lum(a.data, k), q = lum(b.data, k); va.push(p); vb.push(q); ma += p; mb += q; }
    ma /= N; mb /= N; let sa = 0, sb = 0, cov = 0;
    for (let k = 0; k < N; k++) { sa += (va[k] - ma) ** 2; sb += (vb[k] - mb) ** 2; cov += (va[k] - ma) * (vb[k] - mb); }
    sa /= N - 1; sb /= N - 1; cov /= N - 1;
    total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (sa + sb + C2)); n++;
  }
  return n ? +(total / n).toFixed(4) : 1;
}

/** Baseline store: <root>/<testId>/<name>.png with a sha256 lineage file. First run creates the baseline. */
export class BaselineStore {
  root: string;
  constructor(root: string) { this.root = root; }
  path(testId: string, name: string) { return join(this.root, testId, `${name}.png`); }
  get(testId: string, name: string): Buffer | undefined { const p = this.path(testId, name); return existsSync(p) ? readFileSync(p) : undefined; }
  accept(testId: string, name: string, png: Buffer, approver = "system") {
    const p = this.path(testId, name); mkdirSync(dirname(p), { recursive: true });
    if (existsSync(p)) copyFileSync(p, p.replace(/\.png$/, `.${Date.now()}.prev.png`));
    writeFileSync(p, png);
    const lineage = p.replace(/\.png$/, ".lineage.jsonl");
    writeFileSync(lineage, JSON.stringify({ at: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex"), approver }) + "\n", { flag: "a" });
  }
}
