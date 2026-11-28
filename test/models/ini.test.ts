import { describe, expect, it } from "vitest";
import { IniDocument, IniError } from "../../src/models/ini.js";

const SAMPLE = `[*]
n-gpu-layers = 999
flash-attn = on
jinja = true

[qwen]
model = /models/qwen/q8.gguf
c = 131072
load-on-startup = false

; Fix the filename once the download finishes
[big]
model = /models/big/part-00001-of-00003.gguf
c = 131072

; Needs a newer build.
; Add an mmproj line for image input.
[inkling]
model = /models/ink.gguf
c = 262144
`;

describe("IniDocument", () => {
  it("round-trips untouched input byte for byte", () => {
    expect(IniDocument.parse(SAMPLE).toString()).toBe(SAMPLE);
    expect(IniDocument.parse("").toString()).toBe("");
    expect(IniDocument.parse("[a]\nx = 1").toString()).toBe("[a]\nx = 1");
    expect(IniDocument.parse("[a]\r\nx = 1\r\n").toString()).toBe("[a]\r\nx = 1\r\n");
  });

  it("reads sections and values", () => {
    const d = IniDocument.parse(SAMPLE);
    expect(d.sectionNames()).toEqual(["*", "qwen", "big", "inkling"]);
    expect(d.get("qwen")).toEqual({ model: "/models/qwen/q8.gguf", c: "131072", "load-on-startup": "false" });
    expect(d.get("*")).toMatchObject({ "n-gpu-layers": "999", jinja: "true" });
    expect(d.get("nope")).toBeUndefined();
  });

  it("changes one value and leaves every other byte alone", () => {
    const d = IniDocument.parse(SAMPLE);
    d.setSection("qwen", { model: "/models/qwen/q8.gguf", c: "65536", "load-on-startup": "false" });
    expect(d.toString()).toBe(SAMPLE.replace("c = 131072\nload-on-startup", "c = 65536\nload-on-startup"));
  });

  it("removes keys that are no longer wanted and appends new ones after the last key", () => {
    const d = IniDocument.parse(SAMPLE);
    d.setSection("qwen", { model: "/models/qwen/q8.gguf", mmproj: "/models/qwen/mm.gguf" });
    expect(d.get("qwen")).toEqual({ model: "/models/qwen/q8.gguf", mmproj: "/models/qwen/mm.gguf" });
    expect(d.toString()).toContain("[qwen]\nmodel = /models/qwen/q8.gguf\nmmproj = /models/qwen/mm.gguf\n\n; Fix the filename");
  });

  it("keeps comments that sit inside a section", () => {
    const d = IniDocument.parse("[a]\nx = 1\n# note\ny = 2\n");
    d.setSection("a", { x: "1", y: "3" });
    expect(d.toString()).toBe("[a]\nx = 1\n# note\ny = 3\n");
  });

  it("is a no-op when nothing changes", () => {
    const d = IniDocument.parse(SAMPLE);
    d.setSection("big", d.get("big")!);
    expect(d.toString()).toBe(SAMPLE);
  });

  it("adds a section at the end, separated by one blank line", () => {
    const d = IniDocument.parse(SAMPLE);
    d.addSection("new-one", { model: "/models/x.gguf", c: "4096" });
    expect(d.toString()).toBe(SAMPLE + "\n[new-one]\nmodel = /models/x.gguf\nc = 4096\n");
    expect(IniDocument.parse(d.toString()).get("new-one")).toEqual({ model: "/models/x.gguf", c: "4096" });
  });

  it("removes a section together with the comment block above it", () => {
    const d = IniDocument.parse(SAMPLE);
    d.removeSection("big");
    expect(d.toString()).not.toContain("[big]");
    expect(d.toString()).not.toContain("Fix the filename");
    expect(d.toString()).toContain("[qwen]");
    expect(d.toString()).toContain("; Needs a newer build.\n; Add an mmproj line for image input.\n[inkling]");
    expect(d.toString()).toBe(SAMPLE.replace(/\n; Fix the filename[\s\S]*?c = 131072\n\n/, "\n"));
    const last = IniDocument.parse(SAMPLE);
    last.removeSection("inkling");
    expect(last.toString()).toBe(SAMPLE.slice(0, SAMPLE.indexOf("; Needs a newer build.")).replace(/\n+$/, "\n"));
  });

  it("refuses to create or remove the defaults section and unknown presets", () => {
    const d = IniDocument.parse(SAMPLE);
    expect(() => d.addSection("*", { a: "1" })).toThrow(IniError);
    expect(() => d.removeSection("*")).toThrow(IniError);
    expect(() => d.removeSection("ghost")).toThrow(/does not exist/);
    expect(() => d.setSection("ghost", { a: "1" })).toThrow(/does not exist/);
    expect(() => d.addSection("qwen", { a: "1" })).toThrow(/already exists/);
  });

  it("keeps names and keys that llama.cpp accepts but we would not create editable", () => {
    const d = IniDocument.parse("[ggml-org/gemma:Q4_K_M]\nLLAMA_ARG_CTX_SIZE = 4096\nc = 1\n");
    d.setSection("ggml-org/gemma:Q4_K_M", { LLAMA_ARG_CTX_SIZE: "8192", c: "1" });
    expect(d.get("ggml-org/gemma:Q4_K_M")).toEqual({ LLAMA_ARG_CTX_SIZE: "8192", c: "1" });
    expect(() => d.setSection("ggml-org/gemma:Q4_K_M", { OTHER_KEY: "1" })).toThrow(/invalid key/);
    d.removeSection("ggml-org/gemma:Q4_K_M");
    expect(d.sectionNames()).toEqual([]);
  });

  it("rejects injection through names, keys and values", () => {
    const d = IniDocument.parse(SAMPLE);
    expect(() => d.addSection("a]\n[evil", { a: "1" })).toThrow(IniError);
    expect(() => d.addSection("ok", { "x\ny": "1" })).toThrow(IniError);
    expect(() => d.addSection("ok", { Upper: "1" })).toThrow(IniError);
    expect(() => d.addSection("ok", { a: "1\n[evil]\nx = 2" })).toThrow(/single line/);
    expect(() => d.addSection("ok", { a: "" })).toThrow(/needs a value/);
    expect(() => d.addSection("ok", { a: "x".repeat(1001) })).toThrow(/too long/);
    expect(() => d.addSection("../x", {})).toThrow(IniError);
    expect(d.toString()).toBe(SAMPLE);
  });

  it("copes with duplicate keys and odd lines", () => {
    const d = IniDocument.parse("[a]\nx = 1\nx = 2\nweird line\n");
    expect(d.get("a")).toEqual({ x: "1" });
    d.setSection("a", { x: "9" });
    expect(d.toString()).toBe("[a]\nx = 9\nweird line\n");
  });
});
