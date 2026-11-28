import { open, stat, type FileHandle } from "node:fs/promises";
import { AppError } from "../service.js";

/** Largest header we are willing to read (the tokenizer vocabulary makes up most of it) */
const MAX_HEADER_BYTES = 512 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_STRING = 64 * 1024;
const MAX_TENSORS = 1_000_000;
const MAX_KV = 100_000;
const MAX_SMALL_ARRAY = 1024;

/** ggml tensor types: [name, elements per block, bytes per block] */
const TYPES: Record<number, [string, number, number]> = {
  0: ["F32", 1, 4], 1: ["F16", 1, 2], 2: ["Q4_0", 32, 18], 3: ["Q4_1", 32, 20], 6: ["Q5_0", 32, 22], 7: ["Q5_1", 32, 24],
  8: ["Q8_0", 32, 34], 9: ["Q8_1", 32, 36], 10: ["Q2_K", 256, 84], 11: ["Q3_K", 256, 110], 12: ["Q4_K", 256, 144], 13: ["Q5_K", 256, 176],
  14: ["Q6_K", 256, 210], 15: ["Q8_K", 256, 292], 16: ["IQ2_XXS", 256, 66], 17: ["IQ2_XS", 256, 74], 18: ["IQ3_XXS", 256, 98],
  19: ["IQ1_S", 256, 50], 20: ["IQ4_NL", 32, 18], 21: ["IQ3_S", 256, 110], 22: ["IQ2_S", 256, 82], 23: ["IQ4_XS", 256, 136],
  24: ["I8", 1, 1], 25: ["I16", 1, 2], 26: ["I32", 1, 4], 27: ["I64", 1, 8], 28: ["F64", 1, 8], 29: ["IQ1_M", 256, 56], 30: ["BF16", 1, 2],
  34: ["TQ1_0", 256, 54], 35: ["TQ2_0", 256, 66], 39: ["MXFP4", 32, 17],
};

/** llama_ftype from general.file_type */
const FILE_TYPES: Record<number, string> = {
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L",
  14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS",
  23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16",
  36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4_MOE",
};

export type MetaValue = number | bigint | boolean | string | number[] | null;

export interface GgufHeader {
  version: number;
  metadata: Record<string, MetaValue>;
  tensorCount: number;
  /** Parameters (sum of the tensor shapes) */
  parameters: number;
  /** Bytes the tensors take, by ggml type */
  bytesByType: Record<string, number>;
  tensorBytes: number;
}

/** Sequential reader over a file that only keeps one chunk in memory */
class Reader {
  private buf = Buffer.alloc(0);
  private start = 0;
  pos = 0;
  constructor(private readonly fh: FileHandle, readonly size: number) {}

  private async need(n: number): Promise<number> {
    if (this.pos + n > this.size) throw new AppError("not a valid GGUF file: it ends inside the header", 422);
    if (this.pos + n > MAX_HEADER_BYTES) throw new AppError("GGUF header is unreasonably large", 422);
    if (this.pos < this.start || this.pos + n > this.start + this.buf.length) {
      const len = Math.min(Math.max(n, CHUNK), this.size - this.pos);
      const b = Buffer.alloc(len);
      const { bytesRead } = await this.fh.read(b, 0, len, this.pos);
      this.buf = b.subarray(0, bytesRead);
      this.start = this.pos;
      if (bytesRead < n) throw new AppError("not a valid GGUF file: it ends inside the header", 422);
    }
    return this.pos - this.start;
  }

  async u8(): Promise<number> {
    const o = await this.need(1);
    this.pos += 1;
    return this.buf.readUInt8(o);
  }
  async u16(): Promise<number> {
    const o = await this.need(2);
    this.pos += 2;
    return this.buf.readUInt16LE(o);
  }
  async u32(): Promise<number> {
    const o = await this.need(4);
    this.pos += 4;
    return this.buf.readUInt32LE(o);
  }
  async u64(): Promise<bigint> {
    const o = await this.need(8);
    this.pos += 8;
    return this.buf.readBigUInt64LE(o);
  }
  /** A u64 that must be a sane size or count */
  async count(max: number, what: string): Promise<number> {
    const v = await this.u64();
    if (v > BigInt(max)) throw new AppError(`not a valid GGUF file: ${what} is too large`, 422);
    return Number(v);
  }
  async skip(n: number): Promise<void> {
    if (this.pos + n > this.size) throw new AppError("not a valid GGUF file: it ends inside the header", 422);
    this.pos += n;
  }
  async read(n: number): Promise<Buffer> {
    const o = await this.need(n);
    this.pos += n;
    return this.buf.subarray(o, o + n);
  }
  async str(keep = true): Promise<string> {
    const len = await this.count(MAX_HEADER_BYTES, "a string");
    if (!keep || len > MAX_STRING) {
      await this.skip(len);
      return "";
    }
    return (await this.read(len)).toString("utf8");
  }
}

