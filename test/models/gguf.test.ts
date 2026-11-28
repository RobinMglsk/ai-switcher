import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assessFit, kvCacheBytes, memoryBudget } from "../../src/models/fit.js";
import { inspectGguf, readGgufHeader, splitPartNames } from "../../src/models/gguf.js";
import type { MemoryInfo } from "../../src/system.js";
import { ggufBytes, llamaGguf } from "../helpers/gguf.js";

const GIB = 1024 ** 3;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aisw-gguf-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mem = (over: Partial<MemoryInfo> = {}): MemoryInfo => ({
  ramTotalBytes: 122 * GIB, ramAvailableBytes: 100 * GIB, vramTotalBytes: 0.5 * GIB, vramUsedBytes: 0.1 * GIB, gttTotalBytes: 122 * GIB, gttUsedBytes: 2 * GIB, ...over,
});

describe("GGUF header", () => {
  it("reads architecture, quant, context, parameters and tensor bytes", async () => {
    const f = join(dir, "m.gguf");
    writeFileSync(f, llamaGguf());
    const h = await readGgufHeader(f);
    expect(h.metadata["general.architecture"]).toBe("llama");
    expect(h.metadata["tokenizer.ggml.tokens"]).toBeUndefined(); // string arrays are skipped
    expect(h.parameters).toBe(4096 * 32000 + 4096);
    expect(h.bytesByType.Q4_K).toBe((4096 * 32000 / 256) * 144);
    const info = await inspectGguf(f);
    expect(info).toMatchObject({ architecture: "llama", name: "Test 8B", quant: "Q4_K_M", contextLength: 8192, layers: 32, headsKv: 8, auxiliary: false });
  });

  it("falls back to the dominant tensor type without general.file_type", async () => {
    const f = join(dir, "m.gguf");
    writeFileSync(f, ggufBytes([["general.architecture", "str", "llama"], ["llama.block_count", "u32", 2]], [{ dims: [256, 4], type: 30 }]));
    expect((await inspectGguf(f)).quant).toBe("BF16");
  });

  it("handles a huge tokenizer array without keeping it", async () => {
    const f = join(dir, "m.gguf");
    writeFileSync(f, llamaGguf({ tokens: Array.from({ length: 200_000 }, (_, i) => `tok${i}`) }));
    expect((await inspectGguf(f)).contextLength).toBe(8192);
  });

  it("rejects files that are not GGUF or are cut off", async () => {
    const bad = join(dir, "bad.gguf");
    writeFileSync(bad, "hello world, this is not a model at all......");
    await expect(readGgufHeader(bad)).rejects.toThrow(/not a GGUF/);
    const cut = join(dir, "cut.gguf");
    writeFileSync(cut, llamaGguf().subarray(0, 150));
    await expect(readGgufHeader(cut)).rejects.toThrow(/ends inside the header/);
    const huge = join(dir, "huge.gguf");
    const b = llamaGguf();
    b.writeBigUInt64LE(5_000_000_000n, 8); // tensor count
    writeFileSync(huge, b);
    await expect(readGgufHeader(huge)).rejects.toThrow(/too large/);
  });

  it("adds up the parts of a split model", async () => {
    mkdirSync(join(dir, "s"));
    const t = (n: number) => ggufBytes([["general.architecture", "str", "llama"], ["llama.block_count", "u32", 2]], [{ dims: [256, n], type: 12 }]);
    writeFileSync(join(dir, "s/m-00001-of-00002.gguf"), t(4));
    writeFileSync(join(dir, "s/m-00002-of-00002.gguf"), t(8));
    const info = await inspectGguf(join(dir, "s/m-00002-of-00002.gguf"));
    expect(info.parts).toEqual({ found: 2, expected: 2 });
    expect(info.parameters).toBe(256 * 12);
    rmSync(join(dir, "s/m-00002-of-00002.gguf"));
    expect((await inspectGguf(join(dir, "s/m-00001-of-00002.gguf"))).parts).toEqual({ found: 1, expected: 2 });
    expect(splitPartNames("plain.gguf")).toBeNull();
  });
});

