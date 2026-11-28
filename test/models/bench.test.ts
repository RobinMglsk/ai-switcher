import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { Config, ModelsConfig } from "../../src/config.js";
import { quantOf } from "../../src/models/bench.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const TOKEN = "test-token-1234567890";
const auth = { authorization: `Bearer ${TOKEN}` };

let llama: http.Server;
let base: string;
let seen: { model: string; cache_prompt: boolean }[] = [];
let mode: "ok" | "error" | "no-timings" = "ok";
let dir: string;
let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;
let models: ModelService;

beforeAll(async () => {
  llama = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(JSON.parse(body));
      if (mode === "error") return void res.writeHead(400).end(JSON.stringify({ error: { message: "model not found" } }));
      const timings = mode === "ok" ? { timings: { prompt_n: 90, prompt_per_second: 400, predicted_n: 128, predicted_per_second: 20 } } : {};
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [], ...timings }));
    });
  });
  await new Promise<void>((r) => llama.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(llama.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => llama.close(r)));

beforeEach(() => {
  seen = [];
  mode = "ok";
  dir = mkdtempSync(join(tmpdir(), "aisw-bench-"));
  mkdirSync(join(dir, "llama/qwen"), { recursive: true });
  writeFileSync(join(dir, "llama/qwen/Qwen-Q4_K_M.gguf"), "x");
  const ini = join(dir, "models.ini");
  writeFileSync(ini, `[*]\nflash-attn = on\n\n[qwen]\nmodel = /models/qwen/Qwen-Q4_K_M.gguf\nc = 8192\n`);
  docker = new FakeDocker();
  docker.states.set("llama", "running");
  const cfg: Config = { ...testConfig, containers: testConfig.containers.map((c) => (c.name === "llama" ? { ...c, healthUrl: `${base}/health` } : c)) };
  const manager = new ServiceManager(cfg, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"], service: "llama" }],
    presets: { file: ini, service: "llama", store: "llama", containerPrefix: "/models", backupDir: join(dir, "data/backups"), keepBackups: 5 },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  models = new ModelService({ config, manager, env: {} });
  app = buildApp({ manager, models, token: TOKEN, publicDir: "public" });
});

async function finish() {
  for (let i = 0; i < 100; i++) {
    const s = (await app.inject({ url: "/api/models/bench", headers: auth })).json();
    if (s.job?.status !== "running") return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("benchmark did not finish");
}

describe("quantOf", () => {
  it("reads the quantisation from the file name", () => {
    expect(quantOf("/models/x/Qwen3-30B-A3B-Q4_K_M.gguf")).toBe("Q4_K_M");
    expect(quantOf("/models/x/model.BF16.gguf")).toBe("BF16");
    expect(quantOf("/models/x/gemma-IQ3_XXS.gguf")).toBe("IQ3_XXS");
    expect(quantOf("/models/x/gpt-oss-20b-MXFP4.gguf")).toBe("MXFP4");
    expect(quantOf("/models/x/plain.gguf")).toBeNull();
  });
});

describe("preset benchmark", () => {
  it("runs a warm-up plus three runs, stores the mean next to the preset settings", async () => {
    const r = await app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth });
    expect(r.statusCode).toBe(202);
    const s = await finish();
    expect(s.job.status).toBe("done");
    expect(seen).toHaveLength(4);
    expect(seen.every((b) => b.model === "qwen" && b.cache_prompt === false)).toBe(true);
    const [res] = s.results.qwen;
    expect(res).toMatchObject({ promptTps: 400, generationTps: 20, generationTokens: 128, quant: "Q4_K_M" });
    expect(res.runs).toHaveLength(3);
    expect(res.settings).toMatchObject({ c: "8192", "flash-attn": "on" });
    const file = JSON.parse(readFileSync(join(dir, "data/bench.json"), "utf8"));
    expect(file.presets.qwen).toHaveLength(1);
  });

  it("keeps history newest first and drops it when the preset is removed", async () => {
    for (let i = 0; i < 2; i++) {
      await app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth });
      await finish();
    }
    expect((await finish()).results.qwen).toHaveLength(2);
    await app.inject({ method: "DELETE", url: "/api/models/presets/qwen", headers: auth });
    expect((await finish()).results.qwen).toBeUndefined();
  });

  it("reports a failure and stores nothing", async () => {
    mode = "error";
    await app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth });
    const s = await finish();
    expect(s.job).toMatchObject({ status: "failed", error: expect.stringContaining("model not found") });
    expect(s.results.qwen).toBeUndefined();
    mode = "no-timings";
    await app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth });
    expect((await finish()).job.error).toContain("timings");
  });

  it("refuses an unknown preset, a stopped llama and a second run at once", async () => {
    expect((await app.inject({ method: "POST", url: "/api/models/presets/nope/bench", headers: auth })).statusCode).toBe(404);
    docker.states.set("llama", "exited");
    expect((await app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth })).statusCode).toBe(409);
    docker.states.set("llama", "running");
    const [a, b] = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/models/presets/qwen/bench", headers: auth })));
    expect([a!.statusCode, b!.statusCode].sort()).toEqual([202, 409]);
    await finish();
  });
});
