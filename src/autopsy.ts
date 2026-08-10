#!/usr/bin/env bun
/**
 * Daino autopsy — forensic timeline for one run.
 *
 *   bun src/autopsy.ts <run_id> [--runs runs] [--sibling <run_id>] [--json]
 *
 * Reads raw NDJSON, not the DuckDB cache: the forensic detail lives in the
 * event stream. Prints, in order:
 *
 *   1. identity and outcome
 *   2. verify panel (which requirement broke)
 *   3. landmarks (first error, first hook block, repeat-read onset, handoffs)
 *   4. divergence against the best passing sibling of the same task
 *   5. edit trail, with edits after the first error flagged
 *   6. sandbox diff summary, when the sandbox was kept
 *
 * The divergence point matters more than anything at the end of the transcript.
 * Failures are seeded early; the last visible error is a symptom.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "./schema.ts";

// ---------- loading ----------

export function loadEvents(file: string): Event[] {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const out: Event[] = [];
  for (const l of lines) {
    try {
      out.push(JSON.parse(l));
    } catch {
      // A torn final line means the writer died mid-append. Keep what parsed.
    }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

interface Located {
  dir: string;
  events: Event[];
}

/** Walk runs/<bundle>/<task>/<run_id>. Depth is fixed, so no recursion needed. */
export function findRun(root: string, runId: string): Located | null {
  for (const bundle of readdirSync(root)) {
    const bdir = join(root, bundle);
    if (!statSync(bdir).isDirectory()) continue;
    for (const task of readdirSync(bdir)) {
      const tdir = join(bdir, task);
      if (!statSync(tdir).isDirectory()) continue;
      const rdir = join(tdir, runId);
      const f = join(rdir, "events.ndjson");
      if (existsSync(f)) return { dir: rdir, events: loadEvents(f) };
    }
  }
  return null;
}

function siblings(
  root: string,
  bundle: string,
  task: string,
  exclude: string,
): Located[] {
  const tdir = join(root, bundle, task);
  if (!existsSync(tdir)) return [];
  const out: Located[] = [];
  for (const rid of readdirSync(tdir)) {
    if (rid === exclude) continue;
    const f = join(tdir, rid, "events.ndjson");
    if (existsSync(f))
      out.push({ dir: join(tdir, rid), events: loadEvents(f) });
  }
  return out;
}

// ---------- extraction ----------

const p = (e: Event) =>
  (e as { payload: Record<string, unknown> }).payload ?? {};
const runEnd = (ev: Event[]) => ev.find((e) => e.type === "run_end");
const passed = (ev: Event[]) =>
  Boolean(p(runEnd(ev) ?? ({ payload: {} } as Event)).passed);

export interface Landmarks {
  firstError?: {
    seq: number;
    ts: string;
    name?: string;
    target?: string;
    error_class?: string;
  };
  firstBlock?: {
    seq: number;
    ts: string;
    hook: string;
    reason: string;
    target?: string;
  };
  repeatReadOnset?: { seq: number; ts: string; path: string; nthRead: number };
  handoffs: { seq: number; from: string; to: string }[];
  toolErrors: number;
  hookBlocks: number;
}

export function landmarks(ev: Event[]): Landmarks {
  const out: Landmarks = { handoffs: [], toolErrors: 0, hookBlocks: 0 };
  const callName = new Map<string, { name: string; target?: string }>();
  const readCount = new Map<string, number>();
  for (const e of ev) {
    const pl = p(e);
    if (e.type === "tool_call") {
      callName.set(String(pl.call_id), {
        name: String(pl.name),
        target: pl.target as string | undefined,
      });
    } else if (e.type === "tool_result" && pl.ok === false) {
      out.toolErrors++;
      if (!out.firstError) {
        const c = callName.get(String(pl.call_id));
        out.firstError = {
          seq: e.seq,
          ts: e.ts,
          name: c?.name,
          target: c?.target,
          error_class: pl.error_class as string | undefined,
        };
      }
    } else if (e.type === "hook_block") {
      out.hookBlocks++;
      if (!out.firstBlock) {
        out.firstBlock = {
          seq: e.seq,
          ts: e.ts,
          hook: String(pl.hook),
          reason: String(pl.reason),
          target: pl.target as string | undefined,
        };
      }
    } else if (e.type === "context_read") {
      const path = String(pl.path);
      const n = (readCount.get(path) ?? 0) + 1;
      readCount.set(path, n);
      if (n === 2 && !out.repeatReadOnset) {
        out.repeatReadOnset = { seq: e.seq, ts: e.ts, path, nthRead: n };
      }
    } else if (e.type === "handoff") {
      out.handoffs.push({
        seq: e.seq,
        from: String(pl.from_agent),
        to: String(pl.to_agent),
      });
    }
  }
  return out;
}

