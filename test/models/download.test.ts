import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DownloadManager, assertAllowedUrl, type DownloadJob } from "../../src/models/download.js";
import { ModelStore } from "../../src/models/store.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const PAYLOAD = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 251));

interface Seen { url: string; range?: string; auth?: string; host?: string }
let server: http.Server;
let base: string;
let seen: Seen[];
/** per-test switches for the fake server */
const mode = { ignoreRange: false, wrongSha: false, redirectTo: "", slowMs: 0, status: 0, truncate: false, noSha: false, rangeUnsatisfiable: false };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", range: req.headers.range, auth: req.headers.authorization, host: req.headers.host });
    const url = req.url ?? "";
    if (mode.status) return res.writeHead(mode.status).end();
    if (url.startsWith("/cdn/")) return serve(req, res);
    if (url.includes("/resolve/")) {
      const headers: Record<string, string> = {};
      if (!mode.noSha) headers["x-linked-etag"] = `"${mode.wrongSha ? "0".repeat(64) : sha(PAYLOAD)}"`;
      if (mode.redirectTo) return res.writeHead(302, { ...headers, location: mode.redirectTo }).end();
      return res.writeHead(302, { ...headers, location: "/cdn/blob" }).end();
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
  if (mode.rangeUnsatisfiable && range) return res.writeHead(416, { "content-range": `bytes */${PAYLOAD.length}` }).end();
  let start = 0;
  let body = PAYLOAD;
  if (range && !mode.ignoreRange) {
    start = Number(range[1]);
    body = PAYLOAD.subarray(start);
    res.writeHead(206, { "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`, "content-length": String(body.length) });
  } else {
    res.writeHead(200, { "content-length": String(PAYLOAD.length) });
  }
  if (mode.truncate) return res.end(body.subarray(0, 1000)), res.destroy();
  if (!mode.slowMs) return void res.end(body);
  let i = 0;
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    res.write(body.subarray(i, i + 20_000));
    i += 20_000;
    if (i >= body.length) { clearInterval(timer); res.end(); }
  }, mode.slowMs);
  res.on("close", () => clearInterval(timer));
}

let root: string;
let store: ModelStore;
let token: string | undefined;
let free: number;
const make = (extra: Partial<ConstructorParameters<typeof DownloadManager>[0]> = {}) =>
  new DownloadManager({
    stores: new Map([[store.id, store]]),
    hosts: ["127.0.0.1"],
    baseUrl: base,
    minFreeBytes: 0,
    getToken: () => token,
    allowInsecure: true,
    ...extra,
  });

