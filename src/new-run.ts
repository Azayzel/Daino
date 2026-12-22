#!/usr/bin/env bun
/**
 * Create a new run folder with its initial run_start event.
 *
 * Usage:
 *   bun src/new-run.ts --bundle <bundle_id> --task <task_id> [--runs runs] [--replicate 0] [--fixture-sha <hash>]
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixtureSha } from "./bundle.ts";
import { ulid } from "./logger.ts";
import type { BundleManifest, Event } from "./schema.ts";

type Args = {
  bundle: string;
  task: string;
  runsRoot: string;
  replicate: number;
  fixtureSha?: string;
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
    fixtureSha: arg("fixture-sha"),
  };
}

async function bundleSettings(bundleId: string) {
  const manifestPath = join("bundles", bundleId, "manifest.json");
  const manifest: Partial<BundleManifest> | null = JSON.parse(
    await readFile(manifestPath, "utf8"),
  );
  if (
    typeof manifest?.label !== "string" || !manifest.label.trim() ||
    typeof manifest.model !== "string" || !manifest.model.trim()
  ) {
    throw new Error(`expected a non-empty label and model in ${manifestPath}`);
  }
  const temperature = manifest.params?.temperature;
  if (
    temperature !== undefined &&
    (typeof temperature !== "number" || !Number.isFinite(temperature))
  ) {
    throw new Error(`expected a numeric temperature in ${manifestPath}`);
  }
  return { arm: manifest.label, model: manifest.model, temperature };
}

async function main() {
  const args = parseArgs();
  const runId = ulid();
  const { arm, model, temperature } = await bundleSettings(args.bundle);
  const fixture = args.fixtureSha ??
    await fixtureSha(join("tasks", args.task, "fixture"));

  const dir = join(args.runsRoot, args.bundle, args.task, runId);
  await mkdir(dir, { recursive: true });

  const start: Event = {
    schema_version: 1,
    run_id: runId,
    bundle_id: args.bundle,
    task_id: args.task,
    arm,
    replicate: args.replicate,
    seq: 0,
    ts: new Date().toISOString(),
    type: "run_start",
    payload: { model, temperature, fixture_sha: fixture, env: { OS: process.platform } },
  };
  const out = join(dir, "events.ndjson");
  await writeFile(out, `${JSON.stringify(start)}\n`, { flag: "wx" });

  console.log(`created run scaffold: ${runId}`);
  console.log(`  path: ${out}`);
  console.log(`  next: append events starting at seq 1, ending with one run_end`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
});
