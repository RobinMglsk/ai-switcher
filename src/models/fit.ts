import type { MemoryInfo } from "../system.js";
import type { GgufInfo } from "./gguf.js";

const GIB = 1024 ** 3;
/** Left for the system, the llama.cpp compute buffers and the CUDA/ROCm context */
const RESERVE_BYTES = 1.5 * GIB;
const COMPUTE_BASE_BYTES = 0.5 * GIB;
const DEFAULT_CTX = 4096;

/** Bytes per element of a KV cache type (llama.cpp --cache-type-k/-v) */
const CACHE_BYTES: Record<string, number> = { f32: 4, f16: 2, bf16: 2, q8_0: 34 / 32, q5_1: 24 / 32, q5_0: 22 / 32, q4_1: 20 / 32, q4_0: 18 / 32, iq4_nl: 18 / 32 };

export type FitVerdict = "fits" | "fits-when-free" | "too-big";

export interface FitOptions {
  /** Context tokens; default is the trained length, which is what llama.cpp uses without -c */
  ctx?: number | null;
  cacheTypeK?: string | null;
  cacheTypeV?: string | null;
}

export interface Fit {
  verdict: FitVerdict;
  /** Plain-language reason, shown next to the badge */
  summary: string;
  ctx: number | null;
  weightBytes: number;
  kvCacheBytes: number;
  overheadBytes: number;
  neededBytes: number;
  /** Memory the GPU can use right now (carve-out + GTT, limited by free RAM) */
  freeBytes: number | null;
  /** Memory the GPU could use if nothing else were running */
  capacityBytes: number | null;
}

/** Attention heads that store a KV cache, summed over the layers */
function headsKvTotal(info: GgufInfo): number | null {
  if (info.layers === null) return null;
  const kv = info.headsKv ?? info.heads;
  if (kv === null) return null;
  return Array.isArray(kv) ? kv.reduce((a, b) => a + b, 0) : kv * info.layers;
}

export function kvCacheBytes(info: GgufInfo, ctx: number, kType = "f16", vType = "f16"): number {
  const kb = CACHE_BYTES[kType.toLowerCase()] ?? 2;
  const vb = CACHE_BYTES[vType.toLowerCase()] ?? 2;
  if (info.layers === null || info.auxiliary) return 0;
  if (info.kvLoraRank !== null) {
    // compressed cache: one latent vector plus the rope part per token and layer
    return ctx * info.layers * ((info.kvLoraRank + (info.ropeDims ?? 0)) * kb);
  }
  const heads = headsKvTotal(info);
  if (heads === null) return 0;
  const headDim = info.embedding !== null && info.heads ? info.embedding / info.heads : null;
  const kLen = info.keyLength ?? headDim;
  const vLen = info.valueLength ?? headDim;
  if (kLen === null || vLen === null) return 0;
  return ctx * heads * (kLen * kb + vLen * vb);
}

export function memoryBudget(mem: MemoryInfo): { freeBytes: number | null; capacityBytes: number | null } {
  if (mem.vramTotalBytes === null && mem.gttTotalBytes === null) {
    // no GPU counters (not on the box): fall back to system RAM
    return { freeBytes: mem.ramAvailableBytes, capacityBytes: mem.ramTotalBytes };
  }
  const vram = mem.vramTotalBytes ?? 0;
  const vramFree = Math.max(0, vram - (mem.vramUsedBytes ?? 0));
  const gtt = mem.gttTotalBytes ?? 0;
  const gttFree = Math.max(0, gtt - (mem.gttUsedBytes ?? 0));
  // GTT is carved out of system RAM: it can never hand out more than the RAM that is there
  const ramCap = mem.ramTotalBytes;
  const ramFree = mem.ramAvailableBytes;
  return {
    freeBytes: vramFree + (ramFree === null ? gttFree : Math.min(gttFree, ramFree)),
    capacityBytes: vram + (ramCap === null ? gtt : Math.min(gtt, ramCap)),
  };
}

const gib = (b: number) => `${(b / GIB).toFixed(b >= 10 * GIB ? 0 : 1)} GiB`;

export function assessFit(info: GgufInfo, mem: MemoryInfo, opts: FitOptions = {}): Fit {
  const ctx = info.auxiliary ? null : opts.ctx && opts.ctx > 0 ? opts.ctx : (info.contextLength ?? DEFAULT_CTX);
  const kv = ctx === null ? 0 : kvCacheBytes(info, ctx, opts.cacheTypeK ?? "f16", opts.cacheTypeV ?? "f16");
  const overhead = info.auxiliary ? 0.1 * GIB : COMPUTE_BASE_BYTES + info.weightBytes * 0.02;
  const needed = info.weightBytes + kv + overhead;
  const { freeBytes, capacityBytes } = memoryBudget(mem);
  const base = { ctx, weightBytes: info.weightBytes, kvCacheBytes: kv, overheadBytes: overhead, neededBytes: needed, freeBytes, capacityBytes };
  const what = `needs about ${gib(needed)}`;
  if (freeBytes === null || capacityBytes === null) return { ...base, verdict: "fits-when-free", summary: `${what}; this machine's memory could not be read` };
  if (needed <= freeBytes - RESERVE_BYTES) return { ...base, verdict: "fits", summary: `${what}, ${gib(freeBytes)} is free` };
  if (needed <= capacityBytes - RESERVE_BYTES) return { ...base, verdict: "fits-when-free", summary: `${what}, only ${gib(freeBytes)} is free right now: stop what else uses the GPU first (${gib(capacityBytes)} in total)` };
  return { ...base, verdict: "too-big", summary: `${what}, but the GPU can use ${gib(capacityBytes)} at most: loading it would run out of memory` };
}