async function settle(m: DownloadManager, id: string, timeout = 5000): Promise<DownloadJob> {
  const t = Date.now();
  for (;;) {
    const j = m.get(id)!;
    if (j.status !== "queued" && j.status !== "downloading") return j;
    if (Date.now() - t > timeout) throw new Error("timed out waiting for the download: " + JSON.stringify(j));
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeEach(() => {
  seen = [];
  Object.assign(mode, { ignoreRange: false, wrongSha: false, redirectTo: "", slowMs: 0, status: 0, truncate: false, noSha: false, rangeUnsatisfiable: false });
  token = undefined;
  root = mkdtempSync(join(tmpdir(), "aisw-dl-"));
  store = new ModelStore({ id: "comfy", label: "C", dir: root, extensions: [".safetensors", ".gguf"], folders: ["vae", "unet"] });
  free = 0;
  void free;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("validation", () => {
  it("rejects bad input before touching the network", async () => {
    const m = make();
    const bad: Array<[Record<string, unknown>, RegExp | number]> = [
      [{ store: "nope", repo: "a/b", file: "x.safetensors" }, 404],
      [{ store: "comfy", folder: "vae", repo: "not-a-repo", file: "x.safetensors" }, 400],
      [{ store: "comfy", folder: "vae", repo: "a/b", file: "x.exe" }, 400],
      [{ store: "comfy", folder: "vae", repo: "a/b", file: "../x.safetensors" }, 400],
      [{ store: "comfy", folder: "vae", repo: "a/b", file: "/x.safetensors" }, 400],
      [{ store: "comfy", folder: "etc", repo: "a/b", file: "x.safetensors" }, 400],
      [{ store: "comfy", repo: "a/b", file: "x.safetensors" }, 400],
      [{ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors", revision: "../../x" }, 400],
      [{ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors", revision: "-rf" }, 400],
    ];
    for (const [req, code] of bad) {
      await expect(m.start(req as never), JSON.stringify(req)).rejects.toMatchObject({ statusCode: code });
    }
    expect(seen).toEqual([]);
  });

  it("refuses to overwrite an existing file and duplicate live downloads", async () => {
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/have.safetensors"), "x");
    const m = make();
    await expect(m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "have.safetensors" })).rejects.toMatchObject({ statusCode: 409 });
    mode.slowMs = 50;
    const first = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "new.safetensors" });
    await expect(m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "new.safetensors" })).rejects.toMatchObject({ statusCode: 409 });
    expect(m.isWriting("comfy", "vae/new.safetensors.part")).toBe(true);
    expect(m.isWriting("comfy", "vae/other.safetensors.part")).toBe(false);
    m.cancel(first.id, { discard: true });
    await settle(m, first.id);
    expect(m.isWriting("comfy", "vae/new.safetensors.part")).toBe(false);
  });
});

describe("downloading", () => {
  it("downloads, verifies the published sha256 and moves the file into place", async () => {
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "org/repo", file: "sub/ae.safetensors" });
    expect(job.path).toBe("vae/ae.safetensors");
    const done = await settle(m, job.id);
    expect(done).toMatchObject({ status: "done", verified: true, bytes: PAYLOAD.length, totalBytes: PAYLOAD.length, error: null });
    expect(readFileSync(join(root, "vae/ae.safetensors")).equals(PAYLOAD)).toBe(true);
    expect(existsSync(join(root, "vae/ae.safetensors.part"))).toBe(false);
    expect(seen[0]!.url).toBe("/org/repo/resolve/main/sub/ae.safetensors");
  });

  it("uses the repo name as the folder for stores without fixed folders", async () => {
    const plain = new ModelStore({ id: "llama", label: "L", dir: root, extensions: [".gguf"] });
    const m = new DownloadManager({ stores: new Map([["llama", plain]]), hosts: ["127.0.0.1"], baseUrl: base, minFreeBytes: 0, getToken: () => undefined, allowInsecure: true });
    const job = await m.start({ store: "llama", repo: "unsloth/Some-GGUF", file: "m.gguf" });
    expect(job.path).toBe("Some-GGUF/m.gguf");
    expect((await settle(m, job.id)).status).toBe("done");
  });

  it("finishes without verification when no checksum is published", async () => {
    mode.noSha = true;
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors" })).id);
    expect(done).toMatchObject({ status: "done", verified: null });
  });

  it("discards the file and reports an error when the checksum does not match", async () => {
    mode.wrongSha = true;
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors" })).id);
    expect(done.status).toBe("error");
    expect(done.error).toMatch(/checksum mismatch/);
    expect(existsSync(join(root, "vae/x.safetensors"))).toBe(false);
    expect(existsSync(join(root, "vae/x.safetensors.part"))).toBe(false);
  });

  it("resumes a partial download with a Range request and still verifies the whole file", async () => {
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/r.safetensors.part"), PAYLOAD.subarray(0, 100_000));
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "r.safetensors" })).id);
    expect(done).toMatchObject({ status: "done", verified: true });
    expect(readFileSync(join(root, "vae/r.safetensors")).equals(PAYLOAD)).toBe(true);
    expect(seen.some((s) => s.range === "bytes=100000-")).toBe(true);
  });

  it("starts over when the server ignores the Range header", async () => {
    mode.ignoreRange = true;
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/r.safetensors.part"), PAYLOAD.subarray(0, 50_000));
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "r.safetensors" })).id);
    expect(done.status).toBe("done");
    expect(readFileSync(join(root, "vae/r.safetensors")).equals(PAYLOAD)).toBe(true);
  });

  it("finalizes when the partial file is already complete (HTTP 416)", async () => {
    mode.rangeUnsatisfiable = true;
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/c.safetensors.part"), PAYLOAD);
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "c.safetensors" })).id);
    expect(done).toMatchObject({ status: "done", verified: true });
  });

  it("starts over when a leftover partial file is longer than the real file (HTTP 416)", async () => {
    mode.rangeUnsatisfiable = true;
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/s.safetensors.part"), Buffer.concat([PAYLOAD, Buffer.from("junk")]));
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "s.safetensors" })).id);
    expect(done).toMatchObject({ status: "done", verified: true });
    expect(readFileSync(join(root, "vae/s.safetensors")).equals(PAYLOAD)).toBe(true);
  });

  it("reports an early end and keeps the partial file for resuming", async () => {
    mode.truncate = true;
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "t.safetensors" })).id);
    expect(done.status).toBe("error");
    expect(existsSync(join(root, "vae/t.safetensors"))).toBe(false);
  });

  it("explains 404 and gated-repo errors", async () => {
    const m = make();
    mode.status = 404;
    expect((await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "a.safetensors" })).id)).error).toMatch(/not found/);
    mode.status = 403;
    expect((await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "b.safetensors" })).id)).error).toMatch(/HF_TOKEN/);
    mode.status = 500;
    expect((await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "c.safetensors" })).id)).error).toMatch(/HTTP 500/);
  });
});

