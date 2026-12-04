import { access, constants, mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PresetsConfig } from "../config.js";
import { AppError } from "../service.js";
import { IniDocument, IniError } from "./ini.js";
import { parseSplit, splitSiblings } from "./paths.js";
import type { ModelFile, ModelStore } from "./store.js";
import { closestFile, isMmproj } from "./suggest.js";

/** Keys whose value is a model file inside the llama container */
export const PATH_KEYS = new Set(["model", "mmproj", "model-draft"]);

export interface PresetView {
  name: string;
  entries: Record<string, string>;
  /** Things that will make llama.cpp fail to load this preset */
  problems: string[];
  /** One-click repairs for problems where the file is missing: the closest installed file */
  fixes: PresetFix[];
}

export interface PresetFix {
  key: string;
  /** What the key points to now, as a path inside the llama container */
  from: string;
  /** The installed file to use instead, as a path inside the llama container */
  to: string;
}

export interface PresetsState {
  writable: boolean;
  service: string;
  containerPrefix: string;
  defaults: Record<string, string>;
  presets: PresetView[];
  /** Model files a preset can point to, as paths inside the llama container */
  modelPaths: string[];
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, "").replace(/\..+$/, "") + "-" + String(Date.now() % 1000).padStart(3, "0");

export class PresetService {
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    readonly cfg: PresetsConfig,
    private readonly store: ModelStore,
  ) {}

  toStorePath(containerPath: string): string | null {
    const prefix = this.cfg.containerPrefix.replace(/\/+$/, "") + "/";
    return containerPath.startsWith(prefix) ? containerPath.slice(prefix.length) : null;
  }

  toContainerPath(storePath: string): string {
    return `${this.cfg.containerPrefix.replace(/\/+$/, "")}/${storePath}`;
  }

  private async read(): Promise<IniDocument> {
    try {
      return IniDocument.parse(await readFile(this.cfg.file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new AppError(`preset file ${this.cfg.file} does not exist`, 404);
      throw e;
    }
  }

  /** Installed files a key could point to instead of a missing one: projectors for mmproj, everything else for the rest; of a split model only the first part */
  private fixCandidates(key: string, files: ModelFile[]): string[] {
    return files
      .filter((f) => !f.partial && isMmproj(f.name) === (key === "mmproj") && (parseSplit(f.name)?.index ?? 1) === 1)
      .map((f) => f.path);
  }

  private async problemsFor(entries: Record<string, string>, files: ModelFile[]): Promise<{ problems: string[]; fixes: PresetFix[] }> {
    const problems: string[] = [];
    const fixes: PresetFix[] = [];
    const suggest = (key: string, value: string) => {
      const rel = this.toStorePath(value);
      const to = closestFile(rel ?? value.split("/").pop()!, this.fixCandidates(key, files));
      if (to !== null && to !== rel) fixes.push({ key, from: value, to: this.toContainerPath(to) });
    };
    if (!entries.model) problems.push("no model set");
    for (const key of PATH_KEYS) {
      const value = entries[key];
      if (!value) continue;
      const rel = this.toStorePath(value);
      if (rel === null) {
        problems.push(`${key} is outside ${this.cfg.containerPrefix}`);
        suggest(key, value);
      } else if (!(await this.store.exists(rel).catch(() => false))) {
        problems.push(`${key} file not found: ${value}`);
        suggest(key, value);
      } else {
        // llama.cpp loads the other parts of a split model by name: a missing one fails at load time
        const siblings = splitSiblings(rel.split("/").pop()!);
        const dir = rel.slice(0, rel.lastIndexOf("/") + 1);
        const missing: string[] = [];
        for (const [i, n] of (siblings ?? []).entries()) if (!(await this.store.exists(dir + n).catch(() => false))) missing.push(String(i + 1));
        if (missing.length) problems.push(`${key} is a split model and part ${missing.join(", ")} of ${siblings!.length} is missing: download all parts`);
      }
    }
    return { problems, fixes };
  }

  isWritable(): Promise<boolean> {
    return access(this.cfg.file, constants.W_OK).then(() => true, () => false);
  }

  async state(): Promise<PresetsState> {
    const doc = await this.read();
    const writable = await this.isWritable();
    const presets: PresetView[] = [];
    const files = await this.store.list();
    for (const name of doc.sectionNames()) {
      if (name === "*") continue;
      const entries = doc.get(name) ?? {};
      presets.push({ name, entries, ...(await this.problemsFor(entries, files)) });
    }
    return {
      writable,
      service: this.cfg.service,
      containerPrefix: this.cfg.containerPrefix,
      defaults: doc.get("*") ?? {},
      presets,
      modelPaths: files.filter((f) => !f.partial).map((f) => this.toContainerPath(f.path)),
    };
  }

  /** The preset's keys with the defaults ([*]) merged in, as llama.cpp sees them */
  async settingsOf(name: string): Promise<Record<string, string>> {
    const doc = await this.read();
    const entries = name === "*" ? undefined : doc.get(name);
    if (!entries) throw new AppError(`preset "${name}" does not exist`, 404);
    return { ...(doc.get("*") ?? {}), ...entries };
  }

  /** Preset name -> the container paths it uses (for "in use" markers and delete protection) */
  async usage(): Promise<Map<string, string[]>> {
    const used = new Map<string, string[]>();
    try {
      const doc = await this.read();
      for (const name of doc.sectionNames()) {
        for (const key of PATH_KEYS) {
          const v = doc.get(name)?.[key];
          if (!v) continue;
          const rel = this.toStorePath(v);
          if (rel !== null) used.set(rel, [...(used.get(rel) ?? []), name]);
        }
      }
    } catch {
      /* no preset file: nothing is in use */
    }
    return used;
  }

  private checkPaths(entries: Record<string, string>): void {
    for (const key of PATH_KEYS) {
      const v = entries[key];
      if (v === undefined) continue;
      const rel = this.toStorePath(v);
      if (rel === null || rel === "" || rel.split("/").some((s) => s === ".." || s === "." || s === "")) {
        throw new AppError(`${key} must be a file under ${this.cfg.containerPrefix}/`, 400);
      }
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async backup(text: string): Promise<void> {
    if (!this.cfg.backupDir) return;
    await mkdir(this.cfg.backupDir, { recursive: true });
    await writeFile(join(this.cfg.backupDir, `models.ini.${stamp()}.bak`), text);
    const all = (await readdir(this.cfg.backupDir)).filter((f) => /^models\.ini\..+\.bak$/.test(f)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - this.cfg.keepBackups))) await rm(join(this.cfg.backupDir, old), { force: true });
  }

  /**
   * Edits the file in place (same inode). The file is bind-mounted into the llama container as a single file, and a
   * write-then-rename would leave that container looking at the old version.
   */
  private async mutate(fn: (doc: IniDocument) => void): Promise<PresetsState> {
    return this.exclusive(async () => {
      const before = await readFile(this.cfg.file, "utf8").catch((e: NodeJS.ErrnoException) => {
        throw new AppError(e.code === "ENOENT" ? `preset file ${this.cfg.file} does not exist` : `cannot read ${this.cfg.file}: ${e.message}`, e.code === "ENOENT" ? 404 : 500);
      });
      const doc = IniDocument.parse(before);
      try {
        fn(doc);
      } catch (e) {
        if (e instanceof IniError) throw new AppError(e.message, e.message.includes("does not exist") ? 404 : e.message.includes("already exists") ? 409 : 400);
        throw e;
      }
      const after = doc.toString();
      if (after === before) return this.state();
      await this.backup(before);
      let fh;
      try {
        fh = await open(this.cfg.file, "r+");
        await fh.truncate(0);
        await fh.write(after, 0, "utf8");
        await fh.sync();
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
          throw new AppError(`${this.cfg.file} is not writable by ai-switch (check its owner and that it is not mounted read-only)`, 403);
        }
        await writeFile(this.cfg.file, before).catch(() => undefined); // truncated by a failed write (disk full): put the old text back
        throw e;
      } finally {
        await fh?.close();
      }
      if ((await readFile(this.cfg.file, "utf8")) !== after) {
        await writeFile(this.cfg.file, before);
        throw new AppError("the preset file did not read back correctly, the previous version was restored", 500);
      }
      return this.state();
    });
  }

  save(name: string, entries: Record<string, string>): Promise<PresetsState> {
    this.checkPaths(entries);
    return this.mutate((doc) => doc.setSection(name, entries));
  }

  create(name: string, entries: Record<string, string>): Promise<PresetsState> {
    this.checkPaths(entries);
    return this.mutate((doc) => doc.addSection(name, entries));
  }

  remove(name: string): Promise<PresetsState> {
    return this.mutate((doc) => doc.removeSection(name));
  }
}
