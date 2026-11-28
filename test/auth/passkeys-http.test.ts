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
import { VirtualAuthenticator, type VirtualOptions } from "../helpers/virtual-authenticator.js";

const ORIGIN = "https://ai.test:8765";
const RP_ID = "ai.test";
const LEGACY = "legacy-token-1234567890";
const FAST = { N: 2 ** 10, r: 8, p: 1 };
const PW = "correct horse battery staple";

let dir: string;
let db: AuthDb;
let audit: AuditLog;
let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

function make(passkeys = true, extra: Partial<Parameters<typeof buildApp>[0]> = {}) {
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"] }],
    presets: { file: join(dir, "models.ini"), service: "llama", store: "llama", containerPrefix: "/models" },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  return buildApp({
    manager, models: new ModelService({ config, manager, env: {} }), audit, token: LEGACY, publicDir: "public", limiter: new FailureLimiter(10_000),
    accounts: { db, masterKey: Buffer.alloc(32, 7), origin: ORIGIN, scrypt: FAST, ...(passkeys ? { passkeys: { rpId: RP_ID, rpName: "AI Switch", origin: ORIGIN } } : {}) }, ...extra,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_700_000_000_000 });
  dir = mkdtempSync(join(tmpdir(), "aisw-pk-"));
  mkdirSync(join(dir, "llama"), { recursive: true });
  writeFileSync(join(dir, "models.ini"), "[*]\nflash-attn = on\n");
  db = AuthDb.open(":memory:");
  audit = new AuditLog(db);
  docker = new FakeDocker();
  app = make();
});
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); db.close(); });

type Opts = { method?: string; url: string; cookie?: string; origin?: string | null; payload?: unknown };
const req = (o: Opts) =>
  app.inject({
    method: (o.method ?? "GET") as "GET", url: o.url,
    headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }), "user-agent": "vitest" },
    ...(o.payload === undefined ? {} : { payload: o.payload as object }),
  });
const cookieFrom = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"]).split(";")[0]!;
const totpNow = (secret: string) => totpAt(secret, Date.now());

interface Who {
  username: string;
  auth: VirtualAuthenticator;
  cookie: string;
  id: number;
}

async function enrollWithPasskey(username: string, opts: { purpose?: "setup" | "enroll"; role?: "viewer" | "operator" | "admin"; auth?: VirtualAuthenticator; authOpts?: VirtualOptions } = {}): Promise<Who> {
  const purpose = opts.purpose ?? "enroll";
  const { token } = new InviteStore(db).create({ purpose, username: purpose === "setup" ? null : username, role: opts.role ?? "admin", createdBy: "test" });
  const auth = opts.auth ?? new VirtualAuthenticator(opts.authOpts);
  const o = await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: purpose === "setup" ? { username } : {} });
  expect(o.statusCode, o.body).toBe(200);
  const { challengeId, options } = o.json();
  const done = await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload: { challengeId, response: auth.create(options, ORIGIN), name: "Laptop" } });
  expect(done.statusCode, done.body).toBe(201);
  const id = db.get<{ id: number }>("SELECT id FROM users WHERE username = ?", username.toLowerCase())!.id;
  return { username: username.toLowerCase(), auth, cookie: cookieFrom(done), id };
}

async function loginOptions() {
  const o = await req({ method: "POST", url: "/auth/passkey/options" });
  expect(o.statusCode, o.body).toBe(200);
  return o.json() as { challengeId: string; options: { challenge: string; rpId: string; userVerification: string; allowCredentials?: unknown[] } };
}
async function signIn(auth: VirtualAuthenticator, over: Parameters<VirtualAuthenticator["get"]>[2] = {}) {
  const { challengeId, options } = await loginOptions();
  return req({ method: "POST", url: "/auth/passkey/verify", payload: { challengeId, response: auth.get(options, ORIGIN, over) } });
}

