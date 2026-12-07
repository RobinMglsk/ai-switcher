import { AppError } from "../service.js";
import type { AuditSink, RequestMeta } from "./accounts.js";
import { randomToken, safeEqual, sha256Hex } from "./crypto.js";
import type { AuthDb } from "./db.js";
import { isScope, ROLE_PERMISSIONS, SCOPES, SCOPE_PERMISSIONS, type Role } from "./permissions.js";
import type { SessionInfo } from "./sessions.js";
import type { AuthProvider, AuthRequest, ProviderOutcome } from "./service.js";
import { bearerFrom } from "./legacy.js";
import type { UserStore } from "./users.js";

export const TOKEN_PREFIX = "aisw_";
export const DEFAULT_TOKEN_DAYS = 90;
export const MAX_TOKEN_DAYS = 365;
export const MAX_TOKENS_PER_USER = 20;
const TOUCH_EVERY_MS = 60_000;

export interface TokenInfo {
  id: number;
  userId: number;
  owner: string;
  name: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
  revokedAt: number | null;
  /** set while the owner has paused the token: it is refused, but can be switched on again */
  disabledAt: number | null;
}

interface Row {
  id: number;
  user_id: number;
  name: string;
  secret_hash: string;
  scopes: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  last_used_ip: string | null;
  revoked_at: number | null;
  disabled_at: number | null;
  username: string;
  role: Role;
  disabled: number;
}

const toInfo = (r: Row): TokenInfo => ({
  id: r.id, userId: r.user_id, owner: r.username, name: r.name, scopes: JSON.parse(r.scopes) as string[],
  createdAt: r.created_at, expiresAt: r.expires_at, lastUsedAt: r.last_used_at, lastUsedIp: r.last_used_ip, revokedAt: r.revoked_at, disabledAt: r.disabled_at,
});

const SELECT = "SELECT t.*, u.username, u.role, u.disabled FROM api_tokens t JOIN users u ON u.id = t.user_id";

/** `aisw_<id>_<secret>`: the id finds the row, only a hash of the secret is stored. */
export function parseToken(token: string): { id: number; secret: string } | null {
  const m = /^aisw_(\d{1,9})_([A-Za-z0-9_-]{43})$/.exec(token);
  return m ? { id: Number(m[1]), secret: m[2]! } : null;
}

export class TokenStore {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  create(userId: number, name: string, scopes: string[], days: number): { token: string; info: TokenInfo } {
    const secret = randomToken(32);
    const t = this.now();
    // dead rows (revoked or expired over 30 days ago) would otherwise pile up for ever
    this.db.run("DELETE FROM api_tokens WHERE MIN(COALESCE(revoked_at, expires_at), expires_at) < ?", t - 30 * 24 * 3600_000);
    const { lastInsertRowid } = this.db.run(
      "INSERT INTO api_tokens (user_id, name, secret_hash, scopes, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      userId, name, sha256Hex(secret), JSON.stringify(scopes), t, t + days * 24 * 3600_000,
    );
    return { token: `${TOKEN_PREFIX}${lastInsertRowid}_${secret}`, info: this.get(lastInsertRowid)! };
  }

  get(id: number): TokenInfo | undefined {
    const r = this.db.get<Row & Record<string, never>>(`${SELECT} WHERE t.id = ?`, id) as Row | undefined;
    return r ? toInfo(r) : undefined;
  }

  /** Active (not revoked, not expired) tokens of one person, newest first. */
  listForUser(userId: number): TokenInfo[] {
    return this.db.all<Row & Record<string, never>>(`${SELECT} WHERE t.user_id = ? AND t.revoked_at IS NULL AND t.expires_at > ? ORDER BY t.id DESC`, userId, this.now()).map((r) => toInfo(r as unknown as Row));
  }

  listAll(): TokenInfo[] {
    return this.db.all<Row & Record<string, never>>(`${SELECT} WHERE t.revoked_at IS NULL AND t.expires_at > ? ORDER BY t.id DESC`, this.now()).map((r) => toInfo(r as unknown as Row));
  }

  countActive(userId: number): number {
    return this.listForUser(userId).length;
  }

  revokeForUser(userId: number): number {
    return this.db.run("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", this.now(), userId).changes;
  }

  revoke(id: number): boolean {
    return this.db.run("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", this.now(), id).changes === 1;
  }

  /** Pause (true) or resume (false) a token that is not revoked; false when nothing changed. */
  setDisabled(id: number, disabled: boolean): boolean {
    const sql = disabled
      ? "UPDATE api_tokens SET disabled_at = ? WHERE id = ? AND revoked_at IS NULL AND disabled_at IS NULL"
      : "UPDATE api_tokens SET disabled_at = NULL WHERE id = ? AND revoked_at IS NULL AND disabled_at IS NOT NULL";
    return (disabled ? this.db.run(sql, this.now(), id) : this.db.run(sql, id)).changes === 1;
  }

