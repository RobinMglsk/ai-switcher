import type { IncomingHttpHeaders } from "node:http";
import type { FastifyRequest } from "fastify";
import { bearerFrom, FailureLimiter, tokenMatches } from "./legacy.js";
import type { Permission } from "./permissions.js";
import type { Principal } from "./principal.js";

/** What an audited action looks like; the request hook fills in who, when, from where and the outcome. */
export interface AuditDescriptor {
  action: string;
  target?: string | null;
  detail?: Record<string, unknown>;
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** The permission a route needs. Every /api route must declare one (or `public` / `authOnly`), or the server will not start */
    permission?: Permission;
    /** Needs a valid credential but no particular permission (the MCP endpoint checks permissions per tool) */
    authOnly?: boolean;
    /** Needs a freshly re-authenticated session, even though the permission itself does not say so */
    stepUp?: boolean;
    /** Reachable without credentials (sign-in, OAuth metadata, ...) */
    public?: boolean;
    /** Public, but a valid credential is recognised when present (for "who am I" style routes) */
    optionalAuth?: boolean;
    /** Only a signed-in browser session may call this, not a token */
    sessionOnly?: boolean;
    /** Only a bearer credential may call this, not a cookie session */
    bearerOnly?: boolean;
    /** Describes the action for the audit log; evaluated after the body is parsed */
    audit?: (req: FastifyRequest) => AuditDescriptor | null;
  }
  interface FastifyRequest {
    principal?: Principal;
    auditInfo?: AuditDescriptor | null;
  }
}

export interface AuthRequest {
  headers: IncomingHttpHeaders;
  ip: string;
  url: string;
  method: string;
  protocol: string;
  host: string | undefined;
}

/**
 * A provider returns a principal, `null` when the credential is not its kind, `{ invalid }` when it is its kind but wrong
 * (counts against the address), or `{ forbidden }` when it is valid but must not be used this way (a cross-site request).
 */
export type ProviderOutcome = { principal: Principal } | { invalid: string } | { forbidden: string } | null;

export interface AuthProvider {
  readonly name: string;
  authenticate(req: AuthRequest): Promise<ProviderOutcome> | ProviderOutcome;
}

export type AuthResult =
  | { ok: true; principal: Principal }
  | { ok: false; status: 401 | 403 | 429; error: string; reason: string; headers: Record<string, string> };

/** The original shared bearer token. It maps to an admin until the accounts system takes over. */
export class LegacyTokenProvider implements AuthProvider {
  readonly name = "legacy";
  constructor(
    private readonly token: string,
    /** Switched off once real accounts exist */
    private readonly enabled: () => boolean = () => true,
  ) {}

  authenticate(req: AuthRequest): ProviderOutcome {
    if (!this.enabled()) return null;
    const provided = bearerFrom(req.headers.authorization);
    if (provided === null || !tokenMatches(provided, this.token)) return null;
    return { principal: { kind: "legacy", userId: null, name: "legacy-token", role: "admin", scopes: null } };
  }
}

export interface AuthServiceOptions {
  providers: AuthProvider[];
  limiter: FailureLimiter;
}

export class AuthService {
  readonly limiter: FailureLimiter;
  private readonly providers: AuthProvider[];

  constructor(opts: AuthServiceOptions) {
    this.providers = opts.providers;
    this.limiter = opts.limiter;
  }

  async authenticate(req: AuthRequest): Promise<AuthResult> {
    if (this.limiter.blocked(req.ip)) {
      return { ok: false, status: 429, error: "too many failed attempts", reason: "blocked", headers: { "retry-after": "60" } };
    }
    for (const provider of this.providers) {
      const out = await provider.authenticate(req);
      if (out === null) continue;
      if ("principal" in out) {
        this.limiter.reset(req.ip);
        return { ok: true, principal: out.principal };
      }
      if ("forbidden" in out) return { ok: false, status: 403, error: `request refused (${out.forbidden})`, reason: out.forbidden, headers: {} };
      this.limiter.fail(req.ip);
      return { ok: false, status: 401, error: "invalid or missing bearer token", reason: out.invalid, headers: { "www-authenticate": "Bearer" } };
    }
    // Presenting a wrong credential counts against the address; presenting none (an expired cookie, a first visit) does not.
    const presented = bearerFrom(req.headers.authorization) !== null;
    if (presented) this.limiter.fail(req.ip);
    return {
      ok: false,
      status: 401,
      error: "invalid or missing bearer token",
      reason: presented ? "invalid_credentials" : "no_credentials",
      headers: { "www-authenticate": "Bearer" },
    };
  }
}
