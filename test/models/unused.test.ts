import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelsConfig } from "../../src/config.js";
import { ModelService } from "../../src/models/service.js";
import { findUnused, workflowRefs } from "../../src/models/unused.js";
import type { ModelFile } from "../../src/models/store.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const mf = (path: string, sizeBytes: number, extra: Partial<ModelFile> = {}): ModelFile => ({
  store: "s", path, name: path.split("/").pop()!, group: path.split("/")[0]!, sizeBytes, modifiedAt: "2026-01-01T00:00:00.000Z", partial: false, link: false, ...extra,
});

describe("findUnused", () => {
  it("sorts by size and skips used files and unfinished downloads", () => {
    const files = [mf("a.gguf", 10), mf("b.gguf", 30), mf("c.gguf", 20), mf("d.gguf.part", 99, { partial: true })];
    expect(findUnused(files, new Set(["a.gguf"]), null).map((f) => f.path)).toEqual(["b.gguf", "c.gguf"]);
  });

  it("treats a split model as used when any part is, and as one entry otherwise", () => {
    const parts = (n: string) => [1, 2].map((i) => mf(`m/${n}-0000${i}-of-00002.gguf`, 100));
    const files = [...parts("used"), ...parts("free"), mf("m/other.gguf", 5)];
    const res = findUnused(files, new Set(["m/used-00001-of-00002.gguf"]), null);
    expect(res.map((f) => [f.path, f.paths.length, f.sizeBytes])).toEqual([["m/free-00001-of-00002.gguf", 2, 200], ["m/other.gguf", 1, 5]]);
  });

  it("matches workflow names case-insensitively", () => {
    const files = [mf("loras/Style.safetensors", 5), mf("loras/x.safetensors", 7)];
    expect(findUnused(files, null, new Set(["style.safetensors"])).map((f) => f.path)).toEqual(["loras/x.safetensors"]);
  });
});

describe("unused models", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aisw-unused-"));
    for (const d of ["llama", "comfy/diffusion_models", "comfy/loras", "comfy2/vae", "wf/sub"]) mkdirSync(join(dir, d), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const service = (workflows: boolean) => {
    const ini = join(dir, "models.ini");
    writeFileSync(ini, "[*]\nflash-attn = on\n\n[q]\nmodel = /models/q.gguf\n");
    const manager = new ServiceManager(testConfig, new FakeDocker(), fakeSystem, { probe: async () => true, sleep: async () => {} });
    const config = {
      stores: [
        { id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"], service: "llama" },
        { id: "comfy", label: "ComfyUI", dir: join(dir, "comfy"), extensions: [".safetensors"], folders: ["diffusion_models", "loras"], service: "comfy", ...(workflows ? { workflows: [join(dir, "wf")] } : {}) },
        { id: "other", label: "Other", dir: join(dir, "comfy2"), extensions: [".safetensors"] },
      ],
      presets: { file: ini, service: "llama", store: "llama", containerPrefix: "/models", keepBackups: 5 },
      download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
    } as ModelsConfig;
    return new ModelService({ config, manager, env: {} });
  };

  it("reads workflow files in both formats and ignores broken ones", async () => {
    writeFileSync(join(dir, "wf/a.json"), JSON.stringify({ nodes: [{ widgets_values: ["models\\Qwen/edit_bf16.safetensors", 3] }] }));
    writeFileSync(join(dir, "wf/sub/b.json"), JSON.stringify({ "1": { inputs: { lora_name: "x.safetensors" } } }));
    writeFileSync(join(dir, "wf/bad.json"), "{nope");
    const r = await workflowRefs([join(dir, "wf"), join(dir, "missing")]);
    expect(r.workflows).toBe(2);
    expect(r.names.has("edit_bf16.safetensors")).toBe(true);
    expect(r.names.has("x.safetensors")).toBe(true);
  });

  it("lists what neither presets nor workflows use, and leaves unchecked stores alone", async () => {
    writeFileSync(join(dir, "llama/q.gguf"), Buffer.alloc(10));
    writeFileSync(join(dir, "llama/old.gguf"), Buffer.alloc(50));
    writeFileSync(join(dir, "comfy/diffusion_models/edit_bf16.safetensors"), Buffer.alloc(400));
    writeFileSync(join(dir, "comfy/diffusion_models/edit_fp8.safetensors"), Buffer.alloc(200));
    writeFileSync(join(dir, "comfy/loras/x.safetensors"), Buffer.alloc(5));
    writeFileSync(join(dir, "comfy2/vae/v.safetensors"), Buffer.alloc(5));
    writeFileSync(join(dir, "wf/a.json"), JSON.stringify({ nodes: [{ widgets_values: ["edit_fp8.safetensors", "x.safetensors"] }] }));

    const u = await service(true).unused();
    const by = Object.fromEntries(u.stores.map((s) => [s.id, s]));
    expect(by.llama!.files.map((f) => f.path)).toEqual(["old.gguf"]);
    expect(by.comfy!.files.map((f) => f.path)).toEqual(["diffusion_models/edit_bf16.safetensors"]);
    expect(by.comfy!.checkedAgainst).toEqual(["workflows"]);
    expect(by.other!.checkedAgainst).toEqual([]);
    expect(by.other!.files).toEqual([]);
    expect(u.freeableBytes).toBe(450);

    // without a workflow folder nothing in the ComfyUI store is judged
    expect((await service(false).unused()).stores.find((s) => s.id === "comfy")!.files).toEqual([]);
  });
});
