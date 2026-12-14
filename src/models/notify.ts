import type { DownloadJob } from "./download.js";

export interface NotifyOptions {
  /** Where the notification is POSTed. Read per call so it can come from the environment */
  getUrl: () => string | undefined;
  /** Optional `Authorization` header value (for example `Bearer xyz`) */
  getAuth?: () => string | undefined;
  /** Name shown in the message, so several servers can share one channel */
  label?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** Tests and the demo may talk to plain http */
  allowInsecure?: boolean;
}

export interface Notification {
  event: "download.done" | "download.failed";
  title: string;
  /** Same text under the keys Slack (`text`) and Discord (`content`) expect, so those webhooks work as they are */
  text: string;
  content: string;
  download: { id: string; store: string; path: string; repo: string; file: string; sizeBytes: number | null; parts: number | null; error: string | null };
}

const fmtSize = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GiB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MiB`);

/** Builds the message for a finished or failed download. `total` is the size of the whole group when the job is one part of a split model */
export function describe(job: DownloadJob, total?: number | null): Notification {
  const failed = job.status === "error";
  const what = job.parts && job.parts > 1 ? `${job.file.replace(/-\d{5}-of-\d{5}/, "")} (${job.parts} parts)` : job.file;
  const size = total ?? job.totalBytes ?? job.bytes;
  const title = failed ? `Download failed: ${what}` : `Download finished: ${what}`;
  const text = failed
    ? `${title} (${job.repo}). ${job.error ?? "unknown error"}`
    : `${title} (${job.repo}, ${fmtSize(size)}${job.verified === false ? ", checksum NOT verified" : ""}).`;
  return {
    event: failed ? "download.failed" : "download.done",
    title,
    text,
    content: text,
    download: {
      id: job.id,
      store: job.store,
      path: job.path,
      repo: job.repo,
      file: job.file,
      sizeBytes: size || null,
      parts: job.parts,
      error: job.error,
    },
  };
}

/** Tells a webhook (ntfy, Slack, Discord, Home Assistant, anything that takes JSON) that a download ended. Never throws: a dead webhook must not disturb downloads. */
export class Notifier {
  constructor(private readonly opts: NotifyOptions) {}

  get configured(): boolean {
    return this.url() !== null;
  }

  private url(): URL | null {
    const raw = this.opts.getUrl()?.trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol === "https:" || (this.opts.allowInsecure && u.protocol === "http:")) return u;
    } catch {
      /* not a URL */
    }
    return null;
  }

  async send(n: Notification): Promise<{ ok: boolean; message: string }> {
    const url = this.url();
    if (!url) return { ok: false, message: "no valid https webhook URL configured" };
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "ai-switch" };
    const auth = this.opts.getAuth?.()?.trim();
    if (auth) headers.authorization = auth;
    const body = JSON.stringify(this.opts.label ? { ...n, source: this.opts.label, text: `[${this.opts.label}] ${n.text}`, content: `[${this.opts.label}] ${n.content}` } : n);
    try {
      // redirect: "error" so a webhook can not bounce the payload (and the auth header) somewhere else
      const res = await (this.opts.fetchFn ?? fetch)(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000) });
      await res.arrayBuffer().catch(() => undefined);
      return res.ok ? { ok: true, message: `webhook answered ${res.status}` } : { ok: false, message: `webhook answered HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }
}
