import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { splitSiblings } from "./paths.js";
import type { ModelFile } from "./store.js";

const MAX_FILES = 5000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_DEPTH = 8;

/**
 * File names that saved ComfyUI workflows mention (editor or API format): every string in the JSON, reduced to the
 * part after the last slash, lower-cased. Over-matching only keeps a file out of the unused list.
 */
export async function workflowRefs(dirs: readonly string[]): Promise<{ names: Set<string>; workflows: number }> {
  const names = new Set<string>();
  let workflows = 0;
  const collect = (v: unknown, depth: number): void => {
    if (typeof v === "string") {
      if (v.length <= 500) names.add(v.replace(/\\/g, "/").split("/").pop()!.toLowerCase());
    } else if (depth < 64 && v && typeof v === "object") {
      for (const x of Array.isArray(v) ? v : Object.values(v)) collect(x, depth + 1);
    }
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (workflows >= MAX_FILES) return;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith(".json")) {
        try {
          if ((await stat(full)).size > MAX_BYTES) continue;
          collect(JSON.parse(await readFile(full, "utf8")), 0);
          workflows++;
        } catch {
          /* not JSON: skip */
        }
      }
    }
  };
  for (const d of dirs) await walk(d, 0);
  return { names, workflows };
}

export interface UnusedFile {
  /** First part for a split model */
  path: string;
  /** Every file that goes with it (more than one for a split GGUF) */
  paths: string[];
  sizeBytes: number;
  modifiedAt: string;
}

/**
 * Files nothing refers to. `presetUsed` holds store paths named by presets, `workflowNames` the lower-cased file names
 * found in workflows (null: this store has no workflow folder). A split model is used when any of its parts is.
 */
export function findUnused(files: readonly ModelFile[], presetUsed: ReadonlySet<string> | null, workflowNames: ReadonlySet<string> | null): UnusedFile[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
  const used = new Set<string>();
  const markUsed = (path: string) => {
    used.add(path);
    for (const n of splitSiblings(path.slice(path.lastIndexOf("/") + 1)) ?? []) used.add(dirOf(path) + n);
  };
  for (const p of presetUsed ?? []) markUsed(p);
  if (workflowNames) for (const f of files) if (workflowNames.has(f.name.toLowerCase())) markUsed(f.path);

  const out: UnusedFile[] = [];
  const done = new Set<string>();
  for (const f of files) {
    if (f.partial || used.has(f.path) || done.has(f.path)) continue;
    const sibs = splitSiblings(f.name);
    const group = sibs ? sibs.map((n) => dirOf(f.path) + n).filter((p) => byPath.has(p) && !byPath.get(p)!.partial) : [f.path];
    for (const p of group) done.add(p);
    const parts = group.map((p) => byPath.get(p)!);
    out.push({
      path: group[0]!,
      paths: group,
      sizeBytes: parts.reduce((n, p) => n + p.sizeBytes, 0),
      modifiedAt: parts.map((p) => p.modifiedAt).sort().at(-1)!,
    });
  }
  return out.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
}

