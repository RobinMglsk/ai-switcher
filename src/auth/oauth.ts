import { createHash } from "node:crypto";
import { AppError } from "../service.js";
import type { AuditSink, RequestMeta } from "./accounts.js";
import type { AuditInput } from "./audit.js";
import { randomToken, safeEqual, sha256Hex } from "./crypto.js";
import type { AuthDb } from "./db.js";
import { bearerFrom } from "./legacy.js";
import { isScope, ROLE_PERMISSIONS, SCOPE_PERMISSIONS, SCOPES, type Role, type Scope } from "./permissions.js";
import type { AuthProvider, AuthRequest, ProviderOutcome } from "./service.js";

const ACCESS_PREFIX = "aiswo_";
const REFRESH_PREFIX = "aiswr_";
const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 3600_000;
const DEFAULT_SCOPES: readonly Scope[] = ["ai-switch:read", "ai-switch:operate"];
const MAX_CLIENTS = 200;
const MAX_REDIRECTS = 5;
const MAX_GRANTS_PER_USER = 50;
const TOUCH_EVERY_MS = 60_000;

/** An OAuth error as the spec names it; the routes turn it into a JSON body or a redirect. */
export class OAuthError extends AppError {
  constructor(readonly code: string, message: string, status = 400) {
    super(message, status);
  }
}

export interface OAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
}

export interface Grant {
  id: number;
  clientId: string;
  clientName: string;
  userId: number;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
}

const DANGEROUS_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "about", "blob", "ftp", "ws", "wss"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https, http on loopback only (a local client such as Claude Code), or a private-use app scheme. */
function validRedirectUri(uri: string): URL | null {
  if (uri.length > 512 || /[\u0000- \\]/.test(uri)) return null;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (u.hash || u.username || u.password) return null;
  const scheme = u.protocol.slice(0, -1);
  if (scheme === "https") return u;
  if (scheme === "http") return LOOPBACK.has(u.hostname) ? u : null;
  return DANGEROUS_SCHEMES.has(scheme) ? null : u;
}

/** Exact match, except that a loopback client may pick any port (RFC 8252, section 7.3). */
function redirectMatches(registered: readonly string[], given: string): boolean {
  if (registered.includes(given)) return true;
  const g = validRedirectUri(given);
  if (!g || g.protocol !== "http:") return false;
  return registered.some((r) => {
    const u = validRedirectUri(r);
    return u !== null && u.protocol === "http:" && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
  });
}

const pkceOk = (challenge: string) => /^[A-Za-z0-9_-]{43,128}$/.test(challenge);

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the stored challenge. */
const s256 = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: Scope[];
  state: string | null;
}

interface ClientRow { client_id: string; name: string; redirect_uris: string; created_at: number }
interface GrantRow { id: number; client_id: string; user_id: number; scopes: string; created_at: number; last_used_at: number | null; last_used_ip: string | null; client_name: string }

