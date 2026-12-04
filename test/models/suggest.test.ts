import { describe, expect, it } from "vitest";
import { closestFile, ctxCandidates, pickMmproj, presetNameFor } from "../../src/models/suggest.js";

describe("suggest helpers", () => {
  it("lists context sizes from big to small, capped by the trained length and 64k", () => {
    expect(ctxCandidates(null)).toEqual([8192]);
    expect(ctxCandidates(131072)).toEqual([65536, 32768, 16384, 8192, 4096]);
    expect(ctxCandidates(40960)).toEqual([40960, 32768, 16384, 8192, 4096]);
    expect(ctxCandidates(2048)).toEqual([2048]);
  });

  it("derives valid, unique preset names", () => {
    expect(presetNameFor("Qwen3-8B-Q4_K_M.gguf", new Set())).toBe("qwen3-8b");
    expect(presetNameFor("Big-UD-Q2_K_XL-00001-of-00004.gguf", new Set())).toBe("big");
    expect(presetNameFor("x y (1).gguf", new Set())).toBe("x-y-1");
    expect(presetNameFor("Qwen3-8B-Q4_K_M.gguf", new Set(["qwen3-8b", "qwen3-8b-2"]))).toBe("qwen3-8b-3");
    expect(presetNameFor("___.gguf", new Set())).toBe("model");
  });

  it("prefers f16 projectors", () => {
    expect(pickMmproj(["a/mmproj-Q8_0.gguf", "a/mmproj-BF16.gguf", "a/mmproj-F16.gguf"])).toBe("a/mmproj-F16.gguf");
    expect(pickMmproj([])).toBeNull();
  });

  it("finds the closest file name and gives up on unrelated ones", () => {
    expect(closestFile("a/qwen-8b-q4.gguf", ["b/qwen-8b-q8.gguf", "a/llama.gguf"])).toBe("b/qwen-8b-q8.gguf");
    expect(closestFile("a/x.gguf", ["a/completely-different.gguf"])).toBeNull();
    expect(closestFile("a/m-00001-of-00002.gguf", ["b/m.gguf"])).toBe("b/m.gguf");
  });
});
