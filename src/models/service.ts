import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { ModelsConfig } from "../config.js";
import { AppError, type ServiceManager } from "../service.js";
import { BenchService, type BenchJob, type BenchState } from "./bench.js";
import { readLoaded, requestLoad, type LoadedState } from "./loaded.js";
import { assessFit, type Fit } from "./fit.js";
import { inspectGguf, type GgufInfo } from "./gguf.js";
import { parseSplit, realInside, resolveInside, safeSegments } from "./paths.js";
import { DownloadManager, type DownloadJob, type DownloadRequest } from "./download.js";
import { HfClient, type RepoFile, type RepoHit } from "./hf.js";
import { PresetService, type PresetsState } from "./presets.js";
import { ModelStore, type ModelFile, type Space } from "./store.js";
import { ctxCandidates, FALLBACK_CTX, isMmproj, pickMmproj, presetNameFor } from "./suggest.js";

export interface StoreView extends Space {
  id: string;
  label: string;
  service: string | null;
  folders: string[] | null;
  extensions: string[];
  files: (ModelFile & { usedBy: string[] })[];
}

export interface Overview {
  stores: StoreView[];
  downloads: DownloadJob[];
  presets: { enabled: boolean; writable: boolean; service: string | null; running: boolean; store: string | null };
  /** Whether a Hugging Face token is configured on the server (never the token itself) */
  hasToken: boolean;
}

export interface ModelInfo {
  store: string;
  path: string;
  info: GgufInfo;
  fit: Fit;
}

/** A ready-to-create preset for a model file that was just downloaded */
export interface PresetSuggestion {
  name: string;
  entries: Record<string, string>;
  /** Why this context size: the trained length, and whether it fits in memory */
  ctx: { value: number; trained: number | null; verdict: Fit["verdict"] | null; summary: string };
  /** Projector found next to the model; when none is installed, the ones the repo offers (needs `repo`) */
  mmproj: { installed: string | null; inRepo: { file: string; name: string; sizeBytes: number; folder: string | null }[] };
}

export interface PresetFit extends Partial<ModelInfo> {
  preset: string;
  /** Why there is no verdict (model missing, not a GGUF file, ...) */
  error?: string;
}

const READY_MS = 5 * 60_000;
const LOAD_POLLS = 60;

export interface LoadResult extends LoadedState {
  preset: string;
  /** switched: llama was off and mode was changed; restarted: container restarted; kept: left running */
  action: "switched" | "restarted" | "kept";
  /** The router was asked to load the preset (false for a server without that endpoint) */
  requested: boolean;
  wanted: { model: string | null; ctx: number | null };
}

export interface ModelServiceOptions {
  config: ModelsConfig;
  manager: ServiceManager;
  env?: NodeJS.ProcessEnv;
  /** Tests and the demo only */
  baseUrl?: string;
  allowInsecure?: boolean;
  fetchFn?: typeof fetch;
  stallMs?: number;
  benchTimeoutMs?: number;
  /** Tests only: replaces the one-second wait between checks */
  sleep?: (ms: number) => Promise<void>;
}

export class ModelService {
  readonly stores: Map<string, ModelStore>;
  readonly downloads: DownloadManager;
  readonly hf: HfClient;
  readonly presets: PresetService | undefined;
  readonly bench: BenchService | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private loading: string | null = null;
  private readonly headers = new Map<string, GgufInfo>();

