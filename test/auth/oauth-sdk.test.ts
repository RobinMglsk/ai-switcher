import net, { type AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { AuditLog } from "../../src/auth/audit.js";
import { AuthDb } from "../../src/auth/db.js";
import { InviteStore } from "../../src/auth/invites.js";
import { FailureLimiter } from "../../src/auth/legacy.js";
import { STEP_SECONDS, totpAt } from "../../src/auth/totp.js";
import type { ModelsConfig } from "../../src/config.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const PORT = await new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const p = (probe.address() as AddressInfo).port;
    probe.close(() => resolve(p));
  });
});
const ORIGIN = `http://localhost:${PORT}`;
const LEGACY = "legacy-token-1234567890";
const FAST = { N: 2 ** 10, r: 8, p: 1 };
const KEY = Buffer.alloc(32, 7);
const PW = "correct horse battery staple";
const START = 1_700_000_000_000;
let origin = ORIGIN; // the Origin header the test browser sends; tests that change the configured origin change this too

let dir: string;
let db: AuthDb;
let audit: AuditLog;
let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nextStep = () => advance(STEP_SECONDS * 1000);
const code = (secret: string) => totpAt(secret, Date.now());

function make(over: Partial<NonNullable<Parameters<typeof buildApp>[0]["accounts"]>> = {}, extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"] }],
    presets: { file: join(dir, "models.ini"), service: "llama", store: "llama", containerPrefix: "/models" },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  return buildApp({
    manager, models: new ModelService({ config, manager, env: {} }), audit, token: LEGACY, publicDir: "public", limiter: new FailureLimiter(10_000),
    accounts: { db, masterKey: KEY, origin: ORIGIN, scrypt: FAST, ...over }, ...extra,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  origin = ORIGIN;
  dir = mkdtempSync(join(tmpdir(), "aisw-http-"));
  mkdirSync(join(dir, "llama"), { recursive: true });
  writeFileSync(join(dir, "models.ini"), "[*]\nflash-attn = on\n");
  db = AuthDb.open(":memory:");
  audit = new AuditLog(db);
  docker = new FakeDocker();
  app = make();
});
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); db.close(); });

type Opts = { method?: string; url: string; cookie?: string; origin?: string | null; payload?: unknown; headers?: Record<string, string> };
const req = (o: Opts) =>
  app.inject({
    method: (o.method ?? "GET") as "GET",
    url: o.url,
    headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.origin === null ? {} : { origin: o.origin ?? origin }), "user-agent": "vitest", ...o.headers },
    ...(o.payload === undefined ? {} : { payload: o.payload as object }),
  });
const cookieFrom = (res: { headers: Record<string, unknown> }): string => String(res.headers["set-cookie"]).split(";")[0]!;

/** Full enrollment through the HTTP API with a first-admin or a normal invite link. */
async function enroll(opts: { purpose?: "setup" | "enroll"; username: string; role?: "viewer" | "operator" | "admin"; password?: string }) {
  const invites = new InviteStore(db);
  const purpose = opts.purpose ?? "enroll";
  const { token } = invites.create({ purpose, username: purpose === "setup" ? null : opts.username, role: opts.role ?? "admin", createdBy: "test" });
  const started = await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: opts.password ?? PW, ...(purpose === "setup" ? { username: opts.username } : {}) } });
  expect(started.statusCode, started.body).toBe(200);
  const { secret } = started.json();
  const finished = await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: code(secret) } });
  expect(finished.statusCode, finished.body).toBe(201);
  return { cookie: cookieFrom(finished), secret, recoveryCodes: finished.json().recoveryCodes as string[], password: opts.password ?? PW, username: opts.username, setCookie: String(finished.headers["set-cookie"]) };
}
type Person = Awaited<ReturnType<typeof enroll>>;

async function login(p: Pick<Person, "username" | "password" | "secret">, extra: Record<string, unknown> = {}) {
  return req({ method: "POST", url: "/auth/password", payload: { username: p.username, password: p.password, otp: code(p.secret), ...extra } });
}


import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const REDIRECT = "http://localhost:33333/callback";

/** What Claude Code and other MCP clients do: the SDK's own OAuth client against the real server. */
class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  get redirectUrl() { return REDIRECT; }
  get clientMetadata() {
    return { client_name: "SDK test client", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed) { this.info = i; }
  tokens() { return this.saved; }
  saveTokens(t: OAuthTokens) { this.saved = t; }
  redirectToAuthorization(url: URL) { this.authorizationUrl = url; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

describe("the official MCP SDK client against the real server", () => {
  let root: Person;
  beforeEach(async () => {
    root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    await app.listen({ port: PORT, host: "127.0.0.1" });
  });
  afterEach(async () => { await app.close(); });

  async function connect(provider: MemoryProvider) {
    const url = new URL(`${ORIGIN}/mcp`);
    expect(await auth(provider, { serverUrl: url })).toBe("REDIRECT"); // discovery + registration + PKCE, then it wants a person
    const q = Object.fromEntries(provider.authorizationUrl!.searchParams);
    expect(provider.authorizationUrl!.origin + provider.authorizationUrl!.pathname).toBe(`${ORIGIN}/oauth/authorize`);
    const consent = await req({ method: "POST", url: "/api/oauth/consent", cookie: root.cookie, payload: q });
    expect(consent.statusCode, consent.body).toBe(200);
    const code = new URL(consent.json().redirectTo).searchParams.get("code")!;
    expect(await auth(provider, { serverUrl: url, authorizationCode: code })).toBe("AUTHORIZED");
    const client = new Client({ name: "sdk-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    return client;
  }

  it("discovers, registers, authorizes with PKCE and calls tools", async () => {
    const provider = new MemoryProvider();
    const client = await connect(provider);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain("get_status");
    expect(tools).toContain("switch_mode");
    const status = await client.callTool({ name: "get_status", arguments: {} });
    expect(JSON.stringify(status)).toContain("containers");
    expect(provider.saved?.refresh_token).toMatch(/^aiswr_/);
    await client.close();
    expect(audit.list({ action: "oauth.token_issued" })).toHaveLength(1);
  });

  it("a client that sends no token is pointed at the metadata, and a refresh works after the access token expired", async () => {
    const anon = await fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);

    const provider = new MemoryProvider();
    const first = await connect(provider);
    await first.close();
    const old = provider.saved!.refresh_token;
    advance(61 * 60_000);
    // the SDK transport sees 401, refreshes with the refresh token and retries
    const client = new Client({ name: "sdk-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), { authProvider: provider }));
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    expect(provider.saved!.refresh_token).not.toBe(old);
    await client.close();
  });

  it("a tool the scope does not allow is hidden, and calling it anyway is audited", async () => {
    const provider = new MemoryProvider();
    const client = await connect(provider);
    // narrow the grant behind the token to read only, as if the person had unticked "operate"
    db.run("UPDATE oauth_grants SET scopes = ?", JSON.stringify(["ai-switch:read"]));
    const result = await client.callTool({ name: "switch_mode", arguments: { mode: "off" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/not found/); // hidden from this caller, not "forbidden": it does not even know the tool exists
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain("switch_mode");
    expect(audit.list({ action: "access.denied" }).some((e) => e.target === "mcp:switch_mode")).toBe(true);
    await client.close();
  });
});
