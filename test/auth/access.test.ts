import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { FailureLimiter } from "../../src/auth/legacy.js";
import type { ModelsConfig } from "../../src/config.js";
import { PERMISSIONS, ROLES, ROLE_PERMISSIONS, type Role } from "../../src/auth/permissions.js";
import type { Principal } from "../../src/auth/principal.js";
import type { AuthProvider, AuthRequest, ProviderOutcome } from "../../src/auth/service.js";
import { createMcpServer } from "../../src/mcp.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const LEGACY = "legacy-token-1234567890";

/** Test credentials: `role-<role>` (a token holder), `session-<role>`, `fresh-<role>` (re-authenticated session), `scope-<role>-<scope>`. */
class TestProvider implements AuthProvider {
  readonly name = "test";
  authenticate(req: AuthRequest): ProviderOutcome {
    const m = /^Bearer (role|session|fresh|scope|dead)-?(.*)$/.exec(req.headers.authorization ?? "");
    if (!m) return null;
    const [, kind, rest] = m;
    if (kind === "dead") return { invalid: "disabled" };
    const [role, ...scopeParts] = rest!.split(/-(?=ai-switch)/);
    const base = { userId: 5, name: `test-${role}`, role: role as Role };
    if (kind === "role") return { principal: { ...base, kind: "oauth", scopes: null } };
    if (kind === "session") return { principal: { ...base, kind: "session", scopes: null, sessionId: 1 } };
    if (kind === "fresh") return { principal: { ...base, kind: "session", scopes: null, sessionId: 1, stepUpUntil: Date.now() + 60_000 } };
    return { principal: { ...base, kind: "pat", scopes: scopeParts } };
  }
}

let dir: string;
let docker: FakeDocker;
let manager: ServiceManager;
let models: ModelService;
let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aisw-access-"));
  mkdirSync(join(dir, "llama"), { recursive: true });
  writeFileSync(join(dir, "models.ini"), "[*]\nflash-attn = on\n");
  docker = new FakeDocker();
  manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"] }],
    presets: { file: join(dir, "models.ini"), service: "llama", store: "llama", containerPrefix: "/models" },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  models = new ModelService({ config, manager, env: {} });
  app = buildApp({ manager, models, token: LEGACY, publicDir: "public", providers: [new TestProvider()], limiter: new FailureLimiter(10_000) });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const call = (method: string, url: string, token?: string) =>
  app.inject({ method: method as "GET", url: url.replace(/:[A-Za-z]+/g, "x"), headers: token ? { authorization: `Bearer ${token}` } : {}, ...(method === "GET" || method === "DELETE" ? {} : { payload: {} }) });

const EXPECTED: Record<string, string> = {
  "GET /api/status": "status.read",
  "POST /api/mode/:mode": "services.control",
  "POST /api/containers/:name/:action": "services.control",
  "GET /api/containers/:name/logs": "logs.read",
  "GET /api/models": "models.read",
  "GET /api/models/hf/search": "models.read",
  "GET /api/models/hf/files": "models.read",
  "GET /api/models/downloads": "models.read",
  "POST /api/models/downloads": "models.download",
  "DELETE /api/models/downloads/:id": "models.download",
  "PUT /api/models/downloads/limit": "models.download",
  "POST /api/models/downloads/:id/pause": "models.download",
  "POST /api/models/downloads/:id/resume": "models.download",
  "POST /api/models/downloads/:id/move": "models.download",
  "POST /api/models/stores/:id/refresh": "models.download",
  "DELETE /api/models/files": "models.delete",
  "GET /api/models/info": "models.read",
  "GET /api/models/verify": "models.read",
  "POST /api/models/verify": "models.download",
  "GET /api/models/presets/:name/fit": "presets.read",
  "GET /api/models/loaded": "presets.read",
  "POST /api/models/presets/:name/load": "services.control",
  "GET /api/models/bench": "presets.read",
  "POST /api/models/presets/:name/bench": "services.control",
  "GET /api/models/presets": "presets.read",
  "POST /api/models/presets": "presets.write",
  "PUT /api/models/presets/:name": "presets.write",
  "DELETE /api/models/presets/:name": "presets.write",
};

