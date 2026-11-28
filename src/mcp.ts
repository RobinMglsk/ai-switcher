import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ModelService } from "./models/service.js";
import { AppError, type ServiceManager, type Status } from "./service.js";

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return text(await fn());
  } catch (e) {
    if (e instanceof AppError) return { ...text(e.message), isError: true };
    throw e;
  }
}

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
export function createMcpServer(manager: ServiceManager, models?: ModelService): McpServer {
  const server = new McpServer({ name: "ai-switch", version: "0.1.0" });
  const modes = manager.modeIds as [string, ...string[]];
  const containers = manager.containerNames as [string, ...string[]];

  server.registerTool(
    "get_status",
    {
      description:
        "Show which GPU services (ComfyUI, llama.cpp) are running and ready, the active mode, and RAM/GPU memory use.",
      annotations: { readOnlyHint: true },
    },
    () => guarded(async () => summarize(await manager.status())),
  );

  server.registerTool(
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
    ({ mode, wait_until_ready }) =>
      guarded(async () => {
        const r = await manager.switchMode(mode, { waitReadyMs: wait_until_ready ? 180_000 : 0 });
        return { switched: r.switched, timed_out: r.timedOut ?? false, ...summarize(r) };
      }),
  );

  for (const action of ["start", "stop", "restart"] as const) {
    server.registerTool(
      `${action}_container`,
      {
        description: `${action[0]!.toUpperCase()}${action.slice(1)} one managed container. Prefer switch_mode when changing between services.`,
        inputSchema: { name: z.enum(containers).describe("Container name") },
        annotations: { destructiveHint: action !== "start" },
      },
      ({ name }) => guarded(async () => manager.containerAction(name, action)),
    );
  }

  server.registerTool(
    "get_logs",
    {
      description: "Read the last log lines of a managed container (max 500).",
      inputSchema: {
        name: z.enum(containers).describe("Container name"),
        tail: z.number().int().min(1).max(500).default(100).describe("Number of lines"),
      },
      annotations: { readOnlyHint: true },
    },
    ({ name, tail }) => guarded(() => manager.logs(name, tail)),
  );

  if (models) registerModelTools(server, models);
  return server;
}

function registerModelTools(server: McpServer, models: ModelService): void {
  const stores = [...models.stores.keys()] as [string, ...string[]];
  const entries = z.record(z.string(), z.string()).describe('preset keys and values, e.g. {"model": "/models/x/y.gguf", "c": "32768"}');

  server.registerTool(
    "list_models",
    {
      description: "List installed model files in every store (llama.cpp GGUF and ComfyUI), free disk space, running downloads and whether presets are editable.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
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
      }),
  );

  server.registerTool(
    "download_model",
    {
      description:
        "Download a model file from Hugging Face into a store (queued, resumable, sha256-verified, refuses when disk space is short). " +
        "ComfyUI needs a folder such as diffusion_models, text_encoders, vae, loras or unet. Returns immediately: check progress with get_downloads.",
      inputSchema: {
        store: z.enum(stores).describe("Where to put the file"),
        repo: z.string().describe('Hugging Face repo, "owner/name"'),
        file: z.string().describe("File path inside the repo, e.g. qwen-image-edit-2511-Q6_K.gguf"),
        folder: z.string().optional().describe("Folder inside the store (required for ComfyUI)"),
        revision: z.string().optional().describe("Branch, tag or commit, default main"),
      },
    },
    (args) => guarded(() => models.startDownload(args)),
  );

  server.registerTool(
    "get_downloads",
    { description: "Show model downloads with progress, speed and errors.", annotations: { readOnlyHint: true } },
    () => guarded(async () => models.downloads.list()),
  );

  server.registerTool(
    "cancel_download",
    {
      description: "Cancel a queued or running download (the partial file is kept so it can resume), or remove a finished one from the list.",
      inputSchema: { id: z.string(), discard_partial: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    ({ id, discard_partial }) =>
      guarded(async () => {
        const job = models.downloads.get(id);
        if (!job) throw new AppError(`unknown download "${id}"`, 404);
        if (job.status === "queued" || job.status === "downloading") return models.downloads.cancel(id, { discard: discard_partial });
        models.downloads.dismiss(id);
        return job;
      }),
  );

  server.registerTool(
    "delete_model",
    {
      description: "Permanently delete a model file (or unfinished download). Refuses when a llama.cpp preset still uses it unless force is true.",
      inputSchema: { store: z.enum(stores), path: z.string().describe("Path relative to the store, as returned by list_models"), force: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    ({ store, path, force }) => guarded(async () => ({ deleted: await models.deleteFile(store, path, { force }) })),
  );

  if (!models.presets) return;

  server.registerTool(
    "get_presets",
    { description: "Read the llama.cpp presets (models.ini): defaults, each preset, problems such as a missing model file, and the model paths available.", annotations: { readOnlyHint: true } },
    () => guarded(() => models.presetState()),
  );

  server.registerTool(
    "save_preset",
    {
      description: "Replace the keys of an existing llama.cpp preset (name * edits the defaults). Keys not listed are removed. A backup is kept. restart=true restarts llama.cpp (only if it runs) so the change applies.",
      inputSchema: { name: z.string(), entries, restart: z.boolean().default(false) },
      annotations: { destructiveHint: true },
    },
    ({ name, entries: e, restart }) => guarded(() => models.savePreset(name, e, { restart })),
  );

  server.registerTool(
    "create_preset",
    {
      description: "Add a llama.cpp preset. The model path must be a file under the llama container's models folder (see get_presets modelPaths).",
      inputSchema: { name: z.string(), entries, restart: z.boolean().default(false) },
    },
    ({ name, entries: e, restart }) => guarded(() => models.createPreset(name, e, { restart })),
  );

  server.registerTool(
    "remove_preset",
    { description: "Remove a llama.cpp preset (the model file is not deleted).", inputSchema: { name: z.string(), restart: z.boolean().default(false) }, annotations: { destructiveHint: true } },
    ({ name, restart }) => guarded(() => models.removePreset(name, { restart })),
  );
}
