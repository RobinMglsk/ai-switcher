import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DownloadManager, type DownloadJob } from "../../src/models/download.js";
import { describe as describeJob, Notifier } from "../../src/models/notify.js";
import { ModelStore } from "../../src/models/store.js";

const PAYLOAD = Buffer.alloc(50_000, 7);
let server: http.Server;
let base: string;
let slowMs = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (url.includes("missing")) return void res.writeHead(404).end("nope");
    if (url.includes("/resolve/")) return void res.writeHead(302, { location: `/cdn/${url.split("/").pop()}` }).end();
    res.writeHead(200, { "content-length": String(PAYLOAD.length) });
    if (!slowMs) return void res.end(PAYLOAD);
    res.write(PAYLOAD.subarray(0, 1000));
    const t = setTimeout(() => res.end(PAYLOAD.subarray(1000)), slowMs);
    res.on("close", () => clearTimeout(t));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

let root: string;
let store: ModelStore;
let ended: { job: DownloadJob; total: number }[];
const make = () =>
  new DownloadManager({
    stores: new Map([[store.id, store]]),
    hosts: ["127.0.0.1"],
    baseUrl: base,
    minFreeBytes: 0,
    getToken: () => undefined,
    allowInsecure: true,
    onEnded: (job, total) => void ended.push({ job, total }),
  });
const until = async (cond: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
};

beforeEach(() => {
  ended = [];
  slowMs = 0;
  root = mkdtempSync(join(tmpdir(), "aisw-notify-"));
  store = new ModelStore({ id: "comfy", label: "C", dir: root, extensions: [".safetensors", ".gguf"], folders: ["vae"] });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("onEnded", () => {
  it("fires once when a download finishes", async () => {
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "ok.safetensors" });
    await until(() => m.get(job.id)!.status === "done");
    await until(() => ended.length > 0);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.job).toMatchObject({ status: "done", file: "ok.safetensors" });
    expect(ended[0]!.total).toBe(PAYLOAD.length);
  });

  it("fires once with the error when a download fails", async () => {
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "missing.safetensors" });
    await until(() => m.get(job.id)!.status === "error");
    await until(() => ended.length > 0);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.job.status).toBe("error");
    expect(ended[0]!.job.error).toBeTruthy();
  });

  it("stays quiet for cancel and pause", async () => {
    slowMs = 400;
    const m = make();
    const a = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "a.safetensors" });
    await until(() => m.get(a.id)!.bytes > 0);
    await m.pause(a.id);
    m.cancel(a.id);
    await until(() => m.get(a.id)!.status === "cancelled");
    await new Promise((r) => setTimeout(r, 100));
    expect(ended).toHaveLength(0);
  });

  it("counts a split model once, with the size of all parts", async () => {
    const m = make();
    await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "m-00001-of-00003.gguf" });
    await until(() => m.list().length === 3 && m.list().every((j) => j.status === "done"));
    await until(() => ended.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(ended).toHaveLength(1);
    expect(ended[0]!.total).toBe(PAYLOAD.length * 3);
    expect(describeJob(ended[0]!.job, ended[0]!.total).title).toBe("Download finished: m.gguf (3 parts)");
  });

  it("a throwing listener does not break the queue", async () => {
    const m = new DownloadManager({ stores: new Map([[store.id, store]]), hosts: ["127.0.0.1"], baseUrl: base, minFreeBytes: 0, getToken: () => undefined, allowInsecure: true, onEnded: () => { throw new Error("boom"); } });
    const a = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "a.safetensors" });
    const b = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "b.safetensors" });
    await until(() => m.get(a.id)!.status === "done" && m.get(b.id)!.status === "done");
  });
});

describe("Notifier", () => {
  const job = { id: "x", store: "s", path: "vae/a.safetensors", repo: "a/b", file: "a.safetensors", status: "done", bytes: 5 * 1024 ** 3, totalBytes: 5 * 1024 ** 3, error: null, parts: null, verified: true } as DownloadJob;

  it("POSTs JSON with text/content keys, the label and the auth header", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const n = new Notifier({ getUrl: () => "https://hook.example/x?k=1", getAuth: () => "Bearer t", label: "box", fetchFn: (async (url: string, init: RequestInit) => { calls.push({ url: String(url), init }); return new Response("ok"); }) as unknown as typeof fetch });
    expect(n.configured).toBe(true);
    expect(await n.send(describeJob(job))).toMatchObject({ ok: true });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ event: "download.done", source: "box", text: "[box] Download finished: a.safetensors (a/b, 5.0 GiB)." });
    expect(body.content).toBe(body.text);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer t");
    expect(calls[0]!.init.redirect).toBe("error");
  });

  it("describes a failure with the reason", () => {
    expect(describeJob({ ...job, status: "error", error: "HTTP 401" })).toMatchObject({ event: "download.failed", text: "Download failed: a.safetensors (a/b). HTTP 401" });
  });

  it("is not configured without an https URL (http only when allowed) and never throws", async () => {
    expect(new Notifier({ getUrl: () => undefined }).configured).toBe(false);
    expect(new Notifier({ getUrl: () => "http://x.example/h" }).configured).toBe(false);
    expect(new Notifier({ getUrl: () => "http://x.example/h", allowInsecure: true }).configured).toBe(true);
    expect(new Notifier({ getUrl: () => "nonsense" }).configured).toBe(false);
    const down = new Notifier({ getUrl: () => "https://hook.example", fetchFn: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
    expect(await down.send(describeJob(job))).toEqual({ ok: false, message: "ECONNREFUSED" });
    const bad = new Notifier({ getUrl: () => "https://hook.example", fetchFn: (async () => new Response("", { status: 500 })) as unknown as typeof fetch });
    expect(await bad.send(describeJob(job))).toEqual({ ok: false, message: "webhook answered HTTP 500" });
  });
});
