import { randomBytes } from "node:crypto";
import { AppError } from "../service.js";
import type { AuditInput } from "./audit.js";
import { decrypt, dummyVerify, encrypt, hashPassword, hmacHex, verifyPassword, type ScryptParams, DEFAULT_SCRYPT } from "./crypto.js";
import type { AuthDb } from "./db.js";
import type { InviteStore, Invite, InvitePurpose } from "./invites.js";
import type { NewPasskey, PasskeyStore } from "./passkeys.js";
import type { Role } from "./permissions.js";
import { actorOf, type Principal } from "./principal.js";
import type { SessionInfo, SessionStore } from "./sessions.js";
import type { OAuthStore } from "./oauth.js";
import type { TokenStore } from "./tokens.js";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "./totp.js";
import { USERNAME_RE, validateUsername, type User, type UserRow, type UserStore } from "./users.js";

/** Where an audit event goes. `throttled` is for things anyone can trigger (failed sign-ins). */
export interface AuditSink {
  record(input: AuditInput): void;
  throttled(key: string, input: AuditInput): void;
}

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export interface AccountsOptions {
  db: AuthDb;
  users: UserStore;
  sessions: SessionStore;
  tokens?: TokenStore;
  oauth?: OAuthStore;
  invites: InviteStore;
  audit: AuditSink;
  masterKey: Buffer;
  issuer?: string;
  /** Public origin, used to build the links people are sent */
  origin?: string;
  now?: () => number;
  scrypt?: ScryptParams;
  /** Present when passkeys are enabled (they are then counted as a way to sign in) */
  passkeys?: PasskeyStore;
  /** Called when the first administrator finishes enrolling (the legacy shared token then switches itself off) */
  onFirstAdmin?: () => void;
}

export const GENERIC_LOGIN_ERROR = "invalid username, password or code";
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0 o 1 l i
const RECOVERY_COUNT = 10;
const COMMON_PASSWORDS = new Set([
  "password1234", "password12345", "123456789012", "1234567890123", "qwertyuiop12", "qwertyuiopas", "letmein12345", "administrator",
  "iloveyou1234", "welcome12345", "changeme1234", "passwordpassword", "abcdefghijkl", "000000000000", "111111111111", "aaaaaaaaaaaa",
]);

export function validatePassword(password: unknown, username: string): string {
  if (typeof password !== "string") throw new AppError("password is required", 400);
  const p = password.normalize("NFKC");
  if (p.length < 12) throw new AppError("the password must be at least 12 characters", 400);
  if (p.length > 200) throw new AppError("the password is too long (200 characters at most)", 400);
  if (new Set(p).size < 4) throw new AppError("the password is too repetitive", 400);
  const lower = p.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) throw new AppError("that password is too common", 400);
  if (username && lower.includes(username.toLowerCase())) throw new AppError("the password must not contain the username", 400);
  return p;
}

const normalizeRecovery = (code: string): string => code.toLowerCase().replace(/[\s-]/g, "");

function newRecoveryCode(): string {
  const bytes = randomBytes(10);
  const chars = Array.from(bytes, (b) => RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length]!).join("");
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

export interface LoginResult {
  user: User;
  session: { token: string; id: number; expiresAt: number };
  usedRecoveryCode: boolean;
  recoveryCodesLeft: number;
}

export interface EnrollStart {
  username: string;
  secret: string;
  otpauthUrl: string;
}

export interface EnrollWithPasskey {
  user: User;
  session: { token: string; id: number; expiresAt: number };
}

export interface EnrollFinish {
  user: User;
  session: { token: string; id: number; expiresAt: number };
  recoveryCodes: string[];
}

/** Passwords + TOTP, recovery codes, enrollment, step-up and user administration. Always both factors, never one alone. */
export class AccountService {
  private readonly now: () => number;
  private readonly scrypt: ScryptParams;
  private readonly issuer: string;

  constructor(private readonly o: AccountsOptions) {
    this.now = o.now ?? Date.now;
    this.scrypt = o.scrypt ?? DEFAULT_SCRYPT;
    this.issuer = o.issuer ?? "AI Switch";
  }

  link(token: string): string {
    return `${(this.o.origin ?? "").replace(/\/+$/, "")}/invite/${token}`;
  }

  // ---- checking the two factors ------------------------------------------------------------------------------------

