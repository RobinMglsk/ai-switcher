import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { AppError } from "../service.js";
import { hasExtension, PART_SUFFIX, safeSegments, splitSiblings } from "./paths.js";
import type { ModelStore } from "./store.js";

export interface DownloadRequest {
  store: string;
  /** Folder inside the store. Required for stores with fixed folders (ComfyUI), optional otherwise */
  folder?: string;
  repo: string;
  file: string;
  revision?: string;
}

export type DownloadStatus = "queued" | "downloading" | "done" | "error" | "cancelled";

export interface DownloadJob {
  id: string;
  store: string;
  /** Destination relative to the store */
  path: string;
  repo: string;
  file: string;
  revision: string;
  status: DownloadStatus;
  bytes: number;
  totalBytes: number | null;
  speedBps: number;
  etaSeconds: number | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** Shared by the parts of one split model (-00001-of-00003), which are downloaded and cancelled together */
  group: string | null;
  /** 1-based position and count within the group */
  part: number | null;
  parts: number | null;
  /** true: sha256 matched the checksum Hugging Face published. null: no checksum available */
  verified: boolean | null;
  /** Result of telling the service that uses the store about the new file (ComfyUI model lists). null: nothing to refresh */
  refresh: { ok: boolean; message: string } | null;
}

export interface DownloadOptions {
  stores: Map<string, ModelStore>;
  /** Hosts a request (including every redirect hop) may go to, subdomains included */
  hosts: string[];
  /** Where repo/file URLs are built. The token is only ever sent to this host */
  baseUrl?: string;
  minFreeBytes: number;
  getToken: () => string | undefined;
  /** Tests and the demo talk to a local plain-HTTP server */
  allowInsecure?: boolean;
  fetchFn?: typeof fetch;
  stallMs?: number;
  concurrency?: number;
  keepFinished?: number;
  /** Called after a download finished successfully; its result is stored on the job */
  onDone?: (job: DownloadJob) => Promise<DownloadJob["refresh"]>;
}

interface Internal {
  dto: DownloadJob;
  folder: string | undefined;
  fileName: string;
  url: string;
  controller: AbortController | null;
  discard: boolean;
  lastTick: number;
  lastBytes: number;
}

class Cancelled extends Error {}

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const FOLDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_REDIRECTS = 5;

