import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { AppError } from "../service.js";
import type { AccountService, EnrollWithPasskey, RequestMeta } from "./accounts.js";
import { randomToken } from "./crypto.js";
import type { AuthDb } from "./db.js";
import type { SessionInfo, SessionStore } from "./sessions.js";
import type { User, UserStore } from "./users.js";
import type { AuditSink } from "./accounts.js";

export interface PasskeyConfig {
  /** The host name passkeys are bound to. Changing it later invalidates every passkey */
  rpId: string;
  rpName: string;
  /** The exact origin the browser page runs on, including the port */
  origin: string;
}

export interface PasskeyInfo {
  id: number;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
}

interface CredRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string;
  device_type: string;
  backed_up: number;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

const toInfo = (r: CredRow): PasskeyInfo => ({
  id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at, deviceType: r.device_type, backedUp: r.backed_up === 1, transports: JSON.parse(r.transports) as string[],
});

export interface NewPasskey {
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  name: string;
}

export class PasskeyStore {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  add(userId: number, p: NewPasskey): number {
    if (this.byCredentialId(p.credentialId)) throw new AppError("this passkey is already registered", 409);
    return this.db.run(
      "INSERT INTO credentials (user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      userId, p.credentialId, p.publicKey, p.counter, JSON.stringify(p.transports), p.deviceType, p.backedUp ? 1 : 0, p.name.slice(0, 40), this.now(),
    ).lastInsertRowid;
  }

  byCredentialId(credentialId: string): CredRow | undefined {
    return this.db.get<CredRow & Record<string, never>>("SELECT * FROM credentials WHERE credential_id = ?", credentialId) as CredRow | undefined;
  }

  get(id: number): CredRow | undefined {
    return this.db.get<CredRow & Record<string, never>>("SELECT * FROM credentials WHERE id = ?", id) as CredRow | undefined;
  }

  rows(userId: number): CredRow[] {
    return this.db.all<CredRow & Record<string, never>>("SELECT * FROM credentials WHERE user_id = ? ORDER BY id", userId) as CredRow[];
  }

  list(userId: number): PasskeyInfo[] {
    return this.rows(userId).map(toInfo);
  }

  count(userId: number): number {
    return Number(this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM credentials WHERE user_id = ?", userId)?.c ?? 0);
  }

  remove(id: number, userId: number): boolean {
    return this.db.run("DELETE FROM credentials WHERE id = ? AND user_id = ?", id, userId).changes === 1;
  }

  touch(id: number, counter: number): void {
    this.db.run("UPDATE credentials SET counter = ?, last_used_at = ? WHERE id = ?", counter, this.now(), id);
  }
}

export type ChallengePurpose = "register" | "login" | "step-up";

interface ChallengeRow {
  id: string;
  challenge: string;
  purpose: ChallengePurpose;
  user_id: number | null;
  invite_id: number | null;
  username: string | null;
  handle: string | null;
  expires_at: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;

/** Server-side, single-use challenges: the browser only ever holds an opaque id. */
export class ChallengeStore {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: { purpose: ChallengePurpose; challenge: string; userId?: number | null; inviteId?: number | null; username?: string | null; handle?: string | null }): string {
    const id = randomToken(16);
    this.db.run(
      "INSERT INTO webauthn_challenges (id, challenge, purpose, user_id, invite_id, username, handle, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, input.challenge, input.purpose, input.userId ?? null, input.inviteId ?? null, input.username ?? null, input.handle ?? null, this.now() + CHALLENGE_TTL_MS,
    );
    this.prune();
    return id;
  }

  /** Takes the challenge: it is deleted whatever happens next, so it can never be answered twice. */
  consume(id: string, purpose: ChallengePurpose): ChallengeRow | undefined {
    return this.db.transaction(() => {
      const r = this.db.get<ChallengeRow & Record<string, never>>("SELECT * FROM webauthn_challenges WHERE id = ?", id) as ChallengeRow | undefined;
      if (!r) return undefined;
      this.db.run("DELETE FROM webauthn_challenges WHERE id = ?", id);
      return r.purpose === purpose && r.expires_at > this.now() ? r : undefined;
    });
  }

  prune(): void {
    this.db.run("DELETE FROM webauthn_challenges WHERE expires_at <= ?", this.now());
  }
}

export interface PasskeyServiceOptions {
  config: PasskeyConfig;
  db: AuthDb;
  users: UserStore;
  sessions: SessionStore;
  passkeys: PasskeyStore;
  challenges: ChallengeStore;
  accounts: AccountService;
  audit: AuditSink;
  now?: () => number;
}

const FAILED = "passkey sign-in failed";

/** Passkey (WebAuthn) registration, sign-in and step-up. User verification is always required: the passkey itself is two factors. */
export class PasskeyService {
  private readonly now: () => number;