  constructor(private readonly opts: ModelServiceOptions) {
    const { config } = opts;
    this.env = opts.env ?? process.env;
    this.stores = new Map(config.stores.map((s) => [s.id, new ModelStore(s)]));
    this.downloads = new DownloadManager({
      stores: this.stores,
      hosts: config.download.hosts,
      minFreeBytes: config.download.minFreeGiB * 1024 ** 3,
      getToken: () => this.token,
      baseUrl: opts.baseUrl,
      allowInsecure: opts.allowInsecure,
      fetchFn: opts.fetchFn,
      stallMs: opts.stallMs,
      onDone: (job) => this.refreshAfter(job),
    });
    this.hf = new HfClient({
      hosts: config.download.hosts,
      getToken: () => this.token,
      baseUrl: opts.baseUrl,
      allowInsecure: opts.allowInsecure,
      fetchFn: opts.fetchFn,
    });
    if (config.presets) {
      const store = this.stores.get(config.presets.store);
      if (store) this.presets = new PresetService(config.presets, store);
    }
    const presets = this.presets;
    if (presets) {
      const pc = presets.cfg;
      this.bench = new BenchService({
        file: pc.benchFile ?? (pc.backupDir ? `${dirname(pc.backupDir)}/bench.json` : undefined),
        baseUrl: () => opts.manager.endpoint(pc.service),
        isRunning: async () => (await opts.manager.status()).containers.find((c) => c.name === pc.service)?.state === "running",
        settingsOf: (n) => presets.settingsOf(n),
        fetchFn: opts.fetchFn,
        timeoutMs: opts.benchTimeoutMs,
      });
    }
  }

  private get token(): string | undefined {
    const v = this.env[this.opts.config.download.tokenEnv]?.trim();
    return v ? v : undefined;
  }

  private store(id: string): ModelStore {
    const s = this.stores.get(id);
    if (!s) throw new AppError(`unknown store "${id}" (available: ${[...this.stores.keys()].join(", ")})`, 404);
    return s;
  }

  private requirePresets(): PresetService {
    if (!this.presets) throw new AppError("llama.cpp presets are not configured", 404);
    return this.presets;
  }

  async overview(): Promise<Overview> {
    const usage = (await this.presets?.usage()) ?? new Map<string, string[]>();
    const stores: StoreView[] = [];
    for (const s of this.stores.values()) {
      const [files, space] = await Promise.all([s.list(), s.space()]);
      const isPresetStore = this.presets !== undefined && s.id === this.opts.config.presets?.store;
      stores.push({
        id: s.id,
        label: s.cfg.label,
        service: s.cfg.service ?? null,
        folders: s.cfg.folders ?? null,
        extensions: s.cfg.extensions,
        ...space,
        files: files.map((f) => ({ ...f, usedBy: isPresetStore ? (usage.get(f.path) ?? []) : [] })),
      });
    }
    let writable = false;
    let running = false;
    if (this.presets) {
      writable = await this.presets.isWritable();
      running = (await this.opts.manager.status()).containers.find((c) => c.name === this.presets!.cfg.service)?.state === "running";
    }
    return {
      stores,
      downloads: this.downloads.list(),
      presets: { enabled: this.presets !== undefined, writable, service: this.presets?.cfg.service ?? null, running, store: this.presets?.cfg.store ?? null },
      hasToken: this.token !== undefined,
    };
  }

  searchRepos(query: string, opts: { gguf?: boolean } = {}): Promise<RepoHit[]> {
    return this.hf.search(query, opts);
  }

  /** The files of a repo that fit a store, split GGUF parts grouped into one entry each */
  repoFiles(repo: string, storeId: string, revision?: string): Promise<RepoFile[]> {
    return this.hf.files(repo, this.store(storeId).cfg.extensions, revision);
  }

  /** Stores with fixed model folders (ComfyUI) belong to a service that only sees new files after its lists are reloaded */
  private refreshable(id: string): { service: string; base: string } | undefined {
    const cfg = this.store(id).cfg;
    if (!cfg.folders || !cfg.service) return undefined;
    const base = this.opts.manager.endpoint(cfg.service);
    return base ? { service: cfg.service, base } : undefined;
  }

