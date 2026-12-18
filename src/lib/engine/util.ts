/** Small, dependency-free statistics helpers used across the engine. */

export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

export function mean(a: number[]): number {
  if (!a.length) return NaN;
  let s = 0;
  for (const v of a) s += v;
  return s / a.length;
}

export function quantile(a: number[], q: number): number {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export const median = (a: number[]) => quantile(a, 0.5);

/** Median absolute deviation (unscaled). */
export function mad(a: number[], med?: number): number {
  if (!a.length) return NaN;
  const m = med ?? median(a);
  return median(a.map((v) => Math.abs(v - m)));
}

/**
 * Robust z-score using MAD with a caller-provided scale floor, which keeps zero-variance
 * baselines safe (no division by zero, no infinite scores).
 */
export function robustZ(x: number, med: number, madValue: number, scaleFloor: number): number {
  const scale = Math.max(madValue / 0.6745, scaleFloor, 1e-9);
  return (x - med) / scale;
}

export interface TrendFit {
  slope: number;
  intercept: number;
  slopeLo: number;
  slopeHi: number;
  consistency: number; // fraction of pairwise slopes sharing the median slope's sign
  n: number;
}

/** Theil-Sen estimator: median of pairwise slopes. Robust to outliers. */
export function theilSen(xs: number[], ys: number[]): TrendFit | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const slopes: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = xs[j] - xs[i];
      if (dx !== 0) slopes.push((ys[j] - ys[i]) / dx);
    }
  }
  if (!slopes.length) return null;
  const slope = median(slopes);
  const intercept = median(ys.map((y, i) => y - slope * xs[i]));
  const sign = Math.sign(slope);
  const consistency = sign === 0 ? 0 : slopes.filter((s) => Math.sign(s) === sign).length / slopes.length;
  return { slope, intercept, slopeLo: quantile(slopes, 0.25), slopeHi: quantile(slopes, 0.75), consistency, n };
}

/** Ordinary least squares y = a + b x */
export function ols(xs: number[], ys: number[]): { a: number; b: number } | null {
  const n = xs.length;
  if (n < 3) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  if (sxx < 1e-12) return null;
  const b = sxy / sxx;
  return { a: my - b * mx, b };
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const shortHash = (s: string, len = 6) => hashString(s).toString(36).padStart(len, "0").slice(0, len);

export function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

export function pct(x: number | null | undefined, digits = 1): string {
  return x == null || Number.isNaN(x) ? "n/a" : `${(x * 100).toFixed(digits)}%`;
}

export function round(x: number, d = 2): number {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

export function groupBy<T>(arr: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of arr) {
    const k = key(it);
    const l = m.get(k);
    if (l) l.push(it);
    else m.set(k, [it]);
  }
  return m;
}

export function uniq<T>(a: T[]): T[] {
  return [...new Set(a)];
}
