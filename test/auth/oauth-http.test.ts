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

const ORIGIN = "https://ai.test:8765";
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


import { createHash } from "node:crypto";

const VERIFIER = "v".repeat(43) + "-._~";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const REDIRECT = "http://localhost:33333/callback";
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const post = (url: string, o: Record<string, string>) => req({ method: "POST", url, origin: null, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: form(o) as unknown as object });
const mcp = (token: string, method = "tools/list") => req({ method: "POST", url: "/mcp", origin: null, headers: { authorization: `Bearer ${token}`, ...MCP_HEADERS }, payload: { jsonrpc: "2.0", id: 1, method } });

describe("OAuth for MCP", () => {
  let root: Person;
  let anna: Person;
  beforeEach(async () => {
    root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    anna = await enroll({ username: "anna", role: "viewer" });
  });

  async function register(redirect = REDIRECT, name = "Claude Code") {
    const r = await req({ method: "POST", url: "/oauth/register", origin: null, payload: { client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().client_id as string;
  }
  const authQuery = (clientId: string, over: Record<string, string> = {}) => ({
    client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: CHALLENGE, code_challenge_method: "S256", state: "xyz", ...over,
  });
  const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
  async function consent(p: Person, clientId: string, over: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
    return req({ method: "POST", url: "/api/oauth/consent", cookie: p.cookie, payload: { ...authQuery(clientId, over), ...extra } });
  }
  const codeFrom = (redirectTo: string) => new URL(redirectTo).searchParams.get("code")!;
  async function getTokens(p: Person = root, clientId?: string, extra: Record<string, unknown> = {}) {
    const id = clientId ?? (await register());
    const c = await consent(p, id, {}, extra);
    expect(c.statusCode, c.body).toBe(200);
    const t = await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: codeFrom(c.json().redirectTo), redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(t.statusCode, t.body).toBe(200);
    return { id, ...(t.json() as { access_token: string; refresh_token: string; scope: string; expires_in: number }) };
  }

  it("publishes the discovery documents and points /mcp clients at them", async () => {
    const res = (await req({ url: "/.well-known/oauth-protected-resource", origin: null })).json();
    expect(res).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], bearer_methods_supported: ["header"] });
    expect((await req({ url: "/.well-known/oauth-protected-resource/mcp", origin: null })).json().resource).toBe(`${ORIGIN}/mcp`);
    const as = (await req({ url: "/.well-known/oauth-authorization-server", origin: null })).json();
    expect(as).toMatchObject({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/oauth/token`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
    const anon = await req({ method: "POST", url: "/mcp", origin: null, headers: MCP_HEADERS, payload: {} });
    expect(anon.statusCode).toBe(401);
    expect(anon.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  });

  it("registers public clients and refuses unsafe ones", async () => {
    await register();
    await register("https://app.example/cb");
    await register("com.example.app:/cb");
    for (const redirect_uris of [["javascript:alert(1)"], ["http://evil.example/cb"], ["https://a.example/cb#frag"], [], "nope", ["https://a.example/cb", "x", "y", "z", "q", "r"]]) {
      const r = await req({ method: "POST", url: "/oauth/register", origin: null, payload: { client_name: "x", redirect_uris } });
      expect(r.statusCode, JSON.stringify(redirect_uris)).toBe(400);
    }
    const secret = await req({ method: "POST", url: "/oauth/register", origin: null, payload: { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" } });
    expect(secret.json().error).toBe("invalid_client_metadata");
    const name = await req({ method: "POST", url: "/oauth/register", origin: null, payload: { client_name: "<b>Evil</b>\u0000", redirect_uris: [REDIRECT] } });
    expect(name.json().client_name).toBe("bEvil/b");
  });

  it("limits how often one address may register", async () => {
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await req({ method: "POST", url: "/oauth/register", origin: null, payload: { redirect_uris: [REDIRECT] } })).statusCode;
    expect(last).toBe(429);
  });

  it("runs the whole flow: consent behind a step-up, code, tokens, MCP with the granted scopes", async () => {
    const id = await register();
    const page = await req({ url: `/oauth/authorize?${qs(authQuery(id))}`, origin: null });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    expect((await req({ url: `/api/oauth/authorization?${qs(authQuery(id))}` })).statusCode).toBe(401);
    const preview = (await req({ url: `/api/oauth/authorization?${qs(authQuery(id))}`, cookie: root.cookie })).json();
    expect(preview).toMatchObject({ client: { name: "Claude Code" }, redirectHost: "localhost:33333", requested: ["ai-switch:read", "ai-switch:operate"], grantable: ["ai-switch:read", "ai-switch:operate"] });
    expect(preview.denyUrl).toContain("error=access_denied");
    expect(preview.denyUrl).toContain("state=xyz");

    advance(11 * 60_000);
    root.cookie = cookieFrom(await login(root));
    advance(11 * 60_000);
    expect((await consent(root, id)).json().error).toBe("step_up_required");
    expect((await req({ method: "POST", url: "/auth/step-up", cookie: root.cookie, payload: { password: PW, otp: code(root.secret) } })).statusCode).toBe(200);
    const c = await consent(root, id);
    expect(c.statusCode, c.body).toBe(200);
    const back = new URL(c.json().redirectTo);
    expect([back.origin + back.pathname, back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(["http://localhost:33333/callback", "xyz", ORIGIN]);

    const t = await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(t.statusCode, t.body).toBe(200);
    expect(t.headers["cache-control"]).toBe("no-store");
    const tok = t.json();
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "ai-switch:read ai-switch:operate" });
    expect(tok.access_token).toMatch(/^aiswo_/);
    expect(JSON.stringify(db.all("SELECT * FROM oauth_tokens"))).not.toContain(tok.access_token);

    const list = await mcp(tok.access_token);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.body).toContain("switch_mode");
    expect(list.body).not.toContain("delete_model");
    expect((await req({ url: "/api/status", origin: null, headers: { authorization: `Bearer ${tok.access_token}` } })).statusCode).toBe(403);
    const actions = audit.list({ limit: 50 }).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["oauth.client_registered", "oauth.approved", "oauth.token_issued"]));
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain(tok.access_token);
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain(tok.refresh_token);
  });

  it("serves a readable error for a bad client or redirect, and redirects the rest to the client", async () => {
    const id = await register();
    for (const q of [authQuery("c_unknown"), authQuery(id, { redirect_uri: "https://evil.example/cb" }), authQuery(id, { redirect_uri: "http://localhost:33333/other" })]) {
      const r = await req({ url: `/oauth/authorize?${qs(q)}`, origin: null });
      expect(r.statusCode).toBe(400);
      expect(r.headers.location).toBeUndefined();
    }
    for (const [over, error] of [[{ code_challenge_method: "plain" }, "invalid_request"], [{ response_type: "token" }, "unsupported_response_type"], [{ scope: "root" }, "invalid_scope"], [{ resource: "https://other.example/mcp" }, "invalid_target"], [{ code_challenge: "short" }, "invalid_request"]] as const) {
      const r = await req({ url: `/oauth/authorize?${qs(authQuery(id, over))}`, origin: null });
      expect(r.statusCode, error).toBe(302);
      expect(r.headers.location).toContain(`error=${error}`);
      expect(String(r.headers.location).startsWith(REDIRECT)).toBe(true);
    }
  });

  it("lets a loopback client use another port, but nobody else", async () => {
    const id = await register();
    const c = await consent(root, id, { redirect_uri: "http://localhost:51234/callback" });
    expect(c.statusCode, c.body).toBe(200);
    expect((await consent(root, id, { redirect_uri: "http://127.0.0.1:51234/callback" })).statusCode).toBe(400);
    const web = await register("https://app.example/cb");
    expect((await consent(root, web, { redirect_uri: "https://app.example:8443/cb" })).statusCode).toBe(400);
  });

  it("checks PKCE, redirect_uri, client and single use of the code", async () => {
    const id = await register();
    const exchange = async (over: Record<string, string> = {}, c?: string) =>
      post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: c ?? codeFrom((await consent(root, id)).json().redirectTo), redirect_uri: REDIRECT, code_verifier: VERIFIER, ...over });
    expect((await exchange({ code_verifier: "w".repeat(50) })).json().error).toBe("invalid_grant");
    expect((await exchange({ redirect_uri: "http://localhost:1/other" })).json().error).toBe("invalid_grant");
    const other = await register("http://localhost:4444/cb", "Other");
    expect((await exchange({ client_id: other })).json().error).toBe("invalid_grant");
    expect((await exchange({ code_verifier: "short" })).json().error).toBe("invalid_grant");
    expect((await exchange({}, "A".repeat(43))).json().error).toBe("invalid_grant");
    expect((await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: "x" })).json().error).toBe("invalid_request");
    expect((await post("/oauth/token", { grant_type: "password", client_id: id })).json().error).toBe("unsupported_grant_type");
    expect((await post("/oauth/token", { grant_type: "authorization_code", client_id: "c_nope" })).statusCode).toBe(401);
    // an expired code
    const code = codeFrom((await consent(root, id)).json().redirectTo);
    advance(6 * 60_000);
    expect((await exchange({}, code)).json().error).toBe("invalid_grant");
  });

  it("revokes everything issued from a code that is used twice", async () => {
    const id = await register();
    const code = codeFrom((await consent(root, id)).json().redirectTo);
    const body = { grant_type: "authorization_code", client_id: id, code, redirect_uri: REDIRECT, code_verifier: VERIFIER };
    const first = (await post("/oauth/token", body)).json();
    expect((await mcp(first.access_token)).statusCode).toBe(200);
    expect((await post("/oauth/token", body)).statusCode).toBe(400);
    expect((await mcp(first.access_token)).statusCode).toBe(401);
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: id, refresh_token: first.refresh_token })).statusCode).toBe(400);
    expect(audit.list({ action: "oauth.reuse_detected" })).toHaveLength(1);
  });

  it("rotates refresh tokens, and a replayed one ends the grant", async () => {
    const t = await getTokens();
    const r1 = (await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: t.refresh_token })).json();
    expect(r1.access_token).toMatch(/^aiswo_/);
    expect(r1.refresh_token).not.toBe(t.refresh_token);
    expect((await mcp(r1.access_token)).statusCode).toBe(200);
    const replay = await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: t.refresh_token });
    expect(replay.statusCode).toBe(400);
    expect((await mcp(r1.access_token)).statusCode).toBe(401);
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: r1.refresh_token })).statusCode).toBe(400);
  });

  it("access tokens expire after an hour and the refresh token gets a new one", async () => {
    const t = await getTokens();
    advance(61 * 60_000);
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    const r = await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: t.refresh_token });
    expect(r.statusCode, r.body).toBe(200);
    expect((await mcp(r.json().access_token)).statusCode).toBe(200);
    advance(31 * 24 * 3600_000);
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: r.json().refresh_token })).statusCode).toBe(400);
  });

  it("a refresh token cannot be used by another client", async () => {
    const t = await getTokens();
    const other = await register("http://localhost:4444/cb", "Other");
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: other, refresh_token: t.refresh_token })).statusCode).toBe(400);
  });

  it("is narrowed by the scopes the person chose and by their role, live", async () => {
    const id = await register();
    const t = await getTokens(root, id, { chosen: ["ai-switch:read"] });
    expect(t.scope).toBe("ai-switch:read");
    const list = await mcp(t.access_token);
    expect(list.body).toContain("get_status");
    expect(list.body).not.toContain("switch_mode");
    // a viewer cannot hand out more than a viewer has, even when the app asks for it
    const v = await consent(anna, id, { scope: "ai-switch:read ai-switch:delete" });
    expect(v.statusCode, v.body).toBe(200);
    const vt = (await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: codeFrom(v.json().redirectTo), redirect_uri: REDIRECT, code_verifier: VERIFIER })).json();
    expect(vt.scope).toBe("ai-switch:read");
    expect((await consent(anna, id, { scope: "ai-switch:delete" })).statusCode).toBe(400);
    expect((await consent(root, id, {}, { chosen: ["ai-switch:delete"] })).statusCode).toBe(400); // not asked for
    // a demotion applies at once
    const ops = await enroll({ username: "olaf", role: "operator" });
    const ot = await getTokens(ops, id);
    expect((await mcp(ot.access_token)).body).toContain("switch_mode");
    db.run("UPDATE users SET role = 'viewer' WHERE username = 'olaf'");
    expect((await mcp(ot.access_token)).body).not.toContain("switch_mode");
  });

  it("revoke endpoint ends the grant for access and refresh tokens, and unknown tokens are ignored", async () => {
    const t = await getTokens();
    expect((await post("/oauth/revoke", { token: "aiswr_nonsense" })).statusCode).toBe(200);
    expect((await mcp(t.access_token)).statusCode).toBe(200);
    expect((await post("/oauth/revoke", { token: t.refresh_token })).statusCode).toBe(200);
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: t.refresh_token })).statusCode).toBe(400);
  });

  it("lists a person's authorizations and lets them revoke only their own", async () => {
    const t = await getTokens(root);
    const mine = (await req({ url: "/api/account/authorizations", cookie: root.cookie })).json().authorizations;
    expect(mine).toEqual([expect.objectContaining({ client: "Claude Code", scopes: ["ai-switch:read", "ai-switch:operate"] })]);
    expect(JSON.stringify(mine)).not.toContain(t.access_token);
    expect((await req({ url: "/api/account/authorizations", cookie: anna.cookie })).json().authorizations).toEqual([]);
    expect((await req({ method: "DELETE", url: `/api/account/authorizations/${mine[0].id}`, cookie: anna.cookie })).statusCode).toBe(404);
    expect((await req({ method: "DELETE", url: `/api/account/authorizations/${mine[0].id}`, cookie: root.cookie })).statusCode).toBe(200);
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    expect(audit.list({ action: "oauth.revoked" })).toHaveLength(1);
  });

  it("ends when an administrator resets the person, and the refresh token with it", async () => {
    const t = await getTokens(anna);
    const uid = db.get<{ id: number }>("SELECT id FROM users WHERE username = 'anna'")!.id;
    expect((await mcp(t.access_token)).statusCode).toBe(200);
    expect((await req({ method: "POST", url: `/api/users/${uid}/reset`, cookie: root.cookie })).statusCode).toBe(200);
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    expect((await post("/oauth/token", { grant_type: "refresh_token", client_id: t.id, refresh_token: t.refresh_token })).statusCode).toBe(400);
    expect((await req({ url: "/api/account/authorizations", cookie: root.cookie })).json().authorizations).toEqual([]);
  });

  it("refuses a code that was approved before the person was disabled", async () => {
    const id = await register();
    const code = codeFrom((await consent(anna, id)).json().redirectTo);
    const uid = db.get<{ id: number }>("SELECT id FROM users WHERE username = 'anna'")!.id;
    await req({ method: "PUT", url: `/api/users/${uid}`, cookie: root.cookie, payload: { disabled: true } });
    await req({ method: "PUT", url: `/api/users/${uid}`, cookie: root.cookie, payload: { disabled: false } });
    expect((await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code, redirect_uri: REDIRECT, code_verifier: VERIFIER })).statusCode).toBe(400);
  });

  it("refuses to redeem a code while the person is disabled", async () => {
    const id = await register();
    const code = codeFrom((await consent(anna, id)).json().redirectTo);
    const uid = db.get<{ id: number }>("SELECT id FROM users WHERE username = 'anna'")!.id;
    await req({ method: "PUT", url: `/api/users/${uid}`, cookie: root.cookie, payload: { disabled: true } });
    const r = await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code, redirect_uri: REDIRECT, code_verifier: VERIFIER });
    expect(r.statusCode).toBe(400);
    expect(db.all("SELECT id FROM oauth_grants WHERE user_id = ?", uid)).toHaveLength(0);
  });

  it("caps registered clients at 200 and answers 429 after that", async () => {
    const reg = () => req({ method: "POST", url: "/oauth/register", origin: null, payload: { client_name: "c", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" } });
    // fill the table directly: the per-address registration limiter would stop 200 real calls from one test client
    for (let i = 0; i < 199; i++) db.run("INSERT INTO oauth_clients (client_id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)", `c_fill${i}`, "fill", JSON.stringify([REDIRECT]), Date.now());
    expect((await reg()).statusCode).toBe(201);
    expect((await reg()).statusCode).toBe(429);
  });

  it("keeps at most 50 live authorizations per person: the oldest go first", async () => {
    const id = await register();
    const uid = db.get<{ id: number }>("SELECT id FROM users WHERE username = 'anna'")!.id;
    for (let i = 0; i < 52; i++) {
      advance(1000);
      const c = await consent(anna, id);
      expect(c.statusCode, c.body).toBe(200);
      const t = await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: codeFrom(c.json().redirectTo), redirect_uri: REDIRECT, code_verifier: VERIFIER });
      expect(t.statusCode, t.body).toBe(200);
    }
    const live = db.all<{ id: number }>("SELECT id FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL", uid);
    expect(live).toHaveLength(50);
  });

  it("ends when the person is disabled, even if they are enabled again", async () => {
    const t = await getTokens(anna);
    const uid = db.get<{ id: number }>("SELECT id FROM users WHERE username = 'anna'")!.id;
    await req({ method: "PUT", url: `/api/users/${uid}`, cookie: root.cookie, payload: { disabled: true } });
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    await req({ method: "PUT", url: `/api/users/${uid}`, cookie: root.cookie, payload: { disabled: false } });
    expect((await mcp(t.access_token)).statusCode).toBe(401);
  });

  it("only a signed-in browser session may consent; tokens and anonymous callers may not", async () => {
    const id = await register();
    expect((await req({ method: "POST", url: "/api/oauth/consent", payload: authQuery(id) })).statusCode).toBe(401);
    const t = await getTokens();
    expect((await req({ method: "POST", url: "/api/oauth/consent", origin: null, headers: { authorization: `Bearer ${t.access_token}` }, payload: authQuery(id) })).statusCode).toBe(403);
    expect((await req({ method: "POST", url: "/api/oauth/consent", cookie: root.cookie, origin: "https://evil.example", payload: authQuery(id) })).statusCode).toBe(403);
    expect((await consent(root, id, {}, { extra: 1 })).statusCode).toBe(200); // unknown authorize params are dropped, not refused
  });

  it("rejects a repeated form field", async () => {
    const r = await req({ method: "POST", url: "/oauth/token", origin: null, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "grant_type=refresh_token&grant_type=authorization_code" as unknown as object });
    expect(r.statusCode).toBe(400);
  });

  it("blocks an address that keeps sending bad codes", async () => {
    app = make({}, { limiter: new FailureLimiter(10) });
    const id = await register();
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await post("/oauth/token", { grant_type: "authorization_code", client_id: id, code: "A".repeat(43), redirect_uri: REDIRECT, code_verifier: VERIFIER })).statusCode;
    expect(last).toBe(429);
    expect(audit.list({ action: "oauth.token_failed" })).toHaveLength(1); // one row, not one per attempt
  });
});
