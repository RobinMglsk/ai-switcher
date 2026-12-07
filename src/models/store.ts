import { lstat, mkdir, readdir, realpath, rm, rmdir, stat, statfs, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { StoreConfig } from "../config.js";
import { AppError } from "../service.js";
import { hasExtension, isInside, PART_SUFFIX, realInside, resolveInside, safeSegments } from "./paths.js";

export interface ModelFile {
  store: string;
  /** Path relative to the store, always with "/" */
  path: string;
  name: string;
  /** First path segment (the model type folder for ComfyUI, the repo folder for llama.cpp), "" for files in the root */
  group: string;
  sizeBytes: number;
  modifiedAt: string;
  /** An unfinished download */
  partial: boolean;
  /** A symlink (Hugging Face cache layout) */
  link: boolean;
}

export interface Space {
  freeBytes: number;
  totalBytes: number;
}

const MAX_DEPTH = 8;

export class ModelStore {
  constructor(readonly cfg: StoreConfig) {}

  get id(): string {
    return this.cfg.id;
  }
  get dir(): string {
    return resolve(this.cfg.dir);
  }

  isModelName(name: string): boolean {
    return hasExtension(name, this.cfg.extensions);
  }

  isPartName(name: string): boolean {
    return name.toLowerCase().endsWith(PART_SUFFIX) && this.isModelName(name.slice(0, -PART_SUFFIX.length));
  }

  async space(): Promise<Space> {
    try {
      const s = await statfs(this.dir);
      return { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) };
    } catch {
      return { freeBytes: 0, totalBytes: 0 };
    }
  }

  async list(): Promise<ModelFile[]> {
    const out: ModelFile[] = [];
    const walk = async (abs: string, segs: string[], depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue; // .cache, .locks, .git, .done ...
        const full = join(abs, e.name);
        if (e.isDirectory()) {
          if (depth < MAX_DEPTH) await walk(full, [...segs, e.name], depth + 1);
          continue;
        }
        const partial = this.isPartName(e.name);
        if (!(e.isFile() || e.isSymbolicLink()) || !(this.isModelName(e.name) || partial)) continue;
        let st;
        try {
          st = await stat(full); // follows symlinks
        } catch {
          continue; // dangling link
        }
        if (!st.isFile()) continue;
        if (e.isSymbolicLink() && !(await realInside(this.dir, full))) continue;
        const path = [...segs, e.name].join("/");
        out.push({
          store: this.id,
          path,
          name: e.name,
          group: segs[0] ?? "",
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
          partial,
          link: e.isSymbolicLink(),
        });
      }
    };
    await walk(this.dir, [], 0);
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Store-relative paths of the files whose name ends with `suffix` (hidden entries skipped, like list) */
  async listSidecars(suffix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (abs: string, segs: string[], depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        if (e.isDirectory()) {
          if (depth < MAX_DEPTH) await walk(join(abs, e.name), [...segs, e.name], depth + 1);
        } else if (e.isFile() && e.name.endsWith(suffix)) {
          out.push([...segs, e.name].join("/"));
        }
      }
    };
    await walk(this.dir, [], 0);
    return out.sort();
  }

  /** Validates a destination for a download and creates its folder. */
  async prepareDestination(folder: string | undefined, fileName: string): Promise<{ rel: string; abs: string }> {
    const rel = folder ? `${folder}/${fileName}` : fileName;
    const abs = resolveInside(this.dir, rel);
    await mkdir(dirname(abs), { recursive: true });
    if (!(await realInside(this.dir, dirname(abs)))) throw new AppError("invalid path", 400);
    return { rel, abs };
  }

  async exists(rel: string): Promise<boolean> {
    try {
      await lstat(resolveInside(this.dir, rel));
      return true;
    } catch {
      return false;
    }
  }

  /** Deletes a model file (or an unfinished download). Symlinks also remove the blob they point to, unless another link uses it. */
  async delete(rel: string): Promise<string[]> {
    const segs = safeSegments(rel);
    const name = segs[segs.length - 1]!;
    if (!(this.isModelName(name) || this.isPartName(name))) throw new AppError("not a model file", 400);
    const abs = resolveInside(this.dir, rel);
    let st;
    try {
      st = await lstat(abs);
    } catch {
      throw new AppError(`"${rel}" does not exist`, 404);
    }
    // a folder that is a symlink out of the store would let unlink() reach files outside it
    if (!(await realInside(this.dir, dirname(abs)))) throw new AppError("invalid path", 400);
    const deleted: string[] = [rel];
    if (st.isSymbolicLink()) {
      const real = await realpath(abs).catch(() => null);
      await unlink(abs);
      if (real && isInside(await realpath(this.dir), real)) {
        if (!(await this.linksTo(real))) {
          const blob = await lstat(real).catch(() => null);
          // only anonymous cache blobs go with their link; a target with a model name is a file in its own right
          if (blob?.isFile() && !this.isModelName(basename(real))) {
            await unlink(real);
            deleted.push(real.slice((await realpath(this.dir)).length + 1));
          }
        }
      }
    } else if (st.isFile()) {
      await unlink(abs);
      if (this.isPartName(name)) await rm(`${abs}.json`, { force: true }); // the note that lets a restart offer to resume it
    } else {
      throw new AppError("not a file", 400);
    }
    await this.pruneEmptyDirs(dirname(abs));
    return deleted;
  }

  /** Does any other symlink in the store still resolve to this file? */
  private async linksTo(realTarget: string): Promise<boolean> {
    for (const f of await this.list()) {
      if (!f.link) continue;
      const r = await realpath(join(this.dir, f.path)).catch(() => null);
      if (r === realTarget) return true;
    }
    return false;
  }

  /** Removes now-empty folders, never the store itself and never a fixed top-level type folder. */
  private async pruneEmptyDirs(start: string): Promise<void> {
    const fixed = new Set((this.cfg.folders ?? []).map((f) => join(this.dir, f)));
    let dir = resolve(start);
    while (isInside(this.dir, dir) && dir !== this.dir && !fixed.has(dir)) {
      try {
        await rmdir(dir); // fails when not empty
      } catch {
        return;
      }
      dir = dirname(dir);
    }
  }
}