  /**
   * Checks the password AND the one-time code (or a recovery code instead of the code). Both are always evaluated, whatever
   * the first result, and an unknown user costs the same as a known one, so nothing tells which part was wrong.
   */
  private async checkFactors(
    row: UserRow | undefined,
    input: { password: string; otp?: string; recovery?: string },
  ): Promise<{ ok: boolean; step: number | null; recoveryId: number | null }> {
    const passwordOk = row?.password_hash ? await verifyPassword(input.password, row.password_hash) : (await dummyVerify(input.password, this.scrypt), false);
    let step: number | null = null;
    if (row?.totp_secret_enc && input.otp) {
      step = verifyTotp(decrypt(row.totp_secret_enc, this.o.masterKey), input.otp, this.now(), row.totp_last_step);
    }
    let recoveryId: number | null = null;
    if (row && step === null && input.recovery) recoveryId = this.findRecoveryCode(row.id, input.recovery);
    const usable = !!row && row.disabled === 0 && row.password_hash !== null && row.totp_secret_enc !== null;
    return { ok: usable && passwordOk && (step !== null || recoveryId !== null), step, recoveryId };
  }

  private findRecoveryCode(userId: number, code: string): number | null {
    const hash = hmacHex(this.o.masterKey, normalizeRecovery(code));
    return this.o.db.get<{ id: number }>("SELECT id FROM recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL", userId, hash)?.id ?? null;
  }

  private useRecoveryCode(id: number): boolean {
    return this.o.db.run("UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL", this.now(), id).changes === 1;
  }

