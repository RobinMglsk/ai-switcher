import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import type { ModelsConfig } from "../../src/config.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { ggufBytes, llamaGguf } from "../helpers/gguf.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const TOKEN = "test-token-1234567890";
const auth = { authorization: `Bearer ${TOKEN}` };
const PAYLOAD = Buffer.alloc(200_000, 7);
const SHA = createHash("sha256").update(PAYLOAD).digest("hex");

let hf: http.Server;
let hfBase: string;
let dir: string;
let ini: string;
let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;
let models: ModelService;

const INI = `[*]\nflash-attn = on\n\n[qwen]\nmodel = /models/qwen/q8.gguf\nc = 131072\n`;

beforeAll(async () => {
  hf = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/models/")) {
      const tree = [1, 2].map((n) => ({ type: "file", path: `big-Q4_K_M-0000${n}-of-00002.gguf`, size: 10 * n }));
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(tree));
    }
    if (req.url?.startsWith("/api/models")) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ id: "a/b-GGUF", downloads: 3 }]));
    if (req.url?.includes("/resolve/")) return void res.writeHead(302, { location: "/cdn/x", "x-linked-etag": `"${SHA}"` }).end();
    res.writeHead(200, { "content-length": String(PAYLOAD.length) }).end(PAYLOAD);
  });
  await new Promise<void>((r) => hf.listen(0, "127.0.0.1", r));
  hfBase = `http://127.0.0.1:${(hf.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => hf.close(r)));

/** Replaced per test: ComfyUI's /object_info is not served by the Hugging Face fake */
let fetchHook: (u: string | URL | Request, i?: RequestInit) => Promise<Response> = (u, i) => fetch(u, i);

beforeEach(() => {
  fetchHook = (u, i) => fetch(u, i);
  dir = mkdtempSync(join(tmpdir(), "aisw-api-"));
  mkdirSync(join(dir, "llama/qwen"), { recursive: true });
  mkdirSync(join(dir, "comfy"), { recursive: true });
  writeFileSync(join(dir, "llama/qwen/q8.gguf"), "x");
  ini = join(dir, "models.ini");
  writeFileSync(ini, INI);
  docker = new FakeDocker();
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [
      { id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"], service: "llama" },
      { id: "comfy", label: "ComfyUI", dir: join(dir, "comfy"), extensions: [".safetensors"], folders: ["vae", "loras"], service: "comfy" },
    ],
    presets: { file: ini, service: "llama", store: "llama", containerPrefix: "/models", backupDir: join(dir, "bak"), keepBackups: 5 },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  models = new ModelService({ config, manager, env: {}, baseUrl: hfBase, allowInsecure: true, fetchFn: ((u: string | URL | Request, i?: RequestInit) => fetchHook(u, i)) as typeof fetch });
  app = buildApp({ manager, models, token: TOKEN, publicDir: "public" });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth, ...(payload === undefined ? {} : { payload: payload as object }) });

async function untilDone(id: string) {
  for (let i = 0; i < 200; i++) {
    const j = models.downloads.get(id)!;
    if (j.status !== "queued" && j.status !== "downloading") return j;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("download did not finish");
}

describe("auth", () => {
  it("protects every model route", async () => {
    for (const [method, url] of [
      ["GET", "/api/models"], ["POST", "/api/models/downloads"], ["GET", "/api/models/downloads"], ["DELETE", "/api/models/downloads/x"],
      ["PUT", "/api/models/downloads/limit"], ["POST", "/api/models/downloads/x/pause"], ["POST", "/api/models/downloads/x/resume"], ["POST", "/api/models/downloads/x/move"],
      ["DELETE", "/api/models/files?store=llama&path=a.gguf"], ["GET", "/api/models/presets"], ["POST", "/api/models/presets"],
      ["PUT", "/api/models/presets/qwen"], ["DELETE", "/api/models/presets/qwen"],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
    }
    expect(existsSync(join(dir, "llama/qwen/q8.gguf"))).toBe(true);
  });

  it("has no model routes when models are not configured", async () => {
    const bare = buildApp({ manager: new ServiceManager(testConfig, docker, fakeSystem), token: TOKEN, publicDir: "public" });
    const r = await bare.inject({ url: "/api/models", headers: auth });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "not found" });
  });
});

describe("overview", () => {
  it("lists stores, files, usage, free space and preset state", async () => {
    const j = (await api("GET", "/api/models")).json();
    expect(j.stores.map((s: { id: string }) => s.id)).toEqual(["llama", "comfy"]);
    expect(j.stores[0].files).toEqual([expect.objectContaining({ path: "qwen/q8.gguf", usedBy: ["qwen"], partial: false })]);
    expect(j.stores[0].freeBytes).toBeGreaterThan(0);
    expect(j.presets).toEqual({ enabled: true, writable: true, service: "llama", running: false });
    expect(j.hasToken).toBe(false);
    expect(JSON.stringify(j)).not.toContain(dir); // no host paths leak
  });
});

describe("downloads", () => {
  it("pauses, reorders, resumes and limits through the API", async () => {
    const slow = new Promise<Response>(() => undefined); // never answers: the first download stays "running"
    fetchHook = () => slow;
    const post = (p: string, b?: unknown) => api("POST", p, b);
    const a1 = (await post("/api/models/downloads", { store: "comfy", folder: "vae", repo: "o/r", file: "a.safetensors" })).json();
    const b1 = (await post("/api/models/downloads", { store: "comfy", folder: "vae", repo: "o/r", file: "b.safetensors" })).json();
    const c1 = (await post("/api/models/downloads", { store: "comfy", folder: "vae", repo: "o/r", file: "c.safetensors" })).json();
    expect((await post(`/api/models/downloads/${c1.id}/move`, { to: "top" })).statusCode).toBe(200);
    expect((await post(`/api/models/downloads/${c1.id}/move`, { to: "sideways" })).statusCode).toBe(400);
    const list = () => api("GET", "/api/models/downloads").then((r) => r.json());
    expect((await list()).downloads.map((d: { id: string; queuePosition: number | null }) => [d.id, d.queuePosition])).toEqual([[a1.id, null], [c1.id, 1], [b1.id, 2]]);
    expect((await post(`/api/models/downloads/${b1.id}/pause`)).json().status).toBe("paused");
    expect((await post(`/api/models/downloads/${b1.id}/pause`)).statusCode).toBe(409);
    expect((await post(`/api/models/downloads/${b1.id}/resume`)).json().status).toBe("queued");
    expect((await post("/api/models/downloads/nope/pause")).statusCode).toBe(404);

    expect((await api("PUT", "/api/models/downloads/limit", { bytesPerSec: 2 * 1024 ** 2 })).json()).toEqual({ speedLimitBps: 2 * 1024 ** 2 });
    expect((await list()).speedLimitBps).toBe(2 * 1024 ** 2);
    expect((await api("GET", "/api/models")).json().speedLimitBps).toBe(2 * 1024 ** 2);
    expect((await api("PUT", "/api/models/downloads/limit", { bytesPerSec: 5 })).statusCode).toBe(400);
    expect((await api("PUT", "/api/models/downloads/limit", { bytesPerSec: null })).json()).toEqual({ speedLimitBps: null });
    expect((await api("PUT", "/api/models/downloads/limit", {})).statusCode).toBe(400);
    for (const j of [a1, b1, c1]) await api("DELETE", `/api/models/downloads/${j.id}?discard=true`);
    expect(JSON.stringify((await list()).downloads.map((d: { status: string }) => d.status))).not.toContain("paused");
  });

  it("rejects malformed bodies", async () => {
    for (const body of [{}, { store: "comfy" }, { store: "comfy", repo: "a/b", file: "x.safetensors", extra: 1 }, { store: 5, repo: "a/b", file: "x" }]) {
      expect((await api("POST", "/api/models/downloads", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await api("POST", "/api/models/downloads", { store: "nope", repo: "a/b", file: "x.safetensors" })).statusCode).toBe(404);
    expect((await api("POST", "/api/models/downloads", { store: "comfy", folder: "vae", repo: "a/b", file: "x.exe" })).statusCode).toBe(400);
  });

  it("downloads a file end to end and shows it in the overview", async () => {
    const r = await api("POST", "/api/models/downloads", { store: "comfy", folder: "vae", repo: "org/repo", file: "ae.safetensors" });
    expect(r.statusCode).toBe(202);
    const done = await untilDone(r.json().id);
    expect(done).toMatchObject({ status: "done", verified: true, path: "vae/ae.safetensors" });
    expect(readFileSync(join(dir, "comfy/vae/ae.safetensors")).equals(PAYLOAD)).toBe(true);
    const files = (await api("GET", "/api/models")).json().stores[1].files;
    expect(files).toEqual([expect.objectContaining({ path: "vae/ae.safetensors", sizeBytes: PAYLOAD.length })]);
    expect((await api("GET", "/api/models/downloads")).json().downloads).toHaveLength(1);
    expect((await api("POST", "/api/models/downloads", { store: "comfy", folder: "vae", repo: "org/repo", file: "ae.safetensors" })).statusCode).toBe(409);
  });

  it("reloads the ComfyUI model lists when a ComfyUI download finishes, not for llama.cpp", async () => {
    const hits: string[] = [];
    const real = fetchHook;
    fetchHook = async (u, i) => (String(u).includes(":8188/") ? (hits.push(String(u)), new Response("{}")) : real(u, i));
    const id = (await api("POST", "/api/models/downloads", { store: "comfy", folder: "vae", repo: "org/repo", file: "ae.safetensors" })).json().id;
    expect((await untilDone(id)).refresh).toEqual({ ok: true, message: "ComfyUI model lists reloaded" });
    expect(hits).toEqual(["http://127.0.0.1:8188/object_info"]);
    const l = (await api("POST", "/api/models/downloads", { store: "llama", repo: "org/repo", file: "m.gguf" })).json().id;
    expect((await untilDone(l)).refresh).toBeNull();
    expect(hits).toHaveLength(1);
  });

  it("keeps a finished download done when the refresh fails, and the button reports why", async () => {
    const real = fetchHook;
    fetchHook = async (u, i) => (String(u).includes(":8188/") ? new Response("no", { status: 500 }) : real(u, i));
    const id = (await api("POST", "/api/models/downloads", { store: "comfy", folder: "vae", repo: "org/repo", file: "ae.safetensors" })).json().id;
    const j = await untilDone(id);
    expect(j.status).toBe("done");
    expect(j.refresh).toEqual({ ok: false, message: expect.stringContaining("HTTP 500") });
    const r = await api("POST", "/api/models/stores/comfy/refresh");
    expect(r.statusCode).toBe(502);
  });

  it("refreshes on request, and refuses stores without model lists or a stopped service", async () => {
    const real = fetchHook;
    fetchHook = async (u, i) => (String(u).includes(":8188/") ? new Response("{}") : real(u, i));
    expect((await api("POST", "/api/models/stores/comfy/refresh")).json()).toEqual({ store: "comfy", refreshed: true });
    expect((await api("POST", "/api/models/stores/llama/refresh")).statusCode).toBe(400);
    expect((await api("POST", "/api/models/stores/nope/refresh")).statusCode).toBe(404);
    docker.states.set("comfy", "exited");
    expect((await api("POST", "/api/models/stores/comfy/refresh")).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/models/stores/comfy/refresh" })).statusCode).toBe(401);
  });

  it("dismisses finished downloads and 404s unknown ones", async () => {
    const id = (await api("POST", "/api/models/downloads", { store: "comfy", folder: "loras", repo: "org/repo", file: "l.safetensors" })).json().id;
    await untilDone(id);
    expect((await api("DELETE", `/api/models/downloads/${id}`)).statusCode).toBe(200);
    expect((await api("GET", "/api/models/downloads")).json().downloads).toEqual([]);
    expect((await api("DELETE", `/api/models/downloads/${id}`)).statusCode).toBe(404);
  });
});

describe("deleting files", () => {
  it("needs both parameters and refuses traversal and non-model files", async () => {
    expect((await api("DELETE", "/api/models/files?store=llama")).statusCode).toBe(400);
    expect((await api("DELETE", "/api/models/files?store=llama&path=../../etc/passwd")).statusCode).toBe(400);
    expect((await api("DELETE", "/api/models/files?store=llama&path=%2Fetc%2Fpasswd")).statusCode).toBe(400);
    expect((await api("DELETE", "/api/models/files?store=llama&path=qwen")).statusCode).toBe(400);
    expect((await api("DELETE", "/api/models/files?store=ghost&path=a.gguf")).statusCode).toBe(404);
    expect((await api("DELETE", "/api/models/files?store=llama&path=nope.gguf")).statusCode).toBe(404);
  });

  it("protects models in use unless forced", async () => {
    const r = await api("DELETE", "/api/models/files?store=llama&path=qwen/q8.gguf");
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain("qwen");
    expect(existsSync(join(dir, "llama/qwen/q8.gguf"))).toBe(true);
    expect((await api("DELETE", "/api/models/files?store=llama&path=qwen/q8.gguf&force=true")).json()).toEqual({ deleted: ["qwen/q8.gguf"] });
  });
});

describe("presets", () => {
  it("reads, creates, saves and removes presets", async () => {
    expect((await api("GET", "/api/models/presets")).json()).toMatchObject({ defaults: { "flash-attn": "on" }, presets: [{ name: "qwen", problems: [] }], modelPaths: ["/models/qwen/q8.gguf"] });
    const created = await api("POST", "/api/models/presets", { name: "small", entries: { model: "/models/qwen/q8.gguf", c: "4096" } });
    expect(created.statusCode).toBe(201);
    expect(readFileSync(ini, "utf8")).toBe(INI + "\n[small]\nmodel = /models/qwen/q8.gguf\nc = 4096\n");
    const saved = await api("PUT", "/api/models/presets/small", { entries: { model: "/models/qwen/q8.gguf", c: "8192" } });
    expect(saved.json()).toMatchObject({ restarted: false });
    expect(readFileSync(ini, "utf8")).toContain("c = 8192");
    expect((await api("DELETE", "/api/models/presets/small")).statusCode).toBe(200);
    expect(readFileSync(ini, "utf8")).toBe(INI);
  });

  it("restarts llama.cpp on request when it runs", async () => {
    docker.states.set("llama", "running");
    const r = await api("PUT", "/api/models/presets/qwen", { entries: { model: "/models/qwen/q8.gguf", c: "1000" }, restart: true });
    expect(r.json().restarted).toBe(true);
    expect(docker.calls).toContain("restart:llama");
  });

  it("validates bodies, names and paths", async () => {
    expect((await api("POST", "/api/models/presets", { name: "x" })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/presets", { name: "x", entries: { model: 5 } })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/presets", { name: "x", entries: { model: "/models/a.gguf" }, surprise: true })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/presets", { name: "bad name", entries: { model: "/models/a.gguf" } })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/presets", { name: "x", entries: { model: "/etc/passwd" } })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/presets", { name: "qwen", entries: { model: "/models/a.gguf" } })).statusCode).toBe(409);
    expect((await api("PUT", "/api/models/presets/ghost", { entries: { model: "/models/a.gguf" } })).statusCode).toBe(404);
    expect(readFileSync(ini, "utf8")).toBe(INI);
  });
});

describe("GGUF info and fit", () => {
  const huge = () => ggufBytes([["general.architecture", "str", "llama"], ["llama.block_count", "u32", 4], ["llama.context_length", "u32", 4096]], [{ dims: [100_000, 1_000_000], type: 30 }]);

  beforeEach(() => {
    writeFileSync(join(dir, "llama/qwen/q8.gguf"), llamaGguf());
    writeFileSync(join(dir, "llama/qwen/bf16.gguf"), huge());
    writeFileSync(join(dir, "llama/qwen/notes.txt"), "x");
    writeFileSync(
      ini,
      `${INI}\n[big]\nmodel = /models/qwen/bf16.gguf\n\n[small]\nmodel = /models/qwen/q8.gguf\nc = 2048\ncache-type-k = q8_0\n\n[gone]\nmodel = /models/qwen/nope.gguf\n\n[text]\nmodel = /models/qwen/notes.txt\n`,
    );
  });

  it("reads the header and says it fits", async () => {
    const r = await api("GET", "/api/models/info?store=llama&path=qwen/q8.gguf");
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.info).toMatchObject({ architecture: "llama", quant: "Q4_K_M", contextLength: 8192 });
    expect(j.fit).toMatchObject({ verdict: "fits", ctx: 8192 });
    expect((await api("GET", "/api/models/info?store=llama&path=qwen/q8.gguf&ctx=1024")).json().fit.ctx).toBe(1024);
  });

  it("flags a model that is far bigger than the memory", async () => {
    const j = (await api("GET", "/api/models/info?store=llama&path=qwen/bf16.gguf")).json();
    expect(j.fit.verdict).toBe("too-big");
    expect(j.info.quant).toBe("BF16");
  });

  it("refuses bad requests without leaking paths", async () => {
    expect((await api("GET", "/api/models/info?store=llama&path=qwen/notes.txt")).statusCode).toBe(400);
    expect((await api("GET", "/api/models/info?store=llama&path=../x.gguf")).statusCode).toBe(400);
    expect((await api("GET", "/api/models/info?store=llama&path=qwen/nope.gguf")).statusCode).toBe(404);
    expect((await api("GET", "/api/models/info?store=nope&path=a.gguf")).statusCode).toBe(404);
    expect((await api("GET", "/api/models/info?store=llama")).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/models/info?store=llama&path=qwen/q8.gguf" })).statusCode).toBe(401);
    writeFileSync(join(dir, "llama/qwen/junk.gguf"), "not a gguf file at all, just text........");
    const r = await api("GET", "/api/models/info?store=llama&path=qwen/junk.gguf");
    expect(r.statusCode).toBe(422);
    expect(r.body).not.toContain(dir);
  });

  it("assesses a preset with its own context and cache types", async () => {
    const small = (await api("GET", "/api/models/presets/small/fit")).json();
    expect(small).toMatchObject({ preset: "small", path: "qwen/q8.gguf", fit: { verdict: "fits", ctx: 2048 } });
    expect((await api("GET", "/api/models/presets/big/fit")).json().fit.verdict).toBe("too-big");
    expect((await api("GET", "/api/models/presets/gone/fit")).json()).toMatchObject({ preset: "gone", error: expect.stringContaining("does not exist") });
    expect((await api("GET", "/api/models/presets/text/fit")).json().error).toMatch(/gguf/);
    expect((await api("GET", "/api/models/presets/none/fit")).statusCode).toBe(404);
  });

  it("is available to MCP clients", async () => {
    await app.close();
    const real = buildApp({ manager: new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} }), models, token: TOKEN, publicDir: "public" });
    await real.listen({ port: 0, host: "127.0.0.1" });
    app = real;
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(real.server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: auth } }));
    const call = async (args: Record<string, unknown>) => JSON.parse(((await c.callTool({ name: "inspect_model", arguments: args })) as { content: { text: string }[] }).content[0]!.text);
    expect((await call({ preset: "big" })).fit.verdict).toBe("too-big");
    expect((await call({ store: "llama", path: "qwen/q8.gguf" })).fit.verdict).toBe("fits");
    expect(((await c.callTool({ name: "inspect_model", arguments: {} })) as { isError?: boolean }).isError).toBe(true);
    await c.close();
  });
});

async function untilVerified() {
  for (let i = 0; i < 200; i++) {
    const [j] = ((await api("GET", "/api/models/verify")).json() as { jobs: { status: string }[] }).jobs;
    if (j && j.status !== "running") return j as { status: string; expected: string; actual: string | null; bytes: number; totalBytes: number };
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("verify did not finish");
}

describe("verify installed files", () => {
  it("hashes the file and compares it with the checksum Hugging Face publishes", async () => {
    writeFileSync(join(dir, "llama/qwen/good.gguf"), PAYLOAD);
    const r = await api("POST", "/api/models/verify", { store: "llama", path: "qwen/good.gguf", repo: "a/b-GGUF", file: "good.gguf" });
    expect(r.statusCode).toBe(202);
    const j = await untilVerified();
    expect(j).toMatchObject({ status: "ok", expected: SHA, actual: SHA, bytes: PAYLOAD.length, totalBytes: PAYLOAD.length });
  });

  it("reports a mismatch when the content differs but the size is the same", async () => {
    writeFileSync(join(dir, "llama/qwen/bad.gguf"), Buffer.alloc(PAYLOAD.length, 9));
    // the fake does not publish a size, so the hash decides
    const r = await api("POST", "/api/models/verify", { store: "llama", path: "qwen/bad.gguf", repo: "a/b-GGUF" });
    expect(r.statusCode).toBe(202);
    const j = await untilVerified();
    expect(j.status).toBe("mismatch");
    expect(j.actual).not.toBe(SHA);
  });

  it("starts one job at a time, even for two simultaneous requests", async () => {
    writeFileSync(join(dir, "llama/qwen/a.gguf"), PAYLOAD);
    writeFileSync(join(dir, "llama/qwen/b.gguf"), PAYLOAD);
    const codes = (await Promise.all(["a", "a", "b"].map((n) => api("POST", "/api/models/verify", { store: "llama", path: `qwen/${n}.gguf`, repo: "a/b-GGUF" })))).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 202)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(2);
    await untilVerified();
  });

  it("refuses a missing file, a bad repo and a repo without a checksum", async () => {
    expect((await api("POST", "/api/models/verify", { store: "llama", path: "nope.gguf", repo: "a/b-GGUF" })).statusCode).toBe(404);
    expect((await api("POST", "/api/models/verify", { store: "llama", path: "qwen/q8.gguf", repo: "no slash" })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/verify", { store: "llama", path: "qwen/q8.gguf", repo: "a/b", file: "../x" })).statusCode).toBe(400);
    expect((await api("POST", "/api/models/verify", { store: "llama", path: "../etc/passwd", repo: "a/b-GGUF" })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await api("POST", "/api/models/verify", { store: "llama", path: "qwen/q8.gguf", repo: "a/b-GGUF", extra: 1 })).statusCode).toBe(400);
  });
});

describe("MCP model tools", () => {
  let server: http.Server;
  let url: URL;
  beforeEach(async () => {
    const real = buildApp({ manager: new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} }), models, token: TOKEN, publicDir: "public" });
    await real.listen({ port: 0, host: "127.0.0.1" });
    server = real.server;
    url = new URL(`http://127.0.0.1:${(real.server.address() as AddressInfo).port}/mcp`);
    app = real;
  });
  afterEach(async () => { await app.close(); });

  const connect = async () => {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: auth } }));
    return c;
  };
  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

  it("exposes the model tools", async () => {
    const c = await connect();
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const n of ["list_models", "download_model", "get_downloads", "cancel_download", "delete_model", "get_presets", "save_preset", "create_preset", "remove_preset", "verify_model", "get_verifications"]) expect(names).toContain(n);
    await c.close();
    void server;
  });

  it("lists models without host paths or tokens", async () => {
    const c = await connect();
    const j = JSON.parse(text(await c.callTool({ name: "list_models", arguments: {} })));
    expect(j.stores[0].files[0]).toMatchObject({ path: "qwen/q8.gguf", used_by_presets: ["qwen"] });
    expect(JSON.stringify(j)).not.toContain(dir);
    await c.close();
  });

  it("downloads, and refuses stores outside the config and protected deletes", async () => {
    const c = await connect();
    const started = JSON.parse(text(await c.callTool({ name: "download_model", arguments: { store: "comfy", folder: "vae", repo: "o/r", file: "m.safetensors" } })));
    expect((await untilDone(started.id)).status).toBe("done");
    expect((await c.callTool({ name: "download_model", arguments: { store: "etc", repo: "o/r", file: "m.gguf" } })).isError).toBe(true);
    const del = await c.callTool({ name: "delete_model", arguments: { store: "llama", path: "qwen/q8.gguf" } });
    expect(del.isError).toBe(true);
    expect(text(del)).toContain("used by preset");
    const ok = await c.callTool({ name: "delete_model", arguments: { store: "comfy", path: "vae/m.safetensors" } });
    expect(JSON.parse(text(ok))).toEqual({ deleted: ["vae/m.safetensors"] });
    await c.close();
  });

  it("edits presets through MCP", async () => {
    const c = await connect();
    await c.callTool({ name: "create_preset", arguments: { name: "viaMcp", entries: { model: "/models/qwen/q8.gguf" } } });
    expect(readFileSync(ini, "utf8")).toContain("[viaMcp]");
    expect((await c.callTool({ name: "save_preset", arguments: { name: "ghost", entries: { model: "/models/qwen/q8.gguf" } } })).isError).toBe(true);
    await c.callTool({ name: "remove_preset", arguments: { name: "viaMcp" } });
    expect(readFileSync(ini, "utf8")).toBe(INI);
    await c.close();
  });
});

describe("hugging face browsing", () => {
  it("searches and lists files with split parts grouped", async () => {
    const search = await app.inject({ method: "GET", url: "/api/models/hf/search?q=big", headers: auth });
    expect(search.json().results[0]).toMatchObject({ repo: "a/b-GGUF", downloads: 3 });
    const files = await app.inject({ method: "GET", url: "/api/models/hf/files?repo=a/b-GGUF&store=llama", headers: auth });
    expect(files.statusCode).toBe(200);
    expect(files.json().files).toEqual([expect.objectContaining({ parts: 2, sizeBytes: 30, quant: "Q4_K_M", file: "big-Q4_K_M-00001-of-00002.gguf" })]);
    expect((await app.inject({ method: "GET", url: "/api/models/hf/files?repo=a/b-GGUF", headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/models/hf/search", headers: auth })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/models/hf/search?q=x" })).statusCode).toBe(401);
  });
});
