import { parseSplit } from "./paths.js";

/** Biggest context a suggested preset asks for: bigger needs far more memory for a small gain */
export const MAX_SUGGESTED_CTX = 65536;
export const FALLBACK_CTX = 8192;
const CTX_STEPS = [262144, 131072, 65536, 32768, 16384, 8192, 4096];

export const isMmproj = (name: string): boolean => /mmproj/i.test(name);

/** Context sizes to try for a model, biggest first, never above what it was trained for or MAX_SUGGESTED_CTX */
export function ctxCandidates(trained: number | null): number[] {
  if (trained === null || trained <= 0) return [FALLBACK_CTX];
  const cap = Math.min(trained, MAX_SUGGESTED_CTX);
  const out = CTX_STEPS.filter((c) => c <= cap);
  if (!out.includes(cap)) out.unshift(cap);
  return out;
}

/** "Qwen3-8B-Q4_K_M-00001-of-00002.gguf" -> "qwen3-8b", a valid and unique preset name */
export function presetNameFor(fileName: string, taken: ReadonlySet<string>): string {
  const split = parseSplit(fileName);
  let base = split ? split.prefix : fileName.replace(/\.[A-Za-z0-9]+$/, "");
  base = base.replace(/[-_.](?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+){0,2}|MXFP4(?:_MOE)?|NVFP4|BF16|F16|F32)$/i, "");
  base = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 56) || "model";
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  return name;
}

/** Order for picking between several projector files: the usual full precision ones first */
export function pickMmproj(names: string[]): string | null {
  const rank = (n: string) => (/f16/i.test(n) && !/bf16/i.test(n) ? 0 : /bf16/i.test(n) ? 1 : /q8/i.test(n) ? 2 : 3);
  return [...names].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0] ?? null;
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

const MIN_SIMILARITY = 0.5;

/**
 * The installed file whose name is closest to `wanted` (both store-relative paths), or null when nothing looks
 * alike. File names weigh most, a shared folder breaks ties.
 */
export function closestFile(wanted: string, candidates: readonly string[]): string | null {
  const dir = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
  const stem = (p: string) => p.slice(p.lastIndexOf("/") + 1).replace(/\.[A-Za-z0-9]+$/, "").replace(/-\d{5}-of-\d{5}$/, "").toLowerCase();
  const w = stem(wanted);
  let best: { path: string; score: number } | null = null;
  for (const c of candidates) {
    const s = stem(c);
    const sim = 1 - distance(w, s) / Math.max(w.length, s.length, 1);
    if (sim < MIN_SIMILARITY) continue;
    const score = sim + (dir(c) === dir(wanted) ? 0.01 : 0);
    if (!best || score > best.score || (score === best.score && c < best.path)) best = { path: c, score };
  }
  return best?.path ?? null;
}
