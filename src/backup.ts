import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import type { AuthDb } from "./auth/db.js";

export interface BackupSources {
  db: AuthDb;
  /** The master key. It is always part of the backup: without it the one-time-code secrets in auth.db cannot be read */
  keyPath: string;
  /** The llama.cpp preset file (models.ini), when presets are configured */
  presetsFile?: string;
}

export interface BackupResult {
  /** A gzipped tar archive */
  data: Buffer;
  filename: string;
  files: { name: string; bytes: number; sha256: string }[];
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A consistent copy of a live WAL-mode database: VACUUM INTO reads one snapshot, so a plain file copy's torn pages cannot happen. */
export function snapshotDatabase(db: AuthDb): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "aisw-backup-"));
  const copy = join(dir, "auth.db");
  try {
    db.raw.prepare("VACUUM INTO ?").run(copy);
    const check = new DatabaseSync(copy, { readOnly: true });
    try {
      const rows = check.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
      if (rows.length !== 1 || rows[0]!.integrity_check !== "ok") throw new Error("the database copy failed its integrity check, no backup was made");
    } finally {
      check.close();
    }
    return readFileSync(copy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A minimal ustar writer: regular files only, names under 100 bytes. */
function tar(entries: { name: string; data: Buffer }[], mtime: number): Buffer {
  const parts: Buffer[] = [];
  for (const { name, data } of entries) {
    if (Buffer.byteLength(name) > 100) throw new Error(`name too long for tar: ${name}`);
    const h = Buffer.alloc(512);
    h.write(name, 0, "utf8");
    h.write("0000600\0", 100); // mode
    h.write("0000000\0", 108); // uid
    h.write("0000000\0", 116); // gid
    h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    h.write(Math.floor(mtime / 1000).toString(8).padStart(11, "0") + "\0", 136);
    h.write("        ", 148); // checksum placeholder: eight spaces
    h.write("0", 156); // regular file
    h.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const byte of h) sum += byte;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024)); // end of archive
  return Buffer.concat(parts);
}

/** auth.db and secret.key (and the presets) in one archive, taken at one moment. */
export function createBackup(src: BackupSources, now = Date.now()): BackupResult {
  if (!existsSync(src.keyPath)) throw new Error(`${src.keyPath} does not exist: a backup of auth.db without its key is useless`);
  const entries: { name: string; data: Buffer }[] = [
    { name: "auth.db", data: snapshotDatabase(src.db) },
    { name: "secret.key", data: readFileSync(src.keyPath) },
  ];
  if (src.presetsFile && existsSync(src.presetsFile)) entries.push({ name: "models.ini", data: readFileSync(src.presetsFile) });
  const files = entries.map((e) => ({ name: e.name, bytes: e.data.length, sha256: sha256(e.data) }));
  const manifest = Buffer.from(JSON.stringify({ createdAt: new Date(now).toISOString(), schemaVersion: src.db.version, files }, null, 2) + "\n");
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return { data: gzipSync(tar([...entries, { name: "MANIFEST.json", data: manifest }], now)), filename: `ai-switch-backup-${stamp}.tar.gz`, files };
}