  recoveryCodesLeft(userId: number): number {
    return Number(this.o.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = ? AND used_at IS NULL", userId)?.c ?? 0);
  }

  private issueRecoveryCodes(userId: number): string[] {
    const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
    this.o.db.transaction(() => {
      this.o.db.run("DELETE FROM recovery_codes WHERE user_id = ?", userId);
      for (const c of codes) this.o.db.run("INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)", userId, hmacHex(this.o.masterKey, normalizeRecovery(c)));
    });
    return codes;
  }

  /** Counts a failed attempt against a real, enabled, unlocked account and reports a lock. */
  private noteFailure(row: UserRow | undefined, meta: RequestMeta, reason: string, attempted: string): void {
    const shown = USERNAME_RE.test(attempted) ? attempted : undefined; // a mistyped password in the name field must not reach the log
    let locked: { failedCount: number; lockedUntil: number } | undefined;
    if (row && row.disabled === 0 && !this.o.users.isLocked(row)) {
      const r = this.o.users.recordFailure(row.id);
      if (r.lockedUntil > this.now()) locked = r;
    }
    // keyed per existing account (not per typed name, which anyone can vary): guesses at one account do not hide guesses at another
    this.o.audit.throttled(`${meta.ip}|auth.login_failed|${row?.id ?? ""}`, { actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "auth.login_failed", outcome: "denied", detail: { reason, username: shown } });
    if (locked) {
      this.o.audit.record({ actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "auth.locked", target: row!.username, outcome: "denied", detail: { failures: locked.failedCount, seconds: Math.round((locked.lockedUntil - this.now()) / 1000) } });
    }
  }

  // ---- signing in ---------------------------------------------------------------------------------------------------

  async login(input: { username: string; password: string; otp?: string; recovery?: string }, meta: RequestMeta): Promise<LoginResult> {
    const f = await this.checkFactors(this.o.users.rowByUsername(input.username), input);
    // the slow password check just ended: look at the account again, so a burst of parallel guesses meets the lock the first
    // failures set, and a code that another sign-in used in the meantime is refused
    const row = this.o.users.rowByUsername(input.username);
    const locked = !!row && this.o.users.isLocked(row);
    const replayed = f.ok && !locked && f.step !== null && !!row && !this.o.users.claimStep(row.id, f.step);
    if (!row || !f.ok || locked || replayed) {
      this.noteFailure(row, meta, !row ? "unknown_user" : locked ? "locked" : row.disabled ? "disabled" : replayed ? "code_replayed" : "bad_credentials", input.username);
      throw new AppError(GENERIC_LOGIN_ERROR, 401);
    }
    if (f.recoveryId !== null && !this.useRecoveryCode(f.recoveryId)) {
      this.noteFailure(row, meta, "recovery_code_used", input.username);
      throw new AppError(GENERIC_LOGIN_ERROR, 401);
    }
    this.o.users.recordSuccess(row.id, f.step);
    const session = this.o.sessions.create(row.id, "password", meta.ip, meta.userAgent);
    const user = this.o.users.get(row.id)!;
    this.o.audit.record({ actor: { kind: "session", id: String(user.id), name: user.username }, ...meta, action: "auth.login", outcome: "allowed", detail: { method: "password", recoveryCode: f.recoveryId !== null } });
    if (f.recoveryId !== null) {
      this.o.audit.record({ actor: { kind: "session", id: String(user.id), name: user.username }, ...meta, action: "auth.recovery_code_used", outcome: "allowed", detail: { left: this.recoveryCodesLeft(user.id) } });
    }
    return { user, session, usedRecoveryCode: f.recoveryId !== null, recoveryCodesLeft: this.recoveryCodesLeft(user.id) };
  }

  /** Re-authenticates a signed-in person (password and a fresh code) before a dangerous action. */
  async stepUp(session: SessionInfo, input: { password: string; otp: string }, meta: RequestMeta): Promise<number> {
    const f = await this.checkFactors(this.o.users.row(session.userId), { password: input.password, otp: input.otp });
    const row = this.o.users.row(session.userId); // looked at again after the slow check, see login()
    const locked = !!row && this.o.users.isLocked(row);
    const replayed = f.ok && !locked && f.step !== null && !!row && !this.o.users.claimStep(row.id, f.step);
    if (!row || !f.ok || locked || replayed) {
      this.noteFailure(row, meta, locked ? "locked" : replayed ? "code_replayed" : "bad_credentials", row?.username ?? "");
      throw new AppError(GENERIC_LOGIN_ERROR, 401);
    }
    this.o.users.recordSuccess(row.id, f.step);
    const until = this.o.sessions.markStepUp(session.id);
    this.o.audit.record({ actor: { kind: "session", id: String(row.id), name: row.username }, ...meta, action: "auth.step_up", outcome: "allowed", detail: { method: "password" } });
    return until;
  }

  // ---- enrollment ---------------------------------------------------------------------------------------------------

  inviteInfo(token: string): { purpose: InvitePurpose; username: string | null; role: Role } | undefined {
    const i = this.o.invites.peek(token);
    return i ? { purpose: i.purpose, username: i.username, role: i.role } : undefined;
  }

  private openInvite(token: string): Invite {
    const invite = this.o.invites.peek(token);
    if (!invite) throw new AppError("this link is invalid or has expired", 404);
    return invite;
  }

  openInviteById(token: string): Invite {
    return this.openInvite(token);
  }

  /** Who an invite is for, before a passkey is registered: fixes the username (the first-admin link lets the person choose). */
  prepareInviteIdentity(token: string, requested: string | undefined): { username: string; userId: number | null; inviteId: number } {
    const invite = this.openInvite(token);
    if (invite.purpose === "reset") {
      const row = this.o.users.row(invite.userId ?? -1);
      if (!row) throw new AppError("this link is invalid or has expired", 404);
      return { username: row.username, userId: row.id, inviteId: invite.id };
    }
    const username = invite.username ?? validateUsername(requested);
    if (this.o.users.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
    if (invite.username === null) this.o.invites.setUsername(invite.id, username);
    return { username, userId: null, inviteId: invite.id };
  }

  /** The passkey is the whole account: no password, no authenticator app. Signs the person in. */
  finishEnrollWithPasskey(token: string, passkey: NewPasskey, handle: string, meta: RequestMeta): EnrollWithPasskey {
    const invite = this.openInvite(token);
    const firstAdmin = invite.purpose === "setup";
    const userId = this.o.db.transaction(() => {
      if (!this.o.invites.consume(invite.id)) throw new AppError("this link was already used", 409);
      let id: number;
      if (invite.purpose === "reset") {
        id = invite.userId!;
      } else {
        const username = invite.username!;
        if (this.o.users.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
        id = this.o.users.create({ username, role: invite.role }).id;
      }
      this.o.users.setWebauthnHandle(id, handle);
      this.o.passkeys!.add(id, passkey);
      this.o.users.recordSuccess(id, null);
      return id;
    });
    const session = this.o.sessions.create(userId, "passkey", meta.ip, meta.userAgent);
    const user = this.o.users.get(userId)!;
    const actor = { kind: "session", id: String(userId), name: user.username };
    this.o.audit.record({ actor, ...meta, action: invite.purpose === "reset" ? "user.reset_completed" : "user.enrolled", target: user.username, outcome: "allowed", detail: { role: user.role, purpose: invite.purpose, method: "passkey" } });
    this.o.audit.record({ actor, ...meta, action: "auth.login", outcome: "allowed", detail: { method: "passkey", enrollment: true } });
    if (firstAdmin) this.o.onFirstAdmin?.();
    return { user, session };
  }

  /** Every person must keep at least one complete way to sign in: a passkey, or a password with its one-time code. */
  assertCanDropMethod(userId: number, drop: { passkeys?: number; passwordLogin?: boolean }): void {
    const row = this.o.users.row(userId);
    if (!row) throw new AppError("no such user", 404);
    const passkeys = (this.o.passkeys?.count(userId) ?? 0) - (drop.passkeys ?? 0);
    const passwordLogin = !drop.passwordLogin && row.password_hash !== null && row.totp_secret_enc !== null;
    if (passkeys < 1 && !passwordLogin) throw new AppError("you must keep at least one way to sign in: add another passkey, or a password with an authenticator, first", 409);
  }

  /** First half of adding password + one-time code to an account that has only passkeys. */
  async addPasswordStart(session: SessionInfo, input: { password: string }, meta: RequestMeta): Promise<EnrollStart> {
    const row = this.o.users.row(session.userId);
    if (!row) throw new AppError("no such user", 404);
    if (row.password_hash !== null && row.totp_secret_enc !== null) throw new AppError("this account already signs in with a password and a code", 409);
    const password = validatePassword(input.password, row.username);
    const secret = generateTotpSecret();
    const hash = await hashPassword(password, this.scrypt);
    this.o.db.run(
      "INSERT INTO pending_password (user_id, password_hash, totp_enc, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET password_hash = excluded.password_hash, totp_enc = excluded.totp_enc, expires_at = excluded.expires_at",
      row.id, hash, encrypt(secret, this.o.masterKey), this.now() + 10 * 60_000,
    );
    void meta;
    return { username: row.username, secret, otpauthUrl: otpauthUrl({ issuer: this.issuer, account: row.username, secret }) };
  }

  addPasswordFinish(session: SessionInfo, input: { code: string }, meta: RequestMeta): string[] {
    const pending = this.o.db.get<{ password_hash: string; totp_enc: string; expires_at: number }>("SELECT * FROM pending_password WHERE user_id = ?", session.userId);
    if (!pending || pending.expires_at <= this.now()) throw new AppError("start again: the setup expired", 409);
    const step = verifyTotp(decrypt(pending.totp_enc, this.o.masterKey), input.code, this.now(), 0);
    if (step === null) throw new AppError("that code is not right: check the time on your phone and try the next one", 400);
    this.o.db.transaction(() => {
      this.o.users.setPasswordHash(session.userId, pending.password_hash);
      this.o.users.setTotp(session.userId, pending.totp_enc);
      this.o.users.recordSuccess(session.userId, step);
      this.o.db.run("DELETE FROM pending_password WHERE user_id = ?", session.userId);
    });
    const codes = this.issueRecoveryCodes(session.userId);
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "account.password_login_enabled", outcome: "allowed" });
    return codes;
  }

  removePasswordLogin(session: SessionInfo, meta: RequestMeta): void {
    this.assertCanDropMethod(session.userId, { passwordLogin: true });
    this.o.db.transaction(() => {
      this.o.db.run("UPDATE users SET password_hash = NULL, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?", session.userId);
      this.o.db.run("DELETE FROM recovery_codes WHERE user_id = ?", session.userId);
    });
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "account.password_login_removed", outcome: "allowed" });
  }

  /** First half: validate the password, generate the authenticator secret and keep both until a code proves the app works. */
  async enrollStart(token: string, input: { password: string; username?: string }, meta: RequestMeta): Promise<EnrollStart> {
    const invite = this.openInvite(token);
    let username = invite.username;
    if (invite.purpose === "reset") {
      username = this.o.users.row(invite.userId ?? -1)?.username ?? null;
      if (!username) throw new AppError("this link is invalid or has expired", 404);
    } else {
      username = invite.username ?? validateUsername(input.username);
      if (this.o.users.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
      if (invite.username === null) this.o.invites.setUsername(invite.id, username);
    }
    const password = validatePassword(input.password, username);
    const secret = generateTotpSecret();
    const hash = await hashPassword(password, this.scrypt);
    this.o.invites.setPending(invite.id, hash, encrypt(secret, this.o.masterKey));
    void meta;
    return { username, secret, otpauthUrl: otpauthUrl({ issuer: this.issuer, account: username, secret }) };
  }

  /** Second half: a correct code from the authenticator completes the account, signs the person in and issues recovery codes. */
  finishEnroll(token: string, code: string, meta: RequestMeta): EnrollFinish {
    const invite = this.openInvite(token);
    if (!invite.pendingPasswordHash || !invite.pendingTotpEnc) throw new AppError("start the enrollment first", 409);
    const secret = decrypt(invite.pendingTotpEnc, this.o.masterKey);
    const step = verifyTotp(secret, code, this.now(), 0);
    if (step === null) {
      this.o.audit.throttled(`${meta.ip}|auth.enroll_failed`, { actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "auth.enroll_failed", outcome: "denied", detail: { reason: "bad_code" } });
      throw new AppError("that code is not right: check the time on your phone and try the next one", 400);
    }
    const firstAdmin = invite.purpose === "setup";
    const userId = this.o.db.transaction(() => {
      if (!this.o.invites.consume(invite.id)) throw new AppError("this link was already used", 409);
      let id: number;
      if (invite.purpose === "reset") {
        id = invite.userId!;
      } else {
        const username = invite.username!;
        if (this.o.users.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
        id = this.o.users.create({ username, role: invite.role }).id;
      }
      this.o.users.setPasswordHash(id, invite.pendingPasswordHash!);
      this.o.users.setTotp(id, invite.pendingTotpEnc!);
      this.o.users.recordSuccess(id, step);
      return id;
    });
    const recoveryCodes = this.issueRecoveryCodes(userId);
    const session = this.o.sessions.create(userId, "password", meta.ip, meta.userAgent);
    const user = this.o.users.get(userId)!;
    this.o.audit.record({ actor: { kind: "session", id: String(userId), name: user.username }, ...meta, action: invite.purpose === "reset" ? "user.reset_completed" : "user.enrolled", target: user.username, outcome: "allowed", detail: { role: user.role, purpose: invite.purpose, method: "password" } });
    this.o.audit.record({ actor: { kind: "session", id: String(userId), name: user.username }, ...meta, action: "auth.login", outcome: "allowed", detail: { method: "password", enrollment: true } });
    if (firstAdmin) this.o.onFirstAdmin?.();
    return { user, session, recoveryCodes };
  }

  // ---- own account --------------------------------------------------------------------------------------------------

  async changePassword(session: SessionInfo, input: { current: string; otp: string; next: string }, meta: RequestMeta): Promise<void> {
    const f = await this.checkFactors(this.o.users.row(session.userId), { password: input.current, otp: input.otp });
    const row = this.o.users.row(session.userId); // looked at again after the slow check, see login()
    const locked = !!row && this.o.users.isLocked(row);
    const replayed = f.ok && !locked && f.step !== null && !!row && !this.o.users.claimStep(row.id, f.step);
    if (!row || !f.ok || locked || replayed) {
      this.noteFailure(row, meta, locked ? "locked" : replayed ? "code_replayed" : "bad_credentials", row?.username ?? "");
      throw new AppError(GENERIC_LOGIN_ERROR, 401);
    }
    const next = validatePassword(input.next, row.username);
    this.o.users.setPasswordHash(row.id, await hashPassword(next, this.scrypt));
    this.o.users.recordSuccess(row.id, f.step);
    const revoked = this.o.sessions.revokeForUser(row.id, session.id);
    this.o.audit.record({ actor: { kind: "session", id: String(row.id), name: row.username }, ...meta, action: "account.password_changed", outcome: "allowed", detail: { otherSessionsEnded: revoked } });
  }

  regenerateRecoveryCodes(session: SessionInfo, meta: RequestMeta): string[] {
    const codes = this.issueRecoveryCodes(session.userId);
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "account.recovery_codes_regenerated", outcome: "allowed" });
    return codes;
  }

  // ---- administration -----------------------------------------------------------------------------------------------

  createInvite(actor: Principal, input: { username: string; role: Role }, meta: RequestMeta): { token: string; link: string; invite: Invite } {
    const username = validateUsername(input.username);
    if (this.o.users.rowByUsername(username)) throw new AppError(`the username "${username}" is taken`, 409);
    const { token, invite } = this.o.invites.create({ purpose: "enroll", username, role: input.role, createdBy: actor.name });
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.invited", target: username, outcome: "allowed", detail: { role: input.role, expiresAt: new Date(invite.expiresAt).toISOString() } });
    return { token, link: this.link(token), invite };
  }

  revokeInvite(actor: Principal, id: number, meta: RequestMeta): void {
    const inv = this.o.invites.byId(id);
    if (!inv || inv.usedAt !== null) throw new AppError("no such open invite", 404);
    this.o.db.run("UPDATE invites SET used_at = ? WHERE id = ?", this.now(), id);
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.invite_revoked", target: inv.username, outcome: "allowed" });
  }

  private target(id: number): UserRow {
    const row = this.o.users.row(id);
    if (!row) throw new AppError("no such user", 404);
    return row;
  }

  private assertNotLastAdmin(row: UserRow, what: string): void {
    if (row.role === "admin" && row.disabled === 0 && this.o.users.enabledAdmins() <= 1) throw new AppError(`you cannot ${what} the last administrator`, 409);
  }

  updateUser(actor: Principal, id: number, change: { role?: Role; disabled?: boolean }, meta: RequestMeta): User {
    const row = this.target(id);
    if (actor.userId === id) throw new AppError("you cannot change your own role or disable yourself; ask another administrator", 409);
    if (change.role !== undefined && change.role !== row.role) {
      if (row.role === "admin") this.assertNotLastAdmin(row, "demote");
      this.o.users.setRole(id, change.role);
      this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.role_changed", target: row.username, outcome: "allowed", detail: { from: row.role, to: change.role } });
    }
    if (change.disabled !== undefined && change.disabled !== (row.disabled === 1)) {
      if (change.disabled) this.assertNotLastAdmin(this.target(id), "disable");
      this.o.users.setDisabled(id, change.disabled);
      if (change.disabled) {
        this.o.sessions.revokeForUser(id);
        this.o.tokens?.revokeForUser(id);
        this.o.oauth?.revokeForUser(id); // enabling the person again must not bring old tokens back
      }
      this.o.audit.record({ actor: actorOf(actor), ...meta, action: change.disabled ? "user.disabled" : "user.enabled", target: row.username, outcome: "allowed" });
    }
    return this.o.users.get(id)!;
  }

  removeUser(actor: Principal, id: number, meta: RequestMeta): void {
    const row = this.target(id);
    if (actor.userId === id) throw new AppError("you cannot delete yourself", 409);
    this.assertNotLastAdmin(row, "delete");
    this.o.users.remove(id);
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.removed", target: row.username, outcome: "allowed", detail: { role: row.role } });
  }

  /** A link that lets the very first administrator create themselves (nobody exists yet to invite them). */
  createSetupInvite(actor: Principal, meta: RequestMeta, ttlMs = 60 * 60_000): { token: string; link: string } {
    if (this.o.users.count() > 0) throw new AppError("the box already has users; use an invite or reset-user instead", 409);
    const { token } = this.o.invites.create({ purpose: "setup", username: null, role: "admin", createdBy: actor.name, ttlMs });
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.setup_link_created", outcome: "allowed", detail: { expiresInMinutes: Math.round(ttlMs / 60_000) } });
    return { token, link: this.link(token) };
  }

  /** Lets a locked-out person try again straight away (the lock is otherwise temporary). */
  unlock(actor: Principal, username: string, meta: RequestMeta): void {
    const row = this.o.users.rowByUsername(username);
    if (!row) throw new AppError("no such user", 404);
    this.o.db.run("UPDATE users SET failed_count = 0, locked_until = 0 WHERE id = ?", row.id);
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.unlocked", target: row.username, outcome: "allowed" });
  }

  /** Wipes the credentials and sessions of a person who lost their device and sends them a fresh enrollment link. */
  resetUser(actor: Principal, id: number, meta: RequestMeta): { token: string; link: string } {
    const row = this.target(id);
    if (actor.userId === id) throw new AppError("change your own password from your account page; another administrator can reset you", 409);
    if (actor.kind !== "cli") this.assertNotLastAdmin(row, "reset"); // the CLI is the break-glass for exactly that case
    this.o.users.clearCredentials(id);
    this.o.sessions.revokeForUser(id);
    this.o.tokens?.revokeForUser(id);
    this.o.oauth?.revokeForUser(id);
    const { token } = this.o.invites.create({ purpose: "reset", username: null, role: row.role, userId: id, createdBy: actor.name });
    this.o.audit.record({ actor: actorOf(actor), ...meta, action: "user.reset", target: row.username, outcome: "allowed" });
    return { token, link: this.link(token) };
  }
}
