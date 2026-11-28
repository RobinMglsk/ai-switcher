import { dirname } from "node:path";
import type { ModelsConfig } from "../config.js";
import { AppError, type ServiceManager } from "../service.js";
import { BenchService, type BenchJob, type BenchState } from "./bench.js";
import { DownloadManager, type DownloadJob, type DownloadRequest } from "./download.js";
import { PresetService, type PresetsState } from "./presets.js";
import { ModelStore, type ModelFile, type Space } from "./store.js";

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
  presets: { enabled: boolean; writable: boolean; service: string | null; running: boolean };
  /** Whether a Hugging Face token is configured on the server (never the token itself) */
  hasToken: boolean;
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
}

export class ModelService {
  readonly stores: Map<string, ModelStore>;
  readonly downloads: DownloadManager;
  readonly presets: PresetService | undefined;
  readonly bench: BenchService | undefined;
  private readonly env: NodeJS.ProcessEnv;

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
      presets: { enabled: this.presets !== undefined, writable, service: this.presets?.cfg.service ?? null, running },
      hasToken: this.token !== undefined,
    };
  }

  async startDownload(req: DownloadRequest): Promise<DownloadJob> {
    return this.downloads.start(req);
  }

  async deleteFile(storeId: string, path: string, opts: { force?: boolean } = {}): Promise<string[]> {
    const store = this.store(storeId);
    if (this.presets && storeId === this.opts.config.presets?.store && !opts.force) {
      const users = (await this.presets.usage()).get(path);
      if (users?.length) throw new AppError(`"${path}" is used by preset ${users.join(", ")}: change the preset first, or delete anyway`, 409);
    }
    return store.delete(path);
  }

  async benchState(): Promise<BenchState> {
    return this.requireBench().state();
  }

  async startBench(name: string): Promise<BenchJob> {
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

  /** Restarts the llama container so it re-reads the preset file, but only if it is running. */
  private async restartService(): Promise<boolean> {
    const name = this.requirePresets().cfg.service;
    const c = (await this.opts.manager.status()).containers.find((x) => x.name === name);
    if (c?.state !== "running") return false;
    await this.opts.manager.containerAction(name, "restart");
    return true;
  }
}