  constructor(private readonly o: PasskeyServiceOptions) {
    this.now = o.now ?? Date.now;
  }

  get config(): PasskeyConfig {
    return this.o.config;
  }

  private rp() {
    return { rpID: this.o.config.rpId, expectedOrigin: this.o.config.origin };
  }

  private registrationOptions(userName: string, handle: string, existing: { credential_id: string; transports: string }[]): Promise<PublicKeyCredentialCreationOptionsJSON> {
    return generateRegistrationOptions({
      rpName: this.o.config.rpName,
      rpID: this.o.config.rpId,
      userName,
      userID: new Uint8Array(Buffer.from(handle, "base64url")),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: existing.map((c) => ({ id: c.credential_id, transports: JSON.parse(c.transports) as string[] })),
      timeout: 120_000,
    });
  }

  private async verifyRegistration(response: RegistrationResponseJSON, challenge: string, meta: RequestMeta, who: string): Promise<{ credential: Omit<NewPasskey, "name"> }> {
    try {
      const v = await verifyRegistrationResponse({
        response, expectedChallenge: challenge, expectedOrigin: this.o.config.origin, expectedRPID: this.o.config.rpId, requireUserPresence: true, requireUserVerification: true,
      });
      if (!v.verified) throw new Error("not verified");
      const c = v.registrationInfo.credential;
      return {
        credential: {
          credentialId: c.id, publicKey: Buffer.from(c.publicKey).toString("base64url"), counter: c.counter, transports: c.transports ?? [],
          deviceType: v.registrationInfo.credentialDeviceType, backedUp: v.registrationInfo.credentialBackedUp,
        },
      };
    } catch (e) {
      this.o.audit.throttled(`${meta.ip}|passkey.register_failed`, { actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "passkey.register_failed", target: who, outcome: "denied", detail: { reason: e instanceof Error ? e.message.slice(0, 160) : "invalid" } });
      throw new AppError("the passkey could not be verified; try again", 400);
    }
  }

  // ---- registering while enrolling through an invite --------------------------------------------------------------------

  async inviteOptions(token: string, input: { username?: string }, meta: RequestMeta): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON; username: string }> {
    const target = this.o.accounts.prepareInviteIdentity(token, input.username);
    void meta;
    const handle = target.userId ? this.o.users.webauthnHandle(target.userId) : randomToken(32);
    const options = await this.registrationOptions(target.username, handle, target.userId ? this.o.passkeys.rows(target.userId) : []);
    const challengeId = this.o.challenges.create({ purpose: "register", challenge: options.challenge, inviteId: target.inviteId, username: target.username, handle });
    return { challengeId, options, username: target.username };
  }

  async inviteFinish(token: string, input: { challengeId: string; response: RegistrationResponseJSON; name?: string }, meta: RequestMeta): Promise<EnrollWithPasskey> {
    const ch = this.o.challenges.consume(input.challengeId, "register");
    const invite = this.o.accounts.openInviteById(token);
    if (!ch || ch.invite_id !== invite.id || !ch.handle || !ch.username) throw new AppError("this passkey request expired; start again", 400);
    const { credential } = await this.verifyRegistration(input.response, ch.challenge, meta, ch.username);
    return this.o.accounts.finishEnrollWithPasskey(token, { ...credential, name: this.nameFor(input.name, 0) }, ch.handle, meta);
  }

  // ---- signing in -----------------------------------------------------------------------------------------------------