describe("safety", () => {
  it("sends the token to the Hugging Face host only, never along a redirect to another host", async () => {
    token = "hf_secret";
    const m = make({ hosts: ["127.0.0.1", "localhost"] });
    await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "t1.safetensors" })).id);
    expect(seen[0]!.auth).toBe("Bearer hf_secret");
    seen = [];
    mode.redirectTo = base.replace("127.0.0.1", "localhost") + "/cdn/blob";
    await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "t2.safetensors" })).id);
    const cdn = seen.find((s) => s.url.startsWith("/cdn/"))!;
    expect(cdn.host).toContain("localhost");
    expect(cdn.auth).toBeUndefined();
  });

  it("blocks redirects to hosts outside the allow-list", async () => {
    mode.redirectTo = base.replace("127.0.0.1", "localhost") + "/cdn/blob"; // localhost is not allowed here
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors" })).id);
    expect(done.status).toBe("error");
    expect(done.error).toMatch(/not an allowed host/);
    expect(seen.some((s) => s.url.startsWith("/cdn/"))).toBe(false);
  });

  it.each(["http://169.254.169.254/latest/meta-data", "http://user:pw@127.0.0.1/x", "ftp://127.0.0.1/x"])("blocks a redirect to %s", async (target) => {
    mode.redirectTo = target;
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "x.safetensors" })).id);
    expect(done.status).toBe("error");
    expect(done.error).toMatch(/blocked/);
    expect(seen.some((s) => s.url.startsWith("/cdn/"))).toBe(false);
  });

  it("stops redirect loops", async () => {
    mode.redirectTo = base + "/org/repo/resolve/main/loop.safetensors";
    const m = make();
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "loop.safetensors" })).id);
    expect(done.error).toMatch(/too many redirects/);
  });

  it("refuses when there is not enough free disk space and downloads nothing", async () => {
    const m = make({ minFreeBytes: Number.MAX_SAFE_INTEGER / 2 });
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "big.safetensors" })).id);
    expect(done.status).toBe("error");
    expect(done.error).toMatch(/not enough free space/);
    expect(existsSync(join(root, "vae/big.safetensors"))).toBe(false);
  });

  it("only ever builds URLs for the configured base (encoded, no injection through file or revision)", async () => {
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "we ird/na#me?.safetensors", revision: "refs/pr/1" });
    await settle(m, job.id);
    expect(seen[0]!.url).toBe("/a/b/resolve/refs%2Fpr%2F1/we%20ird/na%23me%3F.safetensors");
  });
});

describe("control", () => {
  it("cancels a running download, keeps the partial file, and can resume it", async () => {
    mode.slowMs = 30;
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "slow.safetensors" });
    await new Promise((r) => setTimeout(r, 200));
    expect(m.get(job.id)!.bytes).toBeGreaterThan(0);
    m.cancel(job.id);
    const cancelled = await settle(m, job.id);
    expect(cancelled.status).toBe("cancelled");
    const partSize = statSync(join(root, "vae/slow.safetensors.part")).size;
    expect(partSize).toBeGreaterThan(0);
    expect(partSize).toBeLessThan(PAYLOAD.length);
    mode.slowMs = 0;
    const again = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "slow.safetensors" })).id);
    expect(again).toMatchObject({ status: "done", verified: true });
  });

  it("cancel with discard removes the partial file", async () => {
    mode.slowMs = 30;
    const m = make();
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "d.safetensors" });
    await new Promise((r) => setTimeout(r, 150));
    m.cancel(job.id, { discard: true });
    await settle(m, job.id);
    expect(existsSync(join(root, "vae/d.safetensors.part"))).toBe(false);
  });

  it("runs one download at a time, queues the rest, and can cancel a queued one", async () => {
    mode.slowMs = 30;
    const m = make();
    const a = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "a.safetensors" });
    const b = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "b.safetensors" });
    const c = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "c.safetensors" });
    expect([m.get(a.id)!.status, m.get(b.id)!.status, m.get(c.id)!.status]).toEqual(["downloading", "queued", "queued"]);
    expect(m.cancel(b.id).status).toBe("cancelled");
    mode.slowMs = 0;
    m.cancel(a.id, { discard: true });
    expect((await settle(m, c.id)).status).toBe("done");
  });

  it("rejects unknown ids, cancelling finished jobs, and dismissing live ones", async () => {
    const m = make();
    expect(() => m.cancel("nope")).toThrow(/unknown download/);
    const job = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "f.safetensors" });
    await settle(m, job.id);
    expect(() => m.cancel(job.id)).toThrow(/already finished/);
    m.dismiss(job.id);
    expect(m.get(job.id)).toBeUndefined();
    mode.slowMs = 50;
    const live = await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "g.safetensors" });
    expect(() => m.dismiss(live.id)).toThrow(/cancel it first/);
    m.cancel(live.id, { discard: true });
    await settle(m, live.id);
  });

  it("aborts a stalled download and keeps it resumable", async () => {
    mode.slowMs = 400; // slower than the stall timeout below
    const m = make({ stallMs: 150 });
    const done = await settle(m, (await m.start({ store: "comfy", folder: "vae", repo: "a/b", file: "s.safetensors" })).id, 8000);
    expect(done.status).toBe("error");
    expect(done.error).toMatch(/stalled/);
  });
});

