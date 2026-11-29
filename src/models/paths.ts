import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { AppError } from "../service.js";

const MAX_SEGMENT = 255;
const MAX_DEPTH = 12;

/** Splits a store-relative path and rejects anything that could leave the store. */
export function safeSegments(rel: string): string[] {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024) throw new AppError("path is required", 400);
  if (/[\0\\]/.test(rel) || rel.startsWith("/")) throw new AppError("invalid path", 400);
  const segs = rel.split("/");
  if (segs.length > MAX_DEPTH) throw new AppError("path is too deep", 400);
  for (const s of segs) {
    if (s === "" || s === "." || s === ".." || s.length > MAX_SEGMENT) throw new AppError("invalid path", 400);
  }
  return segs;
}

export function isInside(root: string, candidate: string): boolean {
  const r = resolve(root);
  const c = resolve(candidate);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function resolveInside(root: string, rel: string): string {
  const abs = join(resolve(root), ...safeSegments(rel));
  if (!isInside(root, abs)) throw new AppError("invalid path", 400);
  return abs;
}

/** True when `target` (after following symlinks) still lies inside `root` (also after following symlinks). */
export async function realInside(root: string, target: string): Promise<boolean> {
  try {
    return isInside(await realpath(root), await realpath(target));
  } catch {
    return false;
  }
}

export function hasExtension(name: string, extensions: readonly string[]): boolean {
  const n = name.toLowerCase();
  return extensions.some((e) => n.endsWith(e));
}

export const PART_SUFFIX = ".part";

export const SPLIT_RE = /^(.*)-(\d{5})-of-(\d{5})(\.[A-Za-z0-9]+)$/;
export interface SplitName {
  prefix: string;
  index: number;
  total: number;
  ext: string;
}

/** "model-00002-of-00003.gguf" -> its parts, or null for an ordinary file name */
export function parseSplit(name: string): SplitName | null {
  const m = SPLIT_RE.exec(name);
  if (!m) return null;
  const index = Number(m[2]);
  const total = Number(m[3]);
  if (total < 2 || total > 200 || index < 1 || index > total) return null;
  return { prefix: m[1]!, index, total, ext: m[4]! };
}

/** The names of every part of the split model this file belongs to, in order */
export function splitSiblings(name: string): string[] | null {
  const s = parseSplit(name);
  if (!s) return null;
  const pad = (n: number) => String(n).padStart(5, "0");
  return Array.from({ length: s.total }, (_, i) => `${s.prefix}-${pad(i + 1)}-of-${pad(s.total)}${s.ext}`);
}
