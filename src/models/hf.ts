import { AppError } from "../service.js";
import { assertAllowedUrl } from "./download.js";
import { hasExtension, parseSplit, type SplitName } from "./paths.js";

export interface RepoHit {
  repo: string;
  downloads: number;
  likes: number;
  updatedAt: string | null;
  gated: boolean;
}

/** One downloadable thing: a single file, or all parts of a split GGUF treated as one */
export interface RepoFile {
  /** Display name: the file name, or the shared prefix for a split model */
  name: string;
  /** Repo paths to download. For a split model this is every part, in order, so asking for part 1 alone is never needed */
  files: string[];
  /** The path to send to the download endpoint (the first part) */
  file: string;
  sizeBytes: number;
  quant: string | null;
  parts: number;
  /** Set when some parts of a split model are missing from the repo */
  incomplete: boolean;
}

export interface HfOptions {
  baseUrl?: string;
  hosts: string[];
  getToken: () => string | undefined;
  allowInsecure?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const QUANT_RE = /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+){0,2}|MXFP4(?:_MOE)?|NVFP4|BF16|F16|F32))(?=$|[-_.])/i;

export function quantOf(name: string): string | null {
  const m = QUANT_RE.exec(name.replace(/\.[A-Za-z0-9]+$/, ""));
  return m ? m[1]!.toUpperCase() : null;
}

interface TreeEntry {
  type?: string;
  path?: string;
  size?: number;
  lfs?: { size?: number };
}