describe("assertAllowedUrl", () => {
  const hosts = ["huggingface.co", "hf.co"];
  const ok = (u: string, insecure = false) => assertAllowedUrl(new URL(u), hosts, insecure);
  it("allows the hosts, their subdomains and the CDN names", () => {
    expect(() => ok("https://huggingface.co/a/b/resolve/main/x")).not.toThrow();
    expect(() => ok("https://cdn-lfs.huggingface.co/x")).not.toThrow();
    expect(() => ok("https://cas-bridge.xethub.hf.co/x")).not.toThrow();
    expect(() => ok("https://HuggingFace.co:443/x")).not.toThrow();
  });
  it.each([
    "https://evilhuggingface.co/x",
    "https://huggingface.co.evil.com/x",
    "https://hf.co@evil.com/x",
    "https://user:pw@huggingface.co/x",
    "https://huggingface.co:8443/x",
    "http://huggingface.co/x",
    "ftp://huggingface.co/x",
    "file:///etc/passwd",
    "https://169.254.169.254/latest",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://10.0.0.5/x",
  ])("blocks %s", (u) => {
    expect(() => ok(u)).toThrow(/blocked/);
  });
  it("only allows plain http when insecure mode is on (tests and the demo)", () => {
    expect(() => ok("http://huggingface.co/x", true)).not.toThrow();
    expect(() => ok("http://evil.com/x", true)).toThrow(/blocked/);
  });
});

describe("split GGUF downloads", () => {
  const req = { store: "comfy", folder: "vae", repo: "a/b", file: "sub/m-00001-of-00003.gguf" };

  it("downloads every part as one group, in order", async () => {
    const m = make();
    const first = await m.start(req);
    expect(first).toMatchObject({ part: 1, parts: 3, path: "vae/m-00001-of-00003.gguf" });
    expect(first.group).toBeTruthy();
    const jobs = m.list().filter((j) => j.group === first.group);
    expect(jobs.map((j) => j.part).sort()).toEqual([1, 2, 3]);
    expect(jobs.every((j) => j.file.startsWith("sub/"))).toBe(true);
    for (const j of jobs) expect((await settle(m, j.id)).status).toBe("done");
    for (const n of ["00001", "00002", "00003"]) expect(existsSync(join(root, `vae/m-${n}-of-00003.gguf`))).toBe(true);
    expect(seen.filter((x) => x.url.includes("/resolve/")).map((x) => x.url)).toEqual([1, 2, 3].map((n) => `/a/b/resolve/main/sub/m-0000${n}-of-00003.gguf`));
  });

  it("fetches only the missing parts and refuses when nothing is missing", async () => {
    mkdirSync(join(root, "vae"));
    writeFileSync(join(root, "vae/m-00001-of-00003.gguf"), "x");
    const m = make();
    await m.start(req);
    expect(m.list().map((j) => j.part).sort()).toEqual([2, 3]);
    for (const j of m.list()) await settle(m, j.id);
    await expect(m.start(req)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("cancels and dismisses the whole group by its id", async () => {
    mode.slowMs = 50;
    const m = make();
    const { group } = await m.start(req);
    await new Promise((r) => setTimeout(r, 100));
    m.cancel(group!);
    await new Promise((r) => setTimeout(r, 100));
    expect(m.list().map((j) => j.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(m.get(group!)).toBeTruthy();
    m.dismiss(group!);
    expect(m.list()).toEqual([]);
  });

  it("drops the remaining parts when one fails", async () => {
    mode.status = 500;
    const m = make();
    const { group } = await m.start(req);
    for (let i = 0; i < 100 && m.list().some((j) => j.status === "queued" || j.status === "downloading"); i++) await new Promise((r) => setTimeout(r, 20));
    const byPart = m.list().sort((a, b) => a.part! - b.part!);
    expect(byPart.map((j) => j.status)).toEqual(["error", "cancelled", "cancelled"]);
    expect(byPart[1]!.error).toMatch(/part 1 of 3 failed/);
    expect(group).toBeTruthy();
  });
});
