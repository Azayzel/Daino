import { afterEach, beforeEach, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureSha } from "../src/bundle.ts";
import type { RunEnd } from "../src/schema.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "daino-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const cli = (script: string, ...args: string[]) =>
  Bun.spawnSync([process.execPath, `src/${script}.ts`, ...args]);
const check = (file: string, db = ":memory:") =>
  cli("reduce", "--check", "--glob", file, "--db", db);

const end: RunEnd["payload"] = {
  status: "complete", passed: true, turns: 1, input_tokens: 10,
  output_tokens: 2, cached_read_tokens: 0, cost_usd: 0, wall_ms: 500,
};

const payloads = {
  run_start: { model: "test", fixture_sha: "test", env: {} },
  verify: { check: "smoke", pass: true },
  run_end: end,
};
type Step = [seq: number | null, type: keyof typeof payloads, arm?: string];
const stream = (run_id: string, ...steps: Step[]) =>
  steps.map(([seq, type, arm = "baseline"]) => ({
    schema_version: 1, run_id, bundle_id: "bundle", task_id: "task", arm,
    replicate: 0, ts: "2026-01-01T00:00:00.000Z", seq, type, payload: payloads[type],
  }));
const writeEvents = (file: string, events: ReturnType<typeof stream>) =>
  writeFile(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

test("a scaffold only becomes a valid run after the runner finishes it", async () => {
  const bundle = "demo00000001";
  const task = "T00-smoke";
  const created = cli("new-run", "--bundle", bundle, "--task", task, "--runs", dir);
  expect(created.exitCode).toBe(0);
  const [id] = await readdir(join(dir, bundle, task));
  const file = join(dir, bundle, task, id, "events.ndjson");
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  expect(lines).toHaveLength(1);
  const start = JSON.parse(lines[0]);
  expect(start).toMatchObject({
    run_id: id, bundle_id: bundle, task_id: task, seq: 0, type: "run_start",
    payload: { fixture_sha: await fixtureSha(join("tasks", task, "fixture")) },
  });
  const pending = check(file);
  expect(pending.exitCode).toBe(1);
  expect(pending.stdout.toString()).toContain("runs 1   valid 0   dropped 1");

  await appendFile(file, JSON.stringify({ ...start, seq: 1, type: "run_end", payload: end }) + "\n");
  const finished = check(file);
  expect(finished.exitCode).toBe(0);
  expect(finished.stdout.toString()).toContain("runs 1   valid 1   dropped 0");
});

test("a missing bundle is reported instead of recording a guessed model", async () => {
  const result = cli("new-run", "--bundle", "missing-bundle", "--task", "T00-smoke", "--runs", dir);
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("missing-bundle");
  expect(await readdir(dir)).toEqual([]);
});

test("the reducer counts each run once and excludes broken streams from comparisons", async () => {
  const events = [
    ...stream("good", [0, "run_start"], [1, "verify"], [2, "run_end"]),
    ...stream("duplicate-gap", [0, "run_start"], [1, "verify"], [1, "verify"], [3, "run_end"]),
    ...stream("null-gap", [0, "run_start"], [null, "verify"], [2, "run_end"]),
    ...stream("early-end", [0, "run_start"], [1, "run_end"], [2, "verify"]),
    ...stream("no-start", [0, "run_end"]),
    ...stream("two-starts", [0, "run_start"], [1, "run_start"], [2, "run_end"]),
    ...stream("two-ends", [0, "run_start"], [1, "run_end"], [2, "run_end"]),
    ...stream("changed-arm", [0, "run_start"], [1, "run_end", "candidate"]),
  ];
  const file = join(dir, "events.ndjson");
  const db = join(dir, "results.duckdb");
  await writeEvents(file, events);
  const result = check(file, db);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain("runs 8   valid 1   dropped 7");

  const instance = await DuckDBInstance.create(db);
  const con = await instance.connect();
  try {
    const valid = await con.runAndReadAll("SELECT run_id FROM valid_runs");
    expect(valid.getRowObjects()).toEqual([{ run_id: "good" }]);
  } finally {
    con.closeSync();
    instance.closeSync();
  }
});

test("one run with duplicate ends in twenty does not exceed the 5% drop limit", async () => {
  const valid = Array.from({ length: 19 }, (_, i) =>
    stream(`good-${i}`, [0, "run_start"], [1, "run_end"])).flat();
  const invalid = stream("bad", [0, "run_start"], [1, "run_end"], [2, "run_end"]);
  const file = join(dir, "events.ndjson");
  await writeEvents(file, [...valid, ...invalid]);
  const result = check(file);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("dropped 1 (5.0%)");
});