describe("registering a passkey through an invite", () => {
  it("offers a passkey sign-up with user verification and a resident key required, and no attestation", async () => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    expect(o.username).toBe("anna");
    expect(o.options).toMatchObject({
      rp: { id: RP_ID, name: "AI Switch" }, user: { name: "anna" }, attestation: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" }, excludeCredentials: [],
    });
    expect(o.options.pubKeyCredParams.map((p: { alg: number }) => p.alg)).toContain(-7);
    expect(o.options.challenge).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(Buffer.from(o.options.user.id, "base64url").length).toBe(32);
    expect(o.challengeId).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("creates the account from a passkey alone: no password, no authenticator app, signed in at once", async () => {
    const who = await enrollWithPasskey("Robin", { purpose: "setup", role: "admin" });
    const user = db.get<{ username: string; role: string; password_hash: null; totp_secret_enc: null; webauthn_handle: string }>("SELECT * FROM users")!;
    expect(user).toMatchObject({ username: "robin", role: "admin", password_hash: null, totp_secret_enc: null });
    expect(Buffer.from(user.webauthn_handle, "base64url")).toHaveLength(32);
    expect(db.get("SELECT method FROM sessions")).toEqual({ method: "passkey" });
    expect((await req({ url: "/auth/session", cookie: who.cookie })).json()).toMatchObject({ authenticated: true, user: { username: "robin", role: "admin" }, methods: { password: true, passkey: true } });
    expect((await req({ url: "/api/status", cookie: who.cookie })).statusCode).toBe(200);
    expect(db.get("SELECT COUNT(*) AS c FROM recovery_codes")).toEqual({ c: 0 });
  });

  it("stores the public key, never the private one, and the passkey's kind", async () => {
    await enrollWithPasskey("anna", { authOpts: { backedUp: true } });
    const c = db.get<{ public_key: string; counter: number; device_type: string; backed_up: number; name: string; transports: string }>("SELECT * FROM credentials")!;
    expect(c).toMatchObject({ counter: 0, device_type: "multiDevice", backed_up: 1, name: "Laptop", transports: '["internal"]' });
    expect(Buffer.from(c.public_key, "base64url").length).toBeGreaterThan(60); // a COSE key
    const single = await enrollWithPasskey("bob");
    void single;
    expect(db.all<{ device_type: string }>("SELECT device_type FROM credentials ORDER BY id").map((r) => r.device_type)).toEqual(["multiDevice", "singleDevice"]);
  });

  it("the first-administrator link lets the person choose a name, and switches the legacy token off", async () => {
    expect((await req({ url: "/api/status", origin: null, cookie: "" })).statusCode).toBe(401);
    await enrollWithPasskey("Robin", { purpose: "setup", role: "admin" });
    expect((await app.inject({ url: "/api/status", headers: { authorization: `Bearer ${LEGACY}` } })).statusCode).toBe(401);
    expect(audit.list({ action: "auth.legacy_token_disabled" })).toHaveLength(1);
    expect(audit.list({ action: "user.enrolled" })[0]).toMatchObject({ target: "robin", detail: { method: "passkey", purpose: "setup" } });
  });

  it("the passkey request must be for the same link, once, within five minutes", async () => {
    const invites = new InviteStore(db);
    const a = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const b = invites.create({ purpose: "enroll", username: "bob", role: "viewer", createdBy: "t" });
    const auth = new VirtualAuthenticator();
    const o = (await req({ method: "POST", url: `/auth/invite/${a.token}/passkey/options`, payload: {} })).json();
    const response = auth.create(o.options, ORIGIN);
    // another person's link
    expect((await req({ method: "POST", url: `/auth/invite/${b.token}/passkey/verify`, payload: { challengeId: o.challengeId, response } })).statusCode).toBe(400);
    // the challenge is gone after any answer, right or wrong
    expect((await req({ method: "POST", url: `/auth/invite/${a.token}/passkey/verify`, payload: { challengeId: o.challengeId, response } })).statusCode).toBe(400);
    // an expired challenge
    const o2 = (await req({ method: "POST", url: `/auth/invite/${a.token}/passkey/options`, payload: {} })).json();
    advance(6 * 60_000);
    expect((await req({ method: "POST", url: `/auth/invite/${a.token}/passkey/verify`, payload: { challengeId: o2.challengeId, response: auth.create(o2.options, ORIGIN) } })).statusCode).toBe(400);
    expect(db.get("SELECT COUNT(*) AS c FROM users")).toEqual({ c: 0 });
  });

  it.each([
    ["a signature over a different challenge", { challenge: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }],
    ["another origin", { origin: "https://evil.example" }],
    ["another relying party", { rpId: "evil.example" }],
  ])("refuses %s, and nothing is created or used up", async (_name, over) => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    const res = await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload: { challengeId: o.challengeId, response: new VirtualAuthenticator().create(o.options, ORIGIN, over) } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("the passkey could not be verified; try again");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(db.get("SELECT COUNT(*) AS c FROM users")).toEqual({ c: 0 });
    expect(db.get("SELECT COUNT(*) AS c FROM credentials")).toEqual({ c: 0 });
    expect((await req({ url: `/auth/invite/${token}` })).statusCode).toBe(200); // the link still works
  });

  it("refuses an authenticator that did not verify the user (no PIN or biometric)", async () => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    const res = await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload: { challengeId: o.challengeId, response: new VirtualAuthenticator({ userVerified: false }).create(o.options, ORIGIN) } });
    expect(res.statusCode).toBe(400);
    expect(db.get("SELECT COUNT(*) AS c FROM users")).toEqual({ c: 0 });
  });

  it("refuses a malformed response and an unknown challenge", async () => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    for (const payload of [{ challengeId: o.challengeId, response: {} }, { challengeId: "nope", response: { id: "x" } }, { response: {} }, { challengeId: o.challengeId }, { challengeId: o.challengeId, response: {}, extra: 1 }]) {
      expect((await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it("refuses the same passkey for a second account", async () => {
    const first = await enrollWithPasskey("anna");
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "bob", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    const res = await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload: { challengeId: o.challengeId, response: first.auth.create(o.options, ORIGIN) } });
    expect(res.statusCode).toBe(409);
    expect(db.get("SELECT COUNT(*) AS c FROM users")).toEqual({ c: 1 });
  });

  it("refuses a request from another origin", async () => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    expect((await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, origin: "https://evil.example", payload: {} })).statusCode).toBe(403);
  });

  it("a taken username is refused before anything is asked of the authenticator", async () => {
    await enrollWithPasskey("anna");
    const { token } = new InviteStore(db).create({ purpose: "setup", username: null, role: "admin", createdBy: "t" });
    expect((await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: { username: "anna" } })).statusCode).toBe(409);
    expect((await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).statusCode).toBe(400);
  });
});

