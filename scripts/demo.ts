// Demo server with simulated containers: no Docker needed. Used to take the README screenshots
// (scripts/screenshots.cjs) and handy for trying the UI. Run: AI_SWITCH_TOKEN=demo-token-0123456789 pnpm demo
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, writeFileSync, writeSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StatusHistory } from "../src/history.js";
import { buildApp, type AccountsSetup } from "../src/app.js";
import { AuditLog } from "../src/auth/audit.js";
import { AuthDb } from "../src/auth/db.js";
import { InviteStore } from "../src/auth/invites.js";
import { parseConfig, type ModelsConfig } from "../src/config.js";
import { ModelService } from "../src/models/service.js";
import { ModelStore } from "../src/models/store.js";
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

// ---- simulated models: sparse files with real-looking sizes, a sample models.ini and a throttled fake Hugging Face ----
// DEMO_DATA_DIR keeps the files between runs, to try what happens after a restart
const dataDir = process.env.DEMO_DATA_DIR ?? mkdtempSync(join(tmpdir(), "ai-switch-demo-"));
const cleanup = () => process.env.DEMO_DATA_DIR || rmSync(dataDir, { recursive: true, force: true });
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));

import { ggufBytes } from "../test/helpers/gguf.js";

const sparse = (rel: string, gib: number) => {
  const abs = join(dataDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  const fd = openSync(abs, "w");
  if (abs.endsWith(".gguf")) {
    // a real header (so the Models tab can read it) in front of the sparse weights
    const rows = Math.round((gib * GIB) / (34 / 32) / 4096);
    writeSync(fd, ggufBytes([["general.architecture", "str", "llama"], ["general.name", "str", rel.split("/").pop()!.replace(/\.gguf$/, "")], ["general.file_type", "u32", 7], ["llama.context_length", "u32", 131072], ["llama.block_count", "u32", 48], ["llama.embedding_length", "u32", 5120], ["llama.attention.head_count", "u32", 40], ["llama.attention.head_count_kv", "u32", 8]], [{ dims: [4096, rows], type: 8 }]));
  }
  ftruncateSync(fd, Math.round(gib * GIB));
  closeSync(fd);
};
const FILES: [string, number][] = [
  ["llama/gpt-oss-20b/gpt-oss-20b-MXFP4.gguf", 12.1],
  ["llama/gpt-oss-120b/gpt-oss-120b-MXFP4.gguf", 62.3],
  ["llama/qwen3.8-27b/Qwen3.8-27B-Q8_0.gguf", 28.6],
  ["llama/kimi-k2/Kimi-K2-Q8_0.gguf", 180],
  ["llama/qwen3.8-27b/mmproj-model-bf16.gguf", 1.1],
  ["comfy/diffusion_models/z_image_turbo_bf16.safetensors", 12.3],
  ["comfy/diffusion_models/acestep_v1.5_turbo.safetensors", 4.8],
  ["comfy/text_encoders/qwen_3_4b.safetensors", 8.0],
  ["comfy/vae/ae.safetensors", 0.33],
  ["comfy/unet/qwen-image-edit-2511-Q6_K.gguf", 17.9],
];
for (const [rel, gib] of FILES) sparse(rel, gib);
writeFileSync(join(dataDir, "llama/qwen3.8-27b/Qwen3.8-27B-Q8_0.gguf.part"), "");
const presetFile = join(dataDir, "models.ini");
writeFileSync(presetFile, `[*]
n-gpu-layers = 999
flash-attn = on
jinja = true

[gpt-oss-20b]
model = /models/gpt-oss-20b/gpt-oss-20b-MXFP4.gguf
c = 131072
load-on-startup = false

[qwen3.8-27b]
model = /models/qwen3.8-27b/Qwen3.8-27B-Q8_0.gguf
mmproj = /models/qwen3.8-27b/mmproj-model-bf16.gguf
c = 65536
load-on-startup = false

[kimi-k2]
model = /models/kimi-k2/Kimi-K2-Q8_0.gguf
c = 32768
load-on-startup = false

; Fix the filename once the download finishes
[gpt-oss-120b]
model = /models/gpt-oss-120b/gpt-oss-120b-mxfp4-00001-of-00003.gguf
c = 131072
load-on-startup = false
`);

// The demo pretends the disk has plenty of room
ModelStore.prototype.space = async () => ({ freeBytes: 1.4 * 1024 ** 4, totalBytes: 1.8 * 1024 ** 4 });

const FAKE_SIZE = 600 * 1024 ** 2;
const CHUNK = Buffer.alloc(1024 ** 2, 0x5a);
const FAKE_SHA = (() => {
  const h = createHash("sha256");
  for (let i = 0; i < FAKE_SIZE / CHUNK.length; i++) h.update(CHUNK);
  return h.digest("hex");
})();
const speed = Number(process.env.DEMO_DL_MBPS ?? 30);
const demoFiles = (names: [string, number][]) => names.map(([path, size]) => ({ type: "file", path, size, lfs: { size } }));
const demoRepos: Record<string, ReturnType<typeof demoFiles>> = {
  "unsloth/gpt-oss-120b-GGUF": demoFiles([["README.md", 3000], ["gpt-oss-120b-F16.gguf", 65_400_000_000], ["Q4_K_M/gpt-oss-120b-Q4_K_M-00001-of-00002.gguf", 30_000_000_000], ["Q4_K_M/gpt-oss-120b-Q4_K_M-00002-of-00002.gguf", 28_000_000_000], ["gpt-oss-120b-UD-Q2_K_XL-fast-00001-of-00003.gguf", 20_000_000_000], ["gpt-oss-120b-UD-Q2_K_XL-fast-00002-of-00003.gguf", 20_000_000_000], ["gpt-oss-120b-UD-Q2_K_XL-fast-00003-of-00003.gguf", 9_000_000_000]]),
  "unsloth/Qwen3-8B-GGUF": demoFiles([["Qwen3-8B-Q4_K_M.gguf", 5_030_000_000], ["Qwen3-8B-Q8_0.gguf", 8_710_000_000]]),
};
const fakeHf = http.createServer((req, res) => {
  const api = new URL(req.url ?? "", "http://x");
  if (api.pathname === "/api/models") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Object.keys(demoRepos).map((id, i) => ({ id, downloads: 120_000 / (i + 1), likes: 300 - i * 90, lastModified: "2026-11-20T10:00:00Z" }))));
  const tree = /^\/api\/models\/(.+)\/tree\//.exec(api.pathname);
  if (tree) return void res.writeHead(demoRepos[tree[1]!] ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(demoRepos[tree[1]!] ?? {}));
  if (req.url?.includes("/resolve/")) return void res.writeHead(302, { location: `/cdn/${req.url.includes("fast") ? "fast" : "slow"}`, "x-linked-etag": `"${FAKE_SHA}"` }).end();
  const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
  if (from > 0) res.writeHead(206, { "content-range": `bytes ${from}-${FAKE_SIZE - 1}/${FAKE_SIZE}`, "content-length": String(FAKE_SIZE - from) });
  else res.writeHead(200, { "content-length": String(FAKE_SIZE) });
  let sent = from;
  // a file name containing "fast" downloads quickly, handy for trying a complete download
  const rate = req.url?.includes("fast") ? 400 : speed;
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    res.write(CHUNK);
    sent += CHUNK.length;
    if (sent >= FAKE_SIZE) { clearInterval(timer); res.end(); }
  }, 1000 / rate);
  res.on("close", () => clearInterval(timer));
});
await new Promise<void>((r) => fakeHf.listen(0, "127.0.0.1", r));

