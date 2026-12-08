import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { AppError } from "../service.js";

export type VerifyStatus = "running" | "ok" | "mismatch" | "failed";

export interface VerifyJob {
  id: string;
  store: string;
  path: string;
  repo: string;
  file: string;
  revision: string;
  status: VerifyStatus;
  /** Bytes hashed so far */
  bytes: number;
  totalBytes: number;
  /** What Hugging Face publishes and what the file on disk hashes to (set once finished) */
  expected: string;
  actual: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface VerifyRequest {
  store: string;
  path: string;
  /** Absolute path of the file on disk */
  abs: string;
  repo: string;
  file: string;
  revision: string;
  expected: string;
}

const KEEP = 20;

/** Re-hashes installed files in the background and compares them with the checksum Hugging Face publishes. */
export class VerifyService {
  private readonly jobs = new Map<string, VerifyJob>();

  list(): VerifyJob[] {
    return [...this.jobs.values()].reverse();
  }

  isHashing(store: string, path: string): boolean {
    return [...this.jobs.values()].some((j) => j.status === "running" && j.store === store && j.path === path);
  }

  async start(req: VerifyRequest): Promise<VerifyJob> {
    const st = await stat(req.abs).catch(() => null);
    if (!st?.isFile()) throw new AppError(`"${req.path}" does not exist`, 404);
    // no await between this check and the set below, or two quick requests would both start
    if (this.isHashing(req.store, req.path)) throw new AppError(`"${req.path}" is already being verified`, 409);
    // one at a time: hashing reads the whole file, parallel jobs only fight over the disk
    const busy = [...this.jobs.values()].find((j) => j.status === "running");
    if (busy) throw new AppError(`"${busy.path}" is being verified: wait for it to finish`, 409);
    const job: VerifyJob = {
      id: randomUUID().slice(0, 8),
      store: req.store,
      path: req.path,
      repo: req.repo,
      file: req.file,
      revision: req.revision,
      status: "running",
      bytes: 0,
      totalBytes: st.size,
      expected: req.expected,
      actual: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.set(job.id, job);
    this.trim();
    void this.run(job, req.abs);
    return { ...job };
  }

  private async run(job: VerifyJob, abs: string): Promise<void> {
    try {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(abs)) {
        hash.update(chunk as Buffer);
        job.bytes += (chunk as Buffer).length;
      }
      job.actual = hash.digest("hex");
      job.status = job.actual === job.expected ? "ok" : "mismatch";
    } catch (e) {
      job.status = "failed";
      job.error = e instanceof Error ? e.message : String(e);
    }
    job.finishedAt = new Date().toISOString();
  }

  private trim(): void {
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= KEEP) break;
      if (j.status !== "running") this.jobs.delete(id);
    }
  }
}