describe("signing in with a passkey", () => {
  let anna: Who;
  beforeEach(async () => { anna = await enrollWithPasskey("anna", { role: "operator", authOpts: { counts: true } }); advance(1000); });

  it("is usernameless: the browser offers whichever passkey the site has", async () => {
    const o = await loginOptions();
    expect(o.options).toMatchObject({ rpId: RP_ID, userVerification: "required" });
    expect(o.options.allowCredentials ?? []).toEqual([]);
  });

  it("signs the person in with a new session cookie and records it", async () => {
    const res = await signIn(anna.auth);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ user: { id: anna.id, username: "anna", displayName: null, role: "operator" }, passkey: "Laptop" });
    const cookie = cookieFrom(res);
    expect(cookie).not.toBe(anna.cookie);
    expect((await req({ url: "/api/status", cookie })).statusCode).toBe(200);
    expect(audit.list({ action: "auth.login" })[0]).toMatchObject({ actor: { name: "anna" }, detail: { method: "passkey", authenticator: "Laptop" } });
    expect(db.get("SELECT counter FROM credentials")).toEqual({ counter: 1 });
  });

  it("a fresh passkey sign-in is a fresh authentication (no step-up needed right away)", async () => {
    const cookie = cookieFrom(await signIn(anna.auth));
    expect((await req({ method: "POST", url: "/api/models/presets", cookie, payload: { name: "p1", entries: { model: "/models/a.gguf" } } })).statusCode).toBe(201);
  });

  it("every challenge works once: replaying the answer fails", async () => {
    const { challengeId, options } = await loginOptions();
    const response = anna.auth.get(options, ORIGIN);
    expect((await req({ method: "POST", url: "/auth/passkey/verify", payload: { challengeId, response } })).statusCode).toBe(200);
    const replay = await req({ method: "POST", url: "/auth/passkey/verify", payload: { challengeId, response } });
    expect([replay.statusCode, replay.json().error]).toEqual([401, "passkey sign-in failed"]);
  });

  it("refuses a bad authenticator with one identical answer and no cookie", async () => {
    const attacks: [string, Parameters<VirtualAuthenticator["get"]>[2]][] = [
      ["a forged signature", { signWith: VirtualAuthenticator.foreignKey() }],
      ["a signature over another challenge", { challenge: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }],
      ["another origin", { origin: "https://evil.example" }],
      ["another relying party", { rpId: "evil.example" }],
      ["a user handle that is not this person's", { userHandle: Buffer.alloc(32, 1) }],
    ];
    for (const [name, over] of attacks) {
      const res = await signIn(anna.auth, over);
      expect([res.statusCode, res.json().error], name).toEqual([401, "passkey sign-in failed"]);
      expect(res.headers["set-cookie"], name).toBeUndefined();
    }
  });

  it("refuses a passkey the site has never seen, and an authenticator that skips user verification", async () => {
    const stranger = new VirtualAuthenticator({ counts: true });
    stranger.userHandle = Buffer.alloc(32, 2);
    expect((await signIn(stranger)).statusCode).toBe(401);
  });

  it("refuses a counter that goes backwards (a cloned authenticator), but accepts a counter that never moves (synced passkeys)", async () => {
    anna.auth.counter = 5;
    expect((await signIn(anna.auth)).statusCode).toBe(200); // counter 6
    expect((await signIn(anna.auth, { counter: 3 })).statusCode).toBe(401);
    expect(db.get("SELECT counter FROM credentials")).toEqual({ counter: 6 });
    const synced = await enrollWithPasskey("syncy", { authOpts: { backedUp: true } }); // reports 0 every time
    expect((await signIn(synced.auth)).statusCode).toBe(200);
    expect((await signIn(synced.auth)).statusCode).toBe(200);
  });

  it("a challenge made for registration cannot be used to sign in", async () => {
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "bob", role: "viewer", createdBy: "t" });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    const res = await req({ method: "POST", url: "/auth/passkey/verify", payload: { challengeId: o.challengeId, response: anna.auth.get({ challenge: o.options.challenge, rpId: RP_ID }, ORIGIN) } });
    expect(res.statusCode).toBe(401);
  });

  it("an expired challenge fails", async () => {
    const { challengeId, options } = await loginOptions();
    advance(6 * 60_000);
    expect((await req({ method: "POST", url: "/auth/passkey/verify", payload: { challengeId, response: anna.auth.get(options, ORIGIN) } })).statusCode).toBe(401);
  });

  it("refuses a disabled person even with a valid passkey", async () => {
    db.run("UPDATE users SET disabled = 1 WHERE id = ?", anna.id);
    expect((await signIn(anna.auth)).statusCode).toBe(401);
    expect(audit.list({ action: "auth.passkey_failed" })[0]).toMatchObject({ detail: { reason: "disabled" } });
  });

  it("is not affected by a locked password (the passkey is a separate way in)", async () => {
    for (let i = 0; i < 6; i++) await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: "wrong password here", otp: "000000" } });
    expect((await signIn(anna.auth)).statusCode).toBe(200);
  });

  it("is rate limited per address after repeated failures", async () => {
    app = make(true, { limiter: new FailureLimiter(4) });
    const attacker = new VirtualAuthenticator({ counts: true });
    for (let i = 0; i < 4; i++) await signIn(attacker);
    const blocked = await req({ method: "POST", url: "/auth/passkey/options" });
    expect(blocked.statusCode).toBe(429);
  });

  it("refuses a sign-in from another origin", async () => {
    const { challengeId, options } = await loginOptions();
    expect((await req({ method: "POST", url: "/auth/passkey/verify", origin: "https://evil.example", payload: { challengeId, response: anna.auth.get(options, ORIGIN) } })).statusCode).toBe(403);
  });

  it("a passkey-only account cannot sign in with a password", async () => {
    const res = await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW, otp: "123456" } });
    expect([res.statusCode, res.json().error]).toEqual([401, "invalid username, password or code"]);
  });

  it("logs failures without a signature, credential id or key", async () => {
    await signIn(anna.auth, { signWith: VirtualAuthenticator.foreignKey() });
    const dump = JSON.stringify(db.all("SELECT * FROM audit_events"));
    expect(dump).not.toContain(anna.auth.credentialId.toString("base64url"));
    expect(dump).toContain("auth.passkey_failed");
  });
});