const modelsConfig = {
  stores: [
    { id: "llama", label: "llama.cpp", dir: join(dataDir, "llama"), extensions: [".gguf"], service: "llama" },
    {
      id: "comfy", label: "ComfyUI", dir: join(dataDir, "comfy"), service: "comfy",
      extensions: [".safetensors", ".gguf", ".ckpt", ".pt", ".pth", ".bin"],
      folders: ["checkpoints", "diffusion_models", "unet", "text_encoders", "vae", "loras", "controlnet", "upscale_models"],
    },
  ],
  presets: { file: presetFile, service: "llama", store: "llama", containerPrefix: "/models", backupDir: join(dataDir, "backups"), keepBackups: 10 },
  download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
} as ModelsConfig;
const models = new ModelService({
  config: modelsConfig,
  manager,
  env: { HF_TOKEN: "demo" },
  baseUrl: `http://127.0.0.1:${(fakeHf.address() as AddressInfo).port}`,
  allowInsecure: true,
  // a pretend llama.cpp: slower for the bigger quants, answers after a short pause
  fetchFn: async (url, init) => {
    const u = new URL(String(url));
    if (u.port === String((fakeHf.address() as AddressInfo).port)) return fetch(url, init); // the pretend Hugging Face
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    if (u.pathname === "/object_info") return json({}); // the pretend ComfyUI reloading its model lists
    if (u.pathname === "/models") return json({ data: demoLoaded ? [{ id: demoLoaded, status: { value: "loaded" } }] : [] });
    if (u.pathname === "/props") return json({ default_generation_settings: { n_ctx: 32768 } });
    if (u.pathname === "/models/load") { // demo only: pretend loading takes a moment
      await new Promise((r) => setTimeout(r, 800));
      demoLoaded = String(JSON.parse(String(init?.body)).model);
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }
    await new Promise((r) => setTimeout(r, 600));
    const name = String(JSON.parse(String(init?.body)).model);
    const gen = /120b/.test(name) ? 11.8 : /27b|qwen/i.test(name) ? 18.4 : 62.3;
    return new Response(JSON.stringify({ timings: { prompt_n: 88, prompt_per_second: gen * 21, predicted_n: 128, predicted_per_second: gen + Math.random() } }), { headers: { "content-type": "application/json" } });
  },
  benchTimeoutMs: 10_000,
});