  /** The live token for a presented value, or the reason it is not valid. */
  verify(token: string, ip: string | null): { ok: true; info: TokenInfo; role: Role } | { ok: false; reason: string } {
    const parsed = parseToken(token);
    if (!parsed) return { ok: false, reason: "malformed_token" };
    const r = this.db.get<Row & Record<string, never>>(`${SELECT} WHERE t.id = ?`, parsed.id) as Row | undefined;
    // the hash is compared even for an unknown id, so the answer takes the same time
    const matches = safeEqual(sha256Hex(parsed.secret), r?.secret_hash ?? "0".repeat(64));
    if (!r || !matches) return { ok: false, reason: "unknown_token" };
    if (r.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (r.disabled_at !== null) return { ok: false, reason: "disabled" };
    if (r.expires_at <= this.now()) return { ok: false, reason: "expired" };
    if (r.disabled === 1) return { ok: false, reason: "user_disabled" };
    const t = this.now();
    if (r.last_used_at === null || t - r.last_used_at >= TOUCH_EVERY_MS) {
      this.db.run("UPDATE api_tokens SET last_used_at = ?, last_used_ip = ? WHERE id = ?", t, ip?.slice(0, 64) ?? null, r.id);
      r.last_used_at = t;
      r.last_used_ip = ip;
    }
    return { ok: true, info: toInfo(r), role: r.role };
  }
}

/** Authenticates `Authorization: Bearer aisw_...`. A token narrows its owner's role; it never widens it. */
export class TokenProvider implements AuthProvider {
  readonly name = "token";

  constructor(private readonly tokens: TokenStore) {}

  authenticate(req: AuthRequest): ProviderOutcome {
    const bearer = bearerFrom(req.headers.authorization);
    if (bearer === null || !bearer.startsWith(TOKEN_PREFIX)) return null;
    const v = this.tokens.verify(bearer, req.ip);
    if (!v.ok) return { invalid: v.reason };
    return {
      principal: { kind: "pat", userId: v.info.userId, name: `${v.info.owner}:${v.info.name}`, role: v.role, scopes: v.info.scopes, tokenId: v.info.id },
    };
  }
}

export interface CreateTokenInput {
  name: string;
  scopes: string[];
  days?: number;
}

export class TokenService {
  constructor(
    private readonly tokens: TokenStore,
    private readonly users: UserStore,
    private readonly audit: AuditSink,
  ) {}

  create(session: SessionInfo, input: CreateTokenInput, meta: RequestMeta): { token: string; info: TokenInfo } {
    const name = input.name.replace(/[\u0000-\u001f]/g, "").trim();
    if (name.length < 1 || name.length > 40) throw new AppError("give the token a name of 1 to 40 characters", 400);
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0) throw new AppError("choose at least one scope", 400);
    for (const s of scopes) if (!isScope(s)) throw new AppError(`unknown scope "${s}" (${SCOPES.join(", ")})`, 400);
    const days = input.days ?? DEFAULT_TOKEN_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) throw new AppError(`a token lives 1 to ${MAX_TOKEN_DAYS} days`, 400);
    const row = this.users.row(session.userId);
    if (!row) throw new AppError("no such user", 404);
    const allowed = new Set(ROLE_PERMISSIONS[row.role]);
    if (!scopes.some((s) => SCOPE_PERMISSIONS[s as keyof typeof SCOPE_PERMISSIONS].some((p) => allowed.has(p)))) {
      throw new AppError(`your role (${row.role}) cannot use ${scopes.length > 1 ? "any of those scopes" : "that scope"}`, 400);
    }
    if (this.tokens.countActive(session.userId) >= MAX_TOKENS_PER_USER) throw new AppError(`you already have ${MAX_TOKENS_PER_USER} active tokens: revoke one first`, 409);
    const made = this.tokens.create(session.userId, name, scopes, days);
    this.audit.record({
      actor: { kind: "session", id: String(session.userId), name: session.username }, ...meta, action: "token.created", target: name, outcome: "allowed",
      detail: { tokenId: made.info.id, scopes, expiresAt: new Date(made.info.expiresAt).toISOString() },
    });
    return made;
  }

  /** A person revokes their own token; an administrator can revoke anyone's. */
  revoke(actor: { userId: number | null; name: string; kind: string; admin: boolean }, id: number, meta: RequestMeta): void {
    const info = this.tokens.get(id);
    if (!info || info.revokedAt !== null || (!actor.admin && info.userId !== actor.userId)) throw new AppError("no such token", 404);
    this.tokens.revoke(id);
    this.audit.record({
      actor: { kind: actor.kind, id: actor.userId === null ? null : String(actor.userId), name: actor.name }, ...meta, action: "token.revoked", target: `${info.owner}:${info.name}`, outcome: "allowed", detail: { tokenId: id },
    });
  }

  /** Switch a token off (it answers 401) or on again, without losing it. Same ownership rule as revoke. */
  setDisabled(actor: { userId: number | null; name: string; kind: string; admin: boolean }, id: number, disabled: boolean, meta: RequestMeta): void {
    const info = this.tokens.get(id);
    if (!info || info.revokedAt !== null || (!actor.admin && info.userId !== actor.userId)) throw new AppError("no such token", 404);
    if ((info.disabledAt !== null) === disabled) return; // already in that state
    this.tokens.setDisabled(id, disabled);
    this.audit.record({
      actor: { kind: actor.kind, id: actor.userId === null ? null : String(actor.userId), name: actor.name }, ...meta, action: disabled ? "token.disabled" : "token.enabled", target: `${info.owner}:${info.name}`, outcome: "allowed", detail: { tokenId: id },
    });
  }
}