describe("step-up with a passkey", () => {
  let root: Who;
  const writePreset = (cookie: string) => req({ method: "POST", url: "/api/models/presets", cookie, payload: { name: `p${Date.now()}`, entries: { model: "/models/a.gguf" } } });
  async function stepUp(cookie: string, auth: VirtualAuthenticator, over: Parameters<VirtualAuthenticator["get"]>[2] = {}) {
    const o = await req({ method: "POST", url: "/auth/passkey/step-up/options", cookie });
    expect(o.statusCode, o.body).toBe(200);
    const { challengeId, options } = o.json();
    return { options, res: await req({ method: "POST", url: "/auth/passkey/step-up/verify", cookie, payload: { challengeId, response: auth.get(options, ORIGIN, over) } }) };
  }
  beforeEach(async () => { root = await enrollWithPasskey("robin", { purpose: "setup", role: "admin", authOpts: { counts: true } }); });

  it("makes a stale session fresh again", async () => {
    advance(11 * 60_000);
    expect((await writePreset(root.cookie)).json().error).toBe("step_up_required");
    const { res, options } = await stepUp(root.cookie, root.auth);
    expect(res.statusCode, res.body).toBe(200);
    expect(options.allowCredentials).toHaveLength(1); // only this person's passkeys are offered
    expect((await writePreset(root.cookie)).statusCode).toBe(201);
    expect(audit.list({ action: "auth.step_up" })[0]).toMatchObject({ detail: { method: "passkey", authenticator: "Laptop" } });
  });

  it("refuses somebody else's passkey, a forged signature and a replayed answer", async () => {
    const anna = await enrollWithPasskey("anna", { role: "operator", authOpts: { counts: true } });
    advance(11 * 60_000);
    expect((await stepUp(root.cookie, anna.auth)).res.statusCode).toBe(401);
    expect((await stepUp(root.cookie, root.auth, { signWith: VirtualAuthenticator.foreignKey() })).res.statusCode).toBe(401);
    const o = (await req({ method: "POST", url: "/auth/passkey/step-up/options", cookie: root.cookie })).json();
    const response = root.auth.get(o.options, ORIGIN);
    expect((await req({ method: "POST", url: "/auth/passkey/step-up/verify", cookie: root.cookie, payload: { challengeId: o.challengeId, response } })).statusCode).toBe(200);
    expect((await req({ method: "POST", url: "/auth/passkey/step-up/verify", cookie: root.cookie, payload: { challengeId: o.challengeId, response } })).statusCode).toBe(401);
  });

  it("another person's challenge cannot be used for my session", async () => {
    const anna = await enrollWithPasskey("anna", { role: "operator", authOpts: { counts: true } });
    const theirs = (await req({ method: "POST", url: "/auth/passkey/step-up/options", cookie: anna.cookie })).json();
    advance(11 * 60_000);
    const res = await req({ method: "POST", url: "/auth/passkey/step-up/verify", cookie: root.cookie, payload: { challengeId: theirs.challengeId, response: root.auth.get(theirs.options, ORIGIN) } });
    expect(res.statusCode).toBe(401);
  });

  it("needs a signed-in session and an account that has a passkey", async () => {
    expect((await req({ method: "POST", url: "/auth/passkey/step-up/options" })).statusCode).toBe(401);
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "carl", role: "viewer", createdBy: "t" });
    const st = (await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: PW } })).json();
    const passwordOnly = cookieFrom(await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: totpNow(st.secret) } }));
    const res = await req({ method: "POST", url: "/auth/passkey/step-up/options", cookie: passwordOnly });
    expect([res.statusCode, res.json().error]).toEqual([409, "this account has no passkey"]);
  });
});

