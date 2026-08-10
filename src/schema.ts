/**
 * Event schema for Daino.
 *
 * Every run appends NDJSON to runs/<bundle_id>/<task_id>/<run_id>/events.ndjson
 * One JSON object per line. Append-only. Never rewritten.
 */

export type EventType =
  | "run_start"
  | "turn_start"
  | "tool_call"
  | "tool_result"
  | "hook_block"
  | "handoff"
  | "context_read"
  | "verify"
  | "run_end";

/** Common envelope on every line. Keep these fields stable forever. */
export interface Envelope {
  schema_version: 1;
  run_id: string; // ULID
  bundle_id: string; // sha256 of the manifest, first 12 chars
  task_id: string;
  arm: string; // human label for the experiment arm, e.g. "baseline" | "skills-v3"
  replicate: number; // 0-indexed repeat of this (bundle, task) pair
  seq: number; // monotonic within run, starts at 0
  ts: string; // ISO8601 with ms
  type: EventType;
}

export interface RunStart {
  type: "run_start";
  payload: {
    model: string;
    temperature?: number;
    fixture_sha: string; // sha of the task fixture tree, catches drifted checkouts
    git_sha?: string; // sha of the harness itself
    seed?: number;
    env: Record<string, string>; // only allowlisted keys
  };
}

export interface TurnStart {
  type: "turn_start";
  payload: { turn: number; input_tokens: number; cached_tokens: number };
}

export interface ToolCall {
  type: "tool_call";
  payload: {
    call_id: string;
    name: string;
    /** Normalized target so you can group across arms: repo-relative path, URL host, etc. */
    target?: string;
    args_hash: string; // sha256 of canonicalized args, first 12
    args_bytes: number;
  };
}

export interface ToolResult {
  type: "tool_result";
  payload: {
    call_id: string;
    ok: boolean;
    duration_ms: number;
    result_bytes: number;
    error_class?: string; // "timeout" | "not_found" | "permission" | "parse" | ...
  };
}

export interface HookBlock {
  type: "hook_block";
  payload: {
    hook: string; // "scope-guard" | "no-network" | ...
    call_id?: string;
    reason: string;
    target?: string;
  };
}

export interface Handoff {
  type: "handoff";
  payload: { from_agent: string; to_agent: string; reason?: string };
}

/** Emitted when the agent reads a file into context. Repeat reads = context loss signal. */
export interface ContextRead {
  type: "context_read";
  payload: { path: string; bytes: number; source: "tool" | "preloaded" };
}

export interface Verify {
  type: "verify";
  payload: {
    check: string; // "tests" | "no_moment_imports" | "scope" | ...
    pass: boolean;
    weight?: number; // default 1
    detail?: string;
  };
}

export interface RunEnd {
  type: "run_end";
  payload: {
    status: "complete" | "error" | "timeout" | "budget_exceeded" | "refused";
    turns: number;
    input_tokens: number;
    output_tokens: number;
    cached_read_tokens: number;
    cost_usd: number;
    wall_ms: number;
    /** Set by the verifier script exit code. Null when the run never reached verification. */
    passed: boolean | null;
  };
}

export type EventBody =
  | RunStart
  | TurnStart
  | ToolCall
  | ToolResult
  | HookBlock
  | Handoff
  | ContextRead
  | Verify
  | RunEnd;

export type Event = Envelope & EventBody;

/**
 * The bundle manifest. Hash this to get bundle_id.
 * If a field can change agent behavior, it belongs here. When in doubt, include it.
 */
export interface BundleManifest {
  label: string; // "skills-v3"
  notes?: string;
  /** path -> sha256 of file contents. Sorted by path before hashing. */
  files: Record<string, string>;
  /** Sorted list of tool names exposed to the agent. */
  tools: string[];
  /** Folder shape the agent sees, as a sorted list of repo-relative dirs. */
  tree: string[];
  model: string;
  hooks: string[];
  /** Anything else that varies between arms and is not a file. */
  params: Record<string, string | number | boolean>;
}
