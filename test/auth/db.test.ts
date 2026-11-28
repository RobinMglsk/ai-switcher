import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthDb, MIGRATIONS, type Migration } from "../../src/auth/db.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aisw-db-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("AuthDb", () => {
  it("applies the migrations and records the version", () => {
    const db = AuthDb.open(":memory:");
    expect(db.version).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
    expect(db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'")).toHaveLength(1);
    db.close();
  });

  it("knows whether anything depends on the master key", () => {
    const db = AuthDb.open(":memory:");
    expect(db.holdsMasterKeySecrets()).toBe(false);
    db.run("INSERT INTO users (username, role, created_at) VALUES ('a', 'viewer', 1)");
    expect(db.holdsMasterKeySecrets()).toBe(false); // a person with a passkey only needs no key
    db.run("UPDATE users SET totp_secret_enc = 'v1.a.b.c'");
    expect(db.holdsMasterKeySecrets()).toBe(true);
    db.close();
  });

  it("creates the file with mode 0600 in WAL mode with foreign keys on", () => {
    const path = join(dir, "nested/auth.db");
    const db = AuthDb.open(path);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    db.close();
  });

  it("is idempotent: reopening keeps the data and does not re-run migrations", () => {
    const path = join(dir, "auth.db");
    const a = AuthDb.open(path);
    a.setSetting("k", "v1");
    a.close();
    const b = AuthDb.open(path);
    expect(b.getSetting("k")).toBe("v1");
    b.close();
  });

  it("runs only the migrations newer than the stored version, in order", () => {
    const path = join(dir, "auth.db");
    const m1: Migration = { version: 1, name: "a", sql: "CREATE TABLE a (x INTEGER) STRICT;" };
    const m2: Migration = { version: 2, name: "b", sql: "CREATE TABLE b (x INTEGER) STRICT;" };
    const first = AuthDb.open(path, [m1]);
    expect(first.version).toBe(1);
    first.close();
    const second = AuthDb.open(path, [m2, m1]); // given out of order
    expect(second.version).toBe(2);
    expect(second.all("SELECT name FROM sqlite_master WHERE name IN ('a','b') ORDER BY name").map((r) => r.name)).toEqual(["a", "b"]);
    second.close();
  });

  it("rolls a failing migration back completely", () => {
    const bad: Migration = { version: 1, name: "bad", sql: "CREATE TABLE ok (x INTEGER); CREATE TABLE ok (y INTEGER);" };
    expect(() => AuthDb.open(":memory:", [bad])).toThrow();
    const path = join(dir, "auth.db");
    expect(() => AuthDb.open(path, [bad])).toThrow();
    const check = AuthDb.open(path, []);
    expect(check.version).toBe(0);
    expect(check.all("SELECT name FROM sqlite_master WHERE name = 'ok'")).toEqual([]);
    check.close();
  });

  it("upserts settings", () => {
    const db = AuthDb.open(":memory:");
    expect(db.getSetting("a")).toBeUndefined();
    db.setSetting("a", "1");
    db.setSetting("a", "2");
    expect(db.getSetting("a")).toBe("2");
    db.close();
  });

  it("commits a transaction and rolls it back on error", () => {
    const db = AuthDb.open(":memory:");
    db.transaction(() => db.setSetting("kept", "yes"));
    expect(() => db.transaction(() => { db.setSetting("lost", "no"); throw new Error("boom"); })).toThrow("boom");
    expect(db.getSetting("kept")).toBe("yes");
    expect(db.getSetting("lost")).toBeUndefined();
    db.close();
  });

  it("binds parameters, so values can never inject SQL", () => {
    const db = AuthDb.open(":memory:");
    db.setSetting("x'; DROP TABLE settings; --", "v");
    expect(db.getSetting("x'; DROP TABLE settings; --")).toBe("v");
    expect(db.all("SELECT name FROM sqlite_master WHERE name = 'settings'")).toHaveLength(1);
    db.close();
  });

  it("serialises two connections writing the same file (server and CLI)", () => {
    const path = join(dir, "auth.db");
    const a = AuthDb.open(path);
    const b = AuthDb.open(path);
    for (let i = 0; i < 50; i++) {
      const c = i % 2 ? a : b; // alternate writers; each reads and writes through its own connection
      c.transaction(() => {
        const n = Number(c.getSetting("n") ?? "0") + 1;
        c.setSetting("n", String(n));
      });
    }
    expect(b.getSetting("n")).toBe("50");
    a.close();
    b.close();
  });
});
