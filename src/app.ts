import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { bearerFrom, FailureLimiter, MIN_TOKEN_LENGTH, tokenMatches } from "./auth.js";
import { createMcpServer } from "./mcp.js";
import { AppError, type ContainerAction, type ServiceManager } from "./service.js";

export interface AppOptions {
  manager: ServiceManager;
  token: string;
  publicDir: string;
  logger?: boolean;
  limiter?: FailureLimiter;
}

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
};

const ACTIONS = new Set<ContainerAction>(["start", "stop", "restart"]);

export function buildApp(opts: AppOptions): FastifyInstance {
  if (opts.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`AI_SWITCH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  const { manager, token } = opts;
  const limiter = opts.limiter ?? new FailureLimiter();
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1_000_000 });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });

  // ---- public: health + static UI (the UI holds no secrets; every action needs the token)
  app.get("/healthz", async () => ({ ok: true }));
  for (const [route, { file, type }] of Object.entries(STATIC)) {
    const body = readFileSync(join(opts.publicDir, file));
    app.get(route, async (_req, reply) => reply.header("content-security-policy", CSP).type(type).send(body));
  }

  // ---- everything under /api and /mcp needs the bearer token
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split("?")[0]!;
    if (!(path.startsWith("/api/") || path === "/mcp")) return;
    if (limiter.blocked(req.ip)) {
      return reply.code(429).header("retry-after", "60").send({ error: "too many failed attempts" });
    }
    const provided = bearerFrom(req.headers.authorization);
    if (!provided || !tokenMatches(provided, token)) {
      limiter.fail(req.ip);
      return reply.code(401).header("www-authenticate", "Bearer").send({ error: "invalid or missing bearer token" });
    }
    limiter.reset(req.ip);
  });

  // ---- REST API
  app.get("/api/status", async () => manager.status());

  app.post<{ Params: { mode: string }; Querystring: { wait?: string; timeout?: string } }>(
    "/api/mode/:mode",
    async (req) => {
      const wait = req.query.wait === "true" || req.query.wait === "1";
      const seconds = Math.min(Math.max(Number(req.query.timeout) || 180, 1), 600);
      return manager.switchMode(req.params.mode, { waitReadyMs: wait ? seconds * 1000 : 0 });
    },
  );

  app.post<{ Params: { name: string; action: string } }>("/api/containers/:name/:action", async (req) => {
    const action = req.params.action as ContainerAction;
    if (!ACTIONS.has(action)) throw new AppError(`unknown action "${req.params.action}" (start, stop, restart)`, 400);
    return manager.containerAction(req.params.name, action);
  });

  app.get<{ Params: { name: string }; Querystring: { tail?: string } }>("/api/containers/:name/logs", async (req) => {
    const logs = await manager.logs(req.params.name, Number(req.query.tail) || 100);
    return { name: req.params.name, logs };
  });

  // ---- MCP (streamable HTTP, stateless)
  app.post("/mcp", async (req, reply) => {
    reply.hijack();
    const server = createMcpServer(manager);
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
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  return app;
}
