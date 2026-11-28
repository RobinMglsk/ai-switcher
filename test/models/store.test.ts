import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelStore } from "../../src/models/store.js";
import { safeSegments } from "../../src/models/paths.js";

let root: string;
let outside: string;
let store: ModelStore;

const write = (rel: string, size = 8) => {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, Buffer.alloc(size, 1));
  return abs;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aisw-store-"));
  outside = mkdtempSync(join(tmpdir(), "aisw-outside-"));
  store = new ModelStore({ id: "t", label: "T", dir: root, extensions: [".gguf", ".safetensors"], folders: ["vae", "loras"] });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("safeSegments", () => {
  it("accepts normal relative paths", () => {
    expect(safeSegments("vae/ae.safetensors")).toEqual(["vae", "ae.safetensors"]);
  });
  it.each(["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a/.", "a\\b", "a\0b", "x/".padEnd(2000, "x")])("rejects %j", (p) => {
    expect(() => safeSegments(p)).toThrow();
  });
});

describe("ModelStore.list", () => {
  it("lists model files with size and group, skips hidden dirs and other files", async () => {
    write("vae/ae.safetensors", 100);
    write("loras/a.safetensors", 50);
    write("x.gguf", 10);
    write("vae/readme.md");
    write(".cache/hidden.gguf");
    write("vae/ae.safetensors.part", 5);
    const files = await store.list();
    expect(files.map((f) => [f.path, f.sizeBytes, f.group, f.partial])).toEqual([
      ["loras/a.safetensors", 50, "loras", false],
      ["vae/ae.safetensors", 100, "vae", false],
      ["vae/ae.safetensors.part", 5, "vae", true],
      ["x.gguf", 10, "", false],
    ]);
  });

  it("includes symlinks that stay inside the store with the target's size, skips escaping and dangling ones", async () => {
    const blob = write("models--org--repo/blobs/abc123", 77);
    mkdirSync(join(root, "models--org--repo/snapshots/rev"), { recursive: true });
    symlinkSync(blob, join(root, "models--org--repo/snapshots/rev/m.gguf"));
    writeFileSync(join(outside, "secret.gguf"), "x".repeat(5));
    symlinkSync(join(outside, "secret.gguf"), join(root, "escape.gguf"));
    symlinkSync(join(root, "missing"), join(root, "dangling.gguf"));
    const files = await store.list();
    expect(files.map((f) => f.path)).toEqual(["models--org--repo/snapshots/rev/m.gguf"]);
    expect(files[0]).toMatchObject({ sizeBytes: 77, link: true });
  });

  it("returns an empty list for a missing directory", async () => {
    expect(await new ModelStore({ id: "n", label: "n", dir: join(root, "nope"), extensions: [".gguf"] }).list()).toEqual([]);
  });
});

describe("ModelStore.delete", () => {
  it("deletes a file and prunes empty folders but keeps fixed type folders and the root", async () => {
    write("vae/ae.safetensors");
    write("repo-a/sub/m.gguf");
    await store.delete("vae/ae.safetensors");
    expect(existsSync(join(root, "vae"))).toBe(true);
    await store.delete("repo-a/sub/m.gguf");
    expect(existsSync(join(root, "repo-a"))).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  it("keeps folders that still contain files", async () => {
    write("g/a.gguf");
    write("g/b.gguf");
    await store.delete("g/a.gguf");
    expect(readdirSync(join(root, "g"))).toEqual(["b.gguf"]);
  });

  it("deletes unfinished downloads", async () => {
    write("vae/x.safetensors.part");
    expect(await store.delete("vae/x.safetensors.part")).toEqual(["vae/x.safetensors.part"]);
  });

  it("refuses non-model files, traversal, directories and missing files", async () => {
    write("notes.txt");
    write("d/a.gguf");
    await expect(store.delete("notes.txt")).rejects.toMatchObject({ statusCode: 400 });
    await expect(store.delete("../etc/x.gguf")).rejects.toMatchObject({ statusCode: 400 });
    await expect(store.delete("/abs.gguf")).rejects.toMatchObject({ statusCode: 400 });
    await expect(store.delete("d.gguf")).rejects.toMatchObject({ statusCode: 404 });
    mkdirSync(join(root, "dir.gguf"));
    await expect(store.delete("dir.gguf")).rejects.toMatchObject({ statusCode: 400 });
    expect(existsSync(join(root, "notes.txt"))).toBe(true);
  });

  it("never follows a symlink out of the store: it removes the link only", async () => {
    const target = join(outside, "keep.gguf");
    writeFileSync(target, "precious");
    symlinkSync(target, join(root, "evil.gguf"));
    await store.delete("evil.gguf");
    expect(existsSync(join(root, "evil.gguf"))).toBe(false);
    expect(existsSync(target)).toBe(true);
  });

  it("refuses to delete through a folder that is a symlink out of the store", async () => {
    const target = join(outside, "secret.gguf");
    writeFileSync(target, "precious");
    symlinkSync(outside, join(root, "linkdir"));
    await expect(store.delete("linkdir/secret.gguf")).rejects.toMatchObject({ statusCode: 400 });
    expect(existsSync(target)).toBe(true);
  });

  it("keeps the real model file when an alias link to it is deleted", async () => {
    const real = write("real.gguf", 5);
    symlinkSync(real, join(root, "alias.gguf"));
    expect(await store.delete("alias.gguf")).toEqual(["alias.gguf"]);
    expect(existsSync(real)).toBe(true);
  });

  it("deletes the blob behind a cache symlink, but not while another link still uses it", async () => {
    const blob = write("models--o--r/blobs/h1", 5);
    mkdirSync(join(root, "models--o--r/snapshots/a"), { recursive: true });
    mkdirSync(join(root, "models--o--r/snapshots/b"), { recursive: true });
    symlinkSync(blob, join(root, "models--o--r/snapshots/a/m.gguf"));
    symlinkSync(blob, join(root, "models--o--r/snapshots/b/m.gguf"));
    const first = await store.delete("models--o--r/snapshots/a/m.gguf");
    expect(first).toEqual(["models--o--r/snapshots/a/m.gguf"]);
    expect(existsSync(blob)).toBe(true);
    const second = await store.delete("models--o--r/snapshots/b/m.gguf");
    expect(second).toHaveLength(2);
    expect(existsSync(blob)).toBe(false);
  });
});
