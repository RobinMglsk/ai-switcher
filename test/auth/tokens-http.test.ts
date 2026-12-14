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


const bearer = (token: string, extra: Partial<Opts> = {}) => req({ ...extra, url: extra.url ?? "/api/status", origin: null, headers: { authorization: `Bearer ${token}` } });

describe("API tokens", () => {
  let root: Person;
  let anna: Person;
  beforeEach(async () => {
    root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    anna = await enroll({ username: "anna", role: "viewer" });
  });
  const create = (p: Person, payload: unknown) => req({ method: "POST", url: "/api/account/tokens", cookie: p.cookie, payload });

  it("creates a token, shows it once, stores only a hash", async () => {
    const res = await create(root, { name: "claude", scopes: ["ai-switch:read", "ai-switch:operate"] });
    expect(res.statusCode, res.body).toBe(201);
    const { token, info } = res.json();
    expect(token).toMatch(/^aisw_\d+_[A-Za-z0-9_-]{43}$/);
    expect(info.scopes).toEqual(["ai-switch:read", "ai-switch:operate"]);
    expect(info.expiresAt - info.createdAt).toBe(90 * 24 * 3600_000);
    const secret = token.split("_").slice(2).join("_");
    expect(JSON.stringify(db.all("SELECT * FROM api_tokens"))).not.toContain(secret);
    const list = await req({ url: "/api/account/tokens", cookie: root.cookie });
    expect(JSON.stringify(list.json())).not.toContain(secret);
    expect(list.json().tokens).toHaveLength(1);
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain(secret);
    expect(db.all("SELECT action FROM audit_events WHERE action = 'token.created'")).toHaveLength(1);
  });

  it("authenticates /api and records last use", async () => {
    const { token } = (await create(root, { name: "t", scopes: ["ai-switch:read"] })).json();
    expect((await bearer(token)).statusCode).toBe(200);
    const [t] = (await req({ url: "/api/account/tokens", cookie: root.cookie })).json().tokens;
    expect(t.lastUsedAt).toBe(Date.now());
  });

  it("a read scope cannot operate; a token never exceeds its owner's role", async () => {
    const ro = (await create(root, { name: "ro", scopes: ["ai-switch:read"] })).json().token;
    expect((await bearer(ro, { method: "POST", url: "/api/mode/off" })).statusCode).toBe(403);
    const refused = await create(anna, { name: "x", scopes: ["ai-switch:delete"] });
    expect(refused.statusCode).toBe(400);
    const own = (await create(anna, { name: "x", scopes: ["ai-switch:read", "ai-switch:operate"] })).json().token;
    expect((await bearer(own, { method: "POST", url: "/api/mode/off" })).statusCode).toBe(403);
  });

  it("allows 20 active tokens per person; revoking one makes room", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await create(root, { name: `t${i}`, scopes: ["ai-switch:read"] });
      expect(r.statusCode, r.body).toBe(201);
      ids.push(r.json().info.id);
    }
    const over = await create(root, { name: "one-too-many", scopes: ["ai-switch:read"] });
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toMatch(/20 active tokens/);
    expect((await req({ method: "DELETE", url: `/api/account/tokens/${ids[0]}`, cookie: root.cookie })).statusCode).toBe(200);
    expect((await create(root, { name: "fits-now", scopes: ["ai-switch:read"] })).statusCode).toBe(201);
  });

  it("expires, and can be revoked", async () => {
    const short = (await create(root, { name: "s", scopes: ["ai-switch:read"], days: 1 })).json();
    const live = (await create(root, { name: "l", scopes: ["ai-switch:read"] })).json();
    expect((await bearer(short.token)).statusCode).toBe(200);
    advance(25 * 3600_000);
    expect((await bearer(short.token)).statusCode).toBe(401);
    expect((await bearer(live.token)).statusCode).toBe(200);
    root.cookie = cookieFrom(await login(root));
    expect((await req({ method: "DELETE", url: `/api/account/tokens/${live.info.id}`, cookie: root.cookie })).statusCode).toBe(200);
    expect((await bearer(live.token)).statusCode).toBe(401);
    expect((await req({ url: "/api/account/tokens", cookie: root.cookie })).json().tokens).toEqual([]);
  });

  it("can be disabled and enabled again, by its owner or an admin", async () => {
    const { token, info } = (await create(anna, { name: "a", scopes: ["ai-switch:read"] })).json();
    const post = (p: Person, url: string) => req({ method: "POST", url, cookie: p.cookie });
    expect((await bearer(token)).statusCode).toBe(200);
    expect((await post(root, `/api/account/tokens/${info.id}/disable`)).statusCode).toBe(404); // not root's token
    expect((await post(anna, `/api/account/tokens/${info.id}/disable`)).statusCode).toBe(200);
    const refused = await bearer(token);
    expect(refused.statusCode).toBe(401);
    const [listed] = (await req({ url: "/api/account/tokens", cookie: anna.cookie })).json().tokens;
    expect(listed.disabledAt).toBe(Date.now());
    await post(anna, `/api/account/tokens/${info.id}/disable`); // again: no second audit event
    expect((await post(anna, `/api/account/tokens/${info.id}/enable`)).statusCode).toBe(200);
    expect((await bearer(token)).statusCode).toBe(200);
    expect((await post(anna, `/api/tokens/${info.id}/disable`)).statusCode).toBe(403);
    expect((await post(root, `/api/tokens/${info.id}/disable`)).statusCode).toBe(200);
    expect((await bearer(token)).statusCode).toBe(401);
    expect(db.all("SELECT action FROM audit_events WHERE action LIKE 'token.%able%' ORDER BY id").map((r) => r.action)).toEqual(["token.disabled", "token.enabled", "token.disabled"]);
    await req({ method: "DELETE", url: `/api/account/tokens/${info.id}`, cookie: anna.cookie }); // a disabled token can still be revoked
    expect((await post(anna, `/api/account/tokens/${info.id}/enable`)).statusCode).toBe(404);
  });

  it("rejects forged, malformed and wrong-secret tokens, and disabled owners", async () => {
    const { token, info } = (await create(anna, { name: "a", scopes: ["ai-switch:read"] })).json();
    expect((await bearer(`aisw_${info.id}_${"A".repeat(43)}`)).statusCode).toBe(401);
    expect((await bearer("aisw_999_" + "A".repeat(43))).statusCode).toBe(401);
    expect((await bearer("aisw_nonsense")).statusCode).toBe(401);
    db.run("UPDATE users SET disabled = 1 WHERE username = 'anna'");
    expect((await bearer(token)).statusCode).toBe(401);
  });

  it("works on /mcp with only the tools the scope allows", async () => {
    const { token } = (await create(root, { name: "m", scopes: ["ai-switch:read"] })).json();
    const res = await req({
      method: "POST", url: "/mcp", origin: null,
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toContain("get_status");
    expect(res.body).not.toContain("switch_mode");
  });

  it("needs a fresh step-up to create, and validates input", async () => {
    for (const payload of [{}, { name: "", scopes: ["ai-switch:read"] }, { name: "a", scopes: [] }, { name: "a", scopes: ["root"] }, { name: "a", scopes: ["ai-switch:read"], days: 0 }, { name: "a", scopes: ["ai-switch:read"], days: 400 }]) {
      expect((await create(root, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    advance(11 * 60_000);
    expect((await create(root, { name: "a", scopes: ["ai-switch:read"] })).json().error).toBe("step_up_required");
  });

  it("a person cannot see or revoke another person's tokens, an admin can", async () => {
    const { info } = (await create(anna, { name: "a", scopes: ["ai-switch:read"] })).json();
    expect((await req({ method: "DELETE", url: `/api/account/tokens/${info.id}`, cookie: root.cookie })).statusCode).toBe(404);
    expect((await req({ url: "/api/tokens", cookie: anna.cookie })).statusCode).toBe(403);
    const all = (await req({ url: "/api/tokens", cookie: root.cookie })).json().tokens;
    expect(all).toEqual([expect.objectContaining({ owner: "anna", name: "a" })]);
    expect((await req({ method: "DELETE", url: `/api/tokens/${info.id}`, cookie: root.cookie })).statusCode).toBe(200);
    expect(db.all("SELECT action FROM audit_events WHERE action = 'token.revoked'")).toHaveLength(1);
  });

  it("a token cannot create tokens", async () => {
    const { token } = (await create(root, { name: "t", scopes: ["ai-switch:read"] })).json();
    expect((await bearer(token, { method: "POST", url: "/api/account/tokens", payload: { name: "b", scopes: ["ai-switch:read"] } })).statusCode).toBe(403);
  });

  it("disabling or resetting the owner ends their tokens for good", async () => {
    const id = (u: string) => db.get<{ id: number }>("SELECT id FROM users WHERE username = ?", u)!.id;
    const a = (await create(anna, { name: "a", scopes: ["ai-switch:read"] })).json().token;
    const as = (method: string, url: string, payload?: unknown) => req({ method, url, cookie: root.cookie, payload });
    await as("PUT", `/api/users/${id("anna")}`, { disabled: true });
    await as("PUT", `/api/users/${id("anna")}`, { disabled: false });
    expect((await bearer(a)).statusCode).toBe(401);
    const b = (await create(anna, { name: "b", scopes: ["ai-switch:read"] })).json().token;
    await as("POST", `/api/users/${id("anna")}/reset`);
    expect((await bearer(b)).statusCode).toBe(401);
  });

  it("drops long-dead tokens when a new one is made", async () => {
    const { info } = (await create(root, { name: "old", scopes: ["ai-switch:read"], days: 1 })).json();
    advance(40 * 24 * 3600_000);
    root.cookie = cookieFrom(await login(root));
    await create(root, { name: "new", scopes: ["ai-switch:read"] });
    expect(db.get("SELECT id FROM api_tokens WHERE id = ?", info.id)).toBeUndefined();
  });
});
