import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { Config, ModelsConfig } from "../../src/config.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const TOKEN = "test-token-1234567890";
const auth = { authorization: `Bearer ${TOKEN}` };

let llama: http.Server;
let base: string;
let delayedLoad = false;
let flavour: "router" | "single" | "no-load-endpoint" | "load-fails";
let inMemory: string[] = [];
let requests: string[] = [];
let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  llama = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}`);
      const json = (code: number, v: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v));
      const url = new URL(req.url!, "http://x");
      if (flavour === "single") {
        if (url.pathname === "/props") return json(200, { model_path: "/models/qwen/Qwen-Q4_K_M.gguf", default_generation_settings: { n_ctx: 4096 } });
        return json(404, {});
      }
      if (url.pathname === "/models" && req.method === "GET")
        return json(200, { data: [{ id: "qwen", status: { value: inMemory.includes("qwen") ? "loaded" : "unloaded", args: ["llama-server", "-c", "8192"] } }, { id: "other", status: { value: "unloaded" } }] });
      if (url.pathname === "/props") return json(200, { default_generation_settings: { n_ctx: 7168 } });
      if (url.pathname === "/models/load") {
        if (flavour === "no-load-endpoint") return json(404, {});
        if (flavour === "load-fails") return json(500, { error: { message: "out of memory" } });
        const m = JSON.parse(body).model;
        if (delayedLoad) setTimeout(() => inMemory.push(m), 30);
        else inMemory.push(m);
        return json(200, { success: true });
      }
      json(404, {});
    });
  });
  await new Promise<void>((r) => llama.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(llama.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => llama.close(r)));

beforeEach(() => {
  flavour = "router";
  inMemory = [];
  delayedLoad = false;
  requests = [];
  const dir = mkdtempSync(join(tmpdir(), "aisw-load-"));
  mkdirSync(join(dir, "llama/qwen"), { recursive: true });
  writeFileSync(join(dir, "llama/qwen/Qwen-Q4_K_M.gguf"), "x");
  const ini = join(dir, "models.ini");
  writeFileSync(ini, `[*]\nflash-attn = on\n\n[qwen]\nmodel = /models/qwen/Qwen-Q4_K_M.gguf\nc = 8192\n\n[other]\nmodel = /models/missing.gguf\n`);
  docker = new FakeDocker();
  const cfg: Config = { ...testConfig, containers: testConfig.containers.map((c) => (c.name === "llama" ? { ...c, healthUrl: `${base}/health` } : c)) };
  const manager = new ServiceManager(cfg, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"], service: "llama" }],
    presets: { file: ini, service: "llama", store: "llama", containerPrefix: "/models", backupDir: join(dir, "data/backups"), keepBackups: 5 },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  app = buildApp({ manager, models: new ModelService({ config, manager, env: {}, sleep: (ms) => new Promise((r) => setTimeout(r, ms / 100)) }), token: TOKEN, publicDir: "public" });
});

const load = (name: string, q = "") => app.inject({ method: "POST", url: `/api/models/presets/${name}/load${q}`, headers: auth });

describe("load a preset", () => {
  it("switches to llama mode when llama is off, loads the preset and reports the context size", async () => {
    docker.states.set("llama", "exited");
    const r = await load("qwen");
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b).toMatchObject({ action: "switched", requested: true, router: true, preset: "qwen", wanted: { ctx: 8192 } });
    expect(b.loaded).toEqual([{ id: "qwen", ctx: 7168, ctxSource: "server" }]);
    expect(docker.calls).toEqual(["stop:comfy", "start:llama"]);
  });

  it("restarts a running llama and can keep it running", async () => {
    docker.states.set("llama", "running");
    expect((await load("qwen")).json().action).toBe("restarted");
    expect(docker.calls).toContain("restart:llama");
    docker.calls = [];
    expect((await load("qwen", "?restart=false")).json().action).toBe("kept");
    expect(docker.calls).toEqual([]);
  });

  it("falls back to the arguments, then to the preset, for the context size", async () => {
    docker.states.set("llama", "running");
    inMemory = ["qwen"];
    const s = await app.inject({ url: "/api/models/loaded", headers: auth });
    expect(s.json().loaded[0]).toMatchObject({ id: "qwen", ctx: 7168 });
  });

  it("works against a plain single-model server and one without /models/load", async () => {
    docker.states.set("llama", "running");
    flavour = "single";
    const a = (await load("qwen")).json();
    expect(a).toMatchObject({ router: false, requested: false });
    expect(a.loaded).toEqual([{ id: "Qwen-Q4_K_M.gguf", ctx: 4096, ctxSource: "server" }]);
    flavour = "no-load-endpoint";
    expect((await load("qwen")).json().requested).toBe(false);
  });

  it("refuses a preset with problems or that does not exist, and reports a failed load", async () => {
    docker.states.set("llama", "running");
    expect((await load("other")).statusCode).toBe(409);
    expect((await load("nope")).statusCode).toBe(404);
    expect(docker.calls).toEqual([]);
    flavour = "load-fails";
    const r = await load("qwen");
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toMatch(/out of memory/);
  });

  it("waits for a router that loads in the background", async () => {
    docker.states.set("llama", "running");
    delayedLoad = true;
    expect((await load("qwen")).json().loaded).toHaveLength(1);
  });

  it("allows one load at a time and not during a benchmark", async () => {
    docker.states.set("llama", "running");
    docker.delayMs = 40;
    const [a, b] = await Promise.all([load("qwen"), load("qwen")]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await load("qwen")).statusCode).toBe(200); // the guard is released
  });

  it("does not start a benchmark while a preset is loading", async () => {
    docker.states.set("llama", "running");
    docker.delayMs = 200;
    const [l, b] = await Promise.all([load("qwen"), (async () => { while (!docker.calls.includes("restart:llama")) await new Promise((r) => setTimeout(r, 1)); return app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth }); })()]);
    expect(l.statusCode).toBe(200);
    expect(b.statusCode).toBe(409);
  });

  it("reports nothing loaded when llama is not running", async () => {
    docker.states.set("llama", "exited");
    expect((await app.inject({ url: "/api/models/loaded", headers: auth })).json()).toEqual({ reachable: false, router: false, loaded: [] });
    expect((await app.inject({ method: "POST", url: "/api/models/presets/qwen/load" })).statusCode).toBe(401);
  });
});
