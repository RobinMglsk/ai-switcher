import type { Config, ContainerConfig } from "./config.js";
import { DockerError, type ContainerInfo, type DockerClient } from "./docker.js";
import type { MemoryInfo, SystemReader } from "./system.js";

export class AppError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

export type ContainerAction = "start" | "stop" | "restart";

export interface ContainerStatus extends ContainerInfo {
  name: string;
  label: string;
  description: string;
  url?: string;
  /** null when no healthUrl is configured */
  ready: boolean | null;
}

export interface Status {
  mode: string | null;
  modes: { id: string; label: string; active: boolean }[];
  containers: ContainerStatus[];
  memory: MemoryInfo;
  busy: boolean;
}

export interface SwitchResult extends Status {
  switched: string;
  /** only set when waiting for readiness was requested */
  timedOut?: boolean;
}

export interface ServiceOptions {
  probe?: (url: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

const defaultProbe = async (url: string): Promise<boolean> => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
};

export const MAX_LOG_LINES = 500;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Strip ANSI colour codes and collapse carriage-return progress bars to their last frame. */
export function cleanLogs(raw: string): string {
  return raw
    .replace(ANSI, "")
    .split("\n")
    .map((line) => line.split("\r").filter((seg) => seg.length > 0).pop() ?? "")
    .join("\n");
}

export class ServiceManager {
  private busy = false;
  private readonly probe: (url: string) => Promise<boolean>;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: Config,
    private readonly docker: DockerClient,
    private readonly system: SystemReader,
    opts: ServiceOptions = {},
  ) {
    this.probe = opts.probe ?? defaultProbe;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get modeIds(): string[] {
    return Object.keys(this.config.modes);
  }

  get containerNames(): string[] {
    return this.config.containers.map((c) => c.name);
  }

  /** Origin (scheme, host, port) the service answers on from here, taken from its health or public url */
  endpoint(name: string): string | undefined {
    const c = this.container(name);
    const u = c.healthUrl ?? c.url;
    return u ? new URL(u).origin : undefined;
  }

  private container(name: string): ContainerConfig {
    const c = this.config.containers.find((x) => x.name === name);
    if (!c) throw new AppError(`unknown container "${name}" (managed: ${this.containerNames.join(", ")})`, 404);
    return c;
  }

  private async containerStatus(c: ContainerConfig): Promise<ContainerStatus> {
    const info = await this.docker.inspect(c.name);
    let ready: boolean | null = null;
    if (c.healthUrl) ready = info.state === "running" ? await this.probe(c.healthUrl) : false;
    return { name: c.name, label: c.label, description: c.description, url: c.url, ...info, ready };
  }

  /** Memory counters only: no container inspect, no health probes */
  memory(): Promise<MemoryInfo> {
    return this.system.memory();
  }

  async status(): Promise<Status> {
    const [containers, memory] = await Promise.all([
      Promise.all(this.config.containers.map((c) => this.containerStatus(c))),
      this.system.memory(),
    ]);
    const running = new Set(containers.filter((c) => c.state === "running").map((c) => c.name));
    const matches = (id: string): boolean => {
      const m = this.config.modes[id]!;
      return m.start.every((n) => running.has(n)) && m.stop.every((n) => !running.has(n));
    };
    const modes = this.modeIds.map((id) => ({ id, label: this.config.modes[id]!.label, active: matches(id) }));
    return { mode: modes.find((m) => m.active)?.id ?? null, modes, containers, memory, busy: this.busy };
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new AppError("another switch is in progress, try again in a moment", 409);
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  /** Stops first (frees memory), then starts. Idempotent. */
  async switchMode(mode: string, opts: { waitReadyMs?: number } = {}): Promise<SwitchResult> {
    const def = this.config.modes[mode];
    if (!def) throw new AppError(`unknown mode "${mode}" (available: ${this.modeIds.join(", ")})`, 404);
    const timedOut = await this.exclusive(async () => {
      await this.settle(def.stop.map((n) => this.docker.stop(n)));
      await this.settle(def.start.map((n) => this.docker.start(n)));
      return opts.waitReadyMs ? !(await this.waitReady(def.start, opts.waitReadyMs)) : undefined;
    });
    return { ...(await this.status()), switched: mode, ...(timedOut === undefined ? {} : { timedOut }) };
  }

  private async settle(ops: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(ops);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length) {
      const msg = failed.map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason))).join("; ");
      throw new AppError(msg, 502);
    }
  }

  /** Mode that starts this container (preferring one that stops nothing else than the other services), or null */
  modeStarting(name: string): string | null {
    return Object.entries(this.config.modes).find(([, m]) => m.start.length === 1 && m.start[0] === name)?.[0] ?? null;
  }

  /** Waits until the health url of these containers answers; false on timeout */
  waitUntilReady(name: string, timeoutMs: number): Promise<boolean> {
    return this.waitReady([name], timeoutMs);
  }

  private async waitReady(names: string[], timeoutMs: number): Promise<boolean> {
    const targets = names.map((n) => this.container(n)).filter((c) => c.healthUrl);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ok = await Promise.all(targets.map((c) => this.probe(c.healthUrl!)));
      if (ok.every(Boolean)) return true;
      if (Date.now() >= deadline) return false;
      await this.sleep(1000);
    }
  }

  async containerAction(name: string, action: ContainerAction): Promise<ContainerStatus> {
    const c = this.container(name);
    await this.exclusive(async () => {
      try {
        await this.docker[action](c.name);
      } catch (e) {
        if (e instanceof DockerError) throw new AppError(e.message, e.statusCode === 404 ? 404 : 502);
        throw e;
      }
    });
    return this.containerStatus(c);
  }

  async logs(name: string, tail = 100): Promise<string> {
    const c = this.container(name);
    const n = Math.min(Math.max(Math.trunc(tail) || 100, 1), MAX_LOG_LINES);
    try {
      return cleanLogs(await this.docker.logs(c.name, n));
    } catch (e) {
      if (e instanceof DockerError) throw new AppError(e.message, e.statusCode === 404 ? 404 : 502);
      throw e;
    }
  }
}