const fmtGiB = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GiB`;

async function feedHash(hash: Hash, path: string): Promise<void> {
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
}

/** The URL policy for every request and redirect hop: https only, no credentials, standard port, allow-listed host (or subdomain). */
export function assertAllowedUrl(url: URL, hosts: readonly string[], allowInsecure: boolean): void {
  const secure = url.protocol === "https:";
  if (!(secure || (allowInsecure && url.protocol === "http:"))) throw new Error(`download blocked: ${url.protocol} is not allowed`);
  if (url.username || url.password) throw new Error("download blocked: credentials in a URL");
  if (!allowInsecure && url.port && url.port !== "443") throw new Error(`download blocked: port ${url.port} is not allowed`);
  const host = url.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) throw new Error(`download blocked: ${host} is not an allowed host`);
}

export class DownloadManager {
  private readonly jobs = new Map<string, Internal>();
  private readonly queue: string[] = [];
  private running = 0;
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: URL;

  constructor(private readonly opts: DownloadOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.baseUrl = new URL(opts.baseUrl ?? "https://huggingface.co");
  }

  list(): DownloadJob[] {
    return [...this.jobs.values()].map((j) => ({ ...j.dto })).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** For a group id: a part that is still busy if there is one, else the first part */
  get(id: string): DownloadJob | undefined {
    const members = this.resolve(id);
    const j = members.find((m) => m.dto.status === "queued" || m.dto.status === "downloading") ?? members[0];
    return j ? { ...j.dto } : undefined;
  }

  /** True while a queued or running download is writing this file (or its .part) */
  isWriting(storeId: string, path: string): boolean {
    return [...this.jobs.values()].some((j) => (j.dto.status === "queued" || j.dto.status === "downloading") && j.dto.store === storeId && (path === j.dto.path || path === j.dto.path + PART_SUFFIX));
  }

  get active(): number {
    return [...this.jobs.values()].filter((j) => j.dto.status === "queued" || j.dto.status === "downloading").length;
  }

  /** Starts a download. A file named like -00001-of-00003.gguf brings all its parts along as one group. */
  async start(req: DownloadRequest): Promise<DownloadJob> {
    const store = this.opts.stores.get(req.store);
    if (!store) throw new AppError(`unknown store "${req.store}" (available: ${[...this.opts.stores.keys()].join(", ")})`, 404);
    if (!REPO_RE.test(req.repo)) throw new AppError('repo must look like "owner/name"', 400);
    const revision = req.revision ?? "main";
    if (!REVISION_RE.test(revision) || revision.includes("..")) throw new AppError("invalid revision", 400);

    const fileSegs = safeSegments(req.file);
    const dir = fileSegs.slice(0, -1);
    const siblings = splitSiblings(fileSegs[fileSegs.length - 1]!);
    const names = siblings ?? [fileSegs[fileSegs.length - 1]!];
    if (!hasExtension(names[0]!, store.cfg.extensions)) {
      throw new AppError(`only ${store.cfg.extensions.join(", ")} files can be downloaded into "${store.id}"`, 400);
    }

    let folder = req.folder?.trim() || undefined;
    if (store.cfg.folders) {
      if (!folder || !store.cfg.folders.includes(folder)) {
        throw new AppError(`folder must be one of: ${store.cfg.folders.join(", ")}`, 400);
      }
    } else {
      folder ??= req.repo.split("/")[1]!;
      if (!FOLDER_RE.test(folder)) throw new AppError("invalid folder name", 400);
    }

    const todo: { path: string; segs: string[]; part: number }[] = [];
    for (const [i, fileName] of names.entries()) {
      const path = `${folder}/${fileName}`;
      if (await store.exists(path)) {
        if (!siblings) throw new AppError(`"${path}" already exists in ${store.id}`, 409);
        continue; // a split model with some parts already there: fetch only the missing ones
      }
      for (const j of this.jobs.values()) {
        const live = j.dto.status === "queued" || j.dto.status === "downloading";
        if (live && j.dto.store === store.id && j.dto.path === path) throw new AppError(`"${path}" is already being downloaded`, 409);
      }
      todo.push({ path, segs: [...dir, fileName], part: i + 1 });
    }
    if (!todo.length) throw new AppError(`all ${names.length} parts already exist in ${store.id}/${folder}`, 409);

    const group = siblings ? randomUUID().slice(0, 8) : null;
    const jobs = todo.map(({ path, segs, part }): Internal => ({
      dto: {
        id: randomUUID().slice(0, 8),
        store: store.id,
        path,
        repo: req.repo,
        file: segs.join("/"),
        revision,
        status: "queued",
        bytes: 0,
        totalBytes: null,
        speedBps: 0,
        etaSeconds: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        verified: null,
        group,
        part: siblings ? part : null,
        parts: siblings ? names.length : null,
        refresh: null,
      },
      folder,
      fileName: segs[segs.length - 1]!,
      url: `${this.baseUrl.origin}/${req.repo}/resolve/${encodeURIComponent(revision)}/${segs.map(encodeURIComponent).join("/")}`,
      controller: null,
      discard: false,
      lastTick: 0,
      lastBytes: 0,
    }));
    for (const job of jobs) {
      this.jobs.set(job.dto.id, job);
      this.queue.push(job.dto.id);
    }
    this.pump();
    return { ...jobs[0]!.dto };
  }

  /** A job id, or the id shared by a group of split parts */
  private resolve(id: string): Internal[] {
    const one = this.jobs.get(id);
    if (one) return [one];
    return [...this.jobs.values()].filter((j) => j.dto.group === id);
  }

  /** Cancels a queued or running download (every part for a group id). The partial file stays for resuming unless `discard` is set. */
  cancel(id: string, opts: { discard?: boolean } = {}): DownloadJob {
    const members = this.resolve(id);
    if (!members.length) throw new AppError(`unknown download "${id}"`, 404);
    const live = members.filter((j) => j.dto.status === "queued" || j.dto.status === "downloading");
    if (!live.length) throw new AppError("this download is already finished", 409);
    for (const j of live) this.cancelOne(j, opts.discard === true);
    return { ...members[0]!.dto };
  }

  private cancelOne(j: Internal, discard: boolean): void {
    if (j.dto.status === "queued") {
      this.queue.splice(this.queue.indexOf(j.dto.id), 1);
      this.finish(j, "cancelled");
    } else {
      j.discard = discard;
      j.controller?.abort(new Cancelled());
    }
  }

  /** Removes a finished download (or a whole finished group) from the list. */
  dismiss(id: string): void {
    const members = this.resolve(id);
    if (!members.length) throw new AppError(`unknown download "${id}"`, 404);
    if (members.some((j) => j.dto.status === "queued" || j.dto.status === "downloading")) throw new AppError("cancel it first", 409);
    for (const j of members) this.jobs.delete(j.dto.id);
  }

  private pump(): void {
    const limit = this.opts.concurrency ?? 1;
    while (this.running < limit && this.queue.length) {
      const job = this.jobs.get(this.queue.shift()!);
      if (!job || job.dto.status !== "queued") continue;
      job.dto.status = "downloading";
      this.running++;
      void this.execute(job).finally(() => {
        this.running--;
        this.trim();
        this.pump();
      });
    }
  }

  private trim(): void {
    const keep = this.opts.keepFinished ?? 20;
    const finished = [...this.jobs.values()].filter((j) => j.dto.finishedAt).sort((a, b) => b.dto.finishedAt!.localeCompare(a.dto.finishedAt!));
    for (const j of finished.slice(keep)) this.jobs.delete(j.dto.id);
  }

  private finish(j: Internal, status: DownloadStatus, error: string | null = null): void {
    j.dto.status = status;
    j.dto.error = error;
    j.dto.finishedAt = new Date().toISOString();
    j.dto.speedBps = 0;
    j.dto.etaSeconds = null;
  }

  private async execute(j: Internal): Promise<void> {
    const controller = new AbortController();
    j.controller = controller;
    const store = this.opts.stores.get(j.dto.store)!;
    try {
      await this.transfer(j, store, controller);
      this.finish(j, "done");
      const groupBusy = j.dto.group !== null && this.resolve(j.dto.group).some((m) => m !== j && (m.dto.status === "queued" || m.dto.status === "downloading"));
      if (this.opts.onDone && !groupBusy) j.dto.refresh = await this.opts.onDone({ ...j.dto }).catch((e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
    } catch (e) {
      if (controller.signal.reason instanceof Cancelled) {
        if (j.discard) await rm(`${store.dir}/${j.dto.path}${PART_SUFFIX}`, { force: true });
        this.finish(j, "cancelled");
      } else if (controller.signal.aborted) {
        this.finish(j, "error", "the download stalled and was stopped; start it again to resume");
      } else {
        this.finish(j, "error", e instanceof Error ? e.message : String(e));
      }
    } finally {
      j.controller = null;
    }
    this.stopGroup(j);
  }

  /** One failed or cancelled part makes the rest of its group pointless: drop the parts that have not started */
  private stopGroup(j: Internal): void {
    if (!j.dto.group || (j.dto.status !== "error" && j.dto.status !== "cancelled")) return;
    for (const other of this.resolve(j.dto.group)) {
      if (other.dto.status !== "queued") continue;
      this.queue.splice(this.queue.indexOf(other.dto.id), 1);
      this.finish(other, "cancelled", `skipped: part ${j.dto.part} of ${j.dto.parts} ${j.dto.status === "error" ? "failed" : "was cancelled"}`);
    }
  }

  private assertAllowed(url: URL): void {
    assertAllowedUrl(url, this.opts.hosts, this.opts.allowInsecure === true);
  }

  /** Follows redirects by hand so every hop is checked against the allow-list. The token only goes to the base host. */
  private async open(url: string, offset: number, signal: AbortSignal): Promise<{ res: Response; sha256: string | null }> {
    let current = new URL(url);
    let sha256: string | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.assertAllowed(current);
      const headers: Record<string, string> = { "user-agent": "ai-switch", accept: "*/*" };
      if (offset > 0) headers.range = `bytes=${offset}-`;
      const token = this.opts.getToken();
      if (token && current.hostname === this.baseUrl.hostname) headers.authorization = `Bearer ${token}`;
      const res = await this.fetchFn(current, { headers, redirect: "manual", signal });
      const etag = res.headers.get("x-linked-etag")?.replace(/^W\//, "").replaceAll('"', "");
      if (etag && /^[a-f0-9]{64}$/i.test(etag)) sha256 = etag.toLowerCase();
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel();
        if (!location) throw new Error("the server redirected without a location");
        current = new URL(location, current);
        continue;
      }
      return { res, sha256 };
    }
    throw new Error("too many redirects");
  }

  private async transfer(j: Internal, store: ModelStore, controller: AbortController): Promise<void> {
    const { abs } = await store.prepareDestination(j.folder, j.fileName);
    const part = abs + PART_SUFFIX;
    let offset = (await stat(part).catch(() => null))?.size ?? 0;
    let hash = createHash("sha256");
    if (offset > 0) await feedHash(hash, part);

    let restarted = false;
    for (;;) {
      const { res, sha256 } = await this.open(j.url, offset, controller.signal);

      if (res.status === 416) {
        const total = /^bytes \*\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
        await res.body?.cancel();
        if (total && Number(total[1]) === offset) {
          j.dto.totalBytes = offset;
          j.dto.bytes = offset;
          await this.finalize(j, abs, part, hash, offset, offset, sha256);
          return;
        }
        if (restarted) throw new Error("the server rejected the resume request");
        restarted = true;
        await rm(part, { force: true });
        offset = 0;
        hash = createHash("sha256");
        continue;
      }
      if (res.status === 404) throw new Error("file not found on Hugging Face (check the repo, file name and revision)");
      if (res.status === 401 || res.status === 403) {
        throw new Error("access denied: the repo is gated, private or does not exist (Hugging Face answers all three the same way). Check the name; for gated repos accept the terms and set HF_TOKEN on the server");
      }
      if (!res.ok || !res.body) throw new Error(`Hugging Face answered HTTP ${res.status}`);

      let append = false;
      let total: number | null;
      if (res.status === 206) {
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("content-range") ?? "");
        if (!m || Number(m[1]) !== offset) throw new Error("unexpected answer to the resume request");
        total = Number(m[3]);
        append = true;
      } else {
        const len = res.headers.get("content-length");
        total = len && /^\d+$/.test(len) ? Number(len) : null;
        if (offset > 0) {
          offset = 0; // the server ignored our Range header: start over
          hash = createHash("sha256");
        }
      }

      if (total !== null) {
        const space = await store.space();
        const need = total - offset;
        if (space.freeBytes - need < this.opts.minFreeBytes) {
          await res.body.cancel();
          throw new Error(`not enough free space: need ${fmtGiB(need)} plus ${fmtGiB(this.opts.minFreeBytes)} reserve, ${fmtGiB(space.freeBytes)} free`);
        }
      }

      j.dto.totalBytes = total;
      j.dto.bytes = offset;
      j.lastBytes = offset;
      j.lastTick = Date.now();

      const stallMs = this.opts.stallMs ?? 60_000;
      let timer: NodeJS.Timeout | undefined;
      const bump = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new Error("stalled")), stallMs);
      };
      bump();
      const counter = new Transform({
        transform: (chunk: Buffer, _enc, cb) => {
          hash.update(chunk);
          j.dto.bytes += chunk.length;
          this.tick(j);
          bump();
          cb(null, chunk);
        },
      });
      try {
        await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), counter, createWriteStream(part, { flags: append ? "a" : "w" }), {
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      await this.finalize(j, abs, part, hash, j.dto.bytes, total, sha256);
      return;
    }
  }

  private async finalize(j: Internal, abs: string, part: string, hash: Hash, bytes: number, total: number | null, expected: string | null): Promise<void> {
    if (total !== null && bytes !== total) throw new Error(`the download ended early (${bytes} of ${total} bytes); start it again to resume`);
    if (expected) {
      if (hash.digest("hex") !== expected) {
        await rm(part, { force: true });
        throw new Error("checksum mismatch: the file was corrupted in transit and has been discarded");
      }
      j.dto.verified = true;
    }
    if (await stat(abs).then(() => true, () => false)) throw new Error("the destination file appeared while downloading, nothing was overwritten");
    await rename(part, abs);
    j.dto.bytes = bytes;
    j.dto.totalBytes = total ?? bytes;
  }

  private tick(j: Internal): void {
    const now = Date.now();
    const dt = now - j.lastTick;
    if (dt < 500) return;
    const instant = ((j.dto.bytes - j.lastBytes) / dt) * 1000;
    j.dto.speedBps = j.dto.speedBps ? j.dto.speedBps * 0.7 + instant * 0.3 : instant;
    j.lastTick = now;
    j.lastBytes = j.dto.bytes;
    const remaining = j.dto.totalBytes !== null ? j.dto.totalBytes - j.dto.bytes : null;
    j.dto.etaSeconds = remaining !== null && j.dto.speedBps > 0 ? Math.round(remaining / j.dto.speedBps) : null;
  }
}
