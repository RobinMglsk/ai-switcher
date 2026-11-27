import { beforeEach, describe, expect, it } from "vitest";
import { AppError, ServiceManager, cleanLogs } from "../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "./helpers.js";

let docker: FakeDocker;
let ready: Set<string>;
let manager: ServiceManager;

beforeEach(() => {
  docker = new FakeDocker();
  ready = new Set(["http://127.0.0.1:8188/x"]);
  manager = new ServiceManager(testConfig, docker, fakeSystem, {
    probe: async (url) => ready.has(url),
    sleep: async () => {},
  });
});

describe("status", () => {
  it("reports containers, readiness, memory and the matching mode", async () => {
    const s = await manager.status();
    expect(s.mode).toBe("comfy");
    expect(s.containers.map((c) => [c.name, c.state, c.ready])).toEqual([
      ["comfy", "running", true],
      ["llama", "exited", false],
      ["plain", "exited", null],
    ]);
    expect(s.memory.vramTotalBytes).toBe(96 * 1024 ** 3);
    expect(s.modes.find((m) => m.id === "comfy")?.active).toBe(true);
    expect(s.busy).toBe(false);
  });

  it("reports a running container as not ready while its health check fails", async () => {
    ready.clear();
    expect((await manager.status()).containers[0]?.ready).toBe(false);
  });

  it("has no mode when both services run", async () => {
    docker.states.set("llama", "running");
    expect((await manager.status()).mode).toBeNull();
  });

  it("detects the off mode", async () => {
    docker.states.set("comfy", "exited");
    expect((await manager.status()).mode).toBe("off");
  });

  it("treats a missing container as not running", async () => {
    docker.states.delete("llama");
    const s = await manager.status();
    expect(s.containers[1]?.state).toBe("missing");
  });
});

describe("switchMode", () => {
  it("stops the other service before starting the wanted one", async () => {
    const r = await manager.switchMode("llama");
    expect(docker.calls.filter((c) => /^(start|stop)/.test(c))).toEqual(["stop:comfy", "start:llama"]);
    expect(r.switched).toBe("llama");
    expect(r.mode).toBe("llama");
  });

  it("is idempotent", async () => {
    await manager.switchMode("comfy");
    await manager.switchMode("comfy");
    expect((await manager.status()).mode).toBe("comfy");
  });

  it("switching to off stops everything", async () => {
    expect((await manager.switchMode("off")).mode).toBe("off");
  });

  it("rejects unknown modes with 404", async () => {
    await expect(manager.switchMode("nope")).rejects.toMatchObject({ statusCode: 404 });
    expect(docker.calls).toEqual([]);
  });

  it("waits until the started service is ready", async () => {
    ready.clear();
    let probes = 0;
    manager = new ServiceManager(testConfig, docker, fakeSystem, {
      probe: async () => ++probes >= 3,
      sleep: async () => {},
    });
    const r = await manager.switchMode("llama", { waitReadyMs: 60_000 });
    expect(r.timedOut).toBe(false);
    expect(probes).toBeGreaterThanOrEqual(3);
  });

  it("reports timedOut when the service never becomes ready", async () => {
    let t = 0;
    const realNow = Date.now;
    Date.now = () => (t += 40_000);
    try {
      ready.clear();
      const r = await manager.switchMode("llama", { waitReadyMs: 60_000 });
      expect(r.timedOut).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  it("does not report timedOut when not waiting", async () => {
    expect((await manager.switchMode("llama")).timedOut).toBeUndefined();
  });

  it("surfaces Docker failures as 502 and does not start anything if stopping failed", async () => {
    docker.failOn.add("stop:comfy");
    await expect(manager.switchMode("llama")).rejects.toMatchObject({ statusCode: 502 });
    expect(docker.calls).not.toContain("start:llama");
  });

  it("refuses overlapping switches with 409 and releases the lock afterwards", async () => {
    docker.delayMs = 30;
    const first = manager.switchMode("llama");
    await expect(manager.switchMode("comfy")).rejects.toMatchObject({ statusCode: 409 });
    await first;
    docker.delayMs = 0;
    await expect(manager.switchMode("comfy")).resolves.toBeDefined();
  });

  it("releases the lock after a failure", async () => {
    docker.failOn.add("start:llama");
    await expect(manager.switchMode("llama")).rejects.toBeInstanceOf(AppError);
    docker.failOn.clear();
    await expect(manager.switchMode("llama")).resolves.toBeDefined();
  });
});

describe("containerAction", () => {
  it("starts, stops and restarts a managed container", async () => {
    expect((await manager.containerAction("llama", "start")).state).toBe("running");
    expect((await manager.containerAction("llama", "stop")).state).toBe("exited");
    await manager.containerAction("comfy", "restart");
    expect(docker.calls).toEqual(["start:llama", "stop:llama", "restart:comfy"]);
  });

  it("refuses containers that are not in the config", async () => {
    await expect(manager.containerAction("postgres", "stop")).rejects.toMatchObject({ statusCode: 404 });
    expect(docker.calls).toEqual([]);
  });
});

describe("logs", () => {
  it("clamps the tail between 1 and 500 and defaults to 100", async () => {
    await manager.logs("comfy", 100000);
    await manager.logs("comfy", -5);
    await manager.logs("comfy", Number.NaN);
    expect(docker.calls).toEqual(["logs:comfy:500", "logs:comfy:1", "logs:comfy:100"]);
  });

  it("refuses containers that are not in the config", async () => {
    await expect(manager.logs("postgres")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("cleanLogs", () => {
  it("removes ANSI colour codes", () => {
    expect(cleanLogs("\x1b[32m[INFO]\x1b[0m started")).toBe("[INFO] started");
  });
  it("keeps only the last frame of carriage-return progress bars", () => {
    expect(cleanLogs("0%|  |\r50%|## |\r100%|###|\nnext")).toBe("100%|###|\nnext");
  });
  it("keeps normal lines and blank lines intact", () => {
    expect(cleanLogs("a\n\nb\n")).toBe("a\n\nb\n");
  });
  it("is applied to container logs", async () => {
    docker.logs = async () => "\x1b[31mred\x1b[0m\n";
    expect(await manager.logs("comfy")).toBe("red\n");
  });
});
