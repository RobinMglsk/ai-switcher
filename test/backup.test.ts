import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../src/auth/audit.js";
import { AuthDb } from "../src/auth/db.js";
import { createBackup } from "../src/backup.js";
import { run } from "../src/cli.js";
import { testConfig } from "./helpers.js";

let dir: string;
const lines: string[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aisw-backup-test-")); lines.length = 0; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function extract(archive: Buffer): string {
  const where = join(dir, "x");
  mkdirSync(where);
  writeFileSync(join(dir, "b.tar.gz"), archive);
  execFileSync("tar", ["-xzf", join(dir, "b.tar.gz"), "-C", where]);
  return where;
}
function seeded(): { db: AuthDb; key: string; ini: string } {
  const db = AuthDb.open(join(dir, "auth.db"));
  const log = new AuditLog(db);
  for (let i = 0; i < 20; i++) log.record({ actor: { kind: "cli", id: null, name: "t" }, action: `seed.${i}`, outcome: "allowed" });
  const key = join(dir, "secret.key");
  const ini = join(dir, "models.ini");
  writeFileSync(key, "A".repeat(43) + "\n");
  writeFileSync(ini, "[*]\nflash-attn = on\n");
  return { db, key, ini };
}

describe("createBackup", () => {
  it("bundles the database, the key and the presets with a manifest of checksums", () => {
    const { db, key, ini } = seeded();
    const b = createBackup({ db, keyPath: key, presetsFile: ini }, Date.UTC(2026, 10, 28, 12, 0, 5));
    expect(b.filename).toBe("ai-switch-backup-20261128T120005Z.tar.gz");
    const out = extract(b.data);
    expect(readFileSync(join(out, "secret.key"), "utf8")).toBe("A".repeat(43) + "\n");
    expect(readFileSync(join(out, "models.ini"), "utf8")).toContain("flash-attn");
    const manifest = JSON.parse(readFileSync(join(out, "MANIFEST.json"), "utf8"));
    expect(manifest.schemaVersion).toBe(db.version);
    expect(manifest.files.map((f: { name: string }) => f.name)).toEqual(["auth.db", "secret.key", "models.ini"]);
    for (const f of manifest.files) expect(createHash("sha256").update(readFileSync(join(out, f.name))).digest("hex")).toBe(f.sha256);
    db.close();
  });

  it("copies a live WAL database without the -wal file: recent writes are in the snapshot", () => {
    const { db, key } = seeded();
    expect(existsSync(join(dir, "auth.db-wal"))).toBe(true);
    const out = extract(createBackup({ db, keyPath: key }).data);
    expect(existsSync(join(out, "auth.db-wal"))).toBe(false);
    const copy = new DatabaseSync(join(out, "auth.db"), { readOnly: true });
    expect(copy.prepare("SELECT COUNT(*) AS n FROM audit_events").get()).toEqual({ n: 20 });
    expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    copy.close();
    // the audit chain of the copy verifies, so restoring it keeps the log trustworthy
    const restored = AuthDb.open(join(out, "auth.db"));
    expect(new AuditLog(restored).verify({}).ok).toBe(true);
    restored.close();
    db.close();
  });

  it("leaves models.ini out when there is none, and refuses without the key", () => {
    const { db, key } = seeded();
    const out = extract(createBackup({ db, keyPath: key, presetsFile: join(dir, "nope.ini") }).data);
    expect(existsSync(join(out, "models.ini"))).toBe(false);
    expect(() => createBackup({ db, keyPath: join(dir, "missing.key") })).toThrow(/without its key is useless/);
    db.close();
  });
});

describe("cli backup", () => {
  it("writes a private archive, audits it and prints where", () => {
    const { db, key } = seeded();
    db.close();
    const cfg = join(dir, "config.json");
    writeFileSync(cfg, JSON.stringify({ ...testConfig, auth: { dataDir: dir } }));
    expect(run(["backup"], cfg, (l) => lines.push(l))).toBe(0);
    const file = /backup written: (\S+)/.exec(lines.join("\n"))![1]!;
    expect(file.startsWith(join(dir, "backups"))).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(key, "utf8")).toContain("AAAA");
    const reopened = AuthDb.open(join(dir, "auth.db"));
    expect(new AuditLog(reopened).list({ action: "backup.create" })[0]).toMatchObject({ actor: { kind: "cli" } });
    reopened.close();
  });

  it("fails clearly when there is no key yet", () => {
    const db = AuthDb.open(join(dir, "auth.db"));
    db.close();
    const cfg = join(dir, "config.json");
    writeFileSync(cfg, JSON.stringify({ ...testConfig, auth: { dataDir: dir } }));
    expect(() => run(["backup"], cfg, (l) => lines.push(l))).toThrow(/without its key/);
  });
});
