import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** Append only: a shipped migration is never edited. Each step of the auth work adds its own. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "settings",
    sql: `CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;`,
  },
];

export type Row = Record<string, unknown>;

/** A thin wrapper over node:sqlite so the rest of the code never touches the driver (swappable for better-sqlite3). */
export class AuthDb {
  private constructor(readonly raw: DatabaseSync) {}

  static open(path: string, migrations: Migration[] = MIGRATIONS): AuthDb {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;");
    const db = new AuthDb(raw);
    db.migrate(migrations);
    if (path !== ":memory:" && existsSync(path)) chmodSync(path, 0o600);
    return db;
  }

  private migrate(migrations: Migration[]): void {
    const current = (this.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
      if (m.version <= current) continue;
      this.transaction(() => {
        this.raw.exec(m.sql);
        this.raw.exec(`PRAGMA user_version = ${m.version}`);
      });
    }
  }

  get version(): number {
    return (this.raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T extends Row = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T extends Row = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  /** BEGIN IMMEDIATE takes the write lock up front, so two writers (server and CLI) never interleave a read-modify-write. */
  transaction<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }

  getSetting(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  }

  setSetting(key: string, value: string): void {
    this.run("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  close(): void {
    this.raw.close();
  }
}