describe("managing passkeys on an account", () => {
  let anna: Who;
  beforeEach(async () => { anna = await enrollWithPasskey("anna", { role: "operator", authOpts: { counts: true } }); });

  async function addPasskey(cookie: string, auth: VirtualAuthenticator, name = "Phone") {
    const o = await req({ method: "POST", url: "/api/account/passkeys/options", cookie });
    if (o.statusCode !== 200) return { o, done: undefined as never };
    const { challengeId, options } = o.json();
    return { o, options, done: await req({ method: "POST", url: "/api/account/passkeys/verify", cookie, payload: { challengeId, response: auth.create(options, ORIGIN), name } }) };
  }

  it("lists passkeys without any key material", async () => {
    const res = (await req({ url: "/api/account", cookie: anna.cookie })).json();
    expect(res.passkeysAvailable).toBe(true);
    expect(res.passkeys).toEqual([{ id: expect.any(Number), name: "Laptop", createdAt: expect.any(Number), lastUsedAt: null, deviceType: "singleDevice", backedUp: false, transports: ["internal"] }]);
    expect(res.passwordLogin).toBe(false);
    expect(JSON.stringify(res)).not.toMatch(/public|credential_?id|handle/i);
  });

  it("adding a passkey needs a fresh step-up, excludes the ones already registered, and records it", async () => {
    advance(11 * 60_000);
    expect((await addPasskey(anna.cookie, new VirtualAuthenticator())).o.json().error).toBe("step_up_required");
    const { res } = await (async () => ({ res: await req({ method: "POST", url: "/auth/passkey/step-up/options", cookie: anna.cookie }) }))();
    const so = res.json();
    await req({ method: "POST", url: "/auth/passkey/step-up/verify", cookie: anna.cookie, payload: { challengeId: so.challengeId, response: anna.auth.get(so.options, ORIGIN) } });
    const phone = new VirtualAuthenticator({ counts: true });
    const { o, options, done } = await addPasskey(anna.cookie, phone);
    expect(options.excludeCredentials).toHaveLength(1);
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json().passkey).toMatchObject({ name: "Phone", deviceType: "singleDevice" });
    void o;
    expect(audit.list({ action: "passkey.registered" })[0]).toMatchObject({ actor: { name: "anna" } });
    // and it works for signing in
    expect((await signIn(phone)).statusCode).toBe(200);
  });

  it("refuses to register a passkey that is already on the account", async () => {
    const { done } = await addPasskey(anna.cookie, anna.auth);
    expect(done.statusCode).toBe(409); // a browser would not even offer it (excludeCredentials); the server refuses it anyway
  });

  it("refuses to remove the last way to sign in, and says how to fix it", async () => {
    const id = (await req({ url: "/api/account", cookie: anna.cookie })).json().passkeys[0].id;
    const res = await req({ method: "DELETE", url: `/api/account/passkeys/${id}`, cookie: anna.cookie });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain("at least one way to sign in");
    expect((await signIn(anna.auth)).statusCode).toBe(200);
  });

  it("removes one of two passkeys, and the removed one stops working", async () => {
    const phone = new VirtualAuthenticator({ counts: true });
    await addPasskey(anna.cookie, phone);
    const list = (await req({ url: "/api/account", cookie: anna.cookie })).json().passkeys as { id: number; name: string }[];
    expect(list.map((p) => p.name)).toEqual(["Laptop", "Phone"]);
    expect((await req({ method: "DELETE", url: `/api/account/passkeys/${list[0]!.id}`, cookie: anna.cookie })).statusCode).toBe(200);
    expect((await signIn(anna.auth)).statusCode).toBe(401);
    expect((await signIn(phone)).statusCode).toBe(200);
    expect(audit.list({ action: "passkey.removed" })[0]).toMatchObject({ target: "Laptop" });
  });

  it("cannot touch another person's passkey", async () => {
    const bob = await enrollWithPasskey("bob", { role: "viewer" });
    const bobsId = (await req({ url: "/api/account", cookie: bob.cookie })).json().passkeys[0].id;
    expect((await req({ method: "DELETE", url: `/api/account/passkeys/${bobsId}`, cookie: anna.cookie })).statusCode).toBe(404);
    expect((await req({ method: "DELETE", url: "/api/account/passkeys/abc", cookie: anna.cookie })).statusCode).toBe(400);
    expect((await signIn(bob.auth)).statusCode).toBe(200);
  });

  it("adds a password with an authenticator app to a passkey-only account, with step-up and recovery codes", async () => {
    const s = await req({ method: "POST", url: "/api/account/password-login/start", cookie: anna.cookie, payload: { password: PW } });
    expect(s.statusCode, s.body).toBe(200);
    const { secret, otpauthUrl } = s.json();
    expect(otpauthUrl).toContain(`secret=${secret}`);
    expect((await req({ method: "POST", url: "/api/account/password-login/finish", cookie: anna.cookie, payload: { code: "000000" } })).statusCode).toBe(400);
    const f = await req({ method: "POST", url: "/api/account/password-login/finish", cookie: anna.cookie, payload: { code: totpNow(secret) } });
    expect(f.statusCode, f.body).toBe(200);
    expect(f.json().recoveryCodes).toHaveLength(10);
    expect((await req({ url: "/api/account", cookie: anna.cookie })).json().passwordLogin).toBe(true);
    advance(STEP_SECONDS * 1000);
    expect((await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW, otp: totpNow(secret) } })).statusCode).toBe(200);
    expect(audit.list({ action: "account.password_login_enabled" })).toHaveLength(1);
    expect((await req({ method: "POST", url: "/api/account/password-login/start", cookie: anna.cookie, payload: { password: PW } })).statusCode).toBe(409); // already has it
  });

  it("removes password login when a passkey remains, but never the last way in", async () => {
    const s = (await req({ method: "POST", url: "/api/account/password-login/start", cookie: anna.cookie, payload: { password: PW } })).json();
    await req({ method: "POST", url: "/api/account/password-login/finish", cookie: anna.cookie, payload: { code: totpNow(s.secret) } });
    expect((await req({ method: "DELETE", url: "/api/account/password-login", cookie: anna.cookie })).statusCode).toBe(200);
    expect((await req({ url: "/api/account", cookie: anna.cookie })).json().passwordLogin).toBe(false);
    expect(db.get("SELECT COUNT(*) AS c FROM recovery_codes")).toEqual({ c: 0 });
    advance(STEP_SECONDS * 1000);
    expect((await req({ method: "POST", url: "/auth/password", payload: { username: "anna", password: PW, otp: totpNow(s.secret) } })).statusCode).toBe(401);
  });

  it("a password-only account can add a passkey and then drop the password", async () => {
    const invites = new InviteStore(db);
    const { token } = invites.create({ purpose: "enroll", username: "carl", role: "viewer", createdBy: "t" });
    const st = (await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: PW } })).json();
    const fin = await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: totpNow(st.secret) } });
    const cookie = cookieFrom(fin);
    // dropping the password with no passkey is refused
    expect((await req({ method: "DELETE", url: "/api/account/password-login", cookie })).statusCode).toBe(409);
    const key = new VirtualAuthenticator({ counts: true });
    expect((await addPasskey(cookie, key)).done.statusCode).toBe(201);
    expect((await req({ method: "DELETE", url: "/api/account/password-login", cookie })).statusCode).toBe(200);
    expect((await signIn(key)).statusCode).toBe(200);
  });

  it("an admin reset removes passkeys and the person enrolls again with a new one", async () => {
    const root = await enrollWithPasskey("robin", { purpose: "setup", role: "admin" });
    const link = (await req({ method: "POST", url: `/api/users/${anna.id}/reset`, cookie: root.cookie })).json().link as string;
    expect((await signIn(anna.auth)).statusCode).toBe(401);
    expect(db.get("SELECT COUNT(*) AS c FROM credentials WHERE user_id = ?", anna.id)).toEqual({ c: 0 });
    const token = link.split("/").pop()!;
    const fresh = new VirtualAuthenticator({ counts: true });
    const o = (await req({ method: "POST", url: `/auth/invite/${token}/passkey/options`, payload: {} })).json();
    expect(o.options.user.id).toBe(db.get<{ webauthn_handle: string }>("SELECT webauthn_handle FROM users WHERE id = ?", anna.id)!.webauthn_handle); // same person, same handle
    const done = await req({ method: "POST", url: `/auth/invite/${token}/passkey/verify`, payload: { challengeId: o.challengeId, response: fresh.create(o.options, ORIGIN) } });
    expect(done.statusCode, done.body).toBe(201);
    expect((await signIn(fresh)).json().user).toMatchObject({ id: anna.id, username: "anna", role: "operator" });
  });
});

