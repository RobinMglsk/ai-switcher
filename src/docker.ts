import http from "node:http";

export type ContainerState = "running" | "exited" | "created" | "paused" | "restarting" | "dead" | "removing" | "missing";

export interface ContainerInfo {
  state: ContainerState;
  status: string;
  startedAt: string | null;
  restartPolicy: string;
}

/** The only Docker operations ai-switch can perform. */
export interface DockerClient {
  inspect(name: string): Promise<ContainerInfo>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  restart(name: string): Promise<void>;
  logs(name: string, tail: number): Promise<string>;
}

export class DockerError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

interface RawResponse {
  status: number;
  body: Buffer;
}

function request(socketPath: string, method: string, path: string, timeoutMs: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => req.destroy(new Error("docker request timed out")));
    req.on("error", reject);
    req.end();
  });
}

/** Docker multiplexes stdout/stderr in 8-byte-header frames when the container has no TTY. */
export function demuxLogs(buf: Buffer): string {
  const out: string[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const stream = buf[i];
    const size = buf.readUInt32BE(i + 4);
    const looksFramed = (stream === 0 || stream === 1 || stream === 2) && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 0;
    if (!looksFramed) return buf.toString("utf8"); // TTY container: plain text
    out.push(buf.subarray(i + 8, i + 8 + size).toString("utf8"));
    i += 8 + size;
  }
  return out.join("");
}

export class SocketDockerClient implements DockerClient {
  constructor(private readonly socketPath = "/var/run/docker.sock") {}

  private async call(method: string, path: string, timeoutMs = 60_000): Promise<RawResponse> {
    return request(this.socketPath, method, path, timeoutMs);
  }

  private static enc(name: string): string {
    return encodeURIComponent(name);
  }

  async inspect(name: string): Promise<ContainerInfo> {
    const res = await this.call("GET", `/containers/${SocketDockerClient.enc(name)}/json`);
    if (res.status === 404) {
      return { state: "missing", status: "container does not exist", startedAt: null, restartPolicy: "" };
    }
    if (res.status !== 200) throw new DockerError(`inspect ${name}: HTTP ${res.status}`, res.status);
    const j = JSON.parse(res.body.toString("utf8")) as {
      State: { Status: ContainerState; Running: boolean; StartedAt: string };
      HostConfig?: { RestartPolicy?: { Name?: string } };
    };
    const started = j.State.StartedAt && !j.State.StartedAt.startsWith("0001-") ? j.State.StartedAt : null;
    return {
      state: j.State.Status,
      status: j.State.Running ? `running since ${started ?? "?"}` : j.State.Status,
      startedAt: started,
      restartPolicy: j.HostConfig?.RestartPolicy?.Name ?? "",
    };
  }

  private async action(name: string, verb: "start" | "stop" | "restart", query = ""): Promise<void> {
    const res = await this.call("POST", `/containers/${SocketDockerClient.enc(name)}/${verb}${query}`, 120_000);
    // 204 ok, 304 already in that state
    if (res.status === 204 || res.status === 304) return;
    const msg = res.body.toString("utf8").slice(0, 300);
    throw new DockerError(`${verb} ${name}: HTTP ${res.status} ${msg}`, res.status);
  }

  start(name: string): Promise<void> {
    return this.action(name, "start");
  }
  stop(name: string): Promise<void> {
    return this.action(name, "stop", "?t=20");
  }
  restart(name: string): Promise<void> {
    return this.action(name, "restart", "?t=20");
  }

  async logs(name: string, tail: number): Promise<string> {
    const res = await this.call(
      "GET",
      `/containers/${SocketDockerClient.enc(name)}/logs?stdout=1&stderr=1&timestamps=0&tail=${tail}`,
    );
    if (res.status !== 200) throw new DockerError(`logs ${name}: HTTP ${res.status}`, res.status);
    return demuxLogs(res.body);
  }
}
