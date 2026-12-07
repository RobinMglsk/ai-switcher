import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppError } from "../service.js";
import type { AccountService, RequestMeta } from "./accounts.js";
import type { AuditInput } from "./audit.js";
import { clearCookie, serializeCookie } from "./cookies.js";
import type { FailureLimiter } from "./legacy.js";
import type { InviteStore } from "./invites.js";
import type { PasskeyService, PasskeyStore } from "./passkeys.js";
import { MAX_TOKEN_DAYS, type TokenService, type TokenStore } from "./tokens.js";
import { ROLES } from "./permissions.js";
import type { Principal } from "./principal.js";
import type { AuthRequest } from "./service.js";
import { originAllowed } from "./session-provider.js";
import type { SessionStore } from "./sessions.js";
import type { User, UserStore } from "./users.js";

export interface AccountRoutesDeps {
  service: AccountService;
  users: UserStore;
  sessions: SessionStore;
  invites: InviteStore;
  cookie: { name: string; secure: boolean };
  limiter: FailureLimiter;
  expectedOrigins: (req: Pick<AuthRequest, "headers" | "method" | "protocol" | "host">) => string[];
  meta: (req: FastifyRequest) => RequestMeta;
  record: (input: AuditInput) => void;
  /** Whether the legacy shared token still works (shown to administrators) */
  legacyEnabled: () => boolean;
  /** Present when passkeys are enabled */
  passkeys?: { service: PasskeyService; store: PasskeyStore };
  tokens: { service: TokenService; store: TokenStore };
}

const password = z.string().min(1).max(256);
const code = z.string().max(40);

const loginBody = z.object({ username: z.string().max(64), password, otp: code.optional(), recovery: code.optional() }).strict();
const startBody = z.object({ password, username: z.string().max(64).optional() }).strict();
const finishBody = z.object({ code }).strict();
const stepUpBody = z.object({ password, otp: code }).strict();
const changePasswordBody = z.object({ current: password, otp: code, next: password }).strict();
const webauthnBody = z.object({ challengeId: z.string().min(1).max(64), response: z.record(z.string(), z.unknown()), name: z.string().max(40).optional() }).strict();
const inviteOptionsBody = z.object({ username: z.string().max(64).optional() }).strict();
const createTokenBody = z.object({ name: z.string().min(1).max(40), scopes: z.array(z.string().max(40)).min(1).max(5), days: z.number().int().min(1).max(MAX_TOKEN_DAYS).optional() }).strict();
const inviteBody = z.object({ username: z.string().max(64), role: z.enum(ROLES) }).strict();
const updateBody = z.object({ role: z.enum(ROLES).optional(), disabled: z.boolean().optional() }).strict().refine((b) => b.role !== undefined || b.disabled !== undefined, "nothing to change");

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new AppError(`invalid request: ${first?.path.join(".") || "body"} ${first?.message ?? ""}`.trim(), 400);
}

const publicUser = (u: User) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role });

function idParam(req: FastifyRequest): number {
  const n = Number((req.params as { id?: string }).id);
  if (!Number.isInteger(n) || n < 1) throw new AppError("invalid id", 400);
  return n;
}

const SESSION_ROUTE = { permission: "account.self", sessionOnly: true } as const;

