import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { groupRepoFiles, HfClient, quantOf } from "../../src/models/hf.js";
import { parseSplit, splitSiblings } from "../../src/models/paths.js";

const file = (path: string, size: number) => ({ type: "file", path, size, lfs: { size } });

describe("split names", () => {
  it("parses and expands -0000N-of-0000M", () => {
    expect(parseSplit("gpt-oss-120b-mxfp4-00002-of-00003.gguf")).toEqual({ prefix: "gpt-oss-120b-mxfp4", index: 2, total: 3, ext: ".gguf" });
    expect(splitSiblings("m-00002-of-00003.gguf")).toEqual(["m-00001-of-00003.gguf", "m-00002-of-00003.gguf", "m-00003-of-00003.gguf"]);
    expect(splitSiblings("m-Q4_K_M.gguf")).toBeNull();
    expect(parseSplit("m-00004-of-00003.gguf")).toBeNull();
    expect(parseSplit("m-00001-of-00001.gguf")).toBeNull();
    expect(parseSplit("m-00001-of-99999.gguf")).toBeNull();
  });
  it("finds the quant", () => {
    expect(quantOf("Qwen3-8B-Q4_K_M.gguf")).toBe("Q4_K_M");
    expect(quantOf("model-UD-IQ2_XXS.gguf")).toBe("UD-IQ2_XXS");
    expect(quantOf("gpt-oss-120b-mxfp4")).toBe("MXFP4");
    expect(quantOf("model-BF16.gguf")).toBe("BF16");
    expect(quantOf("model.gguf")).toBeNull();
  });
});

describe("groupRepoFiles", () => {
  it("merges split parts into one entry with the summed size", () => {
    const out = groupRepoFiles(
      [file("README.md", 5), file("Q4/m-Q4_K_M-00002-of-00002.gguf", 30), file("Q4/m-Q4_K_M-00001-of-00002.gguf", 40), file("m-Q8_0.gguf", 100), { type: "directory", path: "Q4" }],
      [".gguf"],
    );
    expect(out.map((f) => f.name)).toEqual(["m-Q8_0.gguf", "Q4/m-Q4_K_M.gguf (2 parts)"]);
    expect(out[1]).toMatchObject({ file: "Q4/m-Q4_K_M-00001-of-00002.gguf", files: ["Q4/m-Q4_K_M-00001-of-00002.gguf", "Q4/m-Q4_K_M-00002-of-00002.gguf"], sizeBytes: 70, parts: 2, quant: "Q4_K_M", incomplete: false });
    expect(out[0]).toMatchObject({ sizeBytes: 100, parts: 1, quant: "Q8_0" });
  });
  it("flags a split with missing parts", () => {
    const [g] = groupRepoFiles([file("m-00001-of-00003.gguf", 1), file("m-00003-of-00003.gguf", 1)], [".gguf"]);
    expect(g!.incomplete).toBe(true);
  });
});

describe("HfClient", () => {
  let server: http.Server;
  let base: string;
  const seen: { url: string; auth?: string }[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization });
      const url = new URL(req.url ?? "", "http://x");
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/api/models") return void res.end(JSON.stringify([{ id: "a/b-GGUF", downloads: 5, likes: 1, lastModified: "2026-01-01" }, { id: "bad id" }]));
      if (url.pathname === "/api/models/a/b-GGUF/tree/main") {
        if (!url.searchParams.get("cursor")) return void res.writeHead(200, { link: `<${base}/api/models/a/b-GGUF/tree/main?recursive=true&cursor=2>; rel="next"` }).end(JSON.stringify([file("x-00001-of-00002.gguf", 1)]));
        return void res.end(JSON.stringify([file("x-00002-of-00002.gguf", 2)]));
      }
      if (url.pathname.startsWith("/api/models/gone")) return void res.writeHead(404).end("{}");
      res.writeHead(404).end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  const client = (token?: string) => new HfClient({ baseUrl: base, hosts: ["127.0.0.1"], allowInsecure: true, getToken: () => token });

  it("searches, filters GGUF and drops malformed ids", async () => {
    const hits = await client("tok").search("b gguf");
    expect(hits).toEqual([{ repo: "a/b-GGUF", downloads: 5, likes: 1, updatedAt: "2026-01-01", gated: false }]);
    const last = seen.at(-1)!;
    expect(last.url).toContain("filter=gguf");
    expect(last.url).toContain("sort=downloads");
    expect(last.auth).toBe("Bearer tok");
    await client().search("b", { gguf: false });
    expect(seen.at(-1)!.url).not.toContain("filter=");
  });
  it("follows pagination and groups the parts", async () => {
    const files = await client().files("a/b-GGUF", [".gguf"]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ parts: 2, sizeBytes: 3, incomplete: false });
  });
  it("validates input and maps errors", async () => {
    await expect(client().search("  ")).rejects.toMatchObject({ statusCode: 400 });
    await expect(client().files("nope", [".gguf"])).rejects.toMatchObject({ statusCode: 400 });
    await expect(client().files("a/b", [".gguf"], "../x")).rejects.toMatchObject({ statusCode: 400 });
    await expect(client().files("gone/repo", [".gguf"])).rejects.toMatchObject({ statusCode: 404 });
  });
  it("refuses a host outside the allow-list", async () => {
    const c = new HfClient({ baseUrl: base, hosts: ["huggingface.co"], allowInsecure: true, getToken: () => "t" });
    await expect(c.search("x")).rejects.toMatchObject({ statusCode: 502 });
  });
});
