#!/usr/bin/env bun
/**
 * Create a new run folder with a starter events.ndjson.
 *
 * Usage:
 *   bun src/new-run.ts --bundle <bundle_id> --task <task_id> [--runs runs] [--replicate 0]
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "./logger.ts";

type Args = {
  bundle: string;
  task: string;
  runsRoot: string;
  replicate: number;
  fixtureSha: string;
};

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};

function parseArgs(): Args {
  const bundle = arg("bundle");
  const task = arg("task");
  if (!bundle || !task) {
    console.error(
      "usage: new-run.ts --bundle <bundle_id> --task <task_id> [--runs runs] [--replicate 0] [--fixture-sha abc123]",
    );
    process.exit(2);
  }
  const repRaw = arg("replicate") ?? "0";
  const replicate = Number(repRaw);
  if (!Number.isInteger(replicate) || replicate < 0) {
    console.error(`invalid --replicate: ${repRaw}`);
    process.exit(2);
  }
  return {
    bundle,
    task,
    runsRoot: arg("runs") ?? "runs",
    replicate,
    fixtureSha: arg("fixture-sha") ?? "fixture0000000000",
  };
}

async function armAndModel(
  bundleId: string,
): Promise<{ arm: string; model: string }> {
  const manifestPath = join("bundles", bundleId, "manifest.json");
  const raw = await readFile(manifestPath, "utf8").catch(() => null);
  if (!raw) return { arm: bundleId, model: "gpt-5.3-codex" };
  try {
    const parsed = JSON.parse(raw) as { label?: string; model?: string };
    return {
      arm: parsed.label ?? bundleId,
      model: parsed.model ?? "gpt-5.3-codex",
    };
  } catch {
    return { arm: bundleId, model: "gpt-5.3-codex" };
  }
}

async function main() {
  const args = parseArgs();
  const runId = ulid();
  const { arm, model } = await armAndModel(args.bundle);

  const dir = join(args.runsRoot, args.bundle, args.task, runId);
  await mkdir(dir, { recursive: true });

  const now = new Date();
  const t0 = now.toISOString();
  const t1 = new Date(now.getTime() + 500).toISOString();

  const lines = [
    JSON.stringify({
      schema_version: 1,
      run_id: runId,
      bundle_id: args.bundle,
      task_id: args.task,
      arm,
      replicate: args.replicate,
      seq: 0,
      ts: t0,
      type: "run_start",
      payload: {
        model,
        temperature: 0,
        fixture_sha: args.fixtureSha,
        env: { OS: process.platform },
      },
    }),
    JSON.stringify({
      schema_version: 1,
      run_id: runId,
      bundle_id: args.bundle,
      task_id: args.task,
      arm,
      replicate: args.replicate,
      seq: 1,
      ts: t1,
      type: "run_end",
      payload: {
        status: "complete",
        turns: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_read_tokens: 0,
        cost_usd: 0,
        wall_ms: 500,
        passed: null,
      },
    }),
  ];

  const out = join(dir, "events.ndjson");
  await writeFile(out, `${lines.join("\n")}\n`, { flag: "wx" });

  console.log(`created run scaffold: ${runId}`);
  console.log(`  path: ${out}`);
  console.log(`  next: append turn/tool/verify events before final analysis`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
});
