import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Envelope, Event, EventBody } from "./schema.ts";

export interface RunContext {
  run_id: string;
  bundle_id: string;
  task_id: string;
  arm: string;
  replicate: number;
  root: string; // runs/ base dir
}

/**
 * Synchronous append. Slower than a buffered writer and worth it: a crashed or
 * killed run keeps every event up to the crash, which is exactly the run you
 * most want to read.
 */
export class EventLog {
  private seq = 0;
  private readonly path: string;
  private readonly started = Date.now();

  constructor(private readonly ctx: RunContext) {
    const dir = join(ctx.root, ctx.bundle_id, ctx.task_id, ctx.run_id);
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "events.ndjson");
  }

  emit<T extends EventBody>(body: T): void {
    const envelope: Envelope = {
      schema_version: 1,
      run_id: this.ctx.run_id,
      bundle_id: this.ctx.bundle_id,
      task_id: this.ctx.task_id,
      arm: this.ctx.arm,
      replicate: this.ctx.replicate,
      seq: this.seq++,
      ts: new Date().toISOString(),
      type: body.type,
    };
    const event = { ...envelope, ...body } as Event;
    appendFileSync(this.path, `${JSON.stringify(event)}\n`);
  }

  elapsedMs(): number {
    return Date.now() - this.started;
  }

  get file(): string {
    return this.path;
  }
}

/** Crockford base32 ULID. Sorts lexicographically by time, which makes `ls` useful. */
export function ulid(now = Date.now()): string {
  const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = "";
  for (let i = 0; i < 16; i++) rand += B32[Math.floor(Math.random() * 32)];
  return time + rand;
}

/** Canonical hash for tool args so you can group identical calls across arms. */
export function argsHash(args: unknown): string {
  const { createHash } = require("node:crypto");
  return createHash("sha256").update(JSON.stringify(args) ?? "null").digest("hex").slice(0, 12);
}
