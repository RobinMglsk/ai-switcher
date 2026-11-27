import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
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
export function createMcpServer(manager: ServiceManager): McpServer {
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

  return server;
}
