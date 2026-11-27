import type { Config } from "../src/config.js";
import type { ContainerInfo, ContainerState, DockerClient } from "../src/docker.js";
import { DockerError } from "../src/docker.js";
import type { MemoryInfo, SystemReader } from "../src/system.js";

export const testConfig: Config = {
  containers: [
    { name: "comfy", label: "ComfyUI", description: "images", url: "http://h:8188", healthUrl: "http://127.0.0.1:8188/x" },
    { name: "llama", label: "llama.cpp", description: "llm", url: "http://h:8080", healthUrl: "http://127.0.0.1:8080/health" },
    { name: "plain", label: "Plain", description: "no health check" },
  ],
  modes: {
    comfy: { label: "ComfyUI", start: ["comfy"], stop: ["llama"] },
    llama: { label: "llama.cpp", start: ["llama"], stop: ["comfy"] },
    off: { label: "Off", start: [], stop: ["comfy", "llama"] },
  },
};

export class FakeDocker implements DockerClient {
  calls: string[] = [];
  states = new Map<string, ContainerState>([
    ["comfy", "running"],
    ["llama", "exited"],
    ["plain", "exited"],
  ]);
  failOn = new Set<string>();
  delayMs = 0;

  private async act(verb: string, name: string, next: ContainerState | null): Promise<void> {
    this.calls.push(`${verb}:${name}`);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failOn.has(`${verb}:${name}`)) throw new DockerError(`${verb} ${name}: HTTP 500 boom`, 500);
    if (next) this.states.set(name, next);
  }

  async inspect(name: string): Promise<ContainerInfo> {
    const state = this.states.get(name) ?? "missing";
    return { state, status: state, startedAt: state === "running" ? "2026-11-27T10:00:00Z" : null, restartPolicy: "unless-stopped" };
  }
  start = (n: string) => this.act("start", n, "running");
  stop = (n: string) => this.act("stop", n, "exited");
  restart = (n: string) => this.act("restart", n, "running");
  async logs(name: string, tail: number): Promise<string> {
    this.calls.push(`logs:${name}:${tail}`);
    return `log line for ${name}\n`;
  }
}

export const fakeMemory: MemoryInfo = {
  ramTotalBytes: 32 * 1024 ** 3,
  ramAvailableBytes: 26 * 1024 ** 3,
  vramTotalBytes: 96 * 1024 ** 3,
  vramUsedBytes: 1 * 1024 ** 3,
  gttTotalBytes: 30 * 1024 ** 3,
  gttUsedBytes: 0,
};

export const fakeSystem: SystemReader = { memory: async () => fakeMemory };
