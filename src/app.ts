import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AccountService } from "./auth/accounts.js";
import { createBackup, type BackupSources } from "./backup.js";
import { AuditLog, createThrottle, csvHeader, csvRow, type AuditFilter, type AuditInput, type AuditOutcome } from "./auth/audit.js";
import { cookieName } from "./auth/cookies.js";
import type { ScryptParams } from "./auth/crypto.js";
import type { AuthDb } from "./auth/db.js";
import { InviteStore } from "./auth/invites.js";
import { ChallengeStore, PasskeyService, PasskeyStore, type PasskeyConfig } from "./auth/passkeys.js";
import { OAuthProvider, OAuthService, OAuthStore } from "./auth/oauth.js";
import { registerOAuthRoutes, type OAuthRoutesDeps } from "./auth/oauth-routes.js";
import { registerAccountRoutes, type AccountRoutesDeps } from "./auth/routes.js";
import { SessionProvider } from "./auth/session-provider.js";
import { DEFAULT_SESSION_POLICY, SessionStore, type SessionPolicy } from "./auth/sessions.js";
import { TokenProvider, TokenService, TokenStore } from "./auth/tokens.js";
import { DEFAULT_LOCKOUT, UserStore, type LockoutPolicy } from "./auth/users.js";
import { FailureLimiter, MIN_TOKEN_LENGTH } from "./auth/legacy.js";
import type { Permission } from "./auth/permissions.js";
import { actorOf, can, needsStepUp, stepUpSatisfied } from "./auth/principal.js";
import { AuthService, LegacyTokenProvider, type AuditDescriptor, type AuthProvider } from "./auth/service.js";
import { z } from "zod";
import { createMcpServer } from "./mcp.js";
import type { ModelService } from "./models/service.js";
import type { StatusHistory } from "./history.js";
import { AppError, type ContainerAction, type ServiceManager } from "./service.js";

export interface AppOptions {
  manager: ServiceManager;
  /** Model downloads and llama.cpp presets. The /api/models routes only exist when this is set */
  models?: ModelService;
  /** Samples of memory use and mode over the last day. GET /api/history only exists when this is set */
  history?: StatusHistory;
  /** The legacy shared bearer token (an admin) */
  token: string;
  publicDir: string;
  logger?: boolean;
  limiter?: FailureLimiter;
  /** Extra credential providers tried before the legacy token (sessions, API tokens, OAuth) */
  providers?: AuthProvider[];
  /** The audit log. The /api/audit routes only exist when this is set */
  audit?: AuditLog;
  /** Users, sessions, password + one-time code sign-in and enrollment. Without it only the shared token exists */
  accounts?: AccountsSetup;
  /** Where the backup comes from. The /api/backup route only exists when this is set */
  backup?: BackupSources;
  /** Serve https. The key and certificate are read by the caller */
  tls?: { key: Buffer; cert: Buffer };
  /** Host names (without port) the service answers to; any other Host header gets 421 (DNS rebinding). Unset: no check */
  allowedHosts?: string[];
}

export interface AccountsSetup {
  db: AuthDb;
  masterKey: Buffer;
  /** The public origin (https://host:port): used for links, the CSRF check and to decide on Secure cookies */
  origin?: string;
  secureCookies?: boolean;
  issuer?: string;
  session?: Partial<SessionPolicy>;
  lockout?: Partial<LockoutPolicy>;
  /** auto: the shared token stops working once the first administrator has enrolled. on / off: always / never */
  legacyToken?: "auto" | "on" | "off";
  /** Passkeys (WebAuthn). Needs a host name for rpId and the exact https origin */
  passkeys?: PasskeyConfig;
  scrypt?: ScryptParams;
  now?: () => number;
}

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Only these files are ever served from the public directory. */
export const FONT_FILES = [
  "Archivo-normal.woff2",
  "InstrumentSerif-normal.woff2",
  "InstrumentSerif-italic.woff2",
  "JetBrainsMono-normal.woff2",
] as const;

const LONG_CACHE = "public, max-age=604800, immutable";

