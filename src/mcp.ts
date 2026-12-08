import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Permission } from "./auth/permissions.js";
import { can, needsStepUp, stepUpSatisfied, type Principal } from "./auth/principal.js";
import type { AuditDescriptor } from "./auth/service.js";
import type { ModelService } from "./models/service.js";
import { AppError, type ServiceManager, type Status } from "./service.js";

export interface McpContext {
  principal: Principal;
  /** Records an audited action or a denial. Optional: without it nothing is recorded */
  audit?: (event: AuditDescriptor & { outcome: "allowed" | "denied" | "error" }) => void;
  now?: () => number;
  /** Filled with the tools this caller may not see (name to the permission it lacks), so a call to one can be audited */
  hidden?: Map<string, Permission>;
}

type Define = <S extends z.ZodRawShape>(
  name: string,
  config: { description: string; inputSchema: S; annotations?: ToolAnnotations },
  permission: Permission,
  handler: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  audit?: (args: z.infer<z.ZodObject<S>>) => AuditDescriptor,
) => void;

/**
 * Registers a tool only if the caller may use it (so a client sees what it can do), and checks again at call time:
 * the effective permissions are evaluated per request, so a role downgrade applies at once.
 */
function makeDefine(server: McpServer, ctx: McpContext): Define {
  const now = ctx.now ?? Date.now;
  return (name, config, permission, handler, audit) => {
    if (!can(ctx.principal, permission)) {
      ctx.hidden?.set(name, permission);
      return;
    }
    const callback = async (args: never) => {
      if (!can(ctx.principal, permission)) {
        ctx.audit?.({ action: "access.denied", target: `mcp:${name}`, outcome: "denied", detail: { permission } });
        return { ...text(`permission denied: ${name} needs ${permission}`), isError: true };
      }
      if (needsStepUp(permission) && !stepUpSatisfied(ctx.principal, now())) {
        return { ...text("step-up required: this action needs a freshly confirmed grant"), isError: true };
      }
      try {
        const out = await handler(args as z.infer<z.ZodObject<typeof config.inputSchema>>);
        if (audit) ctx.audit?.({ ...audit(args as never), outcome: "allowed" });
        return text(out);
      } catch (e) {
        if (e instanceof AppError) {
          if (audit) ctx.audit?.({ ...audit(args as never), outcome: "error", detail: { error: e.message } });
          return { ...text(e.message), isError: true };
        }
        throw e;
      }
    };
    (server.registerTool as unknown as (n: string, c: unknown, cb: unknown) => void).call(server, name, config, callback);
  };
}

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

const gib = (n: number | null) => (n === null ? null : Math.round((n / 1024 ** 3) * 10) / 10);

/** Compact status for LLM consumption. */
export function summarize(s: Status) {
  return {
    mode: s.mode,
    busy: s.busy,
    containers: s.containers.map((c) => ({
      name: c.name,
      label: c.label,
      state: c.state,
      ready: c.ready,
      url: c.url,
    })),
    memory_gib: {
      ram_available: gib(s.memory.ramAvailableBytes),
      ram_total: gib(s.memory.ramTotalBytes),
      gpu_vram_used: gib(s.memory.vramUsedBytes),
      gpu_vram_total: gib(s.memory.vramTotalBytes),
      gpu_shared_used: gib(s.memory.gttUsedBytes),
      gpu_shared_total: gib(s.memory.gttTotalBytes),
    },
  };
}

