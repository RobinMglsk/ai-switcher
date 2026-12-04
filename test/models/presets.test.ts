import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelsConfig } from "../../src/config.js";
import { llamaGguf } from "../helpers/gguf.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const INI = `[*]
n-gpu-layers = 999
flash-attn = on

[qwen]
model = /models/qwen/q8.gguf
c = 131072
load-on-startup = false

; Fix the filename once the download finishes
[big]
model = /models/big/missing-00001-of-00003.gguf
c = 131072

[vision]
model = /models/v/v.gguf
mmproj = /elsewhere/mm.gguf
`;

let dir: string;
let modelsDir: string;
let iniFile: string;
let backups: string;
let docker: FakeDocker;
let svc: ModelService;

const put = (rel: string) => {
  mkdirSync(join(modelsDir, rel, ".."), { recursive: true });
  writeFileSync(join(modelsDir, rel), "x");
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aisw-presets-"));
  modelsDir = join(dir, "models");
  mkdirSync(modelsDir);
  iniFile = join(dir, "models.ini");
  backups = join(dir, "backups");
  writeFileSync(iniFile, INI);
  put("qwen/q8.gguf");
  put("v/v.gguf");
  docker = new FakeDocker();
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: modelsDir, extensions: [".gguf"], service: "llama" }],
    presets: { file: iniFile, service: "llama", store: "llama", containerPrefix: "/models", backupDir: backups, keepBackups: 3 },
    download: { hosts: ["huggingface.co"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  svc = new ModelService({ config, manager, env: {} });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("state", () => {
  it("lists presets with problems, the defaults and the model paths to choose from", async () => {
    const st = await svc.presetState();
    expect(st.writable).toBe(true);
    expect(st.defaults).toEqual({ "n-gpu-layers": "999", "flash-attn": "on" });
    expect(st.presets.map((p) => [p.name, p.problems])).toEqual([
      ["qwen", []],
      ["big", ["model file not found: /models/big/missing-00001-of-00003.gguf"]],
      ["vision", ["mmproj is outside /models"]],
    ]);
    expect(st.modelPaths).toEqual(["/models/qwen/q8.gguf", "/models/v/v.gguf"]);
  });
});

describe("saving", () => {
  it("changes one value in place: same inode, other lines untouched, previous version backed up", async () => {
    const ino = statSync(iniFile).ino;
    await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "65536", "load-on-startup": "false" });
    expect(statSync(iniFile).ino).toBe(ino);
    expect(readFileSync(iniFile, "utf8")).toBe(INI.replace("c = 131072\nload-on-startup", "c = 65536\nload-on-startup"));
    const files = readdirSync(backups);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(backups, files[0]!), "utf8")).toBe(INI);
  });

  it("does not write or back up when nothing changes", async () => {
    await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "131072", "load-on-startup": "false" });
    expect(readFileSync(iniFile, "utf8")).toBe(INI);
    expect(existsSync(backups)).toBe(false);
  });

  it("creates and removes presets without disturbing the rest", async () => {
    await svc.createPreset("tiny", { model: "/models/qwen/q8.gguf", c: "4096" });
    expect(readFileSync(iniFile, "utf8")).toBe(INI + "\n[tiny]\nmodel = /models/qwen/q8.gguf\nc = 4096\n");
    await svc.removePreset("tiny");
    expect(readFileSync(iniFile, "utf8")).toBe(INI);
    await svc.removePreset("big");
    expect(readFileSync(iniFile, "utf8")).not.toContain("Fix the filename");
    expect(readFileSync(iniFile, "utf8")).toContain("[vision]");
  });

  it("edits the defaults section but never removes it", async () => {
    await svc.savePreset("*", { "n-gpu-layers": "99", "flash-attn": "on" });
    expect(readFileSync(iniFile, "utf8")).toContain("n-gpu-layers = 99");
    await expect(svc.removePreset("*")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("keeps only the newest backups", async () => {
    for (let i = 0; i < 6; i++) await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: String(1000 + i) });
    expect(readdirSync(backups)).toHaveLength(3);
  });

  it("serialises concurrent saves so none is lost", async () => {
    await Promise.all([
      svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "1111" }),
      svc.createPreset("p2", { model: "/models/qwen/q8.gguf" }),
      svc.createPreset("p3", { model: "/models/qwen/q8.gguf" }),
    ]);
    const ini = readFileSync(iniFile, "utf8");
    expect(ini).toContain("c = 1111");
    expect(ini).toContain("[p2]");
    expect(ini).toContain("[p3]");
  });

  it.each([
    ["model outside the mount", { model: "/etc/passwd" }],
    ["traversal", { model: "/models/../etc/shadow" }],
    ["prefix lookalike", { model: "/models-evil/x.gguf" }],
    ["bare prefix", { model: "/models/" }],
    ["newline injection", { model: "/models/a.gguf\n[evil]\nmodel = x" }],
    ["bad key", { "Bad Key": "1" }],
    ["empty value", { c: "" }],
  ])("rejects %s", async (_n, entries) => {
    await expect(svc.createPreset("x", entries as Record<string, string>)).rejects.toMatchObject({ statusCode: 400 });
    expect(readFileSync(iniFile, "utf8")).toBe(INI);
  });

  it("reports unknown and duplicate presets with the right status", async () => {
    await expect(svc.savePreset("ghost", { model: "/models/qwen/q8.gguf" })).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.removePreset("ghost")).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.createPreset("qwen", { model: "/models/qwen/q8.gguf" })).rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.createPreset("a b", { model: "/models/qwen/q8.gguf" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it.skipIf(process.getuid?.() === 0)("explains a read-only preset file and changes nothing", async () => {
    chmodSync(iniFile, 0o444);
    expect((await svc.overview()).presets.writable).toBe(false);
    await expect(svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "1" })).rejects.toMatchObject({ statusCode: 403 });
    expect(readFileSync(iniFile, "utf8")).toBe(INI);
  });

  it("answers 404 when the preset file is missing", async () => {
    rmSync(iniFile);
    await expect(svc.presetState()).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.createPreset("a", { model: "/models/qwen/q8.gguf" })).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("restart", () => {
  it("restarts llama.cpp only when asked and only when it runs", async () => {
    docker.states.set("llama", "exited");
    const stopped = await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "2" }, { restart: true });
    expect(stopped.restarted).toBe(false);
    expect(docker.calls.filter((c) => c.startsWith("restart"))).toEqual([]);

    docker.states.set("llama", "running");
    const noAsk = await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "3" });
    expect(noAsk.restarted).toBe(false);
    const asked = await svc.savePreset("qwen", { model: "/models/qwen/q8.gguf", c: "4" }, { restart: true });
    expect(asked.restarted).toBe(true);
    expect(docker.calls.filter((c) => c.startsWith("restart"))).toEqual(["restart:llama"]);
  });
});

describe("deleting models", () => {
  it("refuses to delete a model a preset uses, unless forced", async () => {
    await expect(svc.deleteFile("llama", "qwen/q8.gguf")).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("qwen") });
    expect(existsSync(join(modelsDir, "qwen/q8.gguf"))).toBe(true);
    expect(await svc.deleteFile("llama", "qwen/q8.gguf", { force: true })).toEqual(["qwen/q8.gguf"]);
  });

  it("deletes unused models and marks used ones in the overview", async () => {
    put("spare/s.gguf");
    const ov = await svc.overview();
    const files = ov.stores[0]!.files;
    expect(files.find((f) => f.path === "qwen/q8.gguf")!.usedBy).toEqual(["qwen"]);
    expect(files.find((f) => f.path === "spare/s.gguf")!.usedBy).toEqual([]);
    expect(await svc.deleteFile("llama", "spare/s.gguf")).toEqual(["spare/s.gguf"]);
    await expect(svc.deleteFile("nope", "x.gguf")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("overview", () => {
  it("never exposes the token, only whether one is set", async () => {
    const config = { stores: [{ id: "l", label: "L", dir: modelsDir, extensions: [".gguf"] }], download: { hosts: ["huggingface.co"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" } } as ModelsConfig;
    const manager = new ServiceManager(testConfig, docker, fakeSystem);
    const withToken = new ModelService({ config, manager, env: { HF_TOKEN: "hf_supersecret" } });
    const ov = await withToken.overview();
    expect(ov.hasToken).toBe(true);
    expect(JSON.stringify(ov)).not.toContain("supersecret");
    expect(ov.presets.enabled).toBe(false);
    expect((await new ModelService({ config, manager, env: {} }).overview()).hasToken).toBe(false);
    await expect(withToken.presetState()).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("split models", () => {
  it("reports missing parts and clears once every part is there", async () => {
    put("big/missing-00001-of-00003.gguf");
    const problem = async () => (await svc.presetState()).presets.find((p) => p.name === "big")!.problems;
    expect(await problem()).toEqual([expect.stringMatching(/part 2, 3 of 3 is missing/)]);
    put("big/missing-00002-of-00003.gguf");
    put("big/missing-00003-of-00003.gguf");
    expect(await problem()).toEqual([]);
  });
});

describe("fixes for missing files", () => {
  it("suggests the closest installed file, the projector only for mmproj, never a part other than the first", async () => {
    put("big/missing-00001-of-00003.gguf.bak"); // not a model name: ignored
    put("big/mising-00002-of-00003.gguf");
    put("big/mising-00001-of-00003.gguf");
    put("v/mmproj-v-f16.gguf");
    put("v/vv.gguf");
    await svc.savePreset("vision", { model: "/models/v/v.gguf", mmproj: "/models/v/mmproj-v.gguf" });
    const st = await svc.presetState();
    const by = Object.fromEntries(st.presets.map((p) => [p.name, p]));
    expect(by.big!.fixes).toEqual([{ key: "model", from: "/models/big/missing-00001-of-00003.gguf", to: "/models/big/mising-00001-of-00003.gguf" }]);
    expect(by.vision!.fixes).toEqual([{ key: "mmproj", from: "/models/v/mmproj-v.gguf", to: "/models/v/mmproj-v-f16.gguf" }]);
    expect(by.qwen!.fixes).toEqual([]);
  });

  it("also fixes a path outside the model folder by its file name, and offers nothing when nothing looks alike", async () => {
    writeFileSync(iniFile, INI.replace("model = /models/v/v.gguf\nmmproj = /elsewhere/mm.gguf", "model = /elsewhere/v.gguf"));
    put("zzz/completely-unrelated-name.gguf");
    const v = (await svc.presetState()).presets.find((p) => p.name === "vision")!;
    expect(v.problems).toEqual(["model is outside /models"]);
    expect(v.fixes).toEqual([{ key: "model", from: "/elsewhere/v.gguf", to: "/models/v/v.gguf" }]);
    writeFileSync(iniFile, INI.replace("model = /models/v/v.gguf\nmmproj = /elsewhere/mm.gguf", "model = /models/qqqqqqqqqqqqqq.gguf"));
    const w = (await svc.presetState()).presets.find((p) => p.name === "vision")!;
    expect(w.problems).toHaveLength(1);
    expect(w.fixes).toEqual([]);
  });
});

describe("suggestPreset", () => {
  const gguf = (rel: string, ctx = 8192) => {
    mkdirSync(join(modelsDir, rel, ".."), { recursive: true });
    writeFileSync(join(modelsDir, rel), llamaGguf({ ctx }));
  };

  it("fills in the model path, a name, the trained context and the mmproj next to it", async () => {
    gguf("gemma/gemma-3-4b-it-Q4_K_M.gguf");
    gguf("gemma/mmproj-F16.gguf");
    gguf("gemma/mmproj-Q8_0.gguf");
    const s = await svc.suggestPreset("llama", "gemma/gemma-3-4b-it-Q4_K_M.gguf");
    expect(s.name).toBe("gemma-3-4b-it");
    expect(s.entries).toEqual({ model: "/models/gemma/gemma-3-4b-it-Q4_K_M.gguf", mmproj: "/models/gemma/mmproj-F16.gguf", c: "8192" });
    expect(s.ctx.trained).toBe(8192);
    expect(s.mmproj.installed).toBe("gemma/mmproj-F16.gguf");
  });

  it("never asks for more context than the cap, even when the model was trained for more", async () => {
    gguf("long/long-Q4_K_M.gguf", 1_000_000);
    const s = await svc.suggestPreset("llama", "long/long-Q4_K_M.gguf");
    expect(Number(s.entries.c)).toBeLessThanOrEqual(65536);
    expect(s.entries.mmproj).toBeUndefined();
  });

  it("uses the first part of a split model, makes the name unique and falls back when the header is unreadable", async () => {
    gguf("split/m-Q4_K_M-00001-of-00002.gguf");
    gguf("split/m-Q4_K_M-00002-of-00002.gguf");
    await svc.createPreset("m", { model: "/models/qwen/q8.gguf" });
    const s = await svc.suggestPreset("llama", "split/m-Q4_K_M-00002-of-00002.gguf");
    expect(s.entries.model).toBe("/models/split/m-Q4_K_M-00001-of-00002.gguf");
    expect(s.name).toBe("m-2");
    put("junk/junk.gguf"); // "x": no GGUF header
    const j = await svc.suggestPreset("llama", "junk/junk.gguf");
    expect(j.entries.c).toBe("8192");
    expect(j.ctx.verdict).toBeNull();
  });

  it("refuses projectors, missing files and other stores", async () => {
    put("v/mmproj-v.gguf");
    await expect(svc.suggestPreset("llama", "v/mmproj-v.gguf")).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.suggestPreset("llama", "v/nope.gguf")).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.suggestPreset("other", "v/v.gguf")).rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.suggestPreset("llama", "../x.gguf")).rejects.toMatchObject({ statusCode: 400 });
  });
});
