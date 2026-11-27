// Demo server with simulated containers: no Docker needed. Used to take the README screenshots
// (scripts/screenshots.cjs) and handy for trying the UI. Run: AI_SWITCH_TOKEN=demo-token-0123456789 pnpm demo
import { buildApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { ContainerInfo, ContainerState, DockerClient } from "../src/docker.js";
import { DockerError } from "../src/docker.js";
import { ServiceManager } from "../src/service.js";
import type { MemoryInfo, SystemReader } from "../src/system.js";

const GIB = 1024 ** 3;
const READY_AFTER_MS = Number(process.env.DEMO_READY_MS ?? 5000);

const config = parseConfig({
  containers: [
    { name: "comfy", label: "ComfyUI", description: "Image, music and video generation", url: "http://ai-box.local:8188", healthUrl: "http://127.0.0.1:8188/system_stats" },
    { name: "llama", label: "llama.cpp", description: "LLM server (OpenAI-compatible API)", url: "http://ai-box.local:8080", healthUrl: "http://127.0.0.1:8080/health" },
  ],
  modes: {
    comfy: { label: "ComfyUI", start: ["comfy"], stop: ["llama"] },
    llama: { label: "llama.cpp", start: ["llama"], stop: ["comfy"] },
    off: { label: "Everything off", start: [], stop: ["comfy", "llama"] },
  },
});

const LOGS: Record<string, string> = {
  comfy: [
    "Total VRAM 98304 MB, total RAM 31212 MB",
    "pytorch version: 2.14.0a0+rocm7.15.0",
    "Device: cuda:0 AMD Radeon 8060S Graphics : native",
    "Using pytorch attention",
    "Import times for custom nodes:",
    "   0.0 seconds: /opt/ComfyUI/custom_nodes/ComfyUI-GGUF",
    "   0.1 seconds: /opt/ComfyUI/custom_nodes/ComfyUI_essentials",
    "Starting server",
    "To see the GUI go to: http://0.0.0.0:8188",
    "got prompt",
    "Requested to load Lumina2",
    "loaded completely; 11739.54 MB loaded, full load: True",
    "100%|##########| 8/8 [00:12<00:00,  1.53s/it]",
    "Prompt executed in 27.31 seconds",
  ].join("\n"),
  llama: [
    "build: 6291 (a1b2c3d) with cc (GCC) 15.2.1 for x86_64-redhat-linux",
    "system info: n_threads = 16, n_threads_batch = 16",
    "main: binding port with default address family",
    "main: HTTP server is listening, hostname: 0.0.0.0, port: 8080",
    "main: loading model",
    "srv    load_model: loading model '/models/gpt-oss-20b/gpt-oss-20b-MXFP4.gguf'",
    "llama_model_load_from_file_impl: using device ROCm0 (AMD Radeon 8060S Graphics)",
    "load_tensors: offloaded 25/25 layers to GPU",
    "main: model loaded",
    "srv  update_slots: all slots are idle",
  ].join("\n"),
};

class SimDocker implements DockerClient {
  private readonly state = new Map<string, { state: ContainerState; startedAt: number | null }>([
    ["comfy", { state: "running", startedAt: Date.now() - 3 * 3600_000 }],
    ["llama", { state: "exited", startedAt: null }],
  ]);
  private entry(name: string) {
    const e = this.state.get(name);
    if (!e) throw new DockerError(`no such container ${name}`, 404);
    return e;
  }
  readyAt(name: string): number | null {
    const e = this.entry(name);
    return e.state === "running" && e.startedAt ? e.startedAt + READY_AFTER_MS : null;
  }
  async inspect(name: string): Promise<ContainerInfo> {
    const e = this.entry(name);
    return {
      state: e.state,
      status: e.state,
      startedAt: e.startedAt ? new Date(e.startedAt).toISOString() : null,
      restartPolicy: "unless-stopped",
    };
  }
  async start(name: string) {
    await new Promise((r) => setTimeout(r, 400));
    const e = this.entry(name);
    if (e.state !== "running") Object.assign(e, { state: "running", startedAt: Date.now() });
  }
  async stop(name: string) {
    await new Promise((r) => setTimeout(r, 700));
    Object.assign(this.entry(name), { state: "exited", startedAt: null });
  }
  async restart(name: string) {
    await this.stop(name);
    await this.start(name);
  }
  async logs(name: string, tail: number) {
    this.entry(name);
    return (LOGS[name] ?? "").split("\n").slice(-tail).join("\n") + "\n";
  }
}

const docker = new SimDocker();
const ready = (name: string) => {
  const t = docker.readyAt(name);
  return t !== null && Date.now() >= t;
};

class SimSystem implements SystemReader {
  async memory(): Promise<MemoryInfo> {
    const load = (name: string, readyRam: number, readyVram: number) => {
      const t = docker.readyAt(name);
      if (t === null) return { ram: 0, vram: 0 };
      return ready(name) ? { ram: readyRam, vram: readyVram } : { ram: readyRam / 3, vram: readyVram / 6 };
    };
    const comfy = load("comfy", 6.4 * GIB, 18.6 * GIB);
    const llama = load("llama", 4.1 * GIB, 41.7 * GIB);
    const ramTotal = 30.5 * GIB;
    return {
      ramTotalBytes: ramTotal,
      ramAvailableBytes: ramTotal - 2.6 * GIB - comfy.ram - llama.ram,
      vramTotalBytes: 96 * GIB,
      vramUsedBytes: 0.7 * GIB + comfy.vram + llama.vram,
      gttTotalBytes: 30.5 * GIB,
      gttUsedBytes: 0.1 * GIB,
    };
  }
}

const manager = new ServiceManager(config, docker, new SimSystem(), {
  probe: async (url) => ready(url.includes(":8188") ? "comfy" : "llama"),
});
const token = process.env.AI_SWITCH_TOKEN ?? "demo-token-0123456789";
const app = buildApp({ manager, token, publicDir: "public", logger: false });
const port = Number(process.env.PORT ?? 8799);
await app.listen({ port, host: "127.0.0.1" });
console.log(`demo server on http://127.0.0.1:${port}  token: ${token}`);