describe("fit", () => {
  const info = async () => {
    const f = join(dir, "m.gguf");
    writeFileSync(f, llamaGguf());
    return inspectGguf(f);
  };

  it("computes the f16 KV cache from layers, KV heads and head size", async () => {
    // 32 layers * 8 heads * 128 * 2 (k+v) * 2 bytes = 131072 B per token
    expect(kvCacheBytes(await info(), 1000)).toBe(131_072_000);
    expect(kvCacheBytes(await info(), 1000, "q8_0", "q8_0")).toBeCloseTo(131_072_000 * 34 / 64, -2);
  });

  it("sizes the cache of models with a KV head list, and of compressed (MLA) caches", async () => {
    const f = join(dir, "h.gguf");
    writeFileSync(f, ggufBytes([["general.architecture", "str", "gemma"], ["gemma.block_count", "u32", 4], ["gemma.embedding_length", "u32", 1024], ["gemma.attention.head_count", "u32", 8], ["gemma.attention.head_count_kv", "arr-u32", [1, 1, 4, 2]]], [{ dims: [256, 4], type: 1 }]));
    const list = await inspectGguf(f);
    expect(list.headsKv).toEqual([1, 1, 4, 2]);
    expect(kvCacheBytes(list, 10)).toBe(10 * 8 * (128 * 2 + 128 * 2)); // 8 KV heads in total, 128 wide
    const g = join(dir, "d.gguf");
    writeFileSync(g, ggufBytes([["general.architecture", "str", "deepseek2"], ["deepseek2.block_count", "u32", 10], ["deepseek2.attention.kv_lora_rank", "u32", 512], ["deepseek2.rope.dimension_count", "u32", 64]], [{ dims: [256, 4], type: 1 }]));
    expect(kvCacheBytes(await inspectGguf(g), 100)).toBe(100 * 10 * (512 + 64) * 2);
  });

  it("uses the budget of the GPU: carve-out plus GTT, never more than the RAM", () => {
    const b = memoryBudget(mem());
    expect(b.capacityBytes).toBe(122.5 * GIB);
    expect(b.freeBytes).toBeCloseTo(0.4 * GIB + 100 * GIB, -3);
    expect(memoryBudget(mem({ gttTotalBytes: 200 * GIB, ramTotalBytes: 31 * GIB })).capacityBytes).toBe(31.5 * GIB);
  });

  it("flags a model that is too big, one that fits only when memory is freed, and one that fits", async () => {
    const i = await info();
    const big = { ...i, weightBytes: 40 * GIB };
    const small = mem({ ramTotalBytes: 31 * GIB, ramAvailableBytes: 28 * GIB, vramTotalBytes: 0.5 * GIB, vramUsedBytes: 0, gttTotalBytes: 31 * GIB, gttUsedBytes: 0 });
    expect(assessFit(big, small).verdict).toBe("too-big");
    expect(assessFit(big, small).summary).toMatch(/run out of memory/);
    const busy = mem({ ramAvailableBytes: 20 * GIB, gttUsedBytes: 90 * GIB });
    expect(assessFit(big, busy).verdict).toBe("fits-when-free");
    expect(assessFit(big, mem()).verdict).toBe("fits");
    expect(assessFit(i, mem(), { ctx: 4096 }).ctx).toBe(4096);
    expect(assessFit(i, mem()).ctx).toBe(8192);
  });

  it("does not claim a verdict when memory cannot be read", async () => {
    const none: MemoryInfo = { ramTotalBytes: null, ramAvailableBytes: null, vramTotalBytes: null, vramUsedBytes: null, gttTotalBytes: null, gttUsedBytes: null };
    expect(assessFit(await info(), none).verdict).toBe("fits-when-free");
  });
});
