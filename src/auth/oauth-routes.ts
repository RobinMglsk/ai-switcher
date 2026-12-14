import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError } from "../service.js";
import type { RequestMeta } from "./accounts.js";
import type { FailureLimiter } from "./legacy.js";
import { grantableScopes, OAuthError, OAuthRedirectError, type OAuthService } from "./oauth.js";
import { SCOPES } from "./permissions.js";
import type { SessionStore } from "./sessions.js";
import type { UserStore } from "./users.js";

export interface OAuthRoutesDeps {
  service: OAuthService;
  users: UserStore;
  sessions: SessionStore;
  limiter: FailureLimiter;
  meta: (req: FastifyRequest) => RequestMeta;
  /** The single page app, served for the consent screen */
  sendIndex: (reply: FastifyReply) => FastifyReply;
  /** Registration is open to anyone who can reach the box, so it is limited per address */
  registrations?: FailureLimiter;
}

const PUBLIC = { public: true } as const;
const SESSION = { permission: "account.self", sessionOnly: true } as const;

const authorizeFields = {
  client_id: z.string().max(80),
  redirect_uri: z.string().max(512),
  response_type: z.string().max(20),
  code_challenge: z.string().max(128),
  code_challenge_method: z.string().max(10),
  scope: z.string().max(200).optional(),
  state: z.string().max(512).optional(),
  resource: z.string().max(300).optional(),
};
const consentBody = z.object({ ...authorizeFields, chosen: z.array(z.string().max(40)).max(5).optional() }); // extra authorize params are dropped, not rejected: clients may add their own

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function oauthFail(reply: FastifyReply, e: unknown): FastifyReply {
  if (!(e instanceof OAuthError)) throw e;
  const status = e.code === "invalid_client" ? 401 : e.statusCode;
  return reply.code(status).header("cache-control", "no-store").send({ error: e.code, error_description: e.message });
}

