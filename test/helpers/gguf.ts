/** Builds small GGUF files (header only: the weights are not written) for tests */
type KV = [string, "u32" | "str" | "u64" | "f32" | "arr-u32" | "arr-str", unknown];
export interface TestTensor {
  dims: number[];
  type: number;
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

export function ggufBytes(kvs: KV[], tensors: TestTensor[] = [], padTo = 0): Buffer {
  const parts: Buffer[] = [Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(kvs.length)];
  for (const [k, t, v] of kvs) {
    parts.push(str(k));
    if (t === "u32") parts.push(u32(4), u32(v as number));
    else if (t === "u64") parts.push(u32(10), u64(v as number));
    else if (t === "f32") {
      const b = Buffer.alloc(4);
      b.writeFloatLE(v as number);
      parts.push(u32(6), b);
    } else if (t === "str") parts.push(u32(8), str(v as string));
    else if (t === "arr-u32") {
      parts.push(u32(9), u32(4), u64((v as number[]).length));
      for (const x of v as number[]) parts.push(u32(x));
    } else {
      parts.push(u32(9), u32(8), u64((v as string[]).length));
      for (const x of v as string[]) parts.push(str(x));
    }
  }
  tensors.forEach((t, i) => {
    parts.push(str(`t${i}`), u32(t.dims.length), ...t.dims.map(u64), u32(t.type), u64(0));
  });
  const head = Buffer.concat(parts);
  return padTo > head.length ? Buffer.concat([head, Buffer.alloc(padTo - head.length)]) : head;
}

/** A llama-style model: 32 layers, 8 KV heads of 128, trained for 8192 tokens, Q4_K weights */
export function llamaGguf(over: Partial<{ ctx: number; layers: number; fileType: number; tokens: string[] }> = {}): Buffer {
  return ggufBytes(
    [
      ["general.architecture", "str", "llama"],
      ["general.name", "str", "Test 8B"],
      ["general.file_type", "u32", over.fileType ?? 15],
      ["llama.context_length", "u32", over.ctx ?? 8192],
      ["llama.block_count", "u32", over.layers ?? 32],
      ["llama.embedding_length", "u32", 4096],
      ["llama.attention.head_count", "u32", 32],
      ["llama.attention.head_count_kv", "u32", 8],
      ["tokenizer.ggml.tokens", "arr-str", over.tokens ?? ["a", "bb", "ccc"]],
    ],
    [{ dims: [4096, 32000], type: 12 }, { dims: [4096], type: 0 }],
  );
}
