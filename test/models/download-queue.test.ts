import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DownloadManager } from "../../src/models/download.js";
import { ModelStore } from "../../src/models/store.js";

const PAYLOAD = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 13) % 247));
const SHA = createHash("sha256").update(PAYLOAD).digest("hex");

let server: http.Server;
let base: string;
let slowMs = 0;
let hits: string[];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    hits.push(url);
    if (url.includes("/resolve/")) return void res.writeHead(302, { "x-linked-etag": `"${SHA}"`, location: `/cdn/${url.split("/").pop()}` }).end();
    const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const body = PAYLOAD.subarray(start);
    if (range) res.writeHead(206, { "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`, "content-length": String(body.length) });
    else res.writeHead(200, { "content-length": String(body.length) });
    if (!slowMs) return void res.end(body);
    let i = 0;
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer);
      res.write(body.subarray(i, i + 10_000));
      i += 10_000;
      if (i >= body.length) { clearInterval(timer); res.end(); }
    }, slowMs);
    res.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

let root: string;
let store: ModelStore;
const make = (extra: Partial<ConstructorParameters<typeof DownloadManager>[0]> = {}) =>
  new DownloadManager({ stores: new Map([[store.id, store]]), hosts: ["127.0.0.1"], baseUrl: base, minFreeBytes: 0, getToken: () => undefined, allowInsecure: true, ...extra });
const req = (file: string) => ({ store: "comfy", folder: "vae", repo: "a/b", file });
const until = async (cond: () => boolean, ms = 5000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
};
const status = (m: DownloadManager, id: string) => m.get(id)!.status;

