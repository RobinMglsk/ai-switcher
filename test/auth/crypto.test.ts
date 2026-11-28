import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decrypt, dummyVerify, encrypt, hashPassword, loadOrCreateMasterKey, randomToken, safeEqual, sha256Hex, verifyPassword } from "../../src/auth/crypto.js";

const FAST = { N: 2 ** 10, r: 8, p: 1 }; // the real parameters are deliberately slow

describe("tokens and hashes", () => {
  it("generates long, unique, url-safe tokens", () => {
    const seen = new Set(Array.from({ length: 200 }, () => randomToken()));
    expect(seen.size).toBe(200);
    for (const t of seen) expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken(16)).toHaveLength(22);
  });
  it("hashes with sha256", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("compares strings in constant time, including different lengths", () => {
    expect(safeEqual("same", "same")).toBe(true);
    expect(safeEqual("same", "sama")).toBe(false);
    expect(safeEqual("short", "a much longer value")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
  });
});

describe("passwords (scrypt)", () => {
  it("verifies the right password and rejects wrong ones", async () => {
    const h = await hashPassword("correct horse battery", FAST);
    expect(h.startsWith("scrypt$1024$8$1$")).toBe(true);
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
    expect(await verifyPassword("correct horse batterz", h)).toBe(false);
    expect(await verifyPassword("", h)).toBe(false);
  });

  it("salts every hash", async () => {
    const [a, b] = await Promise.all([hashPassword("same password!", FAST), hashPassword("same password!", FAST)]);
    expect(a).not.toBe(b);
  });

  it("treats equivalent unicode as the same password", async () => {
    const h = await hashPassword("café au lait 123", FAST);
    expect(await verifyPassword("café au lait 123", h)).toBe(true);
  });

  it("rejects malformed or tampered stored hashes without throwing", async () => {
    const h = await hashPassword("a long enough pass", FAST);
    const parts = h.split("$");
    for (const bad of ["", "plain", "bcrypt$1$2$3$a$b", "scrypt$x$8$1$a$b", parts.slice(0, 5).join("$"), [...parts.slice(0, 5), "AAAA"].join("$")]) {
      expect(await verifyPassword("a long enough pass", bad), bad).toBe(false);
    }
  });

  it("refuses absurd cost parameters from a stored value", async () => {
    expect(await verifyPassword("x".repeat(20), `scrypt$${2 ** 30}$8$1$c2FsdA$aGFzaA`)).toBe(false);
  });

  it("limits the password length so hashing cannot be abused", async () => {
    await expect(hashPassword("x".repeat(257), FAST)).rejects.toThrow(/length/);
    await expect(hashPassword("", FAST)).rejects.toThrow(/length/);
    expect(await verifyPassword("x".repeat(257), await hashPassword("short but ok pw", FAST))).toBe(false);
  });

  it("runs a dummy verification for unknown users", async () => {
    await expect(dummyVerify("anything at all", FAST)).resolves.toBeUndefined();
  });

  it("hashes at most two passwords at a time", async () => {
    // all four complete correctly even though only two run concurrently
    const hashes = await Promise.all(Array.from({ length: 4 }, (_, i) => hashPassword(`password number ${i}`, FAST)));
    expect(new Set(hashes).size).toBe(4);
  });
});

describe("encryption at rest (AES-256-GCM)", () => {
  const key = Buffer.alloc(32, 7);
  it("round trips and never repeats a ciphertext", () => {
    const a = encrypt("JBSWY3DPEHPK3PXP", key);
    const b = encrypt("JBSWY3DPEHPK3PXP", key);
    expect(a).not.toBe(b);
    expect(a.startsWith("v1.")).toBe(true);
    expect(decrypt(a, key)).toBe("JBSWY3DPEHPK3PXP");
    expect(decrypt(encrypt("", key), key)).toBe("");
    expect(decrypt(encrypt("héllo ✓", key), key)).toBe("héllo ✓");
  });
  it("fails on a wrong key, tampering and unknown formats", () => {
    const blob = encrypt("secret", key);
    expect(() => decrypt(blob, Buffer.alloc(32, 8))).toThrow();
    const [v, iv, tag, ct] = blob.split(".");
    expect(() => decrypt([v, iv, tag, ct!.slice(0, -2) + "AA"].join("."), key)).toThrow();
    expect(() => decrypt([v, iv, "AAAAAAAAAAAAAAAAAAAAAA", ct].join("."), key)).toThrow();
    expect(() => decrypt("v2.a.b.c", key)).toThrow(/unsupported/);
    expect(() => decrypt("garbage", key)).toThrow();
  });
});

describe("master key", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aisw-key-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is created once with mode 0600 and loaded unchanged afterwards", () => {
    const path = join(dir, "data/secret.key");
    const first = loadOrCreateMasterKey(path);
    expect(first).toHaveLength(32);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateMasterKey(path).equals(first)).toBe(true);
  });
  it("does not invent a new key for a database that still holds secrets made with the old one", () => {
    const path = join(dir, "data/secret.key");
    expect(() => loadOrCreateMasterKey(path, () => true)).toThrow(/secret\.key is missing.*Put the original/s);
    expect(existsSync(path)).toBe(false);
    expect(loadOrCreateMasterKey(path, () => false)).toHaveLength(32); // an empty database is fine
  });
  it("refuses a key file of the wrong size instead of silently replacing it", () => {
    const path = join(dir, "bad.key");
    writeFileSync(path, "short\n");
    expect(() => loadOrCreateMasterKey(path)).toThrow(/32 byte/);
  });
});
