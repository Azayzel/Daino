#!/usr/bin/env bun
/**
 * Daino compare — paired comparison of two bundles.
 *
 *   bun src/compare.ts <bundleA> <bundleB> [--db results.duckdb] [--metric passed]
 *                      [--iters 10000] [--alpha 0.05] [--json] [--fail-on-regression]
 *
 * Prints pass rate with Wilson bounds per arm, then the paired task-level delta
 * with a bootstrap interval, then efficiency and behavioral deltas.
 *
 * Exit codes: 0 ok, 1 regression detected (with --fail-on-regression), 2 bad input.
 */
import { readFile } from "node:fs/promises";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  dist,
  icc,
  mde,
  pairedBootstrap,
  wilson,
  type RunRow,
} from "./stats.ts";
import { diffManifests } from "./bundle.ts";
import type { BundleManifest } from "./schema.ts";

interface Args {
  a: string;
  b: string;
  db: string;
  iters: number;
  alpha: number;
  json: boolean;
  failOnRegression: boolean;
  manifests?: string;
}

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flag = (n: string, d?: string) => {
    const i = argv.indexOf(`--${n}`);
    return i === -1 ? d : argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--") && !argv[i - 1]?.startsWith("--"))
      pos.push(argv[i]);
  }
  if (pos.length < 2) {
    console.error(
      "usage: compare.ts <bundleA> <bundleB> [--db results.duckdb]",
    );
    process.exit(2);
  }
  return {
    a: pos[0],
    b: pos[1],
    db: flag("db", "results.duckdb")!,
    iters: Number(flag("iters", "10000")),
    alpha: Number(flag("alpha", "0.05")),
    json: argv.includes("--json"),
    failOnRegression: argv.includes("--fail-on-regression"),
    manifests: flag("manifests", "bundles"),
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pp = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}pp`;
const num = (x: number, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "-");

/** Continuous metrics where a lower value is the better outcome. */
const LOWER_IS_BETTER = [
  "total_tokens",
  "cost_usd",
  "turns",
  "wall_ms",
  "repeat_reads",
  "tool_errors",
  "hook_blocks",
  "tool_calls",
] as const;

async function loadRuns(db: string, bundles: string[]): Promise<RunRow[]> {
  const instance = await DuckDBInstance.create(db);
  const con = await instance.connect();
  // Only streams that passed the reducer's integrity checks can affect the verdict.
  const reader = await con.runAndReadAll(
    `SELECT * FROM valid_runs WHERE bundle_id IN (${bundles.map((b) => `'${b}'`).join(",")})`,
  );
  const rows = reader.getRowObjects() as unknown as RunRow[];
  con.closeSync();
  return rows.map((r) => ({ ...r, passed: Boolean(r.passed) }));
}

async function loadManifest(
  dir: string,
  id: string,
): Promise<BundleManifest | null> {
  try {
    return JSON.parse(await readFile(`${dir}/${id}/manifest.json`, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rows = await loadRuns(args.db, [args.a, args.b]);
  const A = rows.filter((r) => r.bundle_id === args.a);
  const B = rows.filter((r) => r.bundle_id === args.b);
  if (A.length === 0 || B.length === 0) {
    console.error(`no valid runs for ${A.length === 0 ? args.a : args.b}`);
    process.exit(2);
  }

  const armA = String(A[0].arm);
  const armB = String(B[0].arm);
  const wA = wilson(A.filter((r) => r.passed).length, A.length, args.alpha);
  const wB = wilson(B.filter((r) => r.passed).length, B.length, args.alpha);
  const paired = pairedBootstrap(A, B, (r) => (r.passed ? 1 : 0), {
    iters: args.iters,
    alpha: args.alpha,
  });

  const rho = icc([...A, ...B]);
  const repsA = A.length / new Set(A.map((r) => r.task_id)).size;
  const detectable = mde({
    baseline: wA.point,
    tasks: paired.tasks,
    replicates: repsA,
    icc: rho,
    alpha: args.alpha,
  });

  const metrics = LOWER_IS_BETTER.map((m) => {
    const get = (r: RunRow) => Number(r[m] ?? 0);
    const dA = dist(A.map(get));
    const dB = dist(B.map(get));
    const p = pairedBootstrap(A, B, get, {
      iters: Math.min(args.iters, 4000),
      alpha: args.alpha,
    });
    return {
      metric: m,
      a: dA,
      b: dB,
      delta: p.delta,
      relative: dA.mean === 0 ? NaN : p.delta.point / dA.mean,
    };
  });

  // Attribution guard: a delta means little when the arms differ in many ways.
  const [mA, mB] = await Promise.all([
    loadManifest(args.manifests!, args.a),
    loadManifest(args.manifests!, args.b),
  ]);
  const factors = mA && mB ? diffManifests(mA, mB) : null;

  const regressed = paired.delta.hi < 0;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          armA,
          armB,
          wilsonA: wA,
          wilsonB: wB,
          paired,
          icc: rho,
          mde: detectable,
          metrics,
          factors,
          regressed,
        },
        null,
        2,
      ),
    );
    process.exit(regressed && args.failOnRegression ? 1 : 0);
  }

  const line = "-".repeat(72);
  console.log(`\n${armA} (${args.a})  ->  ${armB} (${args.b})`);
  console.log(line);
  console.log(
    `tasks ${paired.tasks}   runs ${A.length} / ${B.length}   alpha ${args.alpha}   iters ${args.iters}`,
  );
  console.log("");
  console.log("OUTCOME");
  console.log(
    `  ${armA.padEnd(16)} ${pct(wA.point)}  [${pct(wA.lo)}, ${pct(wA.hi)}]`,
  );
  console.log(
    `  ${armB.padEnd(16)} ${pct(wB.point)}  [${pct(wB.lo)}, ${pct(wB.hi)}]`,
  );
  console.log(
    `  paired delta     ${pp(paired.delta.point)}  [${pp(paired.delta.lo)}, ${pp(paired.delta.hi)}]  P(better)=${paired.probBetter.toFixed(3)}`,
  );

  const verdict =
    paired.delta.lo > 0
      ? "IMPROVEMENT"
      : paired.delta.hi < 0
        ? "REGRESSION"
        : "INCONCLUSIVE";
  console.log(`  verdict          ${verdict}`);
  console.log("");

  console.log("EFFICIENCY AND BEHAVIOR  (negative favors " + armB + ")");
  console.log(
    `  ${"metric".padEnd(14)} ${"A mean".padStart(10)} ${"B mean".padStart(10)} ${"delta".padStart(11)} ${"95% CI".padStart(22)}  A cv`,
  );
  for (const m of metrics) {
    const d = m.metric === "cost_usd" ? 3 : m.metric === "wall_ms" ? 0 : 1;
    const ci = `[${num(m.delta.lo, d)}, ${num(m.delta.hi, d)}]`;
    const sig = m.delta.lo > 0 || m.delta.hi < 0 ? "*" : " ";
    console.log(
      `  ${m.metric.padEnd(14)} ${num(m.a.mean, d).padStart(10)} ${num(m.b.mean, d).padStart(10)} ${num(m.delta.point, d).padStart(10)}${sig} ${ci.padStart(22)}  ${num(m.a.cv, 2)}`,
    );
  }
  console.log("");

  console.log("DESIGN");
  console.log(
    `  ICC ${rho.toFixed(3)}  (runs within a task correlate this much)`,
  );
  console.log(
    `  smallest effect this design can detect at 80% power: ${pp(detectable)}`,
  );
  if (Math.abs(paired.delta.point) < detectable && verdict === "INCONCLUSIVE") {
    console.log(
      `  the observed delta is below that threshold; add tasks before believing it`,
    );
  }
  if (rho > 0.5) {
    console.log(
      `  high ICC: extra replicates are near-worthless here, add tasks instead`,
    );
  }
  if (factors && factors.length > 1) {
    console.log(
      `  WARNING: arms differ in ${factors.length} factors, so this delta has no single cause:`,
    );
    for (const f of factors.slice(0, 8)) console.log(`    ${f}`);
    if (factors.length > 8)
      console.log(`    ... and ${factors.length - 8} more`);
  } else if (factors) {
    console.log(
      `  factors changed: ${factors.length ? factors.join(", ") : "none (identical bundles)"}`,
    );
  }
  console.log("");

  if (paired.movers.length) {
    console.log("TOP MOVERS  (start debugging here)");
    for (const m of paired.movers.slice(0, 6)) {
      console.log(`  ${m.task_id.padEnd(14)} ${pp(m.delta)}`);
    }
    console.log("");
  }

  process.exit(regressed && args.failOnRegression ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