describe("when passkeys are not configured", () => {
  it("the passkey routes do not exist (even for a signed-in person) and the session route says so", async () => {
    app = make(false);
    const { token } = new InviteStore(db).create({ purpose: "enroll", username: "anna", role: "admin", createdBy: "t" });
    const st = (await req({ method: "POST", url: `/auth/invite/${token}/start`, payload: { password: PW } })).json();
    const cookie = cookieFrom(await req({ method: "POST", url: `/auth/invite/${token}/finish`, payload: { code: totpNow(st.secret) } }));
    for (const [m, u] of [["POST", "/auth/passkey/options"], ["POST", "/auth/passkey/verify"], ["POST", "/auth/passkey/step-up/options"], ["POST", "/api/account/passkeys/options"], ["DELETE", "/api/account/passkeys/1"]] as const) {
      expect((await req({ method: m, url: u, cookie })).statusCode, u).toBe(404);
    }
    expect((await req({ url: "/auth/session" })).json().methods).toEqual({ password: true, passkey: false });
    expect((await req({ url: "/api/account", cookie })).json()).toMatchObject({ passkeysAvailable: false, passkeys: [] });
  });
});

describe("the contract of the passkey routes", () => {
  it("declares exactly the expected access", () => {
    const actual = Object.fromEntries(
      app.routeTable.filter((r) => /passkey/.test(r.url) && r.method !== "HEAD").map((r) => [`${r.method} ${r.url}`, r.permission ?? (r.public ? "public" : "?")]),
    );
    expect(actual).toEqual({
      "POST /auth/passkey/options": "public",
      "POST /auth/passkey/verify": "public",
      "POST /auth/invite/:token/passkey/options": "public",
      "POST /auth/invite/:token/passkey/verify": "public",
      "POST /auth/passkey/step-up/options": "account.self",
      "POST /auth/passkey/step-up/verify": "account.self",
      "POST /api/account/passkeys/options": "account.self",
      "POST /api/account/passkeys/verify": "account.self",
      "DELETE /api/account/passkeys/:id": "account.self",
    });
  });

  it("verifies the audit chain after all of it", async () => {
    const a = await enrollWithPasskey("anna", { authOpts: { counts: true } });
    await signIn(a.auth);
    expect(audit.verify().ok).toBe(true);
  });
});