/** A fresh McpServer per request (stateless transport). */
export function createMcpServer(manager: ServiceManager, models: ModelService | undefined, ctx: McpContext): McpServer {
  const server = new McpServer({ name: "ai-switch", version: "0.1.0" });
  const define = makeDefine(server, ctx);
  const modes = manager.modeIds as [string, ...string[]];
  const containers = manager.containerNames as [string, ...string[]];

  define(
    "get_status",
    {
      description: "Show which GPU services (ComfyUI, llama.cpp) are running and ready, the active mode, and RAM/GPU memory use.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    "status.read",
    async () => summarize(await manager.status()),
  );

  define(
    "switch_mode",
    {
      description:
        "Switch the server to a mode: stops the other services first (they share GPU memory), then starts the wanted ones. " +
        `Modes: ${modes.join(", ")}. Waits until the started services answer their health check by default.`,
      inputSchema: {
        mode: z.enum(modes).describe("Mode to switch to"),
        wait_until_ready: z.boolean().default(true).describe("Wait (up to 3 minutes) until the service is ready"),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    "services.control",
    async ({ mode, wait_until_ready }) => {
      const r = await manager.switchMode(mode, { waitReadyMs: wait_until_ready ? 180_000 : 0 });
      return { switched: r.switched, timed_out: r.timedOut ?? false, ...summarize(r) };
    },
    ({ mode }) => ({ action: "mode.switch", target: mode, detail: { via: "mcp" } }),
  );

  for (const action of ["start", "stop", "restart"] as const) {
    define(
      `${action}_container`,
      {
        description: `${action[0]!.toUpperCase()}${action.slice(1)} one managed container. Prefer switch_mode when changing between services.`,
        inputSchema: { name: z.enum(containers).describe("Container name") },
        annotations: { destructiveHint: action !== "start" },
      },
      "services.control",
      async ({ name }) => manager.containerAction(name, action),
      ({ name }) => ({ action: `container.${action}`, target: name, detail: { via: "mcp" } }),
    );
  }

  define(
    "get_logs",
    {
      description: "Read the last log lines of a managed container (max 500).",
      inputSchema: {
        name: z.enum(containers).describe("Container name"),
        tail: z.number().int().min(1).max(500).default(100).describe("Number of lines"),
      },
      annotations: { readOnlyHint: true },
    },
    "logs.read",
    async ({ name, tail }) => manager.logs(name, tail),
    ({ name }) => ({ action: "logs.read", target: name, detail: { via: "mcp" } }),
  );

  if (models) registerModelTools(define, models);
  return server;
}

function registerModelTools(define: Define, models: ModelService): void {
  const stores = [...models.stores.keys()] as [string, ...string[]];
  const entries = z.record(z.string(), z.string()).describe('preset keys and values, e.g. {"model": "/models/x/y.gguf", "c": "32768"}');
  const keysOf = (e: Record<string, string>) => Object.keys(e).sort();

  define(
    "list_models",
    {
      description: "List installed model files in every store (llama.cpp GGUF and ComfyUI), free disk space, running downloads and whether presets are editable.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    "models.read",
    async () => {
      const o = await models.overview();
      return {
        stores: o.stores.map((s) => ({
          id: s.id,
          label: s.label,
          free_gib: gib(s.freeBytes),
          total_gib: gib(s.totalBytes),
          folders: s.folders,
          files: s.files.map((f) => ({ path: f.path, size_gib: gib(f.sizeBytes), partial: f.partial, used_by_presets: f.usedBy })),
        })),
        downloads: o.downloads,
        presets: o.presets,
        has_hf_token: o.hasToken,
      };
    },
  );

  define(
    "search_huggingface",
    {
      description: "Search Hugging Face for model repos (GGUF only by default), most downloaded first. Follow up with list_repo_files to see the files.",
      inputSchema: { query: z.string().describe("Search text, e.g. gpt-oss 120b"), gguf_only: z.boolean().optional().describe("Only repos with GGUF files, default true") },
      annotations: { readOnlyHint: true },
    },
    "models.read",
    async ({ query, gguf_only }) => ({ results: await models.searchRepos(query, { gguf: gguf_only !== false }) }),
  );

  define(
    "list_repo_files",
    {
      description:
        "List the downloadable files of a Hugging Face repo for a store with size and quant. Split GGUF files (-00001-of-00003) come as one entry: pass its `file` to download_model and all parts are fetched together.",
      inputSchema: { store: z.enum(stores).describe("Which store the file is for (decides the file types)"), repo: z.string().describe('"owner/name"'), revision: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    "models.read",
    async ({ store, repo, revision }) => ({ repo, files: await models.repoFiles(repo, store, revision) }),
  );

  define(
    "download_model",
    {
      description:
        "Download a model file from Hugging Face into a store (queued, resumable, sha256-verified, refuses when disk space is short). A split GGUF (name-00001-of-00003.gguf) downloads all its parts together. " +
        "ComfyUI needs a folder such as diffusion_models, text_encoders, vae, loras or unet. Returns immediately: check progress with get_downloads.",
      inputSchema: {
        store: z.enum(stores).describe("Where to put the file"),
        repo: z.string().describe('Hugging Face repo, "owner/name"'),
        file: z.string().describe("File path inside the repo, e.g. qwen-image-edit-2511-Q6_K.gguf"),
        folder: z.string().optional().describe("Folder inside the store (required for ComfyUI)"),
        revision: z.string().optional().describe("Branch, tag or commit, default main"),
      },
    },
    "models.download",
    async (args) => models.startDownload(args),
    ({ store, repo, file }) => ({ action: "download.start", target: `${store}:${repo}/${file}`, detail: { via: "mcp" } }),
  );

  define(
    "refresh_model_lists",
    {
      description: "Make ComfyUI re-read its model folders so newly downloaded files show up in its loader nodes. Done automatically after a ComfyUI download finishes; use this after copying files by hand.",
      inputSchema: { store: z.enum(stores).describe("The ComfyUI store") },
    },
    "models.download",
    async ({ store }) => models.refreshStore(store),
    ({ store }) => ({ action: "store.refresh", target: store, detail: { via: "mcp" } }),
  );

  define(
    "get_downloads",
    { description: "Show model downloads with progress, speed and errors, plus the speed limit in bytes per second (null = none). Paused ones are resumable; `restored` means found on disk after a restart.", inputSchema: {}, annotations: { readOnlyHint: true } },
    "models.read",
    async () => ({ downloads: models.downloads.list(), speedLimitBps: models.downloads.speedLimit }),
  );

  define(
    "pause_download",
    { description: "Pause a running or waiting download. The partial file is kept; resume_download continues where it stopped.", inputSchema: { id: z.string() } },
    "models.download",
    async ({ id }) => models.downloads.pause(id),
    ({ id }) => ({ action: "download.pause", target: id, detail: { via: "mcp" } }),
  );

  define(
    "resume_download",
    { description: "Resume a paused download (also one that was interrupted by a restart). It joins the end of the queue.", inputSchema: { id: z.string() } },
    "models.download",
    async ({ id }) => models.downloads.resume(id),
    ({ id }) => ({ action: "download.resume", target: id, detail: { via: "mcp" } }),
  );

  define(
    "move_download",
    {
      description: "Change the place of a waiting download in the queue: top (next to run), up, down or bottom. A split model moves with all its parts.",
      inputSchema: { id: z.string(), to: z.enum(["top", "up", "down", "bottom"]) },
    },
    "models.download",
    async ({ id, to }) => models.downloads.move(id, to),
    ({ id, to }) => ({ action: "download.move", target: id, detail: { via: "mcp", to } }),
  );

  define(
    "set_download_speed_limit",
    {
      description: "Limit the total download speed (all downloads together) so a big model does not saturate the network. Pass MiB per second, or null for no limit. Minimum 0.016 (16 KiB/s). Remembered across restarts.",
      inputSchema: { mib_per_second: z.number().positive().nullable() },
    },
    "models.download",
    async ({ mib_per_second }) => ({ speedLimitBps: await models.downloads.setSpeedLimit(mib_per_second === null ? null : Math.round(mib_per_second * 1024 ** 2)) }),
    ({ mib_per_second }) => ({ action: "download.limit", target: "all", detail: { via: "mcp", mib_per_second } }),
  );

  define(
    "cancel_download",
    {
      description: "Cancel a queued or running download (the partial file is kept so it can resume), or remove a finished one from the list.",
      inputSchema: { id: z.string(), discard_partial: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    "models.download",
    async ({ id, discard_partial }) => {
      const job = models.downloads.get(id);
      if (!job) throw new AppError(`unknown download "${id}"`, 404);
      if (job.status === "queued" || job.status === "downloading" || job.status === "paused") return models.downloads.cancel(id, { discard: discard_partial });
      models.downloads.dismiss(id);
      return job;
    },
    ({ id }) => ({ action: "download.cancel", target: id, detail: { via: "mcp" } }),
  );

  define(
    "delete_model",
    {
      description: "Permanently delete a model file (or unfinished download). Refuses when a llama.cpp preset still uses it unless force is true.",
      inputSchema: { store: z.enum(stores), path: z.string().describe("Path relative to the store, as returned by list_models"), force: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    "models.delete",
    async ({ store, path, force }) => ({ deleted: await models.deleteFile(store, path, { force }) }),
    ({ store, path, force }) => ({ action: "model.delete", target: `${store}:${path}`, detail: { force, via: "mcp" } }),
  );

  define(
    "verify_model",
    {
      description:
        "Re-hash an installed model file in the background and compare it with the sha256 Hugging Face publishes for it (for a download that looked fine but loads badly). Needs the repo it came from. Starts a job: check its result with get_verifications. Hashing a large file takes minutes.",
      inputSchema: {
        store: z.enum(stores),
        path: z.string().describe("Path relative to the store, as returned by list_models"),
        repo: z.string().describe('Hugging Face repo, "owner/name"'),
        file: z.string().optional().describe("Path of the file inside the repo, when it differs from the installed file name"),
        revision: z.string().optional(),
      },
    },
    "models.download",
    async (a) => models.startVerify(a),
    (a) => ({ action: "model.verify", target: `${a.store}:${a.path}`, detail: { repo: a.repo, via: "mcp" } }),
  );

  define(
    "get_verifications",
    { description: "Progress and results of verify_model jobs (status running / ok / mismatch / failed, with expected and actual sha256).", inputSchema: {}, annotations: { readOnlyHint: true } },
    "models.read",
    async () => ({ jobs: models.verifyJobs() }),
  );

  if (!models.presets) return;

  define(
    "get_presets",
    {
      description: "Read the llama.cpp presets (models.ini): defaults, each preset, problems such as a missing model file, and the model paths available.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    "presets.read",
    async () => models.presetState(),
  );

  define(
    "inspect_model",
    {
      description:
        "Read the header of a .gguf model file (architecture, parameters, quantisation, trained context length) and estimate whether it fits in the GPU memory: verdict fits / fits-when-free (stop other GPU services first) / too-big. Pass a preset name to use that preset's model, context size and cache types, or store + path for any file.",
      inputSchema: { preset: z.string().optional(), store: z.string().optional(), path: z.string().optional(), ctx: z.number().int().positive().optional() },
      annotations: { readOnlyHint: true },
    },
    "models.read",
    async (a) => {
      if (a.preset) return models.presetFit(a.preset);
      if (!a.store || !a.path) throw new AppError("give a preset, or store and path", 400);
      return models.inspect(a.store, a.path, { ctx: a.ctx });
    },
  );

  define(
    "get_loaded_model",
    {
      description: "What llama.cpp has in memory right now: the loaded preset(s) or model with context size, and whether llama.cpp is reachable.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    "presets.read",
    async () => models.loaded(),
  );

  define(
    "load_preset",
    {
      description:
        "Make llama.cpp serve a preset: switches to llama mode if it is off (this stops ComfyUI), otherwise restarts llama.cpp (restart=false keeps it running), waits until it is ready, loads the preset and returns the loaded model and context size. Can take minutes for a big model.",
      inputSchema: { name: z.string(), restart: z.boolean().default(true) },
      annotations: { destructiveHint: true },
    },
    "services.control",
    async ({ name, restart }) => models.loadPreset(name, { restart }),
    ({ name, restart }) => ({ action: "preset.load", target: name, detail: { restart, via: "mcp" } }),
  );

  define(
    "get_benchmarks",
    {
      description: "Tokens-per-second benchmark results per llama.cpp preset (newest first, with the settings and quantisation measured) and the benchmark that is running now, if any.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    "presets.read",
    async () => models.benchState(),
  );

  define(
    "benchmark_preset",
    {
      description:
        "Start a tokens-per-second benchmark of a preset in the background (a fixed short prompt, one warm-up and three measured runs; the first call loads the model, so it can take minutes). llama.cpp must be running. Read the outcome with get_benchmarks.",
      inputSchema: { name: z.string() },
    },
    "services.control",
    async ({ name }) => models.startBench(name),
    ({ name }) => ({ action: "preset.bench", target: name, detail: { via: "mcp" } }),
  );

  define(
    "save_preset",
    {
      description: "Replace the keys of an existing llama.cpp preset (name * edits the defaults). Keys not listed are removed. A backup is kept. restart=true restarts llama.cpp (only if it runs) so the change applies.",
      inputSchema: { name: z.string(), entries, restart: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    "presets.write",
    async ({ name, entries: e, restart }) => models.savePreset(name, e, { restart }),
    ({ name, entries: e, restart }) => ({ action: "preset.save", target: name, detail: { keys: keysOf(e), restart, via: "mcp" } }),
  );

  define(
    "create_preset",
    {
      description: "Add a llama.cpp preset. The model path must be a file under the llama container's models folder (see get_presets modelPaths).",
      inputSchema: { name: z.string(), entries, restart: z.boolean().default(false) },
    },
    "presets.write",
    async ({ name, entries: e, restart }) => models.createPreset(name, e, { restart }),
    ({ name, entries: e, restart }) => ({ action: "preset.create", target: name, detail: { keys: keysOf(e), restart, via: "mcp" } }),
  );

  define(
    "remove_preset",
    { description: "Remove a llama.cpp preset (the model file is not deleted).", inputSchema: { name: z.string(), restart: z.boolean().default(false) }, annotations: { destructiveHint: true } },
    "presets.write",
    async ({ name, restart }) => models.removePreset(name, { restart }),
    ({ name, restart }) => ({ action: "preset.remove", target: name, detail: { restart, via: "mcp" } }),
  );
}