export function registerOAuthRoutes(app: FastifyInstance, d: OAuthRoutesDeps): void {
  const { service } = d;
  const scopesSupported = [...SCOPES];

  // ---- discovery (RFC 9728 and RFC 8414)
  const resourceMeta = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.header("cache-control", "public, max-age=300").send({
      resource: service.resource,
      authorization_servers: [service.issuer],
      scopes_supported: scopesSupported,
      bearer_methods_supported: ["header"],
      resource_name: "ai-switch",
    });
  app.get("/.well-known/oauth-protected-resource", { config: PUBLIC }, resourceMeta);
  app.get("/.well-known/oauth-protected-resource/mcp", { config: PUBLIC }, resourceMeta);
  app.get("/.well-known/oauth-authorization-server", { config: PUBLIC }, async (_req, reply) =>
    reply.header("cache-control", "public, max-age=300").send({
      issuer: service.issuer,
      authorization_endpoint: `${service.issuer}/oauth/authorize`,
      token_endpoint: `${service.issuer}/oauth/token`,
      registration_endpoint: `${service.issuer}/oauth/register`,
      revocation_endpoint: `${service.issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: scopesSupported,
      authorization_response_iss_parameter_supported: true,
    }),
  );

  // ---- dynamic client registration (RFC 7591)
  app.post("/oauth/register", { config: PUBLIC }, async (req, reply) => {
    if (d.registrations?.blocked(req.ip)) return reply.code(429).header("retry-after", "3600").send({ error: "too_many_requests", error_description: "too many registrations from this address" });
    d.registrations?.fail(req.ip);
    try {
      const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
      const c = service.register(body, d.meta(req));
      return reply.code(201).send({
        client_id: c.clientId,
        client_name: c.name,
        redirect_uris: c.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_id_issued_at: Math.floor(c.createdAt / 1000),
      });
    } catch (e) {
      return oauthFail(reply, e);
    }
  });

  // ---- the browser leg: validate, then show the consent screen (a page of the single page app)
  app.get("/oauth/authorize", { config: PUBLIC }, async (req, reply) => {
    try {
      service.checkAuthorize((req.query ?? {}) as Record<string, unknown>);
    } catch (e) {
      if (e instanceof OAuthRedirectError) return reply.redirect(service.redirectWith(e.redirectUri, { error: e.code, error_description: e.message, state: e.state }), 302);
      if (e instanceof OAuthError) {
        return reply.code(400).header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'").type("text/html; charset=utf-8")
          .send(`<!doctype html><meta charset="utf-8"><title>ai-switch</title><body style="font:16px monospace;padding:2em"><h1>This sign-in request is not valid</h1><p>${esc(e.message)}</p><p>Go back to the app that sent you here and try again.</p>`);
      }
      throw e;
    }
    return d.sendIndex(reply);
  });

  app.post("/oauth/token", { config: PUBLIC }, async (req, reply) => {
    if (d.limiter.blocked(req.ip)) return reply.code(429).header("retry-after", "60").send({ error: "too_many_requests", error_description: "too many failed attempts" });
    try {
      return reply.header("pragma", "no-cache").send(service.token((req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>, d.meta(req)));
    } catch (e) {
      if (e instanceof OAuthError && e.code !== "unsupported_grant_type") d.limiter.fail(req.ip);
      return oauthFail(reply, e);
    }
  });

  app.post("/oauth/revoke", { config: PUBLIC }, async (req, reply) => {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    if (typeof body.token === "string" && body.token.length < 200) service.revoke(body.token, d.meta(req));
    return reply.code(200).send({});
  });

  // ---- the consent screen talks to these two, with the signed-in session
  app.get("/api/oauth/authorization", { config: SESSION }, async (req) => {
    try {
      const { client, params } = service.checkAuthorize((req.query ?? {}) as Record<string, unknown>);
      const role = d.users.row(req.principal!.userId!)?.role ?? "viewer";
      return {
        client: { name: client.name, registeredAt: client.createdAt },
        redirectUri: params.redirectUri,
        redirectHost: new URL(params.redirectUri).host || new URL(params.redirectUri).protocol,
        requested: params.scopes,
        grantable: params.scopes.filter((s) => grantableScopes(role).includes(s)),
        denyUrl: service.redirectWith(params.redirectUri, { error: "access_denied", state: params.state }),
      };
    } catch (e) {
      if (e instanceof OAuthError) throw new AppError(e.message, 400);
      throw e;
    }
  });

  app.post("/api/oauth/consent", { config: { ...SESSION, stepUp: true } }, async (req) => {
    const r = consentBody.safeParse(req.body ?? {});
    if (!r.success) throw new AppError(`invalid request: ${r.error.issues[0]?.path.join(".") || "body"}`, 400);
    const { chosen, ...q } = r.data;
    try {
      const { params } = service.checkAuthorize(q);
      const p = req.principal!;
      const redirectTo = service.approve({ id: p.userId!, name: p.name, role: p.role }, params, chosen, d.meta(req));
      return { redirectTo };
    } catch (e) {
      if (e instanceof OAuthError) throw new AppError(e.message, 400);
      throw e;
    }
  });

  app.get("/api/account/authorizations", { config: SESSION }, async (req) => ({
    authorizations: service.store.listForUser(req.principal!.userId!).map((g) => ({ id: g.id, client: g.clientName, scopes: g.scopes, createdAt: g.createdAt, lastUsedAt: g.lastUsedAt, lastUsedIp: g.lastUsedIp })),
  }));

  app.delete("/api/account/authorizations/:id", { config: SESSION }, async (req) => {
    const id = Number((req.params as { id?: string }).id);
    if (!Number.isInteger(id) || id < 1) throw new AppError("invalid id", 400);
    const p = req.principal!;
    service.revokeOwn({ id: p.userId!, name: p.name }, id, d.meta(req));
    return { ok: true };
  });
}
