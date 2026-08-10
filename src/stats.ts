/**
 * Statistics for agent eval comparisons.
 *
 * Two ideas drive everything here:
 *
 * 1. Runs are not independent. Ten runs on one task tell you much less than one
 *    run on ten tasks. Task is the unit of generalization, so the bootstrap
 *    resamples tasks and the power math applies a design effect.
 * 2. Binary pass rates at n<30 have wide intervals. Wilson beats the normal
 *    approximation at the edges and never produces a bound outside [0,1].
 */

/** Deterministic RNG so a reported interval reproduces exactly. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Inverse standard normal CDF (Acklam), accurate to ~1e-9 over the useful range. */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new RangeError("p must be in (0,1)");
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416];
  const plow = 0.02425;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - plow) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export interface Interval {
  point: number;
  lo: number;
  hi: number;
}

/** Wilson score interval for a binomial proportion. */
export function wilson(successes: number, n: number, alpha = 0.05): Interval {
  if (n === 0) return { point: NaN, lo: 0, hi: 1 };
  const z = normalQuantile(1 - alpha / 2);
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { point: p, lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

export interface RunRow {
  task_id: string;
  arm: string;
  passed: boolean;
  [metric: string]: unknown;
}

/** Per-task mean of a numeric field, for arms that share a task set. */
export function byTask(rows: RunRow[], value: (r: RunRow) => number): Map<string, number> {
  const sums = new Map<string, { s: number; n: number }>();
  for (const r of rows) {
    const cur = sums.get(r.task_id) ?? { s: 0, n: 0 };
    cur.s += value(r);
    cur.n += 1;
    sums.set(r.task_id, cur);
  }
  return new Map([...sums].map(([k, v]) => [k, v.s / v.n]));
}

export interface PairedResult {
  tasks: number;
  meanA: number;
  meanB: number;
  delta: Interval;
  /** Fraction of bootstrap draws where B beat A. Not a p-value, read it as a direction score. */
  probBetter: number;
  /** Tasks where the arms disagree in direction, sorted by magnitude. Start debugging here. */
  movers: { task_id: string; delta: number }[];
}

/**
 * Cluster (task-level) paired bootstrap. Resamples tasks with replacement and
 * recomputes the difference in task-averaged means. Handles unequal replicate
 * counts and unequal per-task difficulty without pretending runs are iid.
 */
export function pairedBootstrap(
  armA: RunRow[],
  armB: RunRow[],
  value: (r: RunRow) => number = (r) => (r.passed ? 1 : 0),
  opts: { iters?: number; alpha?: number; seed?: number } = {},
): PairedResult {
  const { iters = 10000, alpha = 0.05, seed = 42 } = opts;
  const a = byTask(armA, value);
  const b = byTask(armB, value);
  const tasks = [...a.keys()].filter((t) => b.has(t)).sort();
  if (tasks.length === 0) throw new Error("arms share no tasks; cannot pair");

  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const meanA = mean(tasks.map((t) => a.get(t)!));
  const meanB = mean(tasks.map((t) => b.get(t)!));

  const rng = mulberry32(seed);
  const deltas = new Float64Array(iters);
  let better = 0;
  for (let i = 0; i < iters; i++) {
    let sa = 0;
    let sb = 0;
    for (let j = 0; j < tasks.length; j++) {
      const t = tasks[Math.floor(rng() * tasks.length)];
      sa += a.get(t)!;
      sb += b.get(t)!;
    }
    const d = (sb - sa) / tasks.length;
    deltas[i] = d;
    if (d > 0) better++;
  }
  const sorted = Array.from(deltas).sort((x, y) => x - y);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];

  const movers = tasks
    .map((t) => ({ task_id: t, delta: b.get(t)! - a.get(t)! }))
    .filter((m) => m.delta !== 0)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));

  return {
    tasks: tasks.length,
    meanA,
    meanB,
    delta: { point: meanB - meanA, lo: q(alpha / 2), hi: q(1 - alpha / 2) },
    probBetter: better / iters,
    movers,
  };
}

/**
 * Intraclass correlation from a one-way random effects model. High ICC means
 * runs on the same task cluster tightly, so extra replicates buy you little and
 * extra tasks buy you a lot.
 */
export function icc(rows: RunRow[], value: (r: RunRow) => number = (r) => (r.passed ? 1 : 0)): number {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const g = groups.get(r.task_id) ?? [];
    g.push(value(r));
    groups.set(r.task_id, g);
  }
  const k = groups.size;
  if (k < 2) return 0;
  const all = [...groups.values()].flat();
  const grand = all.reduce((s, x) => s + x, 0) / all.length;
  let ssb = 0;
  let ssw = 0;
  let n = 0;
  for (const g of groups.values()) {
    const m = g.reduce((s, x) => s + x, 0) / g.length;
    ssb += g.length * (m - grand) ** 2;
    for (const x of g) ssw += (x - m) ** 2;
    n += g.length;
  }
  const msb = ssb / (k - 1);
  const msw = n - k > 0 ? ssw / (n - k) : 0;
  const m0 = n / k;
  const v = (msb - msw) / m0;
  return Math.max(0, Math.min(1, v / (v + msw || 1)));
}

/**
 * Minimum detectable effect in percentage points, given the design.
 * `m` is replicates per task; the design effect discounts them by ICC.
 */
export function mde(opts: {
  baseline: number;
  tasks: number;
  replicates: number;
  icc?: number;
  alpha?: number;
  power?: number;
}): number {
  const { baseline, tasks, replicates, icc: rho = 0.3, alpha = 0.05, power = 0.8 } = opts;
  const designEffect = 1 + (replicates - 1) * rho;
  const nEff = (tasks * replicates) / designEffect;
  const z = normalQuantile(1 - alpha / 2) + normalQuantile(power);
  return z * Math.sqrt((2 * baseline * (1 - baseline)) / nEff);
}

export interface Dist {
  n: number;
  mean: number;
  sd: number;
  p50: number;
  p90: number;
  cv: number; // sd/mean. Cost predictability lives here.
}

/** Summary for continuous metrics: tokens, cost, turns, wall time. */
export function dist(xs: number[]): Dist {
  if (xs.length === 0) return { n: 0, mean: NaN, sd: NaN, p50: NaN, p90: NaN, cv: NaN };
  const s = [...xs].sort((a, b) => a - b);
  const mean = s.reduce((acc, x) => acc + x, 0) / s.length;
  const varr = s.length > 1
    ? s.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (s.length - 1)
    : 0;
  const sd = Math.sqrt(varr);
  const pct = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, mean, sd, p50: pct(0.5), p90: pct(0.9), cv: mean === 0 ? NaN : sd / mean };
}