const SCALAR_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

async function scalar(r: Reader, type: number): Promise<number | bigint | boolean> {
  const o = await r.read(SCALAR_SIZE[type]!);
  switch (type) {
    case 0: return o.readUInt8(0);
    case 1: return o.readInt8(0);
    case 2: return o.readUInt16LE(0);
    case 3: return o.readInt16LE(0);
    case 4: return o.readUInt32LE(0);
    case 5: return o.readInt32LE(0);
    case 6: return o.readFloatLE(0);
    case 7: return o.readUInt8(0) !== 0;
    case 10: return o.readBigUInt64LE(0);
    case 11: return o.readBigInt64LE(0);
    default: return o.readDoubleLE(0);
  }
}

async function value(r: Reader, type: number, keep: boolean): Promise<MetaValue> {
  if (type === 8) return (await r.str(keep)) || null;
  if (type === 9) {
    const et = await r.u32();
    const n = await r.count(MAX_HEADER_BYTES, "an array");
    const fixed = SCALAR_SIZE[et];
    if (fixed !== undefined) {
      if (n > MAX_SMALL_ARRAY || et === 7 || et === 6 || et === 12 || et === 10 || et === 11) {
        await r.skip(n * fixed);
        return null;
      }
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push(Number(await scalar(r, et)));
      return out;
    }
    if (et === 8) {
      for (let i = 0; i < n; i++) await r.str(false);
      return null;
    }
    throw new AppError("not a valid GGUF file: unsupported array type", 422);
  }
  if (SCALAR_SIZE[type] === undefined) throw new AppError(`not a valid GGUF file: unknown value type ${type}`, 422);
  return scalar(r, type);
}

/** Reads the metadata and tensor list of one GGUF file (never the weights). */
export async function readGgufHeader(path: string): Promise<GgufHeader> {
  const size = (await stat(path)).size;
  const fh = await open(path, "r");
  try {
    const r = new Reader(fh, size);
    if (size < 24 || (await r.read(4)).toString("latin1") !== "GGUF") throw new AppError("not a GGUF file", 422);
    const version = await r.u32();
    if (version < 2 || version > 3) throw new AppError(`unsupported GGUF version ${version}`, 422);
    const tensorCount = await r.count(MAX_TENSORS, "the tensor count");
    const kvCount = await r.count(MAX_KV, "the metadata count");
    const metadata: Record<string, MetaValue> = {};
    for (let i = 0; i < kvCount; i++) {
      const key = await r.str();
      const type = await r.u32();
      const v = await value(r, type, true);
      if (key && v !== null) metadata[key] = v;
    }
    let parameters = 0;
    let tensorBytes = 0;
    const bytesByType: Record<string, number> = {};
    for (let i = 0; i < tensorCount; i++) {
      await r.str(false);
      const dims = await r.u32();
      if (dims < 1 || dims > 8) throw new AppError("not a valid GGUF file: bad tensor shape", 422);
      let n = 1;
      for (let d = 0; d < dims; d++) n *= Number(await r.u64());
      const t = await r.u32();
      await r.u64(); // offset
      parameters += n;
      const info = TYPES[t];
      const label = info?.[0] ?? `type${t}`;
      const bytes = info ? Math.ceil(n / info[1]) * info[2] : 0;
      bytesByType[label] = (bytesByType[label] ?? 0) + bytes;
      tensorBytes += bytes;
    }
    return { version, metadata, tensorCount, parameters, bytesByType, tensorBytes };
  } finally {
    await fh.close();
  }
}

