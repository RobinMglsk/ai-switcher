import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerError, SocketDockerClient, demuxLogs } from "../src/docker.js";

const frame = (stream: number, s: string): Buffer => {
  const body = Buffer.from(s);
  const head = Buffer.alloc(8);
  head[0] = stream;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
};

describe("demuxLogs", () => {
  it("joins multiplexed stdout/stderr frames", () => {
    expect(demuxLogs(Buffer.concat([frame(1, "out\n"), frame(2, "err\n")]))).toBe("out\nerr\n");
  });
  it("passes plain TTY output through", () => {
    expect(demuxLogs(Buffer.from("just text from a tty container\n"))).toBe("just text from a tty container\n");
  });
  it("handles empty output", () => {
    expect(demuxLogs(Buffer.alloc(0))).toBe("");
  });
});

describe("SocketDockerClient against a fake Docker socket", () => {
  let dir: string;
  let sock: string;
  let server: http.Server;
  const seen: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aisw-"));
    sock = join(dir, "docker.sock");
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const url = req.url ?? "";
      if (url === "/containers/comfy/json") {
        res.setHeader("content-type", "application/json");
        return res.end(
          JSON.stringify({
            State: { Status: "running", Running: true, StartedAt: "2026-11-27T10:00:00Z" },
            HostConfig: { RestartPolicy: { Name: "unless-stopped" } },
          }),
        );
      }
      if (url === "/containers/off/json") {
        return res.end(JSON.stringify({ State: { Status: "exited", Running: false, StartedAt: "0001-01-01T00:00:00Z" } }));
      }
      if (url.startsWith("/containers/comfy/logs")) return res.end(Buffer.concat([frame(1, "hello\n")]));
      if (url.startsWith("/containers/comfy/stop")) return res.writeHead(204).end();
      if (url.startsWith("/containers/comfy/start")) return res.writeHead(304).end();
      if (url.startsWith("/containers/bad/start")) return res.writeHead(500).end("kaput");
      res.writeHead(404).end('{"message":"No such container"}');
    });
    await new Promise<void>((r) => server.listen(sock, r));
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("inspects running, stopped and missing containers", async () => {
    const c = new SocketDockerClient(sock);
    expect(await c.inspect("comfy")).toMatchObject({ state: "running", startedAt: "2026-11-27T10:00:00Z", restartPolicy: "unless-stopped" });
    expect(await c.inspect("off")).toMatchObject({ state: "exited", startedAt: null });
    expect((await c.inspect("ghost")).state).toBe("missing");
  });

  it("treats 204 and 304 as success and other statuses as errors", async () => {
    const c = new SocketDockerClient(sock);
    await expect(c.stop("comfy")).resolves.toBeUndefined();
    await expect(c.start("comfy")).resolves.toBeUndefined();
    await expect(c.start("bad")).rejects.toBeInstanceOf(DockerError);
  });

  it("gives containers a grace period when stopping and demuxes logs", async () => {
    const c = new SocketDockerClient(sock);
    await c.stop("comfy");
    expect(seen).toContain("POST /containers/comfy/stop?t=20");
    expect(await c.logs("comfy", 5)).toBe("hello\n");
    expect(seen.some((s) => s.includes("tail=5"))).toBe(true);
  });

  it("url-encodes container names", async () => {
    const c = new SocketDockerClient(sock);
    await c.inspect("a/b");
    expect(seen).toContain("GET /containers/a%2Fb/json");
  });

  it("fails clearly when the socket is missing", async () => {
    await expect(new SocketDockerClient(join(dir, "nope.sock")).inspect("x")).rejects.toThrow();
  });
});