const toClient = (r: ClientRow): OAuthClient => ({ clientId: r.client_id, name: r.name, redirectUris: JSON.parse(r.redirect_uris) as string[], createdAt: r.created_at });
const toGrant = (r: GrantRow): Grant => ({ id: r.id, clientId: r.client_id, clientName: r.client_name, userId: r.user_id, scopes: JSON.parse(r.scopes) as string[], createdAt: r.created_at, lastUsedAt: r.last_used_at, lastUsedIp: r.last_used_ip });
const GRANT_SELECT = "SELECT g.*, c.name AS client_name FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id";

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export class OAuthStore {
  constructor(
    readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- clients (dynamic registration)

  registerClient(name: string, redirectUris: string[]): OAuthClient {
    const t = this.now();
    // clients that never got a grant are cheap to forget: registration is open to anyone who can reach the box
    this.db.run("DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ? AND client_id NOT IN (SELECT client_id FROM oauth_grants)", t - 7 * 24 * 3600_000);
    const count = Number(this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM oauth_clients")?.c ?? 0);
    if (count >= MAX_CLIENTS) throw new OAuthError("invalid_client_metadata", "too many registered clients; try again later", 429);
    const clientId = `c_${randomToken(16)}`;
    this.db.run("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)", clientId, name, JSON.stringify(redirectUris), t);
    return { clientId, name, redirectUris, createdAt: t };
  }

  client(clientId: string): OAuthClient | undefined {
    const r = this.db.get<ClientRow & Record<string, never>>("SELECT * FROM oauth_clients WHERE client_id = ?", clientId) as ClientRow | undefined;
    return r ? toClient(r) : undefined;
  }

  // ---- codes

  createCode(p: { clientId: string; userId: number; redirectUri: string; challenge: string; scopes: string[] }): string {
    const code = randomToken(32);
    this.db.run(
      "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, scopes, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      sha256Hex(code), p.clientId, p.userId, p.redirectUri, p.challenge, JSON.stringify(p.scopes), this.now() + CODE_TTL_MS,
    );
    return code;
  }

  /**
   * Redeems a code once. A second use of the same code is an attack or a bug: everything issued from it is revoked.
   * Returns the new grant with its tokens, or the reason for refusing.
   */
  exchangeCode(p: { code: string; clientId: string; redirectUri: string; verifierChallenge: string; ip: string | null }): { grant: Grant; tokens: TokenResponse } | { error: string; reused?: Grant } {
    return this.db.transaction(() => {
      const t = this.now();
      const row = this.db.get<{ client_id: string; user_id: number; redirect_uri: string; challenge: string; scopes: string; expires_at: number; used_at: number | null; grant_id: number | null }>(
        "SELECT * FROM oauth_codes WHERE code_hash = ?", sha256Hex(p.code),
      );
      if (!row) return { error: "unknown code" };
      if (row.used_at !== null) {
        const g = row.grant_id === null ? undefined : this.grant(row.grant_id);
        if (row.grant_id !== null) this.revokeGrant(row.grant_id);
        return g ? { error: "code already used", reused: g } : { error: "code already used" };
      }
      this.db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", t, sha256Hex(p.code));
      if (row.expires_at <= t) return { error: "code expired" };
      if (row.client_id !== p.clientId) return { error: "code was issued to another client" };
      if (row.redirect_uri !== p.redirectUri) return { error: "redirect_uri does not match" };
      if (!safeEqual(row.challenge, p.verifierChallenge)) return { error: "code_verifier does not match" };
      const user = this.db.get<{ disabled: number }>("SELECT disabled FROM users WHERE id = ?", row.user_id);
      if (!user || user.disabled === 1) return { error: "user is disabled" };
      // keep the number of live authorizations per person bounded: the oldest unused ones go first
      const live = this.db.all<{ id: number }>("SELECT id FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC", row.user_id);
      for (const old of live.slice(MAX_GRANTS_PER_USER - 1)) this.revokeGrant(old.id);
      const { lastInsertRowid } = this.db.run("INSERT INTO oauth_grants (client_id, user_id, scopes, created_at, last_used_at, last_used_ip) VALUES (?, ?, ?, ?, ?, ?)", row.client_id, row.user_id, row.scopes, t, t, p.ip?.slice(0, 64) ?? null);
      this.db.run("UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?", lastInsertRowid, sha256Hex(p.code));
      this.db.run("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?", t, row.client_id);
      return { grant: this.grant(lastInsertRowid)!, tokens: this.issue(lastInsertRowid, JSON.parse(row.scopes) as string[]) };
    });
  }

  /** Rotates a refresh token. Using one that was already rotated means it leaked: the whole grant is revoked. */
  refresh(p: { refreshToken: string; clientId: string; ip: string | null }): { grant: Grant; tokens: TokenResponse } | { error: string; reused?: Grant } {
    return this.db.transaction(() => {
      const t = this.now();
      const row = this.db.get<{ id: number; grant_id: number; refresh_expires_at: number; refresh_used_at: number | null }>("SELECT * FROM oauth_tokens WHERE refresh_hash = ?", sha256Hex(p.refreshToken));
      if (!row) return { error: "unknown refresh token" };
      const grant = this.grant(row.grant_id);
      if (!grant || grant.clientId !== p.clientId) return { error: "refresh token was issued to another client" };
      if (row.refresh_used_at !== null) {
        this.revokeGrant(grant.id);
        return { error: "refresh token already used", reused: grant };
      }
      if (row.refresh_expires_at <= t) return { error: "refresh token expired" };
      const g = this.db.get<{ revoked_at: number | null }>("SELECT revoked_at FROM oauth_grants WHERE id = ?", grant.id);
      if (g?.revoked_at != null) return { error: "authorization was revoked" };
      const user = this.db.get<{ disabled: number }>("SELECT disabled FROM users WHERE id = ?", grant.userId);
      if (!user || user.disabled === 1) return { error: "user is disabled" };
      this.db.run("UPDATE oauth_tokens SET refresh_used_at = ? WHERE id = ?", t, row.id);
      this.db.run("UPDATE oauth_grants SET last_used_at = ?, last_used_ip = ? WHERE id = ?", t, p.ip?.slice(0, 64) ?? null, grant.id);
      return { grant, tokens: this.issue(grant.id, grant.scopes) };
    });
  }

  private issue(grantId: number, scopes: string[]): TokenResponse {
    const t = this.now();
    const access = `${ACCESS_PREFIX}${randomToken(32)}`;
    const refresh = `${REFRESH_PREFIX}${randomToken(32)}`;
    // rotated and expired rows only matter for reuse detection, which needs them for as long as the refresh token would have lived
    this.db.run("DELETE FROM oauth_tokens WHERE refresh_expires_at < ?", t);
    this.db.run(
      "INSERT INTO oauth_tokens (grant_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      grantId, sha256Hex(access), t + ACCESS_TTL_MS, sha256Hex(refresh), t + REFRESH_TTL_MS, t,
    );
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: scopes.join(" ") };
  }

  // ---- grants

  grant(id: number): Grant | undefined {
    const r = this.db.get<GrantRow & Record<string, never>>(`${GRANT_SELECT} WHERE g.id = ?`, id) as GrantRow | undefined;
    return r ? toGrant(r) : undefined;
  }

  listForUser(userId: number): Grant[] {
    return this.db.all<GrantRow & Record<string, never>>(`${GRANT_SELECT} WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.id DESC`, userId).map((r) => toGrant(r as unknown as GrantRow));
  }

  revokeGrant(id: number): boolean {
    this.db.run("DELETE FROM oauth_tokens WHERE grant_id = ? AND refresh_used_at IS NULL", id); // nothing can be refreshed any more
    this.db.run("UPDATE oauth_tokens SET access_expires_at = 0 WHERE grant_id = ?", id);
    return this.db.run("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", this.now(), id).changes === 1;
  }

  revokeForUser(userId: number): number {
    this.db.run("DELETE FROM oauth_codes WHERE user_id = ? AND used_at IS NULL", userId); // approved but not yet redeemed
    let n = 0;
    for (const g of this.listForUser(userId)) if (this.revokeGrant(g.id)) n++;
    return n;
  }

  /** RFC 7009: any token of the grant, access or refresh, ends the whole grant. Unknown tokens are ignored. */
  revokeByToken(token: string): Grant | undefined {
    const h = sha256Hex(token);
    const row = this.db.get<{ grant_id: number }>("SELECT grant_id FROM oauth_tokens WHERE access_hash = ? OR refresh_hash = ?", h, h);
    const g = row ? this.grant(row.grant_id) : undefined;
    if (g && this.revokeGrant(g.id)) return g;
    return undefined;
  }

  /** The live grant behind an access token, or the reason it is not valid. */
  verifyAccess(token: string, ip: string | null): { ok: true; grant: Grant; role: Role; username: string } | { ok: false; reason: string } {
    const row = this.db.get<{ grant_id: number; access_expires_at: number }>("SELECT grant_id, access_expires_at FROM oauth_tokens WHERE access_hash = ?", sha256Hex(token));
    if (!row) return { ok: false, reason: "unknown_token" };
    const t = this.now();
    if (row.access_expires_at <= t) return { ok: false, reason: "expired" };
    const g = this.db.get<GrantRow & { revoked_at: number | null; role: Role; disabled: number; username: string } & Record<string, never>>(
      `SELECT g.*, c.name AS client_name, u.role, u.disabled, u.username FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id JOIN users u ON u.id = g.user_id WHERE g.id = ?`, row.grant_id,
    ) as (GrantRow & { revoked_at: number | null; role: Role; disabled: number; username: string }) | undefined;
    if (!g) return { ok: false, reason: "unknown_token" };
    if (g.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (g.disabled === 1) return { ok: false, reason: "user_disabled" };
    if (g.last_used_at === null || t - g.last_used_at >= TOUCH_EVERY_MS) {
      this.db.run("UPDATE oauth_grants SET last_used_at = ?, last_used_ip = ? WHERE id = ?", t, ip?.slice(0, 64) ?? null, g.id);
      g.last_used_at = t;
    }
    return { ok: true, grant: toGrant(g), role: g.role, username: g.username };
  }
}

/** Authenticates `Authorization: Bearer aiswo_...`, and only on the MCP endpoint the token was issued for. */
export class OAuthProvider implements AuthProvider {
  readonly name = "oauth";

  constructor(private readonly store: OAuthStore) {}

  authenticate(req: AuthRequest): ProviderOutcome {
    const bearer = bearerFrom(req.headers.authorization);
    if (bearer === null || !bearer.startsWith(ACCESS_PREFIX)) return null;
    if (req.url.split("?")[0] !== "/mcp") return { forbidden: "oauth_token_is_for_mcp_only" };
    const v = this.store.verifyAccess(bearer, req.ip);
    if (!v.ok) return { invalid: v.reason };
    return {
      principal: { kind: "oauth", userId: v.grant.userId, name: `${v.username}:${v.grant.clientName}`, role: v.role, scopes: v.grant.scopes, clientId: v.grant.clientId, tokenId: v.grant.id },
    };
  }
}

/** The scopes a person may hand to an app: those that contain at least one permission their role has. */
export function grantableScopes(role: Role): Scope[] {
  const allowed = ROLE_PERMISSIONS[role];
  return SCOPES.filter((s) => SCOPE_PERMISSIONS[s].some((p) => allowed.has(p)));
}

function parseScopes(raw: string | undefined | null): Scope[] {
  const list = raw && raw.trim() ? [...new Set(raw.trim().split(/\s+/))] : [...DEFAULT_SCOPES];
  for (const s of list) if (!isScope(s)) throw new OAuthError("invalid_scope", `unknown scope "${s.slice(0, 40)}"`);
  return list as Scope[];
}

export interface OAuthServiceOptions {
  store: OAuthStore;
  origin: string;
  audit: AuditSink;
}

/** Validation and decisions shared by the routes: the HTTP layer only moves data in and out. */
export class OAuthService {
  readonly resource: string;
  readonly issuer: string;

  constructor(private readonly o: OAuthServiceOptions) {
    this.issuer = o.origin;
    this.resource = `${o.origin}/mcp`;
  }

  get store(): OAuthStore {
    return this.o.store;
  }

  register(body: { client_name?: unknown; redirect_uris?: unknown; token_endpoint_auth_method?: unknown; grant_types?: unknown; response_types?: unknown }, meta: RequestMeta): OAuthClient {
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_REDIRECTS || !uris.every((u) => typeof u === "string")) {
      throw new OAuthError("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECTS} addresses`);
    }
    for (const u of uris as string[]) if (!validRedirectUri(u)) throw new OAuthError("invalid_redirect_uri", `redirect uri not allowed: use https, http on localhost, or an app scheme`);
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") throw new OAuthError("invalid_client_metadata", "only public clients (token_endpoint_auth_method none) are supported");
    const grants = body.grant_types;
    if (grants !== undefined && (!Array.isArray(grants) || !grants.every((g) => g === "authorization_code" || g === "refresh_token"))) throw new OAuthError("invalid_client_metadata", "grant_types may only be authorization_code and refresh_token");
    const name = (typeof body.client_name === "string" ? body.client_name : "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 60) || "unnamed app";
    const client = this.o.store.registerClient(name, [...new Set(uris as string[])]);
    this.o.audit.record({ actor: { kind: "anonymous", id: null, name: null }, ...meta, action: "oauth.client_registered", target: name, outcome: "allowed", detail: { clientId: client.clientId, redirectUris: client.redirectUris } });
    return client;
  }

  /** Checks an authorization request. Errors here are shown to the person, never redirected: the redirect address is not trusted yet. */
  checkAuthorize(q: Record<string, unknown>): { client: OAuthClient; params: AuthorizeParams } {
    const str = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
    const clientId = str("client_id");
    const client = clientId ? this.o.store.client(clientId) : undefined;
    if (!client) throw new OAuthError("invalid_request", "unknown client_id");
    const redirectUri = str("redirect_uri");
    if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    return { client, params: this.checkRest(q, client, redirectUri) };
  }

  /** The rest can be reported back to the client by redirect, because the redirect address is now trusted. */
  private checkRest(q: Record<string, unknown>, client: OAuthClient, redirectUri: string): AuthorizeParams {
    const str = (k: string) => (typeof q[k] === "string" ? (q[k] as string) : undefined);
    const state0 = str("state") ?? null;
    if (str("response_type") !== "code") throw new OAuthRedirectError("unsupported_response_type", "response_type must be code", redirectUri, state0);
    const challenge = str("code_challenge");
    if (!challenge || !pkceOk(challenge) || str("code_challenge_method") !== "S256") throw new OAuthRedirectError("invalid_request", "PKCE with code_challenge_method=S256 is required", redirectUri, state0);
    const resource = str("resource");
    if (resource !== undefined && resource !== this.resource) throw new OAuthRedirectError("invalid_target", `resource must be ${this.resource}`, redirectUri, state0);
    const state = str("state") ?? null;
    if (state !== null && state.length > 512) throw new OAuthRedirectError("invalid_request", "state is too long", redirectUri, null);
    let scopes: Scope[];
    try {
      scopes = parseScopes(str("scope"));
    } catch (e) {
      if (e instanceof OAuthError) throw new OAuthRedirectError(e.code, e.message, redirectUri, state);
      throw e;
    }
    return { clientId: client.clientId, redirectUri, codeChallenge: challenge, scopes, state };
  }

  /** The address to send the browser to: back to the client with a code, or with an error. */
  redirectWith(redirectUri: string, params: Record<string, string | null>): string {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
    u.searchParams.set("iss", this.issuer);
    return u.toString();
  }

  /** The person approved (after a fresh step-up): they get to choose a subset of what was asked. */
  approve(user: { id: number; name: string; role: Role }, p: AuthorizeParams, chosen: string[] | undefined, meta: RequestMeta): string {
    const allowed = new Set<string>(grantableScopes(user.role));
    const scopes = (chosen ?? p.scopes).filter((s) => p.scopes.includes(s as Scope) && allowed.has(s));
    if (scopes.length === 0) throw new AppError("choose at least one permission the app asked for and your role allows", 400);
    const code = this.o.store.createCode({ clientId: p.clientId, userId: user.id, redirectUri: p.redirectUri, challenge: p.codeChallenge, scopes });
    const client = this.o.store.client(p.clientId)!;
    this.o.audit.record({ actor: { kind: "session", id: String(user.id), name: user.name }, ...meta, action: "oauth.approved", target: client.name, outcome: "allowed", detail: { clientId: p.clientId, scopes, redirect: new URL(p.redirectUri).origin } });
    return this.redirectWith(p.redirectUri, { code, state: p.state });
  }

  token(form: Record<string, unknown>, meta: RequestMeta): TokenResponse {
    const str = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : undefined);
    const clientId = str("client_id");
    if (!clientId || !this.o.store.client(clientId)) throw new OAuthError("invalid_client", "unknown client_id", 401);
    const record = (action: string, grant: Grant | undefined, detail: Record<string, unknown> = {}) => {
      const denied = action.endsWith("_failed") || action === "oauth.reuse_detected";
      const event: AuditInput = { actor: { kind: "oauth", id: grant ? String(grant.userId) : null, name: grant?.clientName ?? null }, ...meta, action, target: grant?.clientName ?? clientId, outcome: denied ? "denied" : "allowed", detail: { clientId, ...detail } };
      // a client that keeps retrying a dead code or refresh token must not fill the log
      if (denied) this.o.audit.throttled(`${meta.ip}|${action}|${clientId}|${grant?.id}|${String(detail.reason)}`, event);
      else this.o.audit.record(event);
    };
    const grantType = str("grant_type");
    if (grantType === "authorization_code") {
      const code = str("code"), verifier = str("code_verifier"), redirectUri = str("redirect_uri");
      if (!code || !verifier || !redirectUri) throw new OAuthError("invalid_request", "code, code_verifier and redirect_uri are required");
      if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) throw new OAuthError("invalid_grant", "code_verifier is not valid");
      const r = this.o.store.exchangeCode({ code, clientId, redirectUri, verifierChallenge: s256(verifier), ip: meta.ip });
      if ("error" in r) {
        record(r.reused ? "oauth.reuse_detected" : "oauth.token_failed", r.reused, { reason: r.error, grant: "authorization_code" });
        throw new OAuthError("invalid_grant", r.error);
      }
      record("oauth.token_issued", r.grant, { grant: "authorization_code", scopes: r.grant.scopes });
      return r.tokens;
    }
    if (grantType === "refresh_token") {
      const refresh = str("refresh_token");
      if (!refresh) throw new OAuthError("invalid_request", "refresh_token is required");
      const r = this.o.store.refresh({ refreshToken: refresh, clientId, ip: meta.ip });
      if ("error" in r) {
        record(r.reused ? "oauth.reuse_detected" : "oauth.token_failed", r.reused, { reason: r.error, grant: "refresh_token" });
        throw new OAuthError("invalid_grant", r.error);
      }
      record("oauth.token_refreshed", r.grant);
      return r.tokens;
    }
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  }

  revoke(token: string, meta: RequestMeta): void {
    const g = this.o.store.revokeByToken(token);
    if (g) this.o.audit.record({ actor: { kind: "oauth", id: String(g.userId), name: g.clientName }, ...meta, action: "oauth.revoked", target: g.clientName, outcome: "allowed", detail: { grantId: g.id, by: "client" } });
  }

  revokeOwn(user: { id: number; name: string }, grantId: number, meta: RequestMeta): void {
    const g = this.o.store.grant(grantId);
    if (!g || g.userId !== user.id || !this.o.store.revokeGrant(grantId)) throw new AppError("no such authorization", 404);
    this.o.audit.record({ actor: { kind: "session", id: String(user.id), name: user.name }, ...meta, action: "oauth.revoked", target: g.clientName, outcome: "allowed", detail: { grantId, by: "user" } });
  }
}

/** An error that goes back to the client in the redirect (the address was already checked against the registration). */
export class OAuthRedirectError extends OAuthError {
  constructor(code: string, message: string, readonly redirectUri: string, readonly state: string | null) {
    super(code, message);
  }
}
