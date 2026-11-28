import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { bearerFrom, FailureLimiter, MIN_TOKEN_LENGTH, tokenMatches } from "./auth.js";
import { z } from "zod";
import { createMcpServer } from "./mcp.js";
import type { ModelService } from "./models/service.js";
import { AppError, type ContainerAction, type ServiceManager } from "./service.js";

export interface AppOptions {
  manager: ServiceManager;
  /** Model downloads and llama.cpp presets. The /api/models routes only exist when this is set */
  models?: ModelService;
  token: string;
  publicDir: string;
  logger?: boolean;
  limiter?: FailureLimiter;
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
const presetBody = z.object({ entries: entriesSchema, restart: z.boolean().optional() }).strict();
const createPresetBody = z.object({ name: z.string().max(80), entries: entriesSchema, restart: z.boolean().optional() }).strict();

function parseBody<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const first = r.error.issues[0];
  throw new AppError(`invalid request: ${first?.path.join(".") || "body"} ${first?.message ?? ""}`.trim(), 400);
}

const flag = (v: string | undefined) => v === "true" || v === "1";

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
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.statusCode).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: "internal error" });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not found" }));

  // ---- public: health + static UI (the UI holds no secrets; every action needs the token)
  app.get("/healthz", async () => ({ ok: true }));
  for (const [route, { file, type, cache }] of Object.entries(STATIC)) {
    const body = readFileSync(join(opts.publicDir, file));
    app.get(route, async (_req, reply) => {
      if (cache) reply.header("cache-control", cache);
      return reply.header("content-security-policy", CSP).type(type).send(body);
    });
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

  // ---- models: downloads, files and llama.cpp presets (only when configured)
  const models = opts.models;
  if (models) {
    app.get("/api/models", async () => models.overview());

    app.get("/api/models/downloads", async () => ({ downloads: models.downloads.list() }));
    app.post("/api/models/downloads", async (req, reply) => {
      const job = await models.startDownload(parseBody(downloadBody, req.body));
      return reply.code(202).send(job);
    });
    app.delete<{ Params: { id: string }; Querystring: { discard?: string } }>("/api/models/downloads/:id", async (req) => {
      const job = models.downloads.get(req.params.id);
      if (!job) throw new AppError(`unknown download "${req.params.id}"`, 404);
      if (job.status === "queued" || job.status === "downloading") return models.downloads.cancel(req.params.id, { discard: flag(req.query.discard) });
      models.downloads.dismiss(req.params.id);
      return job;
    });

    app.delete<{ Querystring: { store?: string; path?: string; force?: string } }>("/api/models/files", async (req) => {
      const { store, path } = req.query;
      if (!store || !path) throw new AppError("store and path are required", 400);
      return { deleted: await models.deleteFile(store, path, { force: flag(req.query.force) }) };
    });

    app.get("/api/models/presets", async () => models.presetState());
    app.post("/api/models/presets", async (req, reply) => {
      const b = parseBody(createPresetBody, req.body);
      return reply.code(201).send(await models.createPreset(b.name, b.entries, { restart: b.restart }));
    });
    app.put<{ Params: { name: string } }>("/api/models/presets/:name", async (req) => {
      const b = parseBody(presetBody, req.body);
      return models.savePreset(req.params.name, b.entries, { restart: b.restart });
    });
    app.delete<{ Params: { name: string }; Querystring: { restart?: string } }>("/api/models/presets/:name", async (req) =>
      models.removePreset(req.params.name, { restart: flag(req.query.restart) }),
    );
  }

  // ---- MCP (streamable HTTP, stateless)
  app.post("/mcp", async (req, reply) => {
    reply.hijack();
    const server = createMcpServer(manager, models);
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