const STATIC: Record<string, { file: string; type: string; cache?: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/theme.js": { file: "theme.js", type: "text/javascript; charset=utf-8" },
  "/ui.js": { file: "ui.js", type: "text/javascript; charset=utf-8" },
  "/models.js": { file: "models.js", type: "text/javascript; charset=utf-8" },
  "/auth.js": { file: "auth.js", type: "text/javascript; charset=utf-8" },
  "/account.js": { file: "account.js", type: "text/javascript; charset=utf-8" },
  "/admin.js": { file: "admin.js", type: "text/javascript; charset=utf-8" },
  "/webauthn.js": { file: "webauthn.js", type: "text/javascript; charset=utf-8" },
  "/history.js": { file: "history.js", type: "text/javascript; charset=utf-8" },
  "/qr.js": { file: "qr.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml", cache: LONG_CACHE },
  ...Object.fromEntries(
    FONT_FILES.map((f) => [`/fonts/${f}`, { file: `fonts/${f}`, type: "font/woff2", cache: LONG_CACHE }]),
  ),
};

const ACTIONS = new Set<ContainerAction>(["start", "stop", "restart"]);

const entriesSchema = z.record(z.string().max(60), z.string().max(1000)).refine((o) => Object.keys(o).length <= 60, "too many keys");
const downloadBody = z
  .object({ store: z.string().max(60), folder: z.string().max(120).optional(), repo: z.string().max(200), file: z.string().max(1024), revision: z.string().max(120).optional() })
  .strict();
const verifyBody = z
  .object({ store: z.string().max(60), path: z.string().max(1024), repo: z.string().max(200), file: z.string().max(1024).optional(), revision: z.string().max(120).optional() })
  .strict();
const moveBody = z.object({ to: z.enum(["top", "up", "down", "bottom"]) }).strict();
const limitBody = z.object({ bytesPerSec: z.number().int().nullable() }).strict();
const infoQuery = z.object({ store: z.string().max(60), path: z.string().max(1024), ctx: z.coerce.number().int().min(1).max(100_000_000).optional() }).strict();
const presetBody = z.object({ entries: entriesSchema, restart: z.boolean().optional() }).strict();
const createPresetBody = z.object({ name: z.string().max(80), entries: entriesSchema, restart: z.boolean().optional() }).strict();

function parseBody<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new AppError(`invalid request: ${first?.path.join(".") || "body"} ${first?.message ?? ""}`.trim(), 400);
}

/** Paths that must declare what they need: the API, sign-in, OAuth and the MCP endpoint. */
const guarded = (path: string) => /^\/(api|auth|oauth|\.well-known)\//.test(path) || path === "/mcp";

/** Enrollment tokens (in the path) and OAuth codes or tokens (in the query) must not end up in the request log. */
export function maskSecrets(url: string): string {
  const [path = "", query] = url.split("?");
  const p = path.replace(/(\/invite\/)[^/]+/g, "$1***");
  return query === undefined ? p : `${p}?${query.replace(/\b(code|token|refresh_token|code_verifier|client_secret|password)=[^&]*/g, "$1=***")}`;
}

/** The path as the router sees it (percent-decoded), for requests that matched no route. */
function decodedPath(url: string): string {
  const raw = url.split("?")[0]!;
  try {
    return decodeURIComponent(raw);
  } catch {
    return "/api/"; // not decodable: treat as guarded so it is refused rather than let through
  }
}

const flag = (v: string | undefined) => v === "true" || v === "1";

/** Route options that declare the permission a route needs, and optionally how to describe the action in the audit log. */
const needs = (permission: Permission, audit?: (req: FastifyRequest) => AuditDescriptor) => ({ config: { permission, ...(audit ? { audit } : {}) } });

const str = (v: unknown, max = 200): string | null => (typeof v === "string" ? v.slice(0, max) : null);
const keysOf = (v: unknown): string[] => (v && typeof v === "object" ? Object.keys(v).sort().slice(0, 60) : []);
const paramsOf = (req: FastifyRequest) => (req.params ?? {}) as Record<string, string | undefined>;
const queryOf = (req: FastifyRequest) => (req.query ?? {}) as Record<string, string | undefined>;
const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {});

