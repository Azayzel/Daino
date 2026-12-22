#!/usr/bin/env bun
/**
 * Daino reduce — fold NDJSON events into results.duckdb.
 *
 *   bun src/reduce.ts [--glob 'runs/**\/events.ndjson'] [--db results.duckdb] [--check]
 *
 * Idempotent. Rebuilds every view from the raw events, so adding a metric means
 * editing sql/reduce.sql and re-running. No backfill, no migration.
 */
import { readFile } from "node:fs/promises";
import { DuckDBInstance } from "@duckdb/node-api";

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i === -1 ? d : process.argv[i + 1];
};

const glob = arg("glob", "runs/**/events.ndjson");
const db = arg("db", "results.duckdb");
const strict = process.argv.includes("--check");

const instance = await DuckDBInstance.create(db);
const con = await instance.connect();

await con.run(`SET variable events_glob = '${glob.replace(/'/g, "''")}'`);
await con.run(await readFile("sql/reduce.sql", "utf8"));

const one = async (sql: string) =>
  (await con.runAndReadAll(sql)).getRowObjects()[0];

const valid = await one("SELECT count(*) AS n FROM valid_runs");
const integrity = await one(
  `SELECT count(*) AS total,
          count(*) FILTER (WHERE NOT terminated)  AS unterminated,
          count(*) FILTER (WHERE NOT seq_ok)      AS truncated,
          count(*) FILTER (WHERE NOT started)     AS bad_start,
          count(*) FILTER (WHERE NOT identity_ok) AS bad_identity
   FROM run_integrity`,
);

const total = Number(integrity.total);
const dropped = total - Number(valid.n);
const rate = total === 0 ? 0 : dropped / total;

console.log(
  `runs ${total}   valid ${valid.n}   dropped ${dropped} (${(rate * 100).toFixed(1)}%)`,
);
console.log(
  `  unterminated ${integrity.unterminated}   truncated ${integrity.truncated}` +
  `   invalid start ${integrity.bad_start}   invalid identity ${integrity.bad_identity}`,
);

const arms = (
  await con.runAndReadAll("SELECT * FROM arm_summary ORDER BY arm")
).getRowObjects();
for (const a of arms) {
  console.log(
    `  ${String(a.arm).padEnd(16)} ${a.bundle_id}  tasks ${a.tasks}  runs ${a.runs}  ` +
      `pass ${(Number(a.pass_rate) * 100).toFixed(1)}%  ` +
      `tok ${Math.round(Number(a.mean_tokens))} (cv ${Number(a.cv_tokens).toFixed(2)})`,
  );
}

con.closeSync();

// A rising drop rate means the runner is dying in ways nobody has noticed yet.
if (strict && rate > 0.05) {
  console.error(
    `\ndrop rate ${(rate * 100).toFixed(1)}% exceeds the 5% threshold`,
  );
  process.exit(1);
}
