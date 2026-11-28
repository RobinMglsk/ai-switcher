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
    /** Reachable without credentials (sign-in, OAuth metadata, ...) */
    public?: boolean;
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
}

/** A provider returns a principal, `null` when the credential is not its kind, or `{ invalid }` when it is its kind but wrong. */
export type ProviderOutcome = { principal: Principal } | { invalid: string } | null;

export interface AuthProvider {
  readonly name: string;
  authenticate(req: AuthRequest): Promise<ProviderOutcome> | ProviderOutcome;
}

export type AuthResult =
  | { ok: true; principal: Principal }
  | { ok: false; status: 401 | 429; error: string; reason: string; headers: Record<string, string> };

/** The original shared bearer token. It maps to an admin until the accounts system takes over. */
export class LegacyTokenProvider implements AuthProvider {
  readonly name = "legacy";
  constructor(private readonly token: string) {}

  authenticate(req: AuthRequest): ProviderOutcome {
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
      this.limiter.fail(req.ip);
      return { ok: false, status: 401, error: "invalid or missing bearer token", reason: out.invalid, headers: { "www-authenticate": "Bearer" } };
    }
    this.limiter.fail(req.ip);
    const presented = bearerFrom(req.headers.authorization) !== null;
    return {
      ok: false,
      status: 401,
      error: "invalid or missing bearer token",
      reason: presented ? "invalid_credentials" : "no_credentials",
      headers: { "www-authenticate": "Bearer" },
    };
  }
}
