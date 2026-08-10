import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { BundleManifest } from "./schema.ts";

const sha256 = (s: string | Buffer) =>
  createHash("sha256").update(s).digest("hex");

/**
 * Canonical JSON: sorted keys, no whitespace. Two manifests with the same
 * content hash identically regardless of key order.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value as object).sort();
  const parts = keys.map(
    (k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
  );
  return `{${parts.join(",")}}`;
}

/** bundle_id is the first 12 hex chars of the manifest hash. Collision risk is negligible at this scale. */
export function bundleId(manifest: BundleManifest): string {
  return sha256(canonical(manifest)).slice(0, 12);
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", "target", "runs"]);

async function walk(root: string, dir = root, acc: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".claude") continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(root, full, acc);
    else acc.push(relative(root, full).split(sep).join("/"));
  }
  return acc;
}

/**
 * Hash the files that make up a context surface. Pass explicit globs rather than
 * a whole repo: you want the agent's instruction surface, not its source tree.
 */
export async function hashFiles(
  root: string,
  paths: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of paths.sort()) {
    const full = join(root, p);
    const s = await stat(full).catch(() => null);
    if (!s) throw new Error(`bundle file missing: ${p}`);
    out[p] = sha256(await readFile(full)).slice(0, 16);
  }
  return out;
}

/** Directory shape only. Catches "agent behaves differently when docs/ exists". */
export async function treeShape(root: string): Promise<string[]> {
  const files = await walk(root);
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return [...dirs].sort();
}

/** Fixture sha proves the task started from the tree you think it did. */
export async function fixtureSha(root: string): Promise<string> {
  const files = await walk(root);
  const h = createHash("sha256");
  for (const f of files.sort()) {
    h.update(f);
    h.update(await readFile(join(root, f)));
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * Diff two manifests so a regression report can name the change that caused it.
 * Returns a flat list of human-readable deltas.
 */
export function diffManifests(a: BundleManifest, b: BundleManifest): string[] {
  const out: string[] = [];
  const fileKeys = new Set([...Object.keys(a.files), ...Object.keys(b.files)]);
  for (const k of [...fileKeys].sort()) {
    const av = a.files[k];
    const bv = b.files[k];
    if (av === bv) continue;
    if (!av) out.push(`+ file ${k}`);
    else if (!bv) out.push(`- file ${k}`);
    else out.push(`~ file ${k} (${av} -> ${bv})`);
  }
  const setDiff = (name: string, x: string[], y: string[]) => {
    for (const v of x.filter((v) => !y.includes(v)).sort()) out.push(`- ${name} ${v}`);
    for (const v of y.filter((v) => !x.includes(v)).sort()) out.push(`+ ${name} ${v}`);
  };
  setDiff("tool", a.tools, b.tools);
  setDiff("hook", a.hooks, b.hooks);
  setDiff("dir", a.tree, b.tree);
  if (a.model !== b.model) out.push(`~ model (${a.model} -> ${b.model})`);
  const paramKeys = new Set([...Object.keys(a.params), ...Object.keys(b.params)]);
  for (const k of [...paramKeys].sort()) {
    if (a.params[k] !== b.params[k])
      out.push(`~ param ${k} (${String(a.params[k])} -> ${String(b.params[k])})`);
  }
  return out;
}

/**
 * Count of factors that differ. Anything above 1 means you cannot attribute
 * an outcome delta to a single cause. compare.ts warns when this is high.
 */
export function factorCount(a: BundleManifest, b: BundleManifest): number {
  return diffManifests(a, b).length;
}