  async loginOptions(): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const options = await generateAuthenticationOptions({ rpID: this.o.config.rpId, userVerification: "required", timeout: 120_000 });
    return { challengeId: this.o.challenges.create({ purpose: "login", challenge: options.challenge }), options };
  }

  private fail(meta: RequestMeta, reason: string, who?: string): never {
    this.o.audit.throttled(`${meta.ip}|auth.passkey_failed|${who ?? ""}`, { actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "auth.passkey_failed", target: who ?? null, outcome: "denied", detail: { reason } });
    throw new AppError(FAILED, 401);
  }

  /** Checks an assertion against one stored credential and advances its counter. */
  private async assertion(response: AuthenticationResponseJSON, challenge: string, cred: NonNullable<ReturnType<PasskeyStore["get"]>>): Promise<void> {
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.o.config.origin, expectedRPID: this.o.config.rpId, requireUserVerification: true,
      credential: { id: cred.credential_id, publicKey: new Uint8Array(Buffer.from(cred.public_key, "base64url")), counter: cred.counter, transports: JSON.parse(cred.transports) as string[] },
    });
    if (!v.verified) throw new Error("not verified");
    this.o.passkeys.touch(cred.id, v.authenticationInfo.newCounter);
  }

  async login(input: { challengeId: string; response: AuthenticationResponseJSON }, meta: RequestMeta): Promise<{ user: User; session: { token: string; id: number; expiresAt: number }; passkey: string }> {
    const ch = this.o.challenges.consume(input.challengeId, "login");
    if (!ch) this.fail(meta, "challenge_expired");
    const cred = this.o.passkeys.byCredentialId(String(input.response?.id ?? ""));
    if (!cred) this.fail(meta, "unknown_credential");
    const row = this.o.users.row(cred.user_id);
    if (!row || row.disabled === 1) this.fail(meta, row ? "disabled" : "unknown_user", row?.username);
    const handle = input.response.response?.userHandle;
    if (handle && row.webauthn_handle && handle !== row.webauthn_handle) this.fail(meta, "handle_mismatch", row.username);
    try {
      await this.assertion(input.response, ch.challenge, cred);
    } catch (e) {
      this.fail(meta, `assertion: ${e instanceof Error ? e.message.slice(0, 120) : "invalid"}`, row.username);
    }
    this.o.users.recordSuccess(row.id, null);
    const session = this.o.sessions.create(row.id, "passkey", meta.ip, meta.userAgent);
    const user = this.o.users.get(row.id)!;
    this.o.audit.record({ actor: { kind: "session", id: String(user.id), name: user.username }, ...meta, action: "auth.login", outcome: "allowed", detail: { method: "passkey", authenticator: cred.name } });
    return { user, session, passkey: cred.name };
  }

  // ---- step-up with a passkey -----------------------------------------------------------------------------------------

  async stepUpOptions(session: SessionInfo): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const rows = this.o.passkeys.rows(session.userId);
    if (rows.length === 0) throw new AppError("this account has no passkey", 409);
    const options = await generateAuthenticationOptions({
      rpID: this.o.config.rpId, userVerification: "required", timeout: 120_000,
      allowCredentials: rows.map((c) => ({ id: c.credential_id, transports: JSON.parse(c.transports) as string[] })),
    });
    return { challengeId: this.o.challenges.create({ purpose: "step-up", challenge: options.challenge, userId: session.userId }), options };
  }

  async stepUp(session: SessionInfo, input: { challengeId: string; response: AuthenticationResponseJSON }, meta: RequestMeta): Promise<number> {
    const ch = this.o.challenges.consume(input.challengeId, "step-up");
    if (!ch || ch.user_id !== session.userId) this.fail(meta, "challenge_expired", session.username);
    const cred = this.o.passkeys.byCredentialId(String(input.response?.id ?? ""));
    if (!cred || cred.user_id !== session.userId) this.fail(meta, "wrong_credential", session.username);
    try {
      await this.assertion(input.response, ch.challenge, cred);
    } catch (e) {
      this.fail(meta, `assertion: ${e instanceof Error ? e.message.slice(0, 120) : "invalid"}`, session.username);
    }
    const until = this.o.sessions.markStepUp(session.id);
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "auth.step_up", outcome: "allowed", detail: { method: "passkey", authenticator: cred.name } });
    return until;
  }

  // ---- managing the passkeys of a signed-in person ----------------------------------------------------------------------

  async addOptions(session: SessionInfo): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    const handle = this.o.users.webauthnHandle(session.userId);
    const options = await this.registrationOptions(session.username, handle, this.o.passkeys.rows(session.userId));
    return { challengeId: this.o.challenges.create({ purpose: "register", challenge: options.challenge, userId: session.userId, handle }), options };
  }

  async addFinish(session: SessionInfo, input: { challengeId: string; response: RegistrationResponseJSON; name?: string }, meta: RequestMeta): Promise<PasskeyInfo> {
    const ch = this.o.challenges.consume(input.challengeId, "register");
    if (!ch || ch.user_id !== session.userId) throw new AppError("this passkey request expired; start again", 400);
    const { credential } = await this.verifyRegistration(input.response, ch.challenge, meta, session.username);
    const id = this.o.passkeys.add(session.userId, { ...credential, name: this.nameFor(input.name, this.o.passkeys.count(session.userId)) });
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "passkey.registered", target: session.username, outcome: "allowed", detail: { deviceType: credential.deviceType, backedUp: credential.backedUp } });
    return toInfo(this.o.passkeys.get(id)!);
  }

  remove(session: SessionInfo, id: number, meta: RequestMeta): void {
    const cred = this.o.passkeys.get(id);
    if (!cred || cred.user_id !== session.userId) throw new AppError("no such passkey", 404);
    this.o.accounts.assertCanDropMethod(session.userId, { passkeys: 1 });
    this.o.passkeys.remove(id, session.userId);
    this.o.audit.record({ actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "passkey.removed", target: cred.name, outcome: "allowed" });
  }

  private nameFor(requested: string | undefined, existing: number): string {
    const n = requested?.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
    return n || `Passkey ${existing + 1}`;
  }
}
