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
  {
    version: 2,
    name: "audit_events",
    sql: `CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT,
      actor_name TEXT,
      ip TEXT,
      user_agent TEXT,
      action TEXT NOT NULL,
      target TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
      detail TEXT NOT NULL DEFAULT '',
      request_id TEXT,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE INDEX audit_ts ON audit_events (ts);
    CREATE INDEX audit_action ON audit_events (action);
    CREATE INDEX audit_actor ON audit_events (actor_name);
    CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
    CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;`,
  },
  {
    version: 3,
    name: "users_sessions_invites",
    sql: `CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT,
      role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
      disabled INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      totp_secret_enc TEXT,
      totp_last_step INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    ) STRICT;
    CREATE TABLE recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used_at INTEGER
    ) STRICT;
    CREATE INDEX recovery_user ON recovery_codes (user_id);
    CREATE TABLE invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('enroll', 'reset', 'setup')),
      username TEXT,
      role TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
      user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      pending_password_hash TEXT,
      pending_totp_enc TEXT
    ) STRICT;
    CREATE TABLE sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL CHECK (method IN ('password', 'passkey')),
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      step_up_until INTEGER NOT NULL DEFAULT 0,
      ip TEXT,
      user_agent TEXT,
      revoked_at INTEGER
    ) STRICT;
    CREATE INDEX sessions_user ON sessions (user_id);`,
  },
  {
    version: 4,
    name: "passkeys",
    sql: `ALTER TABLE users ADD COLUMN webauthn_handle TEXT;
    CREATE UNIQUE INDEX users_webauthn_handle ON users (webauthn_handle) WHERE webauthn_handle IS NOT NULL;
    CREATE TABLE credentials (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]',
      device_type TEXT NOT NULL,
      backed_up INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE INDEX credentials_user ON credentials (user_id);
    CREATE TABLE webauthn_challenges (
      id TEXT PRIMARY KEY,
      challenge TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login', 'step-up')),
      user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
      invite_id INTEGER REFERENCES invites (id) ON DELETE CASCADE,
      username TEXT,
      handle TEXT,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE pending_password (
      user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
      password_hash TEXT NOT NULL,
      totp_enc TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 5,
    name: "api_tokens",
    sql: `CREATE TABLE api_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      last_used_ip TEXT,
      revoked_at INTEGER
    ) STRICT;
    CREATE INDEX api_tokens_user ON api_tokens (user_id);`,
  },
  {
    version: 6,
    name: "oauth",
    sql: `CREATE TABLE oauth_clients (
      client_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    ) STRICT;
    CREATE TABLE oauth_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      scopes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      last_used_ip TEXT,
      revoked_at INTEGER
    ) STRICT;
    CREATE INDEX oauth_grants_user ON oauth_grants (user_id);
    CREATE TABLE oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL,
      challenge TEXT NOT NULL,
      scopes TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      grant_id INTEGER REFERENCES oauth_grants (id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grant_id INTEGER NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
      access_hash TEXT NOT NULL UNIQUE,
      access_expires_at INTEGER NOT NULL,
      refresh_hash TEXT NOT NULL UNIQUE,
      refresh_expires_at INTEGER NOT NULL,
      refresh_used_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 7,
    name: "api_tokens_disabled",
    sql: `ALTER TABLE api_tokens ADD COLUMN disabled_at INTEGER;`,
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

  /** Whether anything in the database is encrypted with, or keyed by, the master key. */
  holdsMasterKeySecrets(): boolean {
    return this.get("SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM users WHERE totp_secret_enc IS NOT NULL) OR EXISTS (SELECT 1 FROM recovery_codes) OR EXISTS (SELECT 1 FROM pending_password)") !== undefined;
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
