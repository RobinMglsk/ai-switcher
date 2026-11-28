import { AppError } from "../service.js";
import { randomToken } from "./crypto.js";
import type { AuthDb } from "./db.js";
import { isRole, type Role } from "./permissions.js";

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export interface User {
  id: number;
  username: string;
  displayName: string | null;
  role: Role;
  disabled: boolean;
  hasPassword: boolean;
  hasTotp: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}

/** The raw row, with the secrets. Never sent to a client. */
export interface UserRow {
  id: number;
  username: string;
  display_name: string | null;
  role: Role;
  disabled: number;
  password_hash: string | null;
  totp_secret_enc: string | null;
  totp_last_step: number;
  failed_count: number;
  locked_until: number;
  created_at: number;
  last_login_at: number | null;
  webauthn_handle: string | null;
}

export interface LockoutPolicy {
  /** Consecutive failures before the account locks */
  maxFailures: number;
  /** First lock, in seconds; doubles with every further failure */
  baseSeconds: number;
  maxSeconds: number;
}
export const DEFAULT_LOCKOUT: LockoutPolicy = { maxFailures: 5, baseSeconds: 30, maxSeconds: 15 * 60 };

const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  displayName: r.display_name,
  role: r.role,
  disabled: r.disabled === 1,
  hasPassword: r.password_hash !== null,
  hasTotp: r.totp_secret_enc !== null,
  createdAt: r.created_at,
  lastLoginAt: r.last_login_at,
});

export function validateUsername(name: unknown): string {
  if (typeof name !== "string") throw new AppError("username is required", 400);
  const n = name.trim().toLowerCase();
  if (!USERNAME_RE.test(n)) throw new AppError("username must be 3 to 32 characters: lowercase letters, digits, . _ -", 400);
  return n;
}

export class UserStore {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
    readonly lockout: LockoutPolicy = DEFAULT_LOCKOUT,
  ) {}

  create(input: { username: string; role: Role; displayName?: string | null }): User {
    const username = validateUsername(input.username);
    if (!isRole(input.role)) throw new AppError("unknown role", 400);
    if (this.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO users (username, display_name, role, created_at) VALUES (?, ?, ?, ?)",
      username, input.displayName?.slice(0, 80) ?? null, input.role, this.now(),
    );
    return toUser(this.row(lastInsertRowid)!);
  }

  row(id: number): UserRow | undefined {
    return this.db.get<UserRow & Record<string, never>>("SELECT * FROM users WHERE id = ?", id) as UserRow | undefined;
  }
  rowByUsername(username: string): UserRow | undefined {
    return this.db.get<UserRow & Record<string, never>>("SELECT * FROM users WHERE username = ?", username.trim().toLowerCase()) as UserRow | undefined;
  }
  get(id: number): User | undefined {
    const r = this.row(id);
    return r ? toUser(r) : undefined;
  }
  list(): User[] {
    return this.db.all<UserRow & Record<string, never>>("SELECT * FROM users ORDER BY username").map((r) => toUser(r as unknown as UserRow));
  }
  count(): number {
    return Number(this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users")?.c ?? 0);
  }
  enabledAdmins(): number {
    return Number(this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled = 0")?.c ?? 0);
  }

  setRole(id: number, role: Role): void {
    if (!isRole(role)) throw new AppError("unknown role", 400);
    this.db.run("UPDATE users SET role = ? WHERE id = ?", role, id);
  }
  setDisabled(id: number, disabled: boolean): void {
    this.db.run("UPDATE users SET disabled = ? WHERE id = ?", disabled ? 1 : 0, id);
  }
  remove(id: number): void {
    this.db.run("DELETE FROM users WHERE id = ?", id);
  }
  setPasswordHash(id: number, hash: string): void {
    this.db.run("UPDATE users SET password_hash = ? WHERE id = ?", hash, id);
  }
  setTotp(id: number, secretEnc: string): void {
    this.db.run("UPDATE users SET totp_secret_enc = ?, totp_last_step = 0 WHERE id = ?", secretEnc, id);
  }
  /** Back to a blank account that must enroll again (admin reset): password, one-time codes, recovery codes and passkeys. */
  clearCredentials(id: number): void {
    this.db.run("UPDATE users SET password_hash = NULL, totp_secret_enc = NULL, totp_last_step = 0, failed_count = 0, locked_until = 0 WHERE id = ?", id);
    this.db.run("DELETE FROM recovery_codes WHERE user_id = ?", id);
    this.db.run("DELETE FROM credentials WHERE user_id = ?", id);
    this.db.run("DELETE FROM pending_password WHERE user_id = ?", id);
  }

  /** The stable, random handle the authenticator stores for this person (the WebAuthn "user.id"). Created on first use. */
  webauthnHandle(id: number): string {
    const row = this.row(id);
    if (!row) throw new AppError("no such user", 404);
    if (row.webauthn_handle) return row.webauthn_handle;
    const handle = randomToken(32);
    this.db.run("UPDATE users SET webauthn_handle = ? WHERE id = ? AND webauthn_handle IS NULL", handle, id);
    return this.row(id)!.webauthn_handle!;
  }

  setWebauthnHandle(id: number, handle: string): void {
    this.db.run("UPDATE users SET webauthn_handle = ? WHERE id = ? AND webauthn_handle IS NULL", handle, id);
  }

  isLocked(row: UserRow): boolean {
    return row.locked_until > this.now();
  }

  /** Counts a failed attempt and locks with exponential back-off once the limit is reached. */
  recordFailure(id: number): { failedCount: number; lockedUntil: number } {
    return this.db.transaction(() => {
      const r = this.row(id);
      if (!r) return { failedCount: 0, lockedUntil: 0 };
      const failedCount = r.failed_count + 1;
      let lockedUntil = r.locked_until;
      if (failedCount >= this.lockout.maxFailures) {
        const seconds = Math.min(this.lockout.baseSeconds * 2 ** (failedCount - this.lockout.maxFailures), this.lockout.maxSeconds);
        lockedUntil = this.now() + seconds * 1000;
      }
      this.db.run("UPDATE users SET failed_count = ?, locked_until = ? WHERE id = ?", failedCount, lockedUntil, id);
      return { failedCount, lockedUntil };
    });
  }

  /** Takes a one-time-code step for good. Two sign-ins racing with the same code: only the first gets it. */
  claimStep(id: number, step: number): boolean {
    return this.db.run("UPDATE users SET totp_last_step = ? WHERE id = ? AND COALESCE(totp_last_step, -1) < ?", step, id, step).changes === 1;
  }

  recordSuccess(id: number, totpStep: number | null): void {
    this.db.run(
      "UPDATE users SET failed_count = 0, locked_until = 0, last_login_at = ?, totp_last_step = CASE WHEN ? IS NULL THEN totp_last_step ELSE ? END WHERE id = ?",
      this.now(), totpStep, totpStep, id,
    );
  }
}