describe("route table (the contract)", () => {
  it("declares exactly the expected permission for every API route", () => {
    const actual = Object.fromEntries(app.routeTable.filter((r) => r.permission && r.method !== "HEAD").map((r) => [`${r.method} ${r.url}`, r.permission]));
    expect(actual).toEqual(EXPECTED);
  });
  it("gives every GET route a HEAD twin with the same permission (Fastify adds them)", () => {
    for (const [key, permission] of Object.entries(EXPECTED).filter(([k]) => k.startsWith("GET "))) {
      const url = key.slice(4);
      expect(app.routeTable.find((r) => r.method === "HEAD" && r.url === url)?.permission, `HEAD ${url}`).toBe(permission);
    }
  });
  it("only uses permissions that exist", () => {
    for (const r of app.routeTable) if (r.permission) expect(PERMISSIONS).toContain(r.permission);
  });
  it("marks the MCP endpoint as authenticated-only", () => {
    expect(app.routeTable.filter((r) => r.url === "/mcp").every((r) => r.authOnly)).toBe(true);
  });
  it("refuses to start a route under /api or /mcp that declares nothing (fail closed)", () => {
    expect(() => app.get("/api/oops", async () => ({}))).toThrow(/declares no permission/);
    expect(() => app.post("/mcp-nope", async () => ({}))).not.toThrow(); // only /api/* and /mcp are guarded
    expect(() => app.get("/api/fine", { config: { permission: "status.read" } }, async () => ({}))).not.toThrow();
  });
});

describe("authentication", () => {
  it("rejects every API route without credentials", async () => {
    for (const r of app.routeTable) {
      const res = await call(r.method, r.url);
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }
  });
  it("rejects a credential a provider recognises as invalid", async () => {
    expect((await call("GET", "/api/status", "dead")).statusCode).toBe(401);
  });
  it("still accepts the legacy token as an admin", async () => {
    for (const r of app.routeTable.filter((x) => x.permission)) expect((await call(r.method, r.url, LEGACY)).statusCode, `${r.method} ${r.url}`).not.toBe(403);
  });
});

describe("permission matrix: every route x every role", () => {
  for (const role of ROLES) {
    it(`${role}: allowed exactly where the role table says`, async () => {
      for (const r of app.routeTable.filter((x) => x.permission)) {
        const res = await call(r.method, r.url, `role-${role}`);
        const allowed = ROLE_PERMISSIONS[role].has(r.permission!);
        if (allowed) expect([401, 403], `${role} ${r.method} ${r.url}`).not.toContain(res.statusCode);
        else {
          expect(res.statusCode, `${role} ${r.method} ${r.url}`).toBe(403);
          expect(res.json().error).toContain(r.permission);
        }
      }
    });
  }

  it("a denied request has no side effects", async () => {
    await call("POST", "/api/containers/llama/start", "role-viewer");
    await call("POST", "/api/mode/llama", "role-viewer");
    expect(docker.calls).toEqual([]);
  });
});

describe("step-up for sessions", () => {
  const dangerous = [
    ["DELETE", "/api/models/files?store=llama&path=a.gguf"],
    ["POST", "/api/models/presets"],
    ["PUT", "/api/models/presets/x"],
    ["DELETE", "/api/models/presets/x"],
  ] as const;

  it("asks a session without a recent re-authentication to step up", async () => {
    for (const [m, u] of dangerous) {
      const res = await call(m, u, "session-admin");
      expect(res.statusCode, `${m} ${u}`).toBe(403);
      expect(res.json().error).toBe("step_up_required");
    }
  });
  it("lets a freshly re-authenticated session through", async () => {
    for (const [m, u] of dangerous) expect([401, 403], `${m} ${u}`).not.toContain((await call(m, u, "fresh-admin")).statusCode);
  });
  it("does not ask for step-up on ordinary actions", async () => {
    expect((await call("POST", "/api/mode/nope", "session-operator")).statusCode).toBe(404);
    expect((await call("GET", "/api/status", "session-viewer")).statusCode).toBe(200);
  });
  it("checks the role before the step-up (a viewer is denied, not asked to step up)", async () => {
    expect((await call("DELETE", "/api/models/files?store=llama&path=a.gguf", "fresh-viewer")).json().error).toContain("permission denied");
  });
  it("token credentials never need to step up (the grant was the step-up)", async () => {
    expect((await call("DELETE", "/api/models/files?store=llama&path=a.gguf", "role-admin")).statusCode).toBe(404);
  });
});

describe("scoped credentials", () => {
  it("a read scope can read and nothing else, even for an admin", async () => {
    const t = "scope-admin-ai-switch:read";
    expect((await call("GET", "/api/status", t)).statusCode).toBe(200);
    expect((await call("GET", "/api/models/presets", t)).statusCode).toBe(200);
    for (const [m, u] of [["POST", "/api/mode/llama"], ["POST", "/api/models/downloads"], ["DELETE", "/api/models/files?store=llama&path=a.gguf"], ["PUT", "/api/models/presets/x"]]) {
      expect((await call(m!, u!, t)).statusCode, `${m} ${u}`).toBe(403);
    }
  });
  it("operate can control and download but not delete", async () => {
    const t = "scope-admin-ai-switch:operate";
    expect((await call("POST", "/api/mode/nope", t)).statusCode).toBe(404);
    expect((await call("DELETE", "/api/models/files?store=llama&path=a.gguf", t)).statusCode).toBe(403);
  });
  it("delete is a separate scope", async () => {
    expect((await call("DELETE", "/api/models/files?store=llama&path=a.gguf", "scope-admin-ai-switch:delete")).statusCode).toBe(404);
    expect((await call("GET", "/api/status", "scope-admin-ai-switch:delete")).statusCode).toBe(403);
  });
  it("a scope cannot lift a role: an operator with the delete scope still cannot delete", async () => {
    expect((await call("DELETE", "/api/models/files?store=llama&path=a.gguf", "scope-operator-ai-switch:delete")).statusCode).toBe(403);
  });
});