export interface CallStep {
  seq: number;
  name: string;
  target: string;
}

export function callSequence(ev: Event[]): CallStep[] {
  return ev
    .filter((e) => e.type === "tool_call")
    .map((e) => ({
      seq: e.seq,
      name: String(p(e).name),
      target: String(p(e).target ?? ""),
    }));
}

export interface Divergence {
  index: number; // -1 when one sequence is a prefix of the other
  subject?: CallStep;
  reference?: CallStep;
  context: { subject: CallStep[]; reference: CallStep[] };
}

/**
 * First index where (name, target) differs. Alignment is positional, which is
 * crude and works: agents on the same fixture open the same way, and the point
 * where they stop matching is where the world-models split.
 */
export function divergence(
  subject: CallStep[],
  reference: CallStep[],
  ctx = 3,
): Divergence | null {
  const n = Math.min(subject.length, reference.length);
  for (let i = 0; i < n; i++) {
    if (
      subject[i].name !== reference[i].name ||
      subject[i].target !== reference[i].target
    ) {
      return {
        index: i,
        subject: subject[i],
        reference: reference[i],
        context: {
          subject: subject.slice(Math.max(0, i - ctx), i + ctx + 1),
          reference: reference.slice(Math.max(0, i - ctx), i + ctx + 1),
        },
      };
    }
  }
  if (subject.length !== reference.length) {
    return {
      index: -1,
      context: {
        subject: subject.slice(n, n + ctx),
        reference: reference.slice(n, n + ctx),
      },
    };
  }
  return null; // identical call sequences; the difference is inside the edits
}

/** Prefer a passing sibling with the most shared call prefix; it is the fairest reference. */
export function pickSibling(
  subject: CallStep[],
  candidates: Located[],
): Located | null {
  const passing = candidates.filter((c) => passed(c.events));
  if (passing.length === 0) return null;
  let best: Located | null = null;
  let bestPrefix = -1;
  for (const c of passing) {
    const seq = callSequence(c.events);
    let k = 0;
    const n = Math.min(seq.length, subject.length);
    while (
      k < n &&
      seq[k].name === subject[k].name &&
      seq[k].target === subject[k].target
    )
      k++;
    if (k > bestPrefix) {
      bestPrefix = k;
      best = c;
    }
  }
  return best;
}

// ---------- reporting ----------

const EDIT_TOOLS = new Set(["str_replace", "create_file"]);

function sandboxDiff(dir: string): string | null {
  const sandbox = join(dir, "sandbox");
  if (!existsSync(sandbox)) return null;
  try {
    const diff = execFileSync("git", ["-C", sandbox, "diff", "--stat"], {
      encoding: "utf8",
    }).trim();
    const untracked = execFileSync(
      "git",
      ["-C", sandbox, "ls-files", "--others", "--exclude-standard"],
      { encoding: "utf8" },
    ).trim();
    const parts = [];
    if (diff) parts.push(diff);
    // New files the agent created are often the story: helpers it should not
    // have written, or a parallel implementation beside the one it was asked to fix.
    if (untracked)
      parts.push(
        "untracked (agent-created):\n" +
          untracked
            .split("\n")
            .map((f) => `  + ${f}`)
            .join("\n"),
      );
    return parts.length
      ? parts.join("\n")
      : "(no changes at all; the agent verified without editing)";
  } catch {
    return "(sandbox present but git diff failed; diff it by hand)";
  }
}