beforeEach(() => {
  hits = [];
  slowMs = 0;
  root = mkdtempSync(join(tmpdir(), "aisw-dlq-"));
  store = new ModelStore({ id: "comfy", label: "C", dir: root, extensions: [".safetensors", ".gguf"], folders: ["vae"] });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("pause and resume", () => {
  it("pauses a running download, keeps the partial file, and resumes with a Range request", async () => {
    slowMs = 30;
    const m = make();
    const job = await m.start(req("p.safetensors"));
    await until(() => m.get(job.id)!.bytes > 20_000);
    const paused = await m.pause(job.id);
    expect(paused.status).toBe("paused");
    const kept = statSync(join(root, "vae/p.safetensors.part")).size;
    expect(kept).toBeGreaterThan(0);
    expect(m.isWriting("comfy", "vae/p.safetensors")).toBe(true);
    await expect(m.pause(job.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(() => m.dismiss(job.id)).toThrow(/cancel it first/);

    slowMs = 0;
    m.resume(job.id);
    await until(() => status(m, job.id) === "done");
    expect(m.get(job.id)).toMatchObject({ verified: true, restored: false });
    expect(readFileSync(join(root, "vae/p.safetensors")).equals(PAYLOAD)).toBe(true);
    expect(existsSync(join(root, "vae/p.safetensors.part.json"))).toBe(false);
  });

  it("frees the slot for the next download while paused", async () => {
    slowMs = 30;
    const m = make();
    const a = await m.start(req("a.safetensors"));
    const b = await m.start(req("b.safetensors"));
    await until(() => m.get(a.id)!.bytes > 0);
    expect(status(m, b.id)).toBe("queued");
    await m.pause(a.id);
    await until(() => status(m, b.id) === "downloading");
    expect(status(m, a.id)).toBe("paused");
    m.cancel(b.id, { discard: true });
    m.cancel(a.id, { discard: true });
    await until(() => m.list().every((j) => j.status === "cancelled"));
  });

  it("pauses a waiting download without ever starting it, and cancel discards a paused one", async () => {
    slowMs = 30;
    const m = make();
    const a = await m.start(req("a.safetensors"));
    const b = await m.start(req("b.safetensors"));
    expect((await m.pause(b.id)).status).toBe("paused");
    m.resume(b.id);
    expect(status(m, b.id)).toBe("queued");
    await m.pause(b.id);
    expect(m.cancel(b.id).status).toBe("cancelled");
    expect(existsSync(join(root, "vae/b.safetensors.part.json"))).toBe(false);
    expect(() => m.resume(b.id)).toThrow(/not paused/);
    m.cancel(a.id, { discard: true });
    await until(() => status(m, a.id) === "cancelled");
  });

  it("rejects unknown ids", async () => {
    const m = make();
    await expect(m.pause("nope")).rejects.toMatchObject({ statusCode: 404 });
    expect(() => m.resume("nope")).toThrow(/unknown download/);
    expect(() => m.move("nope", "top")).toThrow(/unknown download/);
  });
});

describe("queue order", () => {
  it("moves waiting downloads and keeps a split group together", async () => {
    slowMs = 30;
    const m = make({ concurrency: 1 });
    await m.start(req("run.safetensors"));
    const a = await m.start(req("a.safetensors"));
    const g = await m.start(req("g-00001-of-00002.gguf"));
    const c = await m.start(req("c.safetensors"));
    const order = () => (m as unknown as { queue: string[] }).queue.map((q) => m.list().find((j) => j.id === q)!.path.replace("vae/", ""));
    expect(order()).toEqual(["a.safetensors", "g-00001-of-00002.gguf", "g-00002-of-00002.gguf", "c.safetensors"]);
    m.move(c.id, "top");
    expect(order()[0]).toBe("c.safetensors");
    m.move(g.group!, "bottom");
    expect(order()).toEqual(["c.safetensors", "a.safetensors", "g-00001-of-00002.gguf", "g-00002-of-00002.gguf"]);
    m.move(a.id, "down");
    expect(order()).toEqual(["c.safetensors", "g-00001-of-00002.gguf", "g-00002-of-00002.gguf", "a.safetensors"]);
    m.move(a.id, "down"); // already last: stays
    m.move(g.group!, "up");
    expect(order()[0]).toBe("g-00001-of-00002.gguf");
    expect(() => m.move(m.list().find((j) => j.status === "downloading")!.id, "top")).toThrow(/only a waiting/);
    for (const j of m.list()) m.cancel(j.id, { discard: true });
  });
});

describe("speed limit", () => {
  it("slows the transfer down to the limit and can be lifted", async () => {
    const m = make();
    await m.setSpeedLimit(100 * 1024); // 200 kB at ~100 KiB/s: about 2 s minus the burst
    expect(m.speedLimit).toBe(102400);
    const t = Date.now();
    const job = await m.start(req("slow.safetensors"));
    await until(() => status(m, job.id) === "done", 10_000);
    expect(Date.now() - t).toBeGreaterThan(1200);
    expect(m.get(job.id)!.verified).toBe(true);

    await m.setSpeedLimit(null);
    const t2 = Date.now();
    const fast = await m.start(req("fast.safetensors"));
    await until(() => status(m, fast.id) === "done");
    expect(Date.now() - t2).toBeLessThan(1000);
  });

  it("validates the limit and keeps it across restarts", async () => {
    const stateFile = join(root, "state.json");
    const m = make({ stateFile });
    await expect(m.setSpeedLimit(10)).rejects.toMatchObject({ statusCode: 400 });
    await expect(m.setSpeedLimit(Number.NaN)).rejects.toMatchObject({ statusCode: 400 });
    await m.setSpeedLimit(5 * 1024 ** 2);
    expect(make({ stateFile }).speedLimit).toBe(5 * 1024 ** 2);
    expect(make({ stateFile, speedLimitBps: 1024 ** 2 }).speedLimit).toBe(5 * 1024 ** 2); // saved choice wins over config
    await m.setSpeedLimit(null);
    expect(make({ stateFile, speedLimitBps: 1024 ** 2 }).speedLimit).toBeNull();
    expect(make({ speedLimitBps: 1024 ** 2 }).speedLimit).toBe(1024 ** 2);
  });

  it("a pause ends a throttled transfer promptly", async () => {
    const m = make();
    await m.setSpeedLimit(20 * 1024);
    const job = await m.start(req("t.safetensors"));
    await until(() => m.get(job.id)!.bytes > 0);
    const t = Date.now();
    await m.pause(job.id);
    expect(Date.now() - t).toBeLessThan(1500);
  });
});

describe("restart", () => {
  it("lists an interrupted download again as paused and resumes it", async () => {
    slowMs = 30;
    const first = make();
    const job = await first.start(req("r.safetensors"));
    await until(() => first.get(job.id)!.bytes > 30_000);
    // simulate the container going away: nothing is cleaned up, the manager just disappears
    (first as unknown as { jobs: Map<string, { controller: AbortController | null }> }).jobs.get(job.id)!.controller!.abort(new Error("killed"));
    await until(() => status(first, job.id) === "error");
    expect(existsSync(join(root, "vae/r.safetensors.part.json"))).toBe(true);

    slowMs = 0;
    const m = make();
    expect(await m.restore()).toBe(1);
    const back = m.get(job.id)!;
    expect(back).toMatchObject({ status: "paused", restored: true, repo: "a/b", path: "vae/r.safetensors" });
    expect(back.bytes).toBe(statSync(join(root, "vae/r.safetensors.part")).size);
    expect(m.isWriting("comfy", "vae/r.safetensors")).toBe(true);
    m.resume(job.id);
    await until(() => status(m, job.id) === "done");
    expect(m.get(job.id)).toMatchObject({ verified: true, restored: false });
    expect(readFileSync(join(root, "vae/r.safetensors")).equals(PAYLOAD)).toBe(true);
    expect(existsSync(join(root, "vae/r.safetensors.part.json"))).toBe(false);
  });

  it("restores split parts as one group and ignores stale or broken notes", async () => {
    slowMs = 30;
    const first = make();
    const job = await first.start(req("s-00001-of-00002.gguf"));
    await until(() => first.get(job.id)!.bytes > 0);
    await first.pause(job.id);
    const m = make();
    expect(await m.restore()).toBe(2);
    const parts = m.list().sort((a, b) => a.part! - b.part!);
    expect(parts.map((p) => [p.part, p.parts, p.status])).toEqual([[1, 2, "paused"], [2, 2, "paused"]]);
    expect(new Set(parts.map((p) => p.group)).size).toBe(1);
    expect(await make().restore()).toBe(2);
    expect(await m.restore()).toBe(0); // already known

    writeFileSync(join(root, "vae/bad.safetensors.part.json"), "{nope");
    writeFileSync(join(root, "vae/evil.safetensors.part.json"), JSON.stringify({ id: "zz", repo: "a/b", file: "../../x.safetensors", revision: "main" }));
    expect(await make().restore()).toBe(2);
    expect(await make().restore()).toBe(2);
    await m.cancel(parts[0]!.group!, { discard: true });
    await until(() => !existsSync(join(root, "vae/s-00001-of-00002.gguf.part.json")));
  });

  it("does not offer a cancelled download again, but resuming by starting it again still works", async () => {
    slowMs = 30;
    const first = make();
    const job = await first.start(req("x.safetensors"));
    await until(() => first.get(job.id)!.bytes > 20_000);
    first.cancel(job.id);
    await until(() => status(first, job.id) === "cancelled");
    expect(existsSync(join(root, "vae/x.safetensors.part"))).toBe(true);
    expect(existsSync(join(root, "vae/x.safetensors.part.json"))).toBe(false);
    expect(await make().restore()).toBe(0);
    slowMs = 0;
    const again = make();
    const j2 = await again.start(req("x.safetensors"));
    await until(() => status(again, j2.id) === "done");
    expect(readFileSync(join(root, "vae/x.safetensors")).equals(PAYLOAD)).toBe(true);
  });

  it("takes the destination from the note's location, not from what the note claims", async () => {
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/n.safetensors.part"), PAYLOAD.subarray(0, 1000));
    writeFileSync(join(root, "vae/n.safetensors.part.json"), JSON.stringify({ id: "abcd1234", repo: "a/b", file: "other/name.safetensors", revision: "main", folder: "../../etc" }));
    writeFileSync(join(root, "vae/m.safetensors.part.json"), JSON.stringify({ id: "x".repeat(50), repo: "a/b", file: "m.safetensors", revision: "main" }));
    const m = make();
    expect(await m.restore()).toBe(1);
    expect(m.get("abcd1234")).toMatchObject({ path: "vae/n.safetensors", status: "paused", bytes: 1000 });
    m.resume("abcd1234");
    await until(() => status(m, "abcd1234") === "done");
    expect(existsSync(join(root, "vae/n.safetensors"))).toBe(true);
    expect(hits[0]).toBe("/a/b/resolve/main/other/name.safetensors");
  });

  it("registers nothing when a split download cannot be prepared", async () => {
    writeFileSync(join(root, "vae"), "not a folder");
    const m = make();
    await expect(m.start(req("g-00001-of-00002.gguf"))).rejects.toThrow();
    expect(m.list()).toEqual([]);
    expect((m as unknown as { queue: string[] }).queue).toEqual([]);
  });

  it("drops the note of a failed download that has nothing to resume, and of a deleted partial", async () => {
    const m = make({ baseUrl: `${base}/missing` });
    const job = await m.start(req("gone.safetensors"));
    await until(() => ["error", "done"].includes(status(m, job.id)));
    // the fake server answers the redirect target for any path, so force an error by blocking the host
    const bad = make({ hosts: ["example.invalid"] });
    const j2 = await bad.start(req("blocked.safetensors"));
    await until(() => status(bad, j2.id) === "error");
    expect(existsSync(join(root, "vae/blocked.safetensors.part.json"))).toBe(false);
    expect(existsSync(join(root, "vae/blocked.safetensors.part.json"))).toBe(false);

    slowMs = 30;
    const d = make();
    const j3 = await d.start(req("del.safetensors"));
    await until(() => d.get(j3.id)!.bytes > 0);
    await d.pause(j3.id);
    expect(existsSync(join(root, "vae/del.safetensors.part.json"))).toBe(true);
    d.cancel(j3.id);
    await store.delete("vae/del.safetensors.part");
    expect(existsSync(join(root, "vae/del.safetensors.part.json"))).toBe(false);
  });
});