  private async refreshAfter(job: DownloadJob): Promise<DownloadJob["refresh"]> {
    if (!this.refreshable(job.store)) return null;
    try {
      await this.refreshStore(job.store);
      return { ok: true, message: "ComfyUI model lists reloaded" };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Makes ComfyUI re-read its model folders: /object_info rebuilds the file lists of the loader nodes
   * (the folder cache is checked against the directory timestamps on each call).
   */
  async refreshStore(id: string): Promise<{ store: string; refreshed: true }> {
    const target = this.refreshable(id);
    if (!target) throw new AppError(`store "${id}" has no service with model lists to refresh`, 400);
    const running = (await this.opts.manager.status()).containers.find((c) => c.name === target.service)?.state === "running";
    if (!running) throw new AppError(`${target.service} is not running: it reads the model folders when it starts`, 409);
    try {
      const res = await (this.opts.fetchFn ?? fetch)(`${target.base}/object_info`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.arrayBuffer();
    } catch (e) {
      throw new AppError(`could not reach ${target.service} to refresh: ${e instanceof Error ? e.message : String(e)}`, 502);
    }
    return { store: id, refreshed: true };
  }

  async startDownload(req: DownloadRequest): Promise<DownloadJob> {
    return this.downloads.start(req);
  }

  async deleteFile(storeId: string, path: string, opts: { force?: boolean } = {}): Promise<string[]> {
    const store = this.store(storeId);
    if (this.downloads.isWriting(storeId, path)) throw new AppError(`"${path}" is being downloaded: cancel the download first`, 409);
    if (this.presets && storeId === this.opts.config.presets?.store && !opts.force) {
      const users = (await this.presets.usage()).get(path);
      if (users?.length) throw new AppError(`"${path}" is used by preset ${users.join(", ")}: change the preset first, or delete anyway`, 409);
    }
    return store.delete(path);
  }

  /** Header of a GGUF file in a store, checked against the memory the GPU has. `ctx` overrides the trained context length. */
  async inspect(storeId: string, path: string, opts: { ctx?: number | null; cacheTypeK?: string | null; cacheTypeV?: string | null } = {}): Promise<ModelInfo> {
    const store = this.store(storeId);
    const name = safeSegments(path).at(-1)!;
    if (!name.toLowerCase().endsWith(".gguf")) throw new AppError("only .gguf files have a readable header", 400);
    const abs = resolveInside(store.dir, path);
    if (!(await realInside(store.dir, abs))) throw new AppError(`"${path}" does not exist`, 404);
    let st;
    try {
      st = await stat(abs);
    } catch {
      throw new AppError(`"${path}" does not exist`, 404);
    }
    if (!st.isFile()) throw new AppError("not a file", 400);
    const key = `${storeId}:${path}:${st.size}:${st.mtimeMs}`;
    let info = this.headers.get(key);
    if (!info) {
      info = await inspectGguf(abs);
      if (this.headers.size > 200) this.headers.clear();
      this.headers.set(key, info);
    }
    const memory = await this.opts.manager.memory();
    return { store: storeId, path, info, fit: assessFit(info, memory, opts) };
  }

  /**
   * What to put in a new preset for a downloaded model: the model path (first part of a split model), the largest
   * context that fits in memory (at most MAX_SUGGESTED_CTX) and the mmproj file next to it. `repo` lets us tell the
   * user when the repo has a projector that is not downloaded yet.
   */
  async suggestPreset(storeId: string, path: string, repo?: string): Promise<PresetSuggestion> {
    const presets = this.requirePresets();
    if (storeId !== presets.cfg.store) throw new AppError(`presets use the "${presets.cfg.store}" store`, 400);
    const segs = safeSegments(path);
    const split = parseSplit(segs.at(-1)!);
    if (isMmproj(segs.at(-1)!)) throw new AppError("that file is a projector (mmproj): pick the model file", 400);
    const first = split ? [...segs.slice(0, -1), `${split.prefix}-00001-of-${String(split.total).padStart(5, "0")}${split.ext}`].join("/") : path;
    const store = this.store(storeId);
    const files = (await store.list()).filter((f) => !f.partial);
    if (!files.some((f) => f.path === first)) throw new AppError(`"${first}" does not exist in ${storeId}`, 404);

    const dir = first.slice(0, first.lastIndexOf("/") + 1);
    const taken = new Set((await presets.state()).presets.map((p) => p.name));
    const installed = pickMmproj(files.filter((f) => isMmproj(f.name) && f.path.startsWith(dir) && !f.path.slice(dir.length).includes("/")).map((f) => f.path));

    let ctx: PresetSuggestion["ctx"] = { value: FALLBACK_CTX, trained: null, verdict: null, summary: "the model header could not be read, using a safe default" };
    try {
      const { info } = await this.inspect(storeId, first);
      const memory = await this.opts.manager.memory();
      const options = ctxCandidates(info.contextLength);
      const fits = options.map((value) => ({ value, fit: assessFit(info, memory, { ctx: value }) }));
      const pick = fits.find((f) => f.fit.verdict === "fits") ?? fits.find((f) => f.fit.verdict === "fits-when-free") ?? fits.at(-1)!;
      ctx = { value: pick.value, trained: info.contextLength, verdict: pick.fit.verdict, summary: pick.fit.summary };
    } catch (e) {
      if (!(e instanceof AppError)) ctx.summary = `${ctx.summary} (${e instanceof Error ? e.message : "unreadable"})`;
    }

    const inRepo: PresetSuggestion["mmproj"]["inRepo"] = [];
    if (repo && !installed) {
      const folder = dir && !dir.slice(0, -1).includes("/") ? dir.slice(0, -1) : null;
      const found = await this.hf.files(repo, store.cfg.extensions).catch(() => [] as RepoFile[]);
      for (const f of found) if (isMmproj(f.name)) inRepo.push({ file: f.file, name: f.name, sizeBytes: f.sizeBytes, folder });
    }

    const entries: Record<string, string> = { model: presets.toContainerPath(first) };
    if (installed) entries.mmproj = presets.toContainerPath(installed);
    entries.c = String(ctx.value);
    return { name: presetNameFor(first.split("/").pop()!, taken), entries, ctx, mmproj: { installed, inRepo } };
  }

  /** Same for the model a preset points to, with the preset's context size and cache types. */
  async presetFit(name: string): Promise<PresetFit> {
    const presets = this.requirePresets();
    const settings = await presets.settingsOf(name);
    const rel = settings.model ? presets.toStorePath(settings.model) : null;
    if (!rel) return { preset: name, error: "the model is not in the model folder" };
    const ctx = Number(settings.c ?? settings["ctx-size"]);
    try {
      return {
        preset: name,
        ...(await this.inspect(presets.cfg.store, rel, {
          ctx: ctx > 0 ? ctx : null,
          cacheTypeK: settings["cache-type-k"] ?? settings.ctk,
          cacheTypeV: settings["cache-type-v"] ?? settings.ctv,
        })),
      };
    } catch (e) {
      if (e instanceof AppError) return { preset: name, error: e.message };
      throw e;
    }
  }

  async benchState(): Promise<BenchState> {
    return this.requireBench().state();
  }

  async startBench(name: string): Promise<BenchJob> {
    if (this.loading) throw new AppError(`"${this.loading}" is being loaded: wait for it before benchmarking`, 409);
    return this.requireBench().start(name);
  }

  private requireBench(): BenchService {
    if (!this.bench) throw new AppError("llama.cpp presets are not configured", 404);
    return this.bench;
  }

  async presetState(): Promise<PresetsState> {
    return this.requirePresets().state();
  }

  async savePreset(name: string, entries: Record<string, string>, opts: { restart?: boolean } = {}): Promise<{ state: PresetsState; restarted: boolean }> {
    const state = await this.requirePresets().save(name, entries);
    return { state, restarted: opts.restart ? await this.restartService() : false };
  }

  async createPreset(name: string, entries: Record<string, string>, opts: { restart?: boolean } = {}): Promise<{ state: PresetsState; restarted: boolean }> {
    const state = await this.requirePresets().create(name, entries);
    return { state, restarted: opts.restart ? await this.restartService() : false };
  }

  async removePreset(name: string, opts: { restart?: boolean } = {}): Promise<{ state: PresetsState; restarted: boolean }> {
    const state = await this.requirePresets().remove(name);
    await this.bench?.forget(name).catch(() => undefined);
    return { state, restarted: opts.restart ? await this.restartService() : false };
  }

  /** What llama.cpp has in memory right now, with context sizes */
  async loaded(): Promise<LoadedState> {
    const presets = this.requirePresets();
    const c = (await this.opts.manager.status()).containers.find((x) => x.name === presets.cfg.service);
    if (c?.state !== "running") return { reachable: false, router: false, loaded: [] };
    return readLoaded(this.opts.manager.endpoint(presets.cfg.service), (n) => presets.settingsOf(n), this.opts.fetchFn);
  }

  /**
   * Makes llama.cpp serve a preset: switches to the mode that runs it if needed (a fresh start reads the preset
   * file), otherwise restarts it, waits until it answers, loads the preset and reports what is loaded.
   */
  async loadPreset(name: string, opts: { restart?: boolean } = {}): Promise<LoadResult> {
    if (this.loading) throw new AppError(`already loading "${this.loading}", wait for it to finish`, 409);
    if ((await this.bench?.state())?.job?.status === "running") throw new AppError("a benchmark is running: loading now would restart llama.cpp under it", 409);
    this.loading = name;
    try {
      return await this.doLoad(name, opts);
    } finally {
      this.loading = null;
    }
  }

  private async doLoad(name: string, opts: { restart?: boolean }): Promise<LoadResult> {
    const presets = this.requirePresets();
    const service = presets.cfg.service;
    const view = (await presets.state()).presets.find((p) => p.name === name);
    if (!view) throw new AppError(`preset "${name}" does not exist`, 404);
    if (view.problems.length) throw new AppError(`preset "${name}" cannot load: ${view.problems.join("; ")}`, 409);
    const manager = this.opts.manager;
    const c = (await manager.status()).containers.find((x) => x.name === service);
    let action: LoadResult["action"];
    let ready: boolean;
    if (c?.state === "running") {
      if (opts.restart !== false) {
        await manager.containerAction(service, "restart");
        action = "restarted";
      } else action = "kept";
      ready = await manager.waitUntilReady(service, READY_MS);
    } else {
      const mode = manager.modeStarting(service);
      if (!mode) throw new AppError(`no mode starts "${service}", start it by hand`, 409);
      ready = (await manager.switchMode(mode, { waitReadyMs: READY_MS })).timedOut !== true;
      action = "switched";
    }
    if (!ready) throw new AppError(`${service} did not become ready within ${READY_MS / 1000} s, check its logs`, 504);
    const base = manager.endpoint(service);
    let requested = false;
    if (base) {
      try {
        requested = await requestLoad(base, name, this.opts.fetchFn);
      } catch (e) {
        throw new AppError(e instanceof Error ? e.message : String(e), 502);
      }
    }
    // the router may answer before the model is in memory: give it a moment to show up
    let state = await this.loaded();
    for (let i = 0; requested && state.router && !state.loaded.some((m) => m.id === name) && i < LOAD_POLLS; i++) {
      await (this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(1000);
      state = await this.loaded();
    }
    const settings = await presets.settingsOf(name);
    return { preset: name, action, requested, ...state, wanted: { model: settings.model ?? null, ctx: Number(settings.c) > 0 ? Number(settings.c) : null } };
  }

  /** Restarts the llama container so it re-reads the preset file, but only if it is running. */
  private async restartService(): Promise<boolean> {
    const name = this.requirePresets().cfg.service;
    const c = (await this.opts.manager.status()).containers.find((x) => x.name === name);
    if (c?.state !== "running") return false;
    await this.opts.manager.containerAction(name, "restart");
    return true;
  }
}