export function registerAccountRoutes(app: FastifyInstance, d: AccountRoutesDeps): void {
  const principalOf = (req: FastifyRequest): Principal => req.principal!;
  const sessionOf = (req: FastifyRequest) => {
    const s = d.sessions.get(principalOf(req).sessionId!);
    if (!s) throw new AppError("not signed in", 401);
    return s;
  };

  const assertOrigin = (req: FastifyRequest): void => {
    const r = { headers: req.headers, method: req.method, protocol: req.protocol, host: req.headers.host };
    if (!originAllowed(r, d.expectedOrigins(r), false)) throw new AppError("request refused (cross-site)", 403);
  };
  const gate = (req: FastifyRequest): void => {
    if (d.limiter.blocked(req.ip)) throw new AppError("too many failed attempts, wait a minute", 429);
  };
  /** Wrong guesses on the public endpoints count against the address. */
  async function counted<T>(req: FastifyRequest, fn: () => Promise<T> | T): Promise<T> {
    try {
      const out = await fn();
      d.limiter.reset(req.ip);
      return out;
    } catch (e) {
      if (e instanceof AppError && [400, 401, 404, 409].includes(e.statusCode)) d.limiter.fail(req.ip);
      throw e;
    }
  }
  const setCookie = (reply: FastifyReply, token: string, expiresAt: number) =>
    reply.header("set-cookie", serializeCookie(d.cookie.name, token, { maxAgeSeconds: (expiresAt - Date.now()) / 1000, secure: d.cookie.secure }));

  // ---- public: who am I, sign in, enroll ---------------------------------------------------------------------------------

  /** What the UI needs before anyone has signed in: is there a session, and does the box still need its first administrator? */
  app.get("/auth/session", { config: { optionalAuth: true } }, async (req) => {
    const p = req.principal;
    const signedIn = p && p.kind === "session" ? p : undefined;
    return {
      authenticated: signedIn !== undefined,
      user: signedIn ? publicUser(d.users.get(signedIn.userId!)!) : undefined,
      stepUpUntil: signedIn?.stepUpUntil ?? 0,
      setupRequired: d.users.count() === 0,
      methods: { password: true, passkey: d.passkeys !== undefined },
      legacyToken: d.legacyEnabled(),
    };
  });

  app.post("/auth/password", { config: { public: true } }, async (req, reply) => {
    assertOrigin(req);
    gate(req);
    const b = parse(loginBody, req.body);
    const r = await counted(req, () => d.service.login(b, d.meta(req)));
    setCookie(reply, r.session.token, r.session.expiresAt);
    return { user: publicUser(r.user), usedRecoveryCode: r.usedRecoveryCode, recoveryCodesLeft: r.recoveryCodesLeft };
  });

  app.get<{ Params: { token: string } }>("/auth/invite/:token", { config: { public: true } }, async (req) => {
    gate(req);
    const info = await counted(req, () => {
      const i = d.service.inviteInfo(req.params.token);
      if (!i) throw new AppError("this link is invalid or has expired", 404);
      return i;
    });
    return info;
  });

  app.post<{ Params: { token: string } }>("/auth/invite/:token/start", { config: { public: true } }, async (req) => {
    assertOrigin(req);
    gate(req);
    const b = parse(startBody, req.body);
    return counted(req, () => d.service.enrollStart(req.params.token, b, d.meta(req)));
  });

  app.post<{ Params: { token: string } }>("/auth/invite/:token/finish", { config: { public: true } }, async (req, reply) => {
    assertOrigin(req);
    gate(req);
    const b = parse(finishBody, req.body);
    const r = await counted(req, () => d.service.finishEnroll(req.params.token, b.code, d.meta(req)));
    setCookie(reply, r.session.token, r.session.expiresAt);
    return reply.code(201).send({ user: publicUser(r.user), recoveryCodes: r.recoveryCodes });
  });

  // ---- a signed-in browser session ---------------------------------------------------------------------------------------

  app.post("/auth/logout", { config: SESSION_ROUTE }, async (req, reply) => {
    const p = principalOf(req);
    d.sessions.revoke(p.sessionId!);
    d.record({ actor: { kind: "session", id: String(p.userId), name: p.name }, ...d.meta(req), action: "auth.logout", outcome: "allowed" });
    reply.header("set-cookie", clearCookie(d.cookie.name, d.cookie.secure));
    return { ok: true };
  });

  app.post("/auth/step-up", { config: SESSION_ROUTE }, async (req) => {
    const b = parse(stepUpBody, req.body);
    gate(req);
    const until = await counted(req, () => d.service.stepUp(sessionOf(req), b, d.meta(req)));
    return { stepUpUntil: until };
  });

  app.get("/api/account", { config: SESSION_ROUTE }, async (req) => {
    const p = principalOf(req);
    const current = sessionOf(req);
    return {
      user: publicUser(d.users.get(p.userId!)!),
      stepUpUntil: current.stepUpUntil,
      recoveryCodesLeft: d.service.recoveryCodesLeft(p.userId!),
      passkeysAvailable: d.passkeys !== undefined,
      passkeys: d.passkeys?.store.list(p.userId!) ?? [],
      passwordLogin: d.users.row(p.userId!)?.password_hash != null && d.users.row(p.userId!)?.totp_secret_enc != null,
      sessions: d.sessions.list(p.userId!).map((s) => ({ id: s.id, current: s.id === current.id, method: s.method, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, ip: s.ip, userAgent: s.userAgent })),
    };
  });

  app.post("/api/account/password", { config: SESSION_ROUTE }, async (req) => {
    const b = parse(changePasswordBody, req.body);
    gate(req);
    await counted(req, () => d.service.changePassword(sessionOf(req), b, d.meta(req)));
    return { ok: true };
  });

  app.post("/api/account/recovery-codes", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => ({ codes: d.service.regenerateRecoveryCodes(sessionOf(req), d.meta(req)) }));

  app.delete("/api/account/sessions/:id", { config: SESSION_ROUTE }, async (req, reply) => {
    const p = principalOf(req);
    const id = idParam(req);
    const target = d.sessions.get(id);
    if (!target || target.userId !== p.userId) throw new AppError("no such session", 404);
    d.sessions.revoke(id);
    d.record({ actor: { kind: "session", id: String(p.userId), name: p.name }, ...d.meta(req), action: "account.session_revoked", target: String(id), outcome: "allowed" });
    if (id === p.sessionId) reply.header("set-cookie", clearCookie(d.cookie.name, d.cookie.secure));
    return { ok: true };
  });

  app.delete("/api/account/sessions", { config: SESSION_ROUTE }, async (req) => {
    const p = principalOf(req);
    const ended = d.sessions.revokeForUser(p.userId!, p.sessionId);
    d.record({ actor: { kind: "session", id: String(p.userId), name: p.name }, ...d.meta(req), action: "account.sessions_revoked", outcome: "allowed", detail: { ended } });
    return { ended };
  });

  // ---- API tokens ---------------------------------------------------------------------------------------------------------

  const tokenView = (t: { id: number; name: string; scopes: string[]; createdAt: number; expiresAt: number; lastUsedAt: number | null; lastUsedIp: string | null; disabledAt: number | null }) => ({
    id: t.id, name: t.name, scopes: t.scopes, createdAt: t.createdAt, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, lastUsedIp: t.lastUsedIp, disabledAt: t.disabledAt,
  });

  app.get("/api/account/tokens", { config: SESSION_ROUTE }, async (req) => ({ tokens: d.tokens.store.listForUser(principalOf(req).userId!).map(tokenView) }));

  app.post("/api/account/tokens", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req, reply) => {
    const b = parse(createTokenBody, req.body);
    const made = d.tokens.service.create(sessionOf(req), b, d.meta(req));
    // the only time the token is ever shown
    return reply.code(201).send({ token: made.token, info: tokenView(made.info) });
  });

  app.delete("/api/account/tokens/:id", { config: SESSION_ROUTE }, async (req) => {
    const p = principalOf(req);
    d.tokens.service.revoke({ userId: p.userId, name: p.name, kind: "session", admin: false }, idParam(req), d.meta(req));
    return { ok: true };
  });

  for (const [verb, disabled] of [["disable", true], ["enable", false]] as const) {
    app.post(`/api/account/tokens/:id/${verb}`, { config: SESSION_ROUTE }, async (req) => {
      const p = principalOf(req);
      d.tokens.service.setDisabled({ userId: p.userId, name: p.name, kind: "session", admin: false }, idParam(req), disabled, d.meta(req));
      return { ok: true };
    });
    app.post(`/api/tokens/:id/${verb}`, { config: { permission: "tokens.manage.all" } }, async (req) => {
      const p = principalOf(req);
      d.tokens.service.setDisabled({ userId: p.userId, name: p.name, kind: p.kind, admin: true }, idParam(req), disabled, d.meta(req));
      return { ok: true };
    });
  }

  app.get("/api/tokens", { config: { permission: "tokens.manage.all" } }, async () => ({ tokens: d.tokens.store.listAll().map((t) => ({ ...tokenView(t), owner: t.owner })) }));

  app.delete("/api/tokens/:id", { config: { permission: "tokens.manage.all" } }, async (req) => {
    const p = principalOf(req);
    d.tokens.service.revoke({ userId: p.userId, name: p.name, kind: p.kind, admin: true }, idParam(req), d.meta(req));
    return { ok: true };
  });

  // ---- passkeys (only when configured) ---------------------------------------------------------------------------------

  const pk = d.passkeys;
  if (pk) {
    app.post("/auth/passkey/options", { config: { public: true } }, async (req) => {
      assertOrigin(req);
      gate(req);
      return pk.service.loginOptions();
    });

    app.post("/auth/passkey/verify", { config: { public: true } }, async (req, reply) => {
      assertOrigin(req);
      gate(req);
      const b = parse(webauthnBody, req.body);
      const r = await counted(req, () => pk.service.login({ challengeId: b.challengeId, response: b.response as never }, d.meta(req)));
      setCookie(reply, r.session.token, r.session.expiresAt);
      return { user: publicUser(r.user), passkey: r.passkey };
    });

    app.post<{ Params: { token: string } }>("/auth/invite/:token/passkey/options", { config: { public: true } }, async (req) => {
      assertOrigin(req);
      gate(req);
      const b = parse(inviteOptionsBody, req.body);
      return counted(req, () => pk.service.inviteOptions(req.params.token, b, d.meta(req)));
    });

    app.post<{ Params: { token: string } }>("/auth/invite/:token/passkey/verify", { config: { public: true } }, async (req, reply) => {
      assertOrigin(req);
      gate(req);
      const b = parse(webauthnBody, req.body);
      const r = await counted(req, () => pk.service.inviteFinish(req.params.token, { challengeId: b.challengeId, response: b.response as never, name: b.name }, d.meta(req)));
      setCookie(reply, r.session.token, r.session.expiresAt);
      return reply.code(201).send({ user: publicUser(r.user), recoveryCodes: [] });
    });

    app.post("/auth/passkey/step-up/options", { config: SESSION_ROUTE }, async (req) => pk.service.stepUpOptions(sessionOf(req)));

    app.post("/auth/passkey/step-up/verify", { config: SESSION_ROUTE }, async (req) => {
      const b = parse(webauthnBody, req.body);
      gate(req);
      const until = await counted(req, () => pk.service.stepUp(sessionOf(req), { challengeId: b.challengeId, response: b.response as never }, d.meta(req)));
      return { stepUpUntil: until };
    });

    app.post("/api/account/passkeys/options", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => pk.service.addOptions(sessionOf(req)));

    app.post("/api/account/passkeys/verify", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req, reply) => {
      const b = parse(webauthnBody, req.body);
      return reply.code(201).send({ passkey: await pk.service.addFinish(sessionOf(req), { challengeId: b.challengeId, response: b.response as never, name: b.name }, d.meta(req)) });
    });

    app.delete("/api/account/passkeys/:id", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => {
      pk.service.remove(sessionOf(req), idParam(req), d.meta(req));
      return { ok: true };
    });
  }

  // ---- password + one-time code on an account that signed up with a passkey ------------------------------------------

  app.post("/api/account/password-login/start", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => d.service.addPasswordStart(sessionOf(req), parse(z.object({ password }).strict(), req.body), d.meta(req)));

  app.post("/api/account/password-login/finish", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => ({ recoveryCodes: d.service.addPasswordFinish(sessionOf(req), parse(finishBody, req.body), d.meta(req)) }));

  app.delete("/api/account/password-login", { config: { ...SESSION_ROUTE, stepUp: true } }, async (req) => {
    d.service.removePasswordLogin(sessionOf(req), d.meta(req));
    return { ok: true };
  });

  // ---- administrators ---------------------------------------------------------------------------------------------------

  app.get("/api/users", { config: { permission: "users.read" } }, async () => ({
    users: d.users.list().map((u) => ({ ...publicUser(u), disabled: u.disabled, hasPassword: u.hasPassword, hasTotp: u.hasTotp, passkeys: d.passkeys?.store.count(u.id) ?? 0, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt })),
    invites: d.invites.listOpen().map((i) => ({ id: i.id, username: i.username, role: i.role, purpose: i.purpose, createdBy: i.createdBy, expiresAt: i.expiresAt })),
    legacyTokenEnabled: d.legacyEnabled(),
  }));

  app.post("/api/users/invite", { config: { permission: "users.manage" } }, async (req, reply) => {
    const b = parse(inviteBody, req.body);
    const r = d.service.createInvite(principalOf(req), b, d.meta(req));
    return reply.code(201).send({ link: r.link, username: r.invite.username, role: r.invite.role, expiresAt: r.invite.expiresAt });
  });

  app.delete("/api/users/invites/:id", { config: { permission: "users.manage" } }, async (req) => {
    d.service.revokeInvite(principalOf(req), idParam(req), d.meta(req));
    return { ok: true };
  });

  app.put("/api/users/:id", { config: { permission: "users.manage" } }, async (req) => {
    const b = parse(updateBody, req.body);
    return { user: publicUser(d.service.updateUser(principalOf(req), idParam(req), b, d.meta(req))) };
  });

  app.delete("/api/users/:id", { config: { permission: "users.manage" } }, async (req) => {
    d.service.removeUser(principalOf(req), idParam(req), d.meta(req));
    return { ok: true };
  });

  app.post("/api/users/:id/reset", { config: { permission: "users.manage" } }, async (req) => {
    const r = d.service.resetUser(principalOf(req), idParam(req), d.meta(req));
    return { link: r.link };
  });
}