let demoLoaded = "";
const token = process.env.AI_SWITCH_TOKEN ?? "demo-token-0123456789";
const port = Number(process.env.PORT ?? 8799);

// DEMO_AUTH=1 turns on accounts (in memory) and prints a one-hour link that creates the first administrator.
let audit: AuditLog | undefined;
let accounts: AccountsSetup | undefined;
if (process.env.DEMO_AUTH === "1") {
  const origin = `http://localhost:${port}`; // localhost is the one plain-http origin browsers allow passkeys on
  const db = AuthDb.open(":memory:");
  audit = new AuditLog(db);
  accounts = { db, masterKey: randomBytes(32), origin, issuer: "AI Switch demo", passkeys: { rpId: "localhost", rpName: "AI Switch demo", origin }, scrypt: { N: 2 ** 10, r: 8, p: 1 }, ...(process.env.DEMO_STEPUP_MS ? { session: { stepUpMs: Number(process.env.DEMO_STEPUP_MS) } } : {}) };
  const invite = new InviteStore(db).create({ purpose: "setup", username: null, role: "admin", createdBy: "demo", ttlMs: 3600_000 });
  console.log(`setup link: ${origin}/invite/${invite.token}`);
}
const keyPath = join(dataDir, "secret.key");
if (accounts) writeFileSync(keyPath, accounts.masterKey.toString("base64url") + "\n", { mode: 0o600 });
// a day of fake history so the chart has something to show: three mode changes and some wobble
let fakeNow = Date.now() - 24 * 3_600_000;
const history = new StatusHistory(() => manager.status(), 60_000, 24 * 3_600_000, () => fakeNow);
const base = await manager.status();
for (let i = 0; i < 1400; i++, fakeNow += 60_000) {
  const phase = i < 500 ? 0 : i < 900 ? 1 : 2;
  const GiB = 1024 ** 3;
  history.add({ ...base, mode: base.modes[phase % base.modes.length]?.id ?? null, memory: {
    ...base.memory,
    ramAvailableBytes: (base.memory.ramTotalBytes ?? 0) - (phase === 1 ? 30 : 12) * GiB - Math.sin(i / 20) * 2 * GiB,
    vramUsedBytes: (phase === 1 ? 20 : 2) * GiB, gttUsedBytes: (phase === 0 ? 38 : 4) * GiB + Math.cos(i / 30) * GiB,
  } });
}
fakeNow = Date.now();
const app = buildApp({ manager, history, models, token, publicDir: "public", logger: false, audit, accounts, backup: accounts ? { db: accounts.db, keyPath, presetsFile: presetFile } : undefined });
await app.listen({ port, host: "127.0.0.1" });
console.log(`demo server on http://127.0.0.1:${port}  token: ${token}`);