function main() {
  const argv = process.argv.slice(2);
  const runId = argv.find((a) => !a.startsWith("--"));
  const flag = (n: string, d?: string) => {
    const i = argv.indexOf(`--${n}`);
    return i === -1 ? d : argv[i + 1];
  };
  if (!runId) {
    console.error(
      "usage: autopsy.ts <run_id> [--runs runs] [--sibling <run_id>] [--json]",
    );
    process.exit(2);
  }
  const root = flag("runs", "runs")!;
  const located = findRun(root, runId);
  if (!located) {
    console.error(`run ${runId} not found under ${root}/`);
    process.exit(2);
  }
  const ev = located.events;
  const head = ev[0];
  const end = runEnd(ev);
  const endP = end ? p(end) : {};
  const marks = landmarks(ev);
  const calls = callSequence(ev);

  const sibs = siblings(root, head.bundle_id, head.task_id, runId);
  const forced = flag("sibling");
  const ref = forced
    ? (sibs.find((s) => s.events[0]?.run_id === forced) ?? null)
    : pickSibling(calls, sibs);
  const refCalls = ref ? callSequence(ref.events) : [];
  const div = ref ? divergence(calls, refCalls) : null;

  const verify = ev
    .filter((e) => e.type === "verify")
    .map((e) => ({ check: String(p(e).check), pass: Boolean(p(e).pass) }));

  const edits = calls.filter((c) => EDIT_TOOLS.has(c.name));
  const firstErrSeq = marks.firstError?.seq ?? Infinity;

  const diff = sandboxDiff(located.dir);

  if (argv.includes("--json")) {
    console.log(
      JSON.stringify(
        {
          run: head,
          end: endP,
          verify,
          landmarks: marks,
          sibling: ref?.events[0]?.run_id ?? null,
          divergence: div,
          edits,
          sandboxDiff: diff,
        },
        null,
        2,
      ),
    );
    return;
  }

  const line = "-".repeat(72);
  const fmt = (c: CallStep) =>
    `#${String(c.seq).padStart(3)} ${c.name} ${c.target}`;

  console.log(`\nAUTOPSY ${runId}`);
  console.log(line);
  console.log(
    `bundle ${head.bundle_id}  task ${head.task_id}  arm ${head.arm}  replicate ${head.replicate}`,
  );
  console.log(
    `status ${endP.status ?? "MISSING run_end (truncated)"}  passed ${endP.passed ?? "?"}  ` +
      `turns ${endP.turns ?? "?"}  tokens ${endP.input_tokens ?? "?"}+${endP.output_tokens ?? "?"}  cost $${endP.cost_usd ?? "?"}`,
  );

  console.log(`\nVERIFY`);
  if (verify.length === 0)
    console.log("  none recorded (run died before verification)");
  for (const v of verify)
    console.log(`  ${v.pass ? "pass" : "FAIL"}  ${v.check}`);
  const allChecksPassed = verify.length > 0 && verify.every((v) => v.pass);
  if (allChecksPassed && endP.passed === false) {
    console.log(`  WARNING: every check passed but run_end says failed.`);
    console.log(
      `  The runner and the verifier disagree; trust neither until you find out why.`,
    );
  }
  if (!allChecksPassed && verify.length > 0 && endP.passed === true) {
    console.log(
      `  WARNING: a check failed but run_end says passed. Same problem, other direction.`,
    );
  }

  console.log(`\nLANDMARKS`);
  if (marks.firstError) {
    const f = marks.firstError;
    console.log(
      `  first tool error   seq ${f.seq}  ${f.name} ${f.target ?? ""}  [${f.error_class ?? "?"}]`,
    );
  } else console.log(`  first tool error   none`);
  if (marks.firstBlock) {
    const b = marks.firstBlock;
    console.log(
      `  first hook block   seq ${b.seq}  ${b.hook}: ${b.reason}  (${b.target ?? "?"})`,
    );
  } else console.log(`  first hook block   none`);
  if (marks.repeatReadOnset) {
    const r = marks.repeatReadOnset;
    console.log(`  repeat-read onset  seq ${r.seq}  ${r.path} read again`);
  } else console.log(`  repeat-read onset  none`);
  for (const h of marks.handoffs)
    console.log(`  handoff            seq ${h.seq}  ${h.from} -> ${h.to}`);
  console.log(
    `  totals             ${marks.toolErrors} tool errors, ${marks.hookBlocks} hook blocks`,
  );

  console.log(`\nDIVERGENCE`);
  if (!ref) {
    console.log(
      `  no passing sibling for ${head.task_id} under ${head.bundle_id}; run more replicates`,
    );
  } else if (!div) {
    console.log(
      `  call sequence identical to passing ${ref.events[0].run_id};`,
    );
    console.log(
      `  the difference is inside edit contents, so diff the sandboxes`,
    );
  } else {
    console.log(
      `  reference: ${ref.events[0].run_id} (passing, longest shared prefix)`,
    );
    if (div.index >= 0) {
      console.log(`  split at call index ${div.index}:`);
      console.log(`    this run:  ${div.subject ? fmt(div.subject) : "-"}`);
      console.log(`    reference: ${div.reference ? fmt(div.reference) : "-"}`);
    } else {
      console.log(`  one run is a prefix of the other; extra calls follow`);
    }
    console.log(`  context (this run):`);
    for (const c of div.context.subject) console.log(`    ${fmt(c)}`);
    console.log(`  context (reference):`);
    for (const c of div.context.reference) console.log(`    ${fmt(c)}`);
  }

  console.log(`\nEDIT TRAIL  (* = after first error)`);
  if (edits.length === 0)
    console.log("  no edits (agent never modified anything)");
  for (const e of edits)
    console.log(`  ${e.seq > firstErrSeq ? "*" : " "} ${fmt(e)}`);

  console.log(`\nSANDBOX`);
  console.log(
    diff
      ? diff
          .split("\n")
          .map((l) => `  ${l}`)
          .join("\n")
      : "  not kept for this run; keep sandboxes on failure to see the diff",
  );
  console.log("");
}

// Only run the CLI when invoked directly; imports get the pure functions.
if (import.meta.main ?? process.argv[1]?.endsWith("autopsy.ts")) {
  main();
}
