import type { AuthDb } from "./db.js";
import { randomToken, sha256Hex } from "./crypto.js";
import type { Role } from "./permissions.js";

export type InvitePurpose = "enroll" | "reset" | "setup";

export interface Invite {
  id: number;
  purpose: InvitePurpose;
  /** null for the first-admin setup link: the person chooses their own name */
  username: string | null;
  role: Role;
  userId: number | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  pendingPasswordHash: string | null;
  pendingTotpEnc: string | null;
}

interface Row {
  id: number;
  purpose: InvitePurpose;
  username: string | null;
  role: Role;
  user_id: number | null;
  created_by: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  pending_password_hash: string | null;
  pending_totp_enc: string | null;
}

const toInvite = (r: Row): Invite => ({
  id: r.id, purpose: r.purpose, username: r.username, role: r.role, userId: r.user_id, createdBy: r.created_by, createdAt: r.created_at,
  expiresAt: r.expires_at, usedAt: r.used_at, pendingPasswordHash: r.pending_password_hash, pendingTotpEnc: r.pending_totp_enc,
});

export const DEFAULT_INVITE_TTL_MS = 24 * 3600_000;

/** Single-use enrollment links. Only the hash of the link's token is stored. */
export class InviteStore {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: { purpose: InvitePurpose; username: string | null; role: Role; userId?: number | null; createdBy: string; ttlMs?: number }): { token: string; invite: Invite } {
    const token = randomToken(32);
    const t = this.now();
    // one open invite per person: a new link replaces the old one
    if (input.userId) this.db.run("UPDATE invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL", t, input.userId);
    if (input.username) this.db.run("UPDATE invites SET used_at = ? WHERE username = ? AND used_at IS NULL AND user_id IS NULL", t, input.username);
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO invites (token_hash, purpose, username, role, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      sha256Hex(token), input.purpose, input.username, input.role, input.userId ?? null, input.createdBy.slice(0, 100), t, t + (input.ttlMs ?? DEFAULT_INVITE_TTL_MS),
    );
    return { token, invite: this.byId(lastInsertRowid)! };
  }

  byId(id: number): Invite | undefined {
    const r = this.db.get<Row & Record<string, never>>("SELECT * FROM invites WHERE id = ?", id) as Row | undefined;
    return r ? toInvite(r) : undefined;
  }

  /** The open invite for a link token, without using it. */
  peek(token: string): Invite | undefined {
    const r = this.db.get<Row & Record<string, never>>("SELECT * FROM invites WHERE token_hash = ?", sha256Hex(token)) as Row | undefined;
    if (!r || r.used_at !== null || r.expires_at <= this.now()) return undefined;
    return toInvite(r);
  }

  /** Stores the half-finished enrollment (password hash and TOTP secret) until the person confirms a code. */
  setPending(id: number, passwordHash: string, totpEnc: string): void {
    this.db.run("UPDATE invites SET pending_password_hash = ?, pending_totp_enc = ? WHERE id = ? AND used_at IS NULL", passwordHash, totpEnc, id);
  }

  /** The first-admin link lets the person choose their own username when they start enrolling. */
  setUsername(id: number, username: string): void {
    this.db.run("UPDATE invites SET username = ? WHERE id = ? AND used_at IS NULL", username, id);
  }

  /** Marks the invite used. Returns false if someone else already did (so a link can only complete once). */
  consume(id: number): boolean {
    return this.db.run("UPDATE invites SET used_at = ?, pending_password_hash = NULL, pending_totp_enc = NULL WHERE id = ? AND used_at IS NULL AND expires_at > ?", this.now(), id, this.now()).changes === 1;
  }

  revokeForUser(userId: number): void {
    this.db.run("UPDATE invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL", this.now(), userId);
  }

  listOpen(): Invite[] {
    return this.db.all<Row & Record<string, never>>("SELECT * FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY id DESC", this.now()).map((r) => toInvite(r as unknown as Row));
  }
}