/** Groups the files of a repo: split parts become one entry, everything else stays one entry per file. */
export function groupRepoFiles(entries: TreeEntry[], extensions: readonly string[]): RepoFile[] {
  const out: RepoFile[] = [];
  const splits = new Map<string, { dir: string; s: SplitName; parts: Map<number, { path: string; size: number }> }>();
  for (const e of entries) {
    if (e.type !== "file" || typeof e.path !== "string") continue;
    const name = e.path.split("/").pop()!;
    if (!hasExtension(name, extensions)) continue;
    const size = e.lfs?.size ?? e.size ?? 0;
    const s = parseSplit(name);
    if (!s) {
      out.push({ name: e.path, files: [e.path], file: e.path, sizeBytes: size, quant: quantOf(name), parts: 1, incomplete: false });
      continue;
    }
    const dir = e.path.slice(0, e.path.length - name.length);
    const key = `${dir}${s.prefix}|${s.total}|${s.ext}`;
    const g = splits.get(key) ?? { dir, s, parts: new Map() };
    g.parts.set(s.index, { path: e.path, size });
    splits.set(key, g);
  }
  for (const { dir, s, parts } of splits.values()) {
    const ordered = [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p);
    out.push({
      name: `${dir}${s.prefix}${s.ext} (${s.total} parts)`,
      files: ordered.map((p) => p.path),
      file: ordered[0]!.path,
      sizeBytes: ordered.reduce((n, p) => n + p.size, 0),
      quant: quantOf(s.prefix),
      parts: s.total,
      incomplete: parts.size !== s.total,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_PAGES = 10;

/** Read-only client for the Hugging Face hub API (search and file listings). */
export class HfClient {
  private readonly base: URL;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: HfOptions) {
    this.base = new URL(opts.baseUrl ?? "https://huggingface.co");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async get(url: URL, method = "GET"): Promise<Response> {
    try {
      assertAllowedUrl(url, this.opts.hosts, this.opts.allowInsecure === true);
    } catch (e) {
      throw new AppError(e instanceof Error ? e.message : String(e), 502);
    }
    const headers: Record<string, string> = { "user-agent": "ai-switch", accept: "application/json" };
    const token = this.opts.getToken();
    if (token && url.hostname === this.base.hostname) headers.authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, { method, headers, redirect: method === "HEAD" ? "manual" : "error", signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000) });
    } catch {
      throw new AppError("could not reach Hugging Face", 502);
    }
    if (method === "HEAD" && res.status >= 300 && res.status < 400 && res.headers.has("x-linked-etag")) return res;
    if (res.status === 404) throw new AppError("repo not found on Hugging Face", 404);
    if (res.status === 401 || res.status === 403) throw new AppError("access denied: the repo is gated or private. Accept the terms on Hugging Face and set HF_TOKEN on the server", 403);
    if (res.status === 429) throw new AppError("Hugging Face is rate limiting requests, try again in a minute", 503);
    if (!res.ok) throw new AppError(`Hugging Face answered HTTP ${res.status}`, 502);
    return res;
  }

  async search(query: string, opts: { gguf?: boolean; limit?: number } = {}): Promise<RepoHit[]> {
    const q = query.trim();
    if (!q) throw new AppError("search text is required", 400);
    if (q.length > 100) throw new AppError("search text is too long", 400);
    const url = new URL("/api/models", this.base);
    url.searchParams.set("search", q);
    if (opts.gguf !== false) url.searchParams.set("filter", "gguf");
    url.searchParams.set("sort", "downloads");
    url.searchParams.set("direction", "-1");
    url.searchParams.set("limit", String(Math.min(Math.max(opts.limit ?? 20, 1), 50)));
    const data = (await (await this.get(url)).json().catch(() => null)) as unknown;
    if (!Array.isArray(data)) throw new AppError("unexpected answer from Hugging Face", 502);
    const hits: RepoHit[] = [];
    for (const m of data as Record<string, unknown>[]) {
      const id = typeof m.id === "string" ? m.id : typeof m.modelId === "string" ? m.modelId : "";
      if (!REPO_RE.test(id)) continue;
      hits.push({
        repo: id,
        downloads: typeof m.downloads === "number" ? m.downloads : 0,
        likes: typeof m.likes === "number" ? m.likes : 0,
        updatedAt: typeof m.lastModified === "string" ? m.lastModified : typeof m.createdAt === "string" ? m.createdAt : null,
        gated: m.gated === true || typeof m.gated === "string",
      });
    }
    return hits;
  }

  async files(repo: string, extensions: readonly string[], revision = "main"): Promise<RepoFile[]> {
    if (!REPO_RE.test(repo)) throw new AppError('repo must look like "owner/name"', 400);
    if (!REVISION_RE.test(revision) || revision.includes("..")) throw new AppError("invalid revision", 400);
    const entries: TreeEntry[] = [];
    let url: URL | null = new URL(`/api/models/${repo}/tree/${encodeURIComponent(revision)}`, this.base);
    url.searchParams.set("recursive", "true");
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const res = await this.get(url);
      const data = (await res.json().catch(() => null)) as unknown;
      if (!Array.isArray(data)) throw new AppError("unexpected answer from Hugging Face", 502);
      entries.push(...(data as TreeEntry[]));
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
      url = next ? new URL(next, this.base) : null;
    }
    return groupRepoFiles(entries, extensions);
  }

  /**
   * The sha256 Hugging Face publishes for one file. LFS files carry it in the x-linked-etag header of the first answer
   * (a HEAD request, the file itself is not fetched); plain git files only have a sha1, which is not a checksum of the content.
   */
  async checksum(repo: string, file: string, revision = "main"): Promise<{ sha256: string; sizeBytes: number | null }> {
    if (!REPO_RE.test(repo)) throw new AppError('repo must look like "owner/name"', 400);
    if (!REVISION_RE.test(revision) || revision.includes("..")) throw new AppError("invalid revision", 400);
    const segs = file.split("/");
    if (!file || segs.some((s) => !s || s === "." || s === "..")) throw new AppError("invalid file path", 400);
    const url = new URL(`/${repo}/resolve/${encodeURIComponent(revision)}/${segs.map(encodeURIComponent).join("/")}`, this.base);
    const res = await this.get(url, "HEAD");
    const etag = res.headers.get("x-linked-etag")?.replace(/^W\//, "").replaceAll('"', "");
    if (!etag || !/^[a-f0-9]{64}$/i.test(etag)) throw new AppError(`Hugging Face publishes no sha256 for "${file}" (only large files stored with LFS have one)`, 422);
    const size = Number(res.headers.get("x-linked-size"));
    return { sha256: etag.toLowerCase(), sizeBytes: Number.isFinite(size) && size > 0 ? size : null };
  }
}
