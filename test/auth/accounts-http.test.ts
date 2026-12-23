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

describe("first administrator", () => {
  it("is needed until someone enrolls, then the legacy token switches itself off", async () => {
    expect((await req({ url: "/auth/session" })).json()).toMatchObject({ authenticated: false, setupRequired: true });
    expect((await req({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(200);
    const root = await enroll({ purpose: "setup", username: "Robin", role: "admin" });
    expect((await req({ url: "/auth/session", cookie: root.cookie })).json()).toMatchObject({ authenticated: true, setupRequired: false, user: { username: "robin", role: "admin" } });
    expect((await req({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(401);
    expect((await req({ url: "/api/status", cookie: root.cookie })).statusCode).toBe(200);
    expect(audit.list({ action: "auth.legacy_token_disabled" })).toHaveLength(1);
  });

  it("an ordinary invite does not touch the legacy token", async () => {
    await enroll({ username: "anna", role: "viewer" });
    expect((await req({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(200);
  });

  it("the legacy mode can be forced on or off", async () => {
    app = make({ legacyToken: "on" });
    await enroll({ purpose: "setup", username: "robin", role: "admin" });
    expect((await req({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(200);
    app = make({ legacyToken: "off" });
    expect((await req({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(401);
  });
});

describe("the session cookie", () => {
  it("is HttpOnly, SameSite=Strict, Secure and host-bound on HTTPS", async () => {
    const root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    expect(root.setCookie).toMatch(/^__Host-aisw=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=60\d{4}; Secure$/);
    expect(root.setCookie).not.toContain("Domain=");
  });

  it("drops Secure and the __Host- prefix when the origin is plain http (development)", async () => {
    app = make({ origin: "http://localhost:8765" });
    origin = "http://localhost:8765";
    const p = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    expect(p.setCookie).toMatch(/^aisw=/);
    expect(p.setCookie).not.toContain("Secure");
  });

  it("never appears in a response body, and the audit log never sees it", async () => {
    const root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    const token = root.cookie.split("=")[1]!;
    const bodies = [await req({ url: "/api/account", cookie: root.cookie }), await req({ url: "/auth/session", cookie: root.cookie }), await req({ url: "/api/users", cookie: root.cookie })];
    for (const b of bodies) expect(b.body).not.toContain(token);
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain(token);
  });

  it("an unknown or expired cookie is just 'not signed in' and never counts as an attack", async () => {
    await enroll({ purpose: "setup", username: "robin", role: "admin" });
    app = make({}, { limiter: new FailureLimiter(3) });
    for (let i = 0; i < 20; i++) expect((await req({ url: "/api/status", cookie: "__Host-aisw=garbage" })).statusCode).toBe(401);
    expect((await req({ url: "/auth/session", cookie: "__Host-aisw=garbage" })).json().authenticated).toBe(false);
  });

  it("a bearer credential wins over a cookie", async () => {
    const p = await enroll({ username: "anna", role: "viewer" });
    const res = await req({ url: "/api/status", cookie: p.cookie, headers: { authorization: "Bearer nonsense" }, origin: null });
    expect(res.statusCode).toBe(401);
  });

  it("expires after idle time and after the absolute limit", async () => {
    const p = await enroll({ username: "anna", role: "viewer" });
    advance(7 * 3600_000);
    expect((await req({ url: "/api/status", cookie: p.cookie })).statusCode).toBe(200);
    advance(7 * 3600_000);
    expect((await req({ url: "/api/status", cookie: p.cookie })).statusCode).toBe(200); // kept alive by use
    advance(9 * 3600_000);
    expect((await req({ url: "/api/status", cookie: p.cookie })).statusCode).toBe(401); // idle for 9 h
  });
});

describe("signing in over HTTP", () => {
  let anna: Person;
  beforeEach(async () => { anna = await enroll({ username: "anna", role: "operator" }); nextStep(); });

  it("succeeds with the password and a fresh code, sets a new cookie and returns no secrets", async () => {
    const res = await login(anna);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ user: { id: expect.any(Number), username: "anna", displayName: null, role: "operator" }, usedRecoveryCode: false, recoveryCodesLeft: 10 });
    expect(cookieFrom(res)).not.toBe(anna.cookie);
    expect(res.body).not.toMatch(/hash|secret|password/i);
  });

  it("refuses everything that is not both factors, with one identical answer", async () => {
    const answers = [
      await login(anna, { password: "wrong password here" }),
      await login(anna, { otp: "000000" }),
      await login(anna, { otp: undefined }),
      await login({ ...anna, username: "ghost" }),
      await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW } }),
    ];
    for (const a of answers) {
      expect(a.statusCode).toBe(401);
      expect(a.json()).toEqual({ error: "invalid username, password or code" });
      expect(a.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("validates the request body strictly", async () => {
    for (const payload of [{}, { username: "anna" }, { username: "anna", password: PW, otp: "1", extra: true }, { username: "x".repeat(65), password: PW }, { username: "anna", password: "p".repeat(257) }, "garbage", { username: 5, password: PW }]) {
      expect([400, 415], JSON.stringify(payload)).toContain((await req({ method: "POST", url: "/auth/password", payload })).statusCode); // 415: not JSON at all
    }
  });

  it("signs in with a recovery code instead of the one-time code", async () => {
    const res = await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW, recovery: anna.recoveryCodes[0] } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ usedRecoveryCode: true, recoveryCodesLeft: 9 });
  });

  it("is rate limited per address after repeated failures", async () => {
    app = make({}, { limiter: new FailureLimiter(5) });
    for (let i = 0; i < 5; i++) await login({ ...anna, username: "ghost" });
    const blocked = await login(anna);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toContain("too many failed attempts");
  });

  it("locks one account after five failures but another person can still sign in", async () => {
    const bob = await enroll({ username: "bob", role: "viewer" });
    nextStep();
    for (let i = 0; i < 5; i++) await login({ ...anna, password: "wrong password here" });
    expect((await login(anna)).statusCode).toBe(401);
    expect((await login(bob)).statusCode).toBe(200);
    expect(audit.list({ action: "auth.locked" })[0]).toMatchObject({ target: "anna" });
  });
});

describe("cross-site request forgery", () => {
  let anna: Person;
  beforeEach(async () => { anna = await enroll({ username: "anna", role: "operator" }); });

  it("refuses a state change from another origin, with the cookie or without", async () => {
    expect((await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie, origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie, origin: "null" })).statusCode).toBe(403);
    expect((await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie, origin: `${ORIGIN}.evil.example` })).statusCode).toBe(403);
    expect(docker.calls).toEqual([]);
    nextStep();
    expect((await req({ method: "POST", url: "/auth/password", origin: "https://evil.example", payload: { username: "anna", password: PW, otp: code(anna.secret) } })).statusCode).toBe(403);
  });

  it("refuses a cookie-authenticated change with no Origin at all", async () => {
    expect((await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie, origin: null })).statusCode).toBe(403);
  });

  it("refuses a browser request that says it is cross-site", async () => {
    const res = await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie, origin: null, headers: { "sec-fetch-site": "cross-site" } });
    expect(res.statusCode).toBe(403);
  });

  it("allows the real origin, and reads from anywhere", async () => {
    expect((await req({ method: "POST", url: "/api/containers/llama/start", cookie: anna.cookie })).statusCode).toBe(200);
    expect((await req({ url: "/api/status", cookie: anna.cookie, origin: "https://evil.example" })).statusCode).toBe(200);
    expect(docker.calls).toContain("start:llama");
  });

  it("a command-line client with no cookie and no Origin can still sign in", async () => {
    nextStep();
    expect((await req({ method: "POST", url: "/auth/password", origin: null, payload: { username: "anna", password: PW, otp: code(anna.secret) } })).statusCode).toBe(200);
  });

  it("without a configured origin the page's own host is the origin", async () => {
    app = make({ origin: undefined });
    expect((await req({ method: "POST", url: "/auth/password", origin: "https://evil.example", payload: {} })).statusCode).toBe(403);
    const mine = await req({ method: "POST", url: "/auth/password", origin: "http://localhost:80", headers: { host: "localhost:80" }, payload: {} });
    expect(mine.statusCode).toBe(400); // got past the origin check, then failed validation
  });
});

describe("MCP and cookies", () => {
  it("the MCP endpoint takes bearer credentials only, never a cookie", async () => {
    const p = await enroll({ username: "anna", role: "admin" });
    const res = await req({ method: "POST", url: "/mcp", cookie: p.cookie, payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toContain("bearer");
  });
});

describe("signing out", () => {
  it("ends the session, clears the cookie and is recorded", async () => {
    const p = await enroll({ username: "anna", role: "viewer" });
    const res = await req({ method: "POST", url: "/auth/logout", cookie: p.cookie });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers["set-cookie"])).toMatch(/Max-Age=0/);
    expect((await req({ url: "/api/status", cookie: p.cookie })).statusCode).toBe(401);
    expect(audit.list({ action: "auth.logout" })[0]).toMatchObject({ actor: { name: "anna" } });
  });
  it("needs a session", async () => {
    expect((await req({ method: "POST", url: "/auth/logout", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(403);
    expect((await req({ method: "POST", url: "/auth/logout" })).statusCode).toBe(401);
  });
});

describe("step-up", () => {
  let root: Person;
  beforeEach(async () => { root = await enroll({ purpose: "setup", username: "robin", role: "admin" }); });
  const writePreset = (cookie: string) => req({ method: "POST", url: "/api/models/presets", cookie, payload: { name: `p${Date.now()}`, entries: { model: "/models/a.gguf" } } });

  it("a fresh sign-in counts as a fresh authentication", async () => {
    expect((await writePreset(root.cookie)).statusCode).toBe(201);
  });

  it("goes stale, then a password and a NEW code make it fresh again", async () => {
    advance(11 * 60_000);
    const stale = await writePreset(root.cookie);
    expect([stale.statusCode, stale.json().error]).toEqual([403, "step_up_required"]);
    expect((await req({ method: "POST", url: "/auth/step-up", cookie: root.cookie, payload: { password: PW, otp: code(root.secret) } })).statusCode).toBe(200);
    // that code (this time step) was used on sign-in already? the sign-in was 11 minutes ago, so a new one is fine
    expect((await writePreset(root.cookie)).statusCode).toBe(201);
  });

  it("refuses a wrong password or a replayed code, and tells the UI nothing more", async () => {
    advance(11 * 60_000);
    const c = code(root.secret);
    expect((await req({ method: "POST", url: "/auth/step-up", cookie: root.cookie, payload: { password: "wrong password here", otp: c } })).statusCode).toBe(401);
    expect((await req({ method: "POST", url: "/auth/step-up", cookie: root.cookie, payload: { password: PW, otp: c } })).statusCode).toBe(200);
    advance(11 * 60_000);
    expect((await req({ method: "POST", url: "/auth/step-up", cookie: root.cookie, payload: { password: PW, otp: c } })).statusCode).toBe(401); // same code again
    expect((await writePreset(root.cookie)).json().error).toBe("step_up_required");
  });

  it("ordinary actions never ask for it", async () => {
    advance(11 * 60_000);
    expect((await req({ method: "POST", url: "/api/mode/nope", cookie: root.cookie })).statusCode).toBe(404);
  });
});

describe("own account", () => {
  let anna: Person;
  beforeEach(async () => { anna = await enroll({ username: "anna", role: "operator" }); });

  it("shows the profile and sessions, with no secrets", async () => {
    nextStep();
    const second = cookieFrom(await login(anna));
    const res = (await req({ url: "/api/account", cookie: second })).json();
    expect(res.user).toEqual({ id: expect.any(Number), username: "anna", displayName: null, role: "operator" });
    expect(res.recoveryCodesLeft).toBe(10);
    expect(res.sessions).toHaveLength(2);
    expect(res.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    expect(JSON.stringify(res)).not.toMatch(/hash|totp|secret/i);
  });

  it("revokes one of its own sessions, but not somebody else's", async () => {
    nextStep();
    const second = cookieFrom(await login(anna));
    const list = (await req({ url: "/api/account", cookie: second })).json().sessions as { id: number; current: boolean }[];
    const other = list.find((s) => !s.current)!;
    expect((await req({ method: "DELETE", url: `/api/account/sessions/${other.id}`, cookie: second })).statusCode).toBe(200);
    expect((await req({ url: "/api/status", cookie: anna.cookie })).statusCode).toBe(401);
    const bob = await enroll({ username: "bob", role: "viewer" });
    const bobsId = (await req({ url: "/api/account", cookie: bob.cookie })).json().sessions[0].id;
    expect((await req({ method: "DELETE", url: `/api/account/sessions/${bobsId}`, cookie: second })).statusCode).toBe(404);
    expect((await req({ url: "/api/status", cookie: bob.cookie })).statusCode).toBe(200);
    expect((await req({ method: "DELETE", url: "/api/account/sessions/abc", cookie: second })).statusCode).toBe(400);
  });

  it("signs out everywhere else", async () => {
    nextStep();
    const second = cookieFrom(await login(anna));
    expect((await req({ method: "DELETE", url: "/api/account/sessions", cookie: second })).json()).toEqual({ ended: 1 });
    expect((await req({ url: "/api/status", cookie: second })).statusCode).toBe(200);
    expect((await req({ url: "/api/status", cookie: anna.cookie })).statusCode).toBe(401);
  });

  it("changes the password only with the current one and a fresh code, and ends other sessions", async () => {
    nextStep();
    const second = cookieFrom(await login(anna));
    nextStep();
    const bad = await req({ method: "POST", url: "/api/account/password", cookie: second, payload: { current: "wrong password here", otp: code(anna.secret), next: "an entirely new passphrase" } });
    expect(bad.statusCode).toBe(401);
    const ok = await req({ method: "POST", url: "/api/account/password", cookie: second, payload: { current: PW, otp: code(anna.secret), next: "an entirely new passphrase" } });
    expect(ok.statusCode).toBe(200);
    expect((await req({ url: "/api/status", cookie: anna.cookie })).statusCode).toBe(401);
    expect((await req({ url: "/api/status", cookie: second })).statusCode).toBe(200);
    nextStep();
    expect((await login({ ...anna, password: "an entirely new passphrase" })).statusCode).toBe(200);
  });

  it("regenerating recovery codes needs a fresh step-up and invalidates the old ones", async () => {
    advance(11 * 60_000);
    expect((await req({ method: "POST", url: "/api/account/recovery-codes", cookie: anna.cookie })).json().error).toBe("step_up_required");
    await req({ method: "POST", url: "/auth/step-up", cookie: anna.cookie, payload: { password: PW, otp: code(anna.secret) } });
    const res = await req({ method: "POST", url: "/api/account/recovery-codes", cookie: anna.cookie });
    expect(res.json().codes).toHaveLength(10);
    const old = await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW, recovery: anna.recoveryCodes[0] } });
    expect(old.statusCode).toBe(401);
  });

  it("account routes refuse tokens (they are about a signed-in person)", async () => {
    expect((await req({ url: "/api/account", headers: { authorization: `Bearer ${LEGACY}` }, origin: null })).statusCode).toBe(403);
  });
});

describe("administration", () => {
  let root: Person;
  let anna: Person;
  beforeEach(async () => {
    root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    anna = await enroll({ username: "anna", role: "operator" });
  });
  const as = (p: Person, o: Opts) => req({ ...o, cookie: p.cookie });

  it("lists people and open invites for administrators only", async () => {
    const list = (await as(root, { url: "/api/users" })).json();
    expect(list.users.map((u: { username: string }) => u.username)).toEqual(["anna", "robin"]);
    expect(list.users[0]).toEqual(expect.objectContaining({ username: "anna", role: "operator", disabled: false, hasPassword: true, hasTotp: true }));
    expect(JSON.stringify(list)).not.toMatch(/scrypt|v1\./);
    expect(list.legacyTokenEnabled).toBe(false);
    expect((await as(anna, { url: "/api/users" })).statusCode).toBe(403);
  });

  it("invites a person (needs a fresh step-up), returns the link once and records it", async () => {
    const res = await as(root, { method: "POST", url: "/api/users/invite", payload: { username: "Carl", role: "viewer" } });
    expect(res.statusCode).toBe(201);
    const { link, username, role } = res.json();
    expect([username, role]).toEqual(["carl", "viewer"]);
    expect(link).toMatch(new RegExp(`^${ORIGIN}/invite/[A-Za-z0-9_-]{43}$`));
    expect((await as(root, { url: "/api/users" })).json().invites).toEqual([expect.objectContaining({ username: "carl", role: "viewer", purpose: "enroll", createdBy: "robin" })]);
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain(link.split("/").pop());
    advance(11 * 60_000);
    expect((await as(root, { method: "POST", url: "/api/users/invite", payload: { username: "dave", role: "viewer" } })).json().error).toBe("step_up_required");
  });

  it("rejects a bad invite", async () => {
    for (const payload of [{}, { username: "carl" }, { username: "carl", role: "god" }, { username: "no way", role: "viewer" }, { username: "carl", role: "viewer", extra: 1 }]) {
      expect((await as(root, { method: "POST", url: "/api/users/invite", payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await as(root, { method: "POST", url: "/api/users/invite", payload: { username: "anna", role: "viewer" } })).statusCode).toBe(409);
  });

  it("an invited person completes the link and signs in on their own", async () => {
    const link = (await as(root, { method: "POST", url: "/api/users/invite", payload: { username: "carl", role: "viewer" } })).json().link as string;
    const token = link.split("/").pop()!;
    expect((await req({ url: `/auth/invite/${token}` })).json()).toEqual({ purpose: "enroll", username: "carl", role: "viewer" });
    const started = (await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: "another long passphrase" } })).json();
    const done = await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: code(started.secret) } });
    expect(done.statusCode).toBe(201);
    expect((await req({ url: "/api/status", cookie: cookieFrom(done) })).statusCode).toBe(200);
    expect((await req({ url: `/auth/invite/${token}` })).statusCode).toBe(404);
  });

  it("revokes an open invite", async () => {
    await as(root, { method: "POST", url: "/api/users/invite", payload: { username: "carl", role: "viewer" } });
    const id = (await as(root, { url: "/api/users" })).json().invites[0].id;
    expect((await as(root, { method: "DELETE", url: `/api/users/invites/${id}` })).statusCode).toBe(200);
    expect((await as(root, { url: "/api/users" })).json().invites).toEqual([]);
  });

  it("changes a role and it applies to the person's open session at once", async () => {
    expect((await as(anna, { method: "POST", url: "/api/containers/llama/start" })).statusCode).toBe(200);
    const id = (await as(root, { url: "/api/users" })).json().users.find((u: { username: string }) => u.username === "anna").id;
    expect((await as(root, { method: "PUT", url: `/api/users/${id}`, payload: { role: "viewer" } })).json().user.role).toBe("viewer");
    expect((await as(anna, { method: "POST", url: "/api/containers/llama/start" })).statusCode).toBe(403);
    expect((await as(anna, { url: "/api/status" })).statusCode).toBe(200);
  });

  it("disabling a person signs them out at once", async () => {
    const id = (await as(root, { url: "/api/users" })).json().users.find((u: { username: string }) => u.username === "anna").id;
    await as(root, { method: "PUT", url: `/api/users/${id}`, payload: { disabled: true } });
    expect((await as(anna, { url: "/api/status" })).statusCode).toBe(401);
    nextStep();
    expect((await login(anna)).statusCode).toBe(401);
    await as(root, { method: "PUT", url: `/api/users/${id}`, payload: { disabled: false } });
    nextStep();
    expect((await login(anna)).statusCode).toBe(200);
  });

  it("deletes a person", async () => {
    const id = (await as(root, { url: "/api/users" })).json().users.find((u: { username: string }) => u.username === "anna").id;
    expect((await as(root, { method: "DELETE", url: `/api/users/${id}` })).statusCode).toBe(200);
    expect((await as(anna, { url: "/api/status" })).statusCode).toBe(401);
    expect((await as(root, { method: "DELETE", url: `/api/users/${id}` })).statusCode).toBe(404);
  });

  it("resets a person who lost their device: sessions end, the old password stops working, a new link works", async () => {
    const id = (await as(root, { url: "/api/users" })).json().users.find((u: { username: string }) => u.username === "anna").id;
    const link = (await as(root, { method: "POST", url: `/api/users/${id}/reset` })).json().link as string;
    expect((await as(anna, { url: "/api/status" })).statusCode).toBe(401);
    nextStep();
    expect((await login(anna)).statusCode).toBe(401);
    const token = link.split("/").pop()!;
    expect((await req({ url: `/auth/invite/${token}` })).json()).toMatchObject({ purpose: "reset", role: "operator" });
    const started = (await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: "a replacement passphrase" } })).json();
    expect((await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: code(started.secret) } })).statusCode).toBe(201);
  });

  it("protects administrators from each other's mistakes", async () => {
    const rootId = (await as(root, { url: "/api/users" })).json().users.find((u: { username: string }) => u.username === "robin").id;
    for (const o of [
      { method: "PUT", url: `/api/users/${rootId}`, payload: { role: "viewer" } },
      { method: "PUT", url: `/api/users/${rootId}`, payload: { disabled: true } },
      { method: "DELETE", url: `/api/users/${rootId}` },
      { method: "POST", url: `/api/users/${rootId}/reset` },
    ]) expect((await as(root, o)).statusCode, `${o.method} ${o.url}`).toBe(409);
    expect((await as(root, { method: "PUT", url: "/api/users/999", payload: { role: "viewer" } })).statusCode).toBe(404);
    expect((await as(root, { method: "PUT", url: "/api/users/abc", payload: { role: "viewer" } })).statusCode).toBe(400);
    expect((await as(root, { method: "PUT", url: `/api/users/${rootId + 1}`, payload: {} })).statusCode).toBe(400);
    expect((await as(root, { method: "PUT", url: `/api/users/${rootId + 1}`, payload: { role: "operator", extra: true } })).statusCode).toBe(400);
  });

  it("non-administrators cannot do any of it", async () => {
    for (const o of [
      { method: "POST", url: "/api/users/invite", payload: { username: "x1y", role: "viewer" } },
      { method: "PUT", url: "/api/users/1", payload: { role: "viewer" } },
      { method: "DELETE", url: "/api/users/1" },
      { method: "POST", url: "/api/users/1/reset" },
      { method: "GET", url: "/api/audit" },
    ]) expect((await as(anna, o)).statusCode, `${o.method} ${o.url}`).toBe(403);
  });
});

describe("what the audit log learns", () => {
  it("records the whole story and never a secret", async () => {
    const root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    nextStep();
    await login({ ...root, password: "my-wrong-password-123" });
    await login(root);
    await req({ method: "POST", url: "/auth/logout", cookie: root.cookie });
    const actions = audit.list({ limit: 100 }).map((e) => e.action).reverse();
    expect(actions).toEqual(expect.arrayContaining(["user.enrolled", "auth.legacy_token_disabled", "auth.login", "auth.login_failed", "auth.logout"]));
    const dump = JSON.stringify(db.all("SELECT * FROM audit_events"));
    for (const secret of [PW, "my-wrong-password-123", root.secret, root.cookie.split("=")[1]!, ...root.recoveryCodes]) expect(dump, secret).not.toContain(secret);
    const failed = audit.list({ action: "auth.login_failed" })[0]!;
    expect(failed).toMatchObject({ actor: { kind: "anonymous" }, ip: "127.0.0.1", userAgent: "vitest", detail: { reason: "bad_credentials", username: "robin" } });
  });

  it("logs guesses at a real account even while made-up names from the same address are being held back", async () => {
    await enroll({ purpose: "setup", username: "robin", role: "admin" });
    for (const username of ["nobody1", "nobody2", "robin", "robin"]) await req({ method: "POST", url: "/auth/password", payload: { username, password: "my-wrong-password-123" } });
    expect(audit.list({ action: "auth.login_failed" }).map((e) => e.detail!.username).reverse()).toEqual(["nobody1", "robin"]);
  });

  it("verifies as an intact chain after all of it", async () => {
    const root = await enroll({ purpose: "setup", username: "robin", role: "admin" });
    await req({ method: "POST", url: "/api/users/invite", cookie: root.cookie, payload: { username: "carl", role: "viewer" } });
    expect(audit.verify().ok).toBe(true);
  });
});

describe("the contract of the new routes", () => {
  it("declares exactly the expected access for every /auth and account route", () => {
    const actual = Object.fromEntries(
      app.routeTable.filter((r) => (r.url.startsWith("/auth/") || /^\/api\/(account|users|tokens)/.test(r.url)) && r.method !== "HEAD").map((r) => [`${r.method} ${r.url}`, r.permission ?? (r.public ? "public" : r.optionalAuth ? "optional" : "?")]),
    );
    expect(actual).toEqual({
      "GET /auth/session": "optional",
      "POST /auth/password": "public",
      "GET /auth/invite/:token": "public",
      "POST /auth/invite/:token/start": "public",
      "POST /auth/invite/:token/finish": "public",
      "POST /auth/logout": "account.self",
      "POST /auth/step-up": "account.self",
      "GET /api/account": "account.self",
      "POST /api/account/password": "account.self",
      "POST /api/account/recovery-codes": "account.self",
      "DELETE /api/account/sessions/:id": "account.self",
      "DELETE /api/account/sessions": "account.self",
      "POST /api/account/password-login/start": "account.self",
      "POST /api/account/password-login/finish": "account.self",
      "DELETE /api/account/password-login": "account.self",
      "GET /api/account/tokens": "account.self",
      "POST /api/account/tokens": "account.self",
      "DELETE /api/account/tokens/:id": "account.self",
      "POST /api/account/tokens/:id/disable": "account.self",
      "POST /api/account/tokens/:id/enable": "account.self",
      "GET /api/account/authorizations": "account.self",
      "DELETE /api/account/authorizations/:id": "account.self",
      "GET /api/tokens": "tokens.manage.all",
      "DELETE /api/tokens/:id": "tokens.manage.all",
      "POST /api/tokens/:id/disable": "tokens.manage.all",
      "POST /api/tokens/:id/enable": "tokens.manage.all",
      "GET /api/users": "users.read",
      "POST /api/users/invite": "users.manage",
      "DELETE /api/users/invites/:id": "users.manage",
      "PUT /api/users/:id": "users.manage",
      "DELETE /api/users/:id": "users.manage",
      "POST /api/users/:id/reset": "users.manage",
    });
  });

  it("serves the single page for an enrollment link, with a strict CSP and no caching", async () => {
    const res = await app.inject({ url: "/invite/anything" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("answers garbage enrollment links with 404 and counts the guesses", async () => {
    app = make({}, { limiter: new FailureLimiter(3) });
    for (let i = 0; i < 3; i++) expect((await req({ url: `/auth/invite/garbage${i}` })).statusCode).toBe(404);
    expect((await req({ url: "/auth/invite/another" })).statusCode).toBe(429);
  });
});
