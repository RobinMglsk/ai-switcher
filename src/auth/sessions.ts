import type { AuthDb } from "./db.js";
import { randomToken, sha256Hex } from "./crypto.js";
import type { Role } from "./permissions.js";

export interface SessionPolicy {
  idleMs: number;
  absoluteMs: number;
  stepUpMs: number;
}
export const DEFAULT_SESSION_POLICY: SessionPolicy = { idleMs: 8 * 3600_000, absoluteMs: 7 * 24 * 3600_000, stepUpMs: 10 * 60_000 };

export type LoginMethod = "password" | "passkey";

export interface SessionInfo {
  id: number;
  userId: number;
  username: string;
  role: Role;
  method: LoginMethod;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  stepUpUntil: number;
  ip: string | null;
  userAgent: string | null;
}

interface Joined {
  id: number;
  user_id: number;
  username: string;
  role: Role;
  disabled: number;
  method: LoginMethod;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  step_up_until: number;
  ip: string | null;
  user_agent: string | null;
  revoked_at: number | null;
}

const TOUCH_EVERY_MS = 60_000;

const toInfo = (r: Joined): SessionInfo => ({
  id: r.id, userId: r.user_id, username: r.username, role: r.role, method: r.method, createdAt: r.created_at,
  lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, stepUpUntil: r.step_up_until, ip: r.ip, userAgent: r.user_agent,
});

/** Server-side sessions. The cookie holds a random token; only its hash is stored, so a leaked database cannot be replayed. */
export class SessionStore {
  constructor(
    private readonly db: AuthDb,
    readonly policy: SessionPolicy = DEFAULT_SESSION_POLICY,
    private readonly now: () => number = Date.now,
  ) {}

  /** A login is a fresh authentication, so the new session starts out stepped up. */
  create(userId: number, method: LoginMethod, ip: string | null, userAgent: string | null): { token: string; id: number; expiresAt: number } {
    const token = randomToken(32);
    const t = this.now();
    const expiresAt = t + this.policy.absoluteMs;
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO sessions (user_id, token_hash, method, created_at, last_seen_at, expires_at, step_up_until, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      userId, sha256Hex(token), method, t, t, expiresAt, t + this.policy.stepUpMs, ip?.slice(0, 64) ?? null, userAgent?.slice(0, 200) ?? null,
    );
    return { token, id: lastInsertRowid, expiresAt };
  }

  /** The live session for a cookie token, or undefined when it is unknown, revoked, expired, idle too long or its user is disabled. */
  lookup(token: string): SessionInfo | undefined {
    const r = this.db.get<Joined & Record<string, never>>(
      `SELECT s.*, u.username, u.role, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      sha256Hex(token),
    ) as Joined | undefined;
    if (!r || r.revoked_at !== null || r.disabled === 1) return undefined;
    const t = this.now();
    if (t >= r.expires_at || t - r.last_seen_at >= this.policy.idleMs) return undefined;
    if (t - r.last_seen_at >= TOUCH_EVERY_MS) {
      this.db.run("UPDATE sessions SET last_seen_at = ? WHERE id = ?", t, r.id);
      r.last_seen_at = t;
    }
    return toInfo(r);
  }

  markStepUp(id: number): number {
    const until = this.now() + this.policy.stepUpMs;
    this.db.run("UPDATE sessions SET step_up_until = ? WHERE id = ?", until, id);
    return until;
  }

  revoke(id: number): boolean {
    return this.db.run("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", this.now(), id).changes > 0;
  }

  revokeForUser(userId: number, exceptId?: number): number {
    return this.db.run("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?", this.now(), userId, exceptId ?? -1).changes;
  }

  /** Active sessions of a user, newest first. */
  list(userId: number): SessionInfo[] {
    const t = this.now();
    return this.db
      .all<Joined & Record<string, never>>(
        `SELECT s.*, u.username, u.role, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.user_id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND s.last_seen_at > ? ORDER BY s.id DESC`,
        userId, t, t - this.policy.idleMs,
      )
      .map((r) => toInfo(r as unknown as Joined));
  }

  get(id: number): SessionInfo | undefined {
    const r = this.db.get<Joined & Record<string, never>>(`SELECT s.*, u.username, u.role, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`, id) as Joined | undefined;
    return r ? toInfo(r) : undefined;
  }

  /** Housekeeping: forget sessions that ended more than a day ago. */
  prune(): number {
    return this.db.run("DELETE FROM sessions WHERE (expires_at < ? OR revoked_at IS NOT NULL) AND COALESCE(revoked_at, expires_at) < ?", this.now(), this.now() - 24 * 3600_000).changes;
  }
}