export interface GgufInfo {
  architecture: string | null;
  name: string | null;
  sizeLabel: string | null;
  /** Total parameters */
  parameters: number;
  /** "Q4_K_M" style name, or the dominant tensor type when the file does not say */
  quant: string | null;
  /** Context length the model was trained for */
  contextLength: number | null;
  layers: number | null;
  embedding: number | null;
  heads: number | null;
  /** Attention heads of the KV cache, per layer when the model has a list */
  headsKv: number | number[] | null;
  keyLength: number | null;
  valueLength: number | null;
  /** Mixture of experts: total experts and experts used per token */
  experts: number | null;
  expertsUsed: number | null;
  /** Compressed KV cache (DeepSeek style): values per token and layer */
  kvLoraRank: number | null;
  ropeDims: number | null;
  /** Bytes of tensors (what has to sit in memory) */
  weightBytes: number;
  fileBytes: number;
  /** A split model: parts found / expected */
  parts: { found: number; expected: number } | null;
  /** True for projector (mmproj) and other files that are not a language model */
  auxiliary: boolean;
}

const num = (v: MetaValue | undefined): number | null => {
  const n = typeof v === "bigint" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const str = (v: MetaValue | undefined): string | null => (typeof v === "string" && v ? v : null);

export function summarize(h: GgufHeader, fileBytes: number): GgufInfo {
  const m = h.metadata;
  const arch = str(m["general.architecture"]);
  const a = (k: string): MetaValue | undefined => (arch ? m[`${arch}.${k}`] : undefined);
  const kv = a("attention.head_count_kv");
  const heads = a("attention.head_count");
  const ft = num(m["general.file_type"]);
  const dominant = Object.entries(h.bytesByType).sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  const layers = num(a("block_count"));
  return {
    architecture: arch,
    name: str(m["general.name"]),
    sizeLabel: str(m["general.size_label"]),
    parameters: h.parameters,
    quant: (ft !== null ? FILE_TYPES[ft] : undefined) ?? dominant,
    contextLength: num(a("context_length")),
    layers,
    embedding: num(a("embedding_length")),
    heads: Array.isArray(heads) ? Math.max(...heads) : num(heads),
    headsKv: Array.isArray(kv) ? kv : num(kv),
    keyLength: num(a("attention.key_length")),
    valueLength: num(a("attention.value_length")),
    experts: num(a("expert_count")),
    expertsUsed: num(a("expert_used_count")),
    kvLoraRank: num(a("attention.kv_lora_rank")),
    ropeDims: num(a("rope.dimension_count")),
    weightBytes: h.tensorBytes || fileBytes,
    fileBytes,
    parts: null,
    auxiliary: arch === "clip" || layers === null,
  };
}

const SPLIT = /^(.*)-(\d{5})-of-(\d{5})(\.gguf)$/i;

/** Names of the other parts of a split model next to `path` (the given file included), in order. */
export function splitPartNames(fileName: string): { names: string[]; expected: number } | null {
  const m = SPLIT.exec(fileName);
  if (!m) return null;
  const expected = Number(m[3]);
  if (expected < 2 || expected > 999) return null;
  return { names: Array.from({ length: expected }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, "0")}-of-${m[3]}${m[4]}`), expected };
}

/** Header info of a model file; for a split model all parts that exist are added up. */
export async function inspectGguf(path: string): Promise<GgufInfo> {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const split = splitPartNames(path.slice(slash + 1));
  if (!split) return summarize(await readGgufHeader(path), (await stat(path)).size);
  const found: string[] = [];
  for (const n of split.names) {
    try {
      if ((await stat(dir + n)).isFile()) found.push(dir + n);
    } catch {
      /* missing part */
    }
  }
  const first = split.names[0]!;
  const headerPath = found.includes(dir + first) ? dir + first : path;
  const head = await readGgufHeader(headerPath);
  let parameters = head.parameters;
  let tensorBytes = head.tensorBytes;
  let fileBytes = (await stat(headerPath)).size;
  for (const p of found) {
    if (p === headerPath) continue;
    const h = await readGgufHeader(p);
    parameters += h.parameters;
    tensorBytes += h.tensorBytes;
    for (const [k, v] of Object.entries(h.bytesByType)) head.bytesByType[k] = (head.bytesByType[k] ?? 0) + v;
    fileBytes += (await stat(p)).size;
  }
  const info = summarize({ ...head, parameters, tensorBytes }, fileBytes);
  info.parts = { found: found.length, expected: split.expected };
  return info;
}