describe("session-only and bearer-only routes", () => {
  it("session-only routes refuse tokens", async () => {
    app.get("/api/only-session", { config: { permission: "account.self", sessionOnly: true } }, async () => ({ ok: true }));
    expect((await call("GET", "/api/only-session", "role-admin")).statusCode).toBe(403);
    expect((await call("GET", "/api/only-session", "session-viewer")).statusCode).toBe(200);
  });
  it("the MCP endpoint refuses a cookie session (CSRF) but takes bearer credentials", async () => {
    expect((await call("POST", "/mcp", "session-admin")).statusCode).toBe(403);
    expect((await call("GET", "/mcp", "role-admin")).statusCode).toBe(405);
  });
});

describe("MCP tools follow the caller's permissions", () => {
  const VIEWER = ["get_benchmarks", "get_downloads", "get_loaded_model", "get_logs", "get_presets", "get_status", "get_verifications", "inspect_model", "list_models", "list_repo_files", "search_huggingface"].sort();
  const OPERATOR = [...VIEWER, "benchmark_preset", "cancel_download", "create_preset", "download_model", "load_preset", "move_download", "pause_download", "refresh_model_lists", "remove_preset", "restart_container", "resume_download", "set_download_speed_limit", "save_preset", "start_container", "stop_container", "switch_mode", "verify_model"].sort();
  const ADMIN = [...OPERATOR, "delete_model"].sort();

  async function connect(principal: Principal, audit?: (e: unknown) => void) {
    const server = createMcpServer(manager, models, { principal, audit: audit as never });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    return client;
  }
  const principal = (role: Role, scopes: string[] | null = null, kind: Principal["kind"] = "oauth"): Principal => ({ kind, userId: 1, name: "t", role, scopes });
  const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();

  it("lists only the tools a credential can use", async () => {
    expect(await names(await connect(principal("viewer")))).toEqual(VIEWER);
    expect(await names(await connect(principal("operator")))).toEqual(OPERATOR);
    expect(await names(await connect(principal("admin")))).toEqual(ADMIN);
  });
  it("narrows by scope", async () => {
    expect(await names(await connect(principal("admin", ["ai-switch:read"], "pat")))).toEqual(VIEWER);
    expect(await names(await connect(principal("admin", ["ai-switch:delete"], "pat")))).toEqual(["delete_model"]);
    expect(await names(await connect(principal("viewer", ["ai-switch:operate"], "pat")))).toEqual(VIEWER);
  });
  it("re-checks at call time, so a downgrade after listing is enforced and audited", async () => {
    const events: unknown[] = [];
    const p = principal("admin");
    const c = await connect(p, (e) => events.push(e));
    p.role = "viewer";
    const res = await c.callTool({ name: "switch_mode", arguments: { mode: "llama" } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toContain("permission denied");
    expect(docker.calls).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ action: "access.denied", target: "mcp:switch_mode", outcome: "denied" })]);
  });
  it("audits what it does, never the secrets it was given", async () => {
    const events: Array<Record<string, unknown>> = [];
    const c = await connect(principal("admin"), (e) => events.push(e as Record<string, unknown>));
    await c.callTool({ name: "switch_mode", arguments: { mode: "llama", wait_until_ready: false } });
    await c.callTool({ name: "create_preset", arguments: { name: "p1", entries: { model: "/models/a.gguf", c: "1" } } });
    expect(events[0]).toMatchObject({ action: "mode.switch", target: "llama", outcome: "allowed" });
    expect(events[1]).toMatchObject({ action: "preset.create", target: "p1" });
    expect((events[1]!.detail as { keys: string[] }).keys).toEqual(["c", "model"]); // key names only, no values
  });
  it("requires step-up for a session principal but not for tokens", async () => {
    const session = await connect(principal("admin", null, "session"));
    const res = await session.callTool({ name: "delete_model", arguments: { store: "llama", path: "a.gguf" } });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]!.text).toContain("step-up");
    const token = await connect(principal("admin", null, "pat"));
    const ok = await token.callTool({ name: "delete_model", arguments: { store: "llama", path: "a.gguf" } });
    expect((ok.content as { text: string }[])[0]!.text).toContain("does not exist"); // got as far as the handler
  });
});