const OUTCOMES: readonly AuditOutcome[] = ["allowed", "denied", "error"];
const toMs = (v: string | undefined): number | undefined => {
  if (!v) return undefined;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) ? n : undefined;
};

function auditFilter(q: Record<string, string | undefined>): AuditFilter {
  if (q.outcome && !OUTCOMES.includes(q.outcome as AuditOutcome)) throw new AppError(`outcome must be one of ${OUTCOMES.join(", ")}`, 400);
  return {
    actor: q.actor || undefined,
    action: q.action || undefined,
    outcome: (q.outcome as AuditOutcome) || undefined,
    from: toMs(q.from),
    to: toMs(q.to),
    limit: Number(q.limit) || undefined,
    before: Number(q.before) || undefined,
  };
}

export interface RouteInfo {
  method: string;
  url: string;
  permission?: Permission;
  public?: boolean;
  optionalAuth?: boolean;
  authOnly?: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every /api and /mcp route with what it declares, for tests and documentation */
    routeTable: RouteInfo[];
  }
}

export function buildApp(opts: AppOptions): FastifyInstance {
  if (opts.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`AI_SWITCH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const { manager, token } = opts;
  const limiter = opts.limiter ?? new FailureLimiter();
  const app = Fastify({ logger: opts.logger ? { serializers: { req: (req: FastifyRequest) => ({ method: req.method, url: maskSecrets(req.url), host: req.headers.host, remoteAddress: req.ip }) } } : false, bodyLimit: 1_000_000, ...(opts.tls ? { https: { ...opts.tls, minVersion: "TLSv1.2" as const } } : {}) }) as unknown as FastifyInstance;

  // A browser that was tricked into sending a request to this box under an attacker's name (DNS rebinding) sends that name as Host.
  const allowedHosts = opts.allowedHosts ? new Set(opts.allowedHosts.map((h) => h.toLowerCase())) : undefined;
  if (allowedHosts) {
    app.addHook("onRequest", async (req, reply) => {
      const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
      if (!allowedHosts.has(host)) return reply.code(421).send({ error: "this host name is not served here" });
    });
  }

  // OAuth token and registration requests are form-encoded (RFC 6749); a repeated field is an error, not "last one wins"
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(body as string)) {
      if (k in out) return done(new AppError(`parameter ${k.slice(0, 40)} is repeated`, 400));
      out[k] = v;
    }
    done(null, out);
  });

  // Fail closed: a route under /api or /mcp that forgets to declare what it needs would be open to any valid credential.
  const routeTable: RouteInfo[] = [];
  app.decorate("routeTable", routeTable);
  app.addHook("onRoute", (route) => {
    const url = route.url;
    if (!guarded(url)) return;
    const c = route.config ?? {};
    if (!(c.permission || c.public || c.optionalAuth || c.authOnly)) throw new Error(`route ${String(route.method)} ${url} declares no permission`);
    for (const method of ([] as string[]).concat(route.method as string | string[])) {
      routeTable.push({ method, url, permission: c.permission, public: c.public, optionalAuth: c.optionalAuth, authOnly: c.authOnly });
    }
  });

  app.addHook("onSend", async (_req, reply) => {
    if (opts.tls) reply.header("strict-transport-security", "max-age=15552000"); // 180 days, this host only
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not found" }));

  // ---- audit plumbing: a failure to write the log is reported loudly but never turns a done action into an error
  const audit = opts.audit;
  const anonymous = { kind: "anonymous", id: null, name: null };
  const meta = (req: FastifyRequest) => ({ ip: req.ip, userAgent: req.headers["user-agent"], requestId: String(req.id) });
  let auditFailures = 0; // in a row: /healthz turns unhealthy at 3, so a full or read-only disk is noticed
  const record = (input: AuditInput): void => {
    if (!audit) return;
    try {
      audit.record(input);
      auditFailures = 0;
    } catch (e) {
      auditFailures++;
      app.log.error({ err: e, action: input.action, failuresInARow: auditFailures }, "AUDIT WRITE FAILED: the action went ahead without an audit record");
    }
  };
  const recordThrottled = createThrottle(record);

  // ---- accounts: users, sessions, invites; the session provider is tried before the legacy token
  const acc = opts.accounts;
  const providers: AuthProvider[] = [];
  let legacyEnabled = (): boolean => true;
  let accountRoutes: AccountRoutesDeps | undefined;
  let oauthRoutes: OAuthRoutesDeps | undefined;
  if (acc) {
    const secure = acc.secureCookies ?? acc.origin?.startsWith("https:") ?? false;
    const mode = acc.legacyToken ?? "auto";
    legacyEnabled = () => (mode === "on" ? true : mode === "off" ? false : acc.db.getSetting("legacy_disabled") !== "1");
    const users = new UserStore(acc.db, acc.now, { ...DEFAULT_LOCKOUT, ...acc.lockout });
    const sessions = new SessionStore(acc.db, { ...DEFAULT_SESSION_POLICY, ...acc.session }, acc.now);
    const invites = new InviteStore(acc.db, acc.now);
    const origin = acc.origin?.replace(/\/+$/, "");
    const expectedOrigins = (r: { protocol: string; host: string | undefined }) => (origin ? [origin] : r.host ? [`${r.protocol}://${r.host}`] : []);
    const tokenStore = new TokenStore(acc.db, acc.now);
    const oauthStore = origin ? new OAuthStore(acc.db, acc.now) : undefined; // OAuth needs one fixed public address to be the issuer
    const passkeyStore = acc.passkeys ? new PasskeyStore(acc.db, acc.now) : undefined;
    const service = new AccountService({
      db: acc.db, users, sessions, tokens: tokenStore, oauth: oauthStore, invites, masterKey: acc.masterKey, origin, issuer: acc.issuer, now: acc.now, scrypt: acc.scrypt, passkeys: passkeyStore,
      audit: { record, throttled: recordThrottled },
      onFirstAdmin: () => {
        if (mode !== "auto") return;
        acc.db.setSetting("legacy_disabled", "1");
        record({ actor: { kind: "system", id: null, name: "ai-switch" }, action: "auth.legacy_token_disabled", outcome: "allowed", detail: { reason: "the first administrator enrolled" } });
      },
    });
    const passkeys =
      acc.passkeys && passkeyStore
        ? {
            store: passkeyStore,
            service: new PasskeyService({ config: acc.passkeys, db: acc.db, users, sessions, passkeys: passkeyStore, challenges: new ChallengeStore(acc.db, acc.now), accounts: service, audit: { record, throttled: recordThrottled }, now: acc.now }),
          }
        : undefined;
    const tokens = { store: tokenStore, service: new TokenService(tokenStore, users, { record, throttled: recordThrottled }) };
    const name = cookieName(secure);
    providers.push(new SessionProvider(sessions, name, (r) => expectedOrigins(r)), new TokenProvider(tokenStore));
    if (oauthStore && origin) {
      providers.push(new OAuthProvider(oauthStore));
      oauthRoutes = {
        service: new OAuthService({ store: oauthStore, origin, audit: { record, throttled: recordThrottled } }), users, sessions, limiter,
        meta: (req) => ({ ip: req.ip, userAgent: req.headers["user-agent"] ?? null, requestId: String(req.id) }),
        sendIndex: (reply) => reply.header("content-security-policy", CSP).type("text/html; charset=utf-8").send(indexHtml),
        registrations: new FailureLimiter(20, 3600_000),
      };
    }
    accountRoutes = {
      service, users, sessions, invites, cookie: { name, secure }, limiter, expectedOrigins, meta: (req) => ({ ip: req.ip, userAgent: req.headers["user-agent"] ?? null, requestId: String(req.id) }), record, legacyEnabled, passkeys, tokens,
    };
  }
  const auth = new AuthService({ providers: [...providers, ...(opts.providers ?? []), new LegacyTokenProvider(token, legacyEnabled)], limiter });

  // ---- public: health + static UI (the UI holds no secrets; every action needs a credential)
  app.get("/healthz", async (_req, reply) => (auditFailures >= 3 ? reply.code(503).send({ ok: false, audit: "failing" }) : { ok: true }));
  for (const [route, { file, type, cache }] of Object.entries(STATIC)) {
    const body = readFileSync(join(opts.publicDir, file));
    app.get(route, async (_req, reply) => {
      if (cache) reply.header("cache-control", cache);
      return reply.header("content-security-policy", CSP).type(type).send(body);
    });
  }

  // the enrollment link opens the same single page; the page reads the token from the path
  const indexHtml = readFileSync(join(opts.publicDir, "index.html"));
  app.get("/invite/:token", async (_req, reply) => reply.header("content-security-policy", CSP).type("text/html; charset=utf-8").send(indexHtml));

  // ---- everything under /api, /auth and /mcp needs a valid credential (unless public), and the permission its route declares
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    // Decide on the route that matched, not on the raw URL: the router decodes %61pi to api, a regex on req.url does not.
    const path = req.routeOptions.url ?? decodedPath(req.url);
    if (!guarded(path)) return; // not a route (404) or a public static page
    const cfg = req.routeOptions.config ?? {};
    if (cfg.public) return;

    const result = await auth.authenticate({ headers: req.headers, ip: req.ip, url: req.url, method: req.method, protocol: req.protocol, host: req.headers.host });
    if (!result.ok) {
      if (cfg.optionalAuth && result.status === 401) return; // anonymous is fine here
      const action = result.status === 429 ? "auth.blocked" : "auth.failed";
      recordThrottled(`${req.ip}|${action}|${result.reason}`, { actor: anonymous, ...meta(req), action, outcome: "denied", detail: { reason: result.reason, path: path } });
      for (const [k, v] of Object.entries(result.headers)) reply.header(k, v);
      // RFC 9728: tell an MCP client where to learn how to sign in
      if (path === "/mcp" && result.status === 401 && oauthRoutes) reply.header("www-authenticate", `Bearer resource_metadata="${oauthRoutes.service.issuer}/.well-known/oauth-protected-resource"`);
      return reply.code(result.status).send({ error: result.error });
    }
    const principal = result.principal;
    req.principal = principal;
    const denied = (reason: string, permission?: Permission) =>
      recordThrottled(`${principal.kind}:${principal.name}|${req.method} ${req.routeOptions.url}|${reason}`, {
        actor: actorOf(principal), ...meta(req), action: "access.denied", target: `${req.method} ${req.routeOptions.url}`, outcome: "denied", detail: { reason, permission },
      });

    if (cfg.sessionOnly && principal.kind !== "session") { denied("session_only"); return reply.code(403).send({ error: "this needs a signed-in browser session" }); }
    if (cfg.bearerOnly && principal.kind === "session") { denied("bearer_only"); return reply.code(403).send({ error: "this endpoint takes a bearer token, not a session" }); }
    if (cfg.permission) {
      if (!can(principal, cfg.permission)) {
        denied("permission", cfg.permission);
        return reply.code(403).send({ error: `permission denied: ${cfg.permission} is not allowed for this ${principal.kind === "session" ? "user" : "credential"}` });
      }
      if ((needsStepUp(cfg.permission) || cfg.stepUp) && !stepUpSatisfied(principal, Date.now())) {
        return reply.code(403).send({ error: "step_up_required" });
      }
    }
  });

  // The audit descriptor is built once the body is parsed; the outcome is recorded when the response is done.
  app.addHook("preHandler", async (req: FastifyRequest) => {
    const describe = req.routeOptions.config?.audit;
    if (!describe || !req.principal) return;
    try {
      req.auditInfo = describe(req);
    } catch {
      req.auditInfo = null;
    }
  });
  const recordRequest = (req: FastifyRequest, status: number, extra: Record<string, unknown> = {}): void => {
    const info = req.auditInfo;
    if (!info || !req.principal) return;
    record({
      actor: actorOf(req.principal),
      ...meta(req),
      action: info.action,
      target: info.target ?? null,
      outcome: status < 400 ? "allowed" : status === 401 || status === 403 ? "denied" : "error",
      detail: { ...info.detail, ...extra, status },
    });
  };
  app.addHook("onResponse", async (req: FastifyRequest, reply: FastifyReply) => recordRequest(req, reply.statusCode));

  if (accountRoutes) registerAccountRoutes(app, accountRoutes);
  if (oauthRoutes) registerOAuthRoutes(app, oauthRoutes);

  // ---- REST API
  app.get("/api/status", needs("status.read"), async () => manager.status());
  if (opts.history) {
    const history = opts.history;
    app.get("/api/history", needs("status.read"), async () => history.view());
  }

  app.post<{ Params: { mode: string }; Querystring: { wait?: string; timeout?: string } }>(
    "/api/mode/:mode",
    needs("services.control", (req) => ({ action: "mode.switch", target: str(paramsOf(req).mode), detail: { wait: flag(queryOf(req).wait) } })),
    async (req) => {
      const wait = req.query.wait === "true" || req.query.wait === "1";
      const seconds = Math.min(Math.max(Number(req.query.timeout) || 180, 1), 600);
      return manager.switchMode(req.params.mode, { waitReadyMs: wait ? seconds * 1000 : 0 });
    },
  );

  app.post<{ Params: { name: string; action: string } }>("/api/containers/:name/:action", needs("services.control", (req) => ({ action: `container.${str(paramsOf(req).action, 20)}`, target: str(paramsOf(req).name) })), async (req) => {
    const action = req.params.action as ContainerAction;
    if (!ACTIONS.has(action)) throw new AppError(`unknown action "${req.params.action}" (start, stop, restart)`, 400);
    return manager.containerAction(req.params.name, action);
  });

  app.get<{ Params: { name: string }; Querystring: { tail?: string } }>("/api/containers/:name/logs", needs("logs.read", (req) => ({ action: "logs.read", target: str(paramsOf(req).name), detail: { tail: Number(queryOf(req).tail) || 100 } })), async (req) => {
    const logs = await manager.logs(req.params.name, Number(req.query.tail) || 100);
    return { name: req.params.name, logs };
  });

  // ---- models: downloads, files and llama.cpp presets (only when configured)
  const models = opts.models;
  if (models) {
    app.get("/api/models", needs("models.read"), async () => models.overview());

    app.get<{ Querystring: { q?: string; gguf?: string } }>("/api/models/hf/search", needs("models.read"), async (req) => ({
      results: await models.searchRepos(req.query.q ?? "", { gguf: req.query.gguf !== "false" }),
    }));
    app.get<{ Querystring: { repo?: string; store?: string; revision?: string } }>("/api/models/hf/files", needs("models.read"), async (req) => {
      const { repo, store, revision } = req.query;
      if (!repo || !store) throw new AppError("repo and store are required", 400);
      return { repo, files: await models.repoFiles(repo, store, revision) };
    });

    app.get("/api/models/downloads", needs("models.read"), async () => {
      await models.ready;
      return { downloads: models.downloads.list(), speedLimitBps: models.downloads.speedLimit };
    });
    app.put("/api/models/downloads/limit", needs("models.download", (req) => ({ action: "download.limit", target: "all", detail: { bytesPerSec: Number(bodyOf(req).bytesPerSec) || 0 } })), async (req) => ({
      speedLimitBps: await models.downloads.setSpeedLimit(parseBody(limitBody, req.body).bytesPerSec),
    }));
    app.post<{ Params: { id: string } }>("/api/models/downloads/:id/pause", needs("models.download", (req) => ({ action: "download.pause", target: str(paramsOf(req).id, 40) })), async (req) => models.downloads.pause(req.params.id));
    app.post<{ Params: { id: string } }>("/api/models/downloads/:id/resume", needs("models.download", (req) => ({ action: "download.resume", target: str(paramsOf(req).id, 40) })), async (req) => models.downloads.resume(req.params.id));
    app.post<{ Params: { id: string } }>("/api/models/downloads/:id/move", needs("models.download", (req) => ({ action: "download.move", target: str(paramsOf(req).id, 40), detail: { to: str(bodyOf(req).to, 10) } })), async (req) => models.downloads.move(req.params.id, parseBody(moveBody, req.body).to));
    app.post("/api/models/downloads", needs("models.download", (req) => ({ action: "download.start", target: `${str(bodyOf(req).store, 60)}:${str(bodyOf(req).repo, 100)}/${str(bodyOf(req).file, 150)}` })), async (req, reply) => {
      const job = await models.startDownload(parseBody(downloadBody, req.body));
      return reply.code(202).send(job);
    });
    app.delete<{ Params: { id: string }; Querystring: { discard?: string } }>("/api/models/downloads/:id", needs("models.download", (req) => ({ action: "download.cancel", target: str(paramsOf(req).id, 40), detail: { discard: flag(queryOf(req).discard) } })), async (req) => {
      const job = models.downloads.get(req.params.id);
      if (!job) throw new AppError(`unknown download "${req.params.id}"`, 404);
      if (job.status === "queued" || job.status === "downloading" || job.status === "paused") return models.downloads.cancel(req.params.id, { discard: flag(req.query.discard) });
      models.downloads.dismiss(req.params.id);
      return job;
    });

    app.post<{ Params: { id: string } }>("/api/models/stores/:id/refresh", needs("models.download", (req) => ({ action: "store.refresh", target: str(paramsOf(req).id, 60) })), async (req) => models.refreshStore(req.params.id));
    app.delete<{ Querystring: { store?: string; path?: string; force?: string } }>("/api/models/files", needs("models.delete", (req) => ({ action: "model.delete", target: `${str(queryOf(req).store, 60)}:${str(queryOf(req).path, 240)}`, detail: { force: flag(queryOf(req).force) } })), async (req) => {
      const { store, path } = req.query;
      if (!store || !path) throw new AppError("store and path are required", 400);
      return { deleted: await models.deleteFile(store, path, { force: flag(req.query.force) }) };
    });

    app.get("/api/models/verify", needs("models.read"), async () => ({ jobs: models.verifyJobs() }));
    app.post("/api/models/verify", needs("models.download", (req) => ({ action: "model.verify", target: `${str(bodyOf(req).store, 60)}:${str(bodyOf(req).path, 240)}`, detail: { repo: str(bodyOf(req).repo, 100) } })), async (req, reply) =>
      reply.code(202).send(await models.startVerify(parseBody(verifyBody, req.body))),
    );

    app.get<{ Querystring: { store?: string; path?: string; ctx?: string } }>("/api/models/info", needs("models.read"), async (req) => {
      const { store, path, ctx } = parseBody(infoQuery, req.query);
      return models.inspect(store, path, { ctx });
    });
    app.get<{ Params: { name: string } }>("/api/models/presets/:name/fit", needs("presets.read"), async (req) => models.presetFit(req.params.name));
    app.get("/api/models/presets", needs("presets.read"), async () => models.presetState());
    app.get("/api/models/bench", needs("presets.read"), async () => models.benchState());
    app.get("/api/models/loaded", needs("presets.read"), async () => models.loaded());
    app.post<{ Params: { name: string }; Querystring: { restart?: string } }>("/api/models/presets/:name/load", needs("services.control", (req) => ({ action: "preset.load", target: str(paramsOf(req).name, 80), detail: { restart: queryOf(req).restart !== "false" } })), async (req) =>
      models.loadPreset(req.params.name, { restart: req.query.restart !== "false" }),
    );
    app.post<{ Params: { name: string } }>("/api/models/presets/:name/bench", needs("services.control", (req) => ({ action: "preset.bench", target: str(paramsOf(req).name, 80) })), async (req, reply) =>
      reply.code(202).send(await models.startBench(req.params.name)),
    );
    app.post("/api/models/presets", needs("presets.write", (req) => ({ action: "preset.create", target: str(bodyOf(req).name, 80), detail: { keys: keysOf(bodyOf(req).entries), restart: bodyOf(req).restart === true } })), async (req, reply) => {
      const b = parseBody(createPresetBody, req.body);
      return reply.code(201).send(await models.createPreset(b.name, b.entries, { restart: b.restart }));
    });
    app.put<{ Params: { name: string } }>("/api/models/presets/:name", needs("presets.write", (req) => ({ action: "preset.save", target: str(paramsOf(req).name, 80), detail: { keys: keysOf(bodyOf(req).entries), restart: bodyOf(req).restart === true } })), async (req) => {
      const b = parseBody(presetBody, req.body);
      return models.savePreset(req.params.name, b.entries, { restart: b.restart });
    });
    app.delete<{ Params: { name: string }; Querystring: { restart?: string } }>("/api/models/presets/:name", needs("presets.write", (req) => ({ action: "preset.remove", target: str(paramsOf(req).name, 80), detail: { restart: flag(queryOf(req).restart) } })), async (req) =>
      models.removePreset(req.params.name, { restart: flag(req.query.restart) }),
    );
  }

  // ---- audit log (only when configured)
  if (audit) {
    app.get("/api/audit", needs("audit.read"), async (req) => ({ events: audit.list(auditFilter(queryOf(req))), head: audit.head() }));
    app.get("/api/audit/verify", needs("audit.read"), async (req) => audit.verifyYielding({ expectedHead: queryOf(req).head || undefined }));
    app.get(
      "/api/audit/export",
      needs("audit.read", (req) => ({ action: "audit.export", detail: { format: queryOf(req).format ?? "json", filter: keysOf(Object.fromEntries(Object.entries(queryOf(req)).filter(([, v]) => v))) } })),
      async (req, reply) => {
        const q = queryOf(req);
        const format = q.format ?? "json";
        if (format !== "json" && format !== "csv") throw new AppError("format must be json or csv", 400);
        const filter = auditFilter(q);
        const stamp = new Date().toISOString().slice(0, 10);
        // streamed page by page; the head is taken first so that the export ends exactly there
        const head = audit.head();
        const pages = audit.pages(filter, head?.id ?? 0);
        async function* csv() {
          yield csvHeader();
          for await (const page of pages) yield page.map(csvRow).join("");
        }
        async function* json() {
          yield `{"exportedAt":${JSON.stringify(new Date().toISOString())},"head":${JSON.stringify(head)},"events":[`;
          let separator = "\n";
          for await (const page of pages) {
            yield separator + page.map((r) => JSON.stringify(r)).join(",\n");
            separator = ",\n";
          }
          yield "\n]}\n";
        }
        // onResponse does not run when the client hangs up mid-download, and what it already got must still be on record
        let finished = false;
        reply.raw.once("finish", () => { finished = true; });
        reply.raw.once("close", () => { if (!finished) recordRequest(req, reply.statusCode, { aborted: true }); });
        return reply
          .header("content-disposition", `attachment; filename="ai-switch-audit-${stamp}.${format}"`)
          .type(format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8")
          .send(Readable.from(format === "csv" ? csv() : json(), { objectMode: false }));
      },
    );
  }

  // ---- backup (administrators, fresh sign-in; never offered to tokens or MCP because the archive holds the master key)
  if (opts.backup) {
    const sources = opts.backup;
    app.get("/api/backup", needs("backup.create", () => ({ action: "backup.create" })), async (_req, reply) => {
      const b = createBackup(sources);
      return reply.header("content-disposition", `attachment; filename="${b.filename}"`).header("cache-control", "no-store").type("application/gzip").send(b.data);
    });
  }

  // ---- MCP (streamable HTTP, stateless)
  app.post("/mcp", { config: { authOnly: true, bearerOnly: true } }, async (req, reply) => {
    reply.hijack();
    const principal = req.principal!;
    const hidden = new Map<string, Permission>();
    const server = createMcpServer(manager, models, { principal, hidden, audit: (e) => record({ actor: actorOf(principal), ...meta(req), ...e }) });
    // a tool the caller may not see answers "not found"; the attempt still belongs in the audit log
    const call = req.body as { method?: unknown; params?: { name?: unknown } } | undefined;
    if (call?.method === "tools/call" && typeof call.params?.name === "string" && hidden.has(call.params.name)) {
      const name = call.params.name.slice(0, 60);
      recordThrottled(`${principal.kind}:${principal.name}|mcp:${name}`, { actor: actorOf(principal), ...meta(req), action: "access.denied", target: `mcp:${name}`, outcome: "denied", detail: { permission: hidden.get(call.params.name), via: "mcp" } });
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header("allow", "POST").send({ error: "this MCP endpoint is stateless: use POST" });
  app.get("/mcp", { config: { authOnly: true, bearerOnly: true } }, notAllowed);
  app.delete("/mcp", { config: { authOnly: true, bearerOnly: true } }, notAllowed);

  return app;
}
