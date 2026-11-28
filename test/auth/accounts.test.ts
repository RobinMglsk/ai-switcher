import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountService, GENERIC_LOGIN_ERROR, validatePassword, type AuditSink, type RequestMeta } from "../../src/auth/accounts.js";
import type { AuditInput } from "../../src/auth/audit.js";
import { hashPassword } from "../../src/auth/crypto.js";
import { AuthDb } from "../../src/auth/db.js";
import { InviteStore } from "../../src/auth/invites.js";
import type { Principal } from "../../src/auth/principal.js";
import { SessionStore } from "../../src/auth/sessions.js";
import { STEP_SECONDS, totpAt } from "../../src/auth/totp.js";
import { UserStore } from "../../src/auth/users.js";

const FAST = { N: 2 ** 10, r: 8, p: 1 };
const KEY = Buffer.alloc(32, 9);
const META: RequestMeta = { ip: "10.0.0.5", userAgent: "vitest", requestId: "req-1" };
const GOOD = "correct horse battery staple";

let db: AuthDb;
let clock: number;
let users: UserStore;
let sessions: SessionStore;
let invites: InviteStore;
let svc: AccountService;
let events: AuditInput[];
let firstAdmin: number;

const audit: AuditSink = {
  record: (e) => { events.push(e); },
  throttled: (_k, e) => { events.push(e); },
};
const advance = (ms: number) => { clock += ms; };
const nextStep = () => advance(STEP_SECONDS * 1000);
const code = (secret: string) => totpAt(secret, clock);
const admin = (id: number, name = "root"): Principal => ({ kind: "session", userId: id, name, role: "admin", scopes: null });
const fail = async (p: Promise<unknown>) => p.then(() => null, (e: Error & { statusCode?: number }) => e);

/** Runs the whole enrollment and returns what a person ends up holding. */
async function enroll(username: string, role: "viewer" | "operator" | "admin" = "viewer", password = GOOD) {
  const { token } = invites.create({ purpose: "enroll", username, role, createdBy: "test" });
  const started = await svc.enrollStart(token, { password }, META);
  const done = svc.finishEnroll(token, code(started.secret), META);
  return { token, secret: started.secret, password, ...done };
}

beforeEach(() => {
  db = AuthDb.open(":memory:");
  clock = 1_700_000_000_000;
  events = [];
  firstAdmin = 0;
  users = new UserStore(db, () => clock);
  sessions = new SessionStore(db, undefined, () => clock);
  invites = new InviteStore(db, () => clock);
  svc = new AccountService({ db, users, sessions, invites, audit, masterKey: KEY, origin: "https://ai.test:8765", now: () => clock, scrypt: FAST, onFirstAdmin: () => { firstAdmin++; } });
});
afterEach(() => db.close());

describe("password policy", () => {
  it.each([
    ["short", "the password must be at least 12 characters"],
    ["x".repeat(201), "too long"],
    ["aaaaaaaaaaaa", "repetitive"],
    ["password1234", "too common"],
    ["xx robin xxxx!", "must not contain the username"],
  ])("rejects %j", (pw, message) => {
    expect(() => validatePassword(pw, "robin")).toThrow(message);
  });
  it("accepts a long passphrase and normalises unicode", () => {
    expect(validatePassword("correct horse battery staple", "robin")).toBe("correct horse battery staple");
    expect(validatePassword("café au lait 123456", "robin")).toBe("café au lait 123456");
  });
  it("rejects non-strings", () => {
    expect(() => validatePassword(undefined, "robin")).toThrow(/required/);
    expect(() => validatePassword(12345678901234, "robin")).toThrow(/required/);
  });
});

describe("enrollment", () => {
  it("creates the account, signs the person in and hands out recovery codes once", async () => {
    const e = await enroll("anna", "operator");
    expect(e.user).toMatchObject({ username: "anna", role: "operator", hasPassword: true, hasTotp: true });
    expect(e.session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(e.recoveryCodes).toHaveLength(10);
    for (const c of e.recoveryCodes) expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    expect(new Set(e.recoveryCodes).size).toBe(10);
    expect(svc.recoveryCodesLeft(e.user.id)).toBe(10);
    expect(events.map((x) => x.action)).toEqual(["user.enrolled", "auth.login"]);
  });

  it("stores no secret in the clear: password hashed, TOTP secret encrypted, recovery codes keyed-hashed", async () => {
    const e = await enroll("anna");
    const dump = JSON.stringify([db.all("SELECT * FROM users"), db.all("SELECT * FROM recovery_codes"), db.all("SELECT * FROM invites"), db.all("SELECT * FROM sessions")]);
    expect(dump).not.toContain(e.password);
    expect(dump).not.toContain(e.secret);
    expect(dump).not.toContain(e.session.token);
    expect(dump).not.toContain(e.token);
    for (const c of e.recoveryCodes) expect(dump).not.toContain(c);
    expect(db.get<{ password_hash: string }>("SELECT password_hash FROM users")?.password_hash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(events)).not.toContain(e.password);
    expect(JSON.stringify(events)).not.toContain(e.secret);
  });

  it("builds the link from the configured origin", () => {
    expect(svc.link("abc")).toBe("https://ai.test:8765/invite/abc");
  });

  it("a link works once: the second use is refused", async () => {
    const e = await enroll("anna");
    expect(await fail(svc.enrollStart(e.token, { password: GOOD }, META))).toMatchObject({ statusCode: 404 });
    expect(() => svc.finishEnroll(e.token, "123456", META)).toThrow(/invalid or has expired/);
  });

  it("does not use the link up when the code is wrong, so the person can try again", async () => {
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const started = await svc.enrollStart(token, { password: GOOD }, META);
    expect(() => svc.finishEnroll(token, "000000", META)).toThrow(/not right/);
    expect(users.count()).toBe(0);
    expect(svc.finishEnroll(token, code(started.secret), META).user.username).toBe("anna");
  });

  it("refuses to finish before starting, and after the link expired", async () => {
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t", ttlMs: 60_000 });
    expect(() => svc.finishEnroll(token, "123456", META)).toThrow(/start the enrollment first/);
    const started = await svc.enrollStart(token, { password: GOOD }, META);
    advance(61_000);
    expect(() => svc.finishEnroll(token, code(started.secret), META)).toThrow(/invalid or has expired/);
    expect(users.count()).toBe(0);
  });

  it("rejects a weak password before anything is stored", async () => {
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    expect(await fail(svc.enrollStart(token, { password: "short" }, META))).toMatchObject({ statusCode: 400 });
    expect(invites.peek(token)).toMatchObject({ pendingPasswordHash: null });
  });

  it("returns an otpauth URL for the QR code", async () => {
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const s = await svc.enrollStart(token, { password: GOOD }, META);
    expect(s.otpauthUrl).toContain("otpauth://totp/AI%20Switch:anna?secret=" + s.secret);
  });

  it("refuses a username that is already taken, at start and at finish", async () => {
    await enroll("anna");
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    expect(await fail(svc.enrollStart(token, { password: GOOD }, META))).toMatchObject({ statusCode: 409 });
  });

  it("lets the first-admin link choose a username, and tells the app the first admin exists", async () => {
    const { token } = invites.create({ purpose: "setup", username: null, role: "admin", createdBy: "cli" });
    expect(await fail(svc.enrollStart(token, { password: GOOD }, META))).toMatchObject({ statusCode: 400 }); // a username is needed
    expect(await fail(svc.enrollStart(token, { password: GOOD, username: "No Way!" }, META))).toMatchObject({ statusCode: 400 });
    const s = await svc.enrollStart(token, { password: GOOD, username: "Robin" }, META);
    expect(s.username).toBe("robin");
    const done = svc.finishEnroll(token, code(s.secret), META);
    expect(done.user).toMatchObject({ username: "robin", role: "admin" });
    expect(firstAdmin).toBe(1);
  });

  it("only the setup link triggers the first-admin hook", async () => {
    await enroll("anna", "admin");
    expect(firstAdmin).toBe(0);
  });

  it("a reset link restores access for an existing person and kills the old password", async () => {
    const root = await enroll("root", "admin");
    const anna = await enroll("anna", "operator");
    const { link } = svc.resetUser(admin(root.user.id), anna.user.id, META);
    const token = link.split("/").pop()!;
    expect(sessions.lookup(anna.session.token)).toBeUndefined(); // signed out everywhere
    nextStep();
    expect(await fail(svc.login({ username: "anna", password: GOOD, otp: code(anna.secret) }, META))).toMatchObject({ statusCode: 401 });
    const s = await svc.enrollStart(token, { password: "a brand new passphrase" }, META);
    const done = svc.finishEnroll(token, code(s.secret), META);
    expect(done.user.id).toBe(anna.user.id);
    expect(done.user.role).toBe("operator");
    expect(events.map((x) => x.action)).toContain("user.reset_completed");
    nextStep();
    expect((await svc.login({ username: "anna", password: "a brand new passphrase", otp: code(s.secret) }, META)).user.username).toBe("anna");
  });

  it("two people finishing the same link: only one wins", async () => {
    const { token } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "t" });
    const s = await svc.enrollStart(token, { password: GOOD }, META);
    const c = code(s.secret);
    svc.finishEnroll(token, c, META);
    expect(() => svc.finishEnroll(token, c, META)).toThrow();
    expect(users.count()).toBe(1);
  });
});

describe("signing in needs BOTH factors", () => {
  let secret: string;
  let recovery: string[];
  beforeEach(async () => {
    const e = await enroll("robin", "operator");
    secret = e.secret;
    recovery = e.recoveryCodes;
    nextStep();
    events = [];
  });

  it("works with the right password and a fresh code", async () => {
    const r = await svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META);
    expect(r.user.username).toBe("robin");
    expect(r.usedRecoveryCode).toBe(false);
    expect(sessions.lookup(r.session.token)).toMatchObject({ username: "robin", method: "password" });
    expect(events).toEqual([expect.objectContaining({ action: "auth.login", outcome: "allowed", detail: { method: "password", recoveryCode: false } })]);
  });

  it("is case-insensitive about the username", async () => {
    expect((await svc.login({ username: "  ROBIN ", password: GOOD, otp: code(secret) }, META)).user.username).toBe("robin");
  });

  it("never works with the password alone", async () => {
    expect(await fail(svc.login({ username: "robin", password: GOOD }, META))).toMatchObject({ statusCode: 401, message: GENERIC_LOGIN_ERROR });
    expect(await fail(svc.login({ username: "robin", password: GOOD, otp: "" }, META))).toMatchObject({ statusCode: 401 });
  });

  it("never works with the code alone, or with a wrong password", async () => {
    expect(await fail(svc.login({ username: "robin", password: "", otp: code(secret) }, META))).toMatchObject({ statusCode: 401 });
    expect(await fail(svc.login({ username: "robin", password: "wrong password here", otp: code(secret) }, META))).toMatchObject({ statusCode: 401 });
  });

  it("gives the same answer for every kind of failure, so nothing can be learned from it", async () => {
    const answers = await Promise.all([
      fail(svc.login({ username: "robin", password: "wrong password here", otp: code(secret) }, META)),
      fail(svc.login({ username: "robin", password: GOOD, otp: "000000" }, META)),
      fail(svc.login({ username: "nobody", password: GOOD, otp: code(secret) }, META)),
      fail(svc.login({ username: "x", password: GOOD, otp: code(secret) }, META)),
    ]);
    for (const a of answers) expect([a?.statusCode, a?.message]).toEqual([401, GENERIC_LOGIN_ERROR]);
  });

  it("an unknown user costs as much work as a real one (no timing tell)", async () => {
    const heavy = { N: 2 ** 15, r: 8, p: 1 };
    const slow = new AccountService({ db, users, sessions, invites, audit, masterKey: KEY, now: () => clock, scrypt: heavy });
    const t0 = performance.now();
    await hashPassword("reference timing", heavy);
    const reference = performance.now() - t0;
    const t1 = performance.now();
    await fail(slow.login({ username: "ghost-user", password: "whatever password", otp: "000000" }, META));
    expect(performance.now() - t1).toBeGreaterThan(reference * 0.4);
  });

  it("refuses a disabled account even with the right credentials", async () => {
    users.setDisabled(users.rowByUsername("robin")!.id, true);
    expect(await fail(svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META))).toMatchObject({ statusCode: 401 });
  });

  it("refuses a code that was already used, and accepts the next one", async () => {
    const c = code(secret);
    await svc.login({ username: "robin", password: GOOD, otp: c }, META);
    expect(await fail(svc.login({ username: "robin", password: GOOD, otp: c }, META))).toMatchObject({ statusCode: 401 });
    nextStep();
    expect((await svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META)).user.username).toBe("robin");
  });

  it("a wrong password does not use up a valid code", async () => {
    const c = code(secret);
    await fail(svc.login({ username: "robin", password: "wrong password here", otp: c }, META));
    expect((await svc.login({ username: "robin", password: GOOD, otp: c }, META)).user.username).toBe("robin");
  });

  it("starts the session stepped up (a login is a fresh authentication)", async () => {
    const r = await svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META);
    expect(sessions.lookup(r.session.token)!.stepUpUntil).toBe(clock + sessions.policy.stepUpMs);
  });

  it("never writes the attempted password or code to the audit log; a mistyped password in the name field stays out too", async () => {
    await fail(svc.login({ username: "robin", password: "my-secret-guess-123", otp: "123456" }, META));
    await fail(svc.login({ username: "my secret passphrase here", password: "x", otp: "123456" }, META));
    const dump = JSON.stringify(events);
    expect(dump).not.toContain("my-secret-guess-123");
    expect(dump).not.toContain("123456");
    expect(dump).not.toContain("passphrase");
    expect(events[0]).toMatchObject({ action: "auth.login_failed", outcome: "denied", detail: { reason: "bad_credentials", username: "robin" } });
    expect((events[1]!.detail as { username?: string }).username).toBeUndefined();
  });
});

describe("lockout", () => {
  let secret: string;
  beforeEach(async () => {
    secret = (await enroll("robin", "operator")).secret;
    nextStep();
    events = [];
  });
  const wrong = () => fail(svc.login({ username: "robin", password: "wrong password here", otp: "000000" }, META));

  it("locks after five failures, even for the right credentials, and records it", async () => {
    for (let i = 0; i < 5; i++) await wrong();
    expect(events.filter((e) => e.action === "auth.locked")).toEqual([expect.objectContaining({ target: "robin", detail: { failures: 5, seconds: 30 } })]);
    expect(await fail(svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META))).toMatchObject({ statusCode: 401 });
    expect(events.at(-1)).toMatchObject({ detail: expect.objectContaining({ reason: "locked" }) });
  });

  it("unlocks by itself and does not stack failures while locked", async () => {
    for (let i = 0; i < 8; i++) await wrong(); // three of those happen while locked
    expect(users.rowByUsername("robin")!.failed_count).toBe(5);
    advance(31_000);
    nextStep();
    expect((await svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META)).user.username).toBe("robin");
    expect(users.rowByUsername("robin")).toMatchObject({ failed_count: 0, locked_until: 0 });
  });

  it("backs off for longer each time it is hit again", async () => {
    for (let i = 0; i < 5; i++) await wrong();
    advance(31_000);
    await wrong();
    expect(users.rowByUsername("robin")!.locked_until - clock).toBe(60_000);
  });

  it("a few typos followed by a correct sign-in do not lock the account", async () => {
    for (let i = 0; i < 4; i++) await wrong();
    expect((await svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META)).user.username).toBe("robin");
    for (let i = 0; i < 4; i++) await wrong();
    expect(users.isLocked(users.rowByUsername("robin")!)).toBe(false);
  });

  it("does not count attempts against a name that does not exist", async () => {
    for (let i = 0; i < 10; i++) await fail(svc.login({ username: "ghost", password: "x", otp: "000000" }, META));
    expect(events.filter((e) => e.action === "auth.locked")).toEqual([]);
  });
});

describe("parallel sign-ins", () => {
  let secret: string;
  beforeEach(async () => { secret = (await enroll("robin", "operator")).secret; nextStep(); events = []; });

  it("the same one-time code works for one of two sign-ins that race", async () => {
    const c = code(secret);
    const results = await Promise.all([1, 2].map(() => svc.login({ username: "robin", password: GOOD, otp: c }, META).then(() => "ok", () => "refused")));
    expect(results.sort()).toEqual(["ok", "refused"]);
    expect(events.some((e) => (e.detail as { reason?: string } | undefined)?.reason === "code_replayed")).toBe(true);
  });

  it("a burst of wrong guesses meets the lock set by its own first failures, even with the right code at the end", async () => {
    const guesses = Array.from({ length: 12 }, () => svc.login({ username: "robin", password: "wrong wrong wrong 1", otp: "000000" }, META).then(() => "ok", () => "refused"));
    const good = svc.login({ username: "robin", password: GOOD, otp: code(secret) }, META).then(() => "ok", () => "refused");
    expect(await Promise.all(guesses)).not.toContain("ok");
    expect(users.isLocked(users.rowByUsername("robin")!)).toBe(true);
    expect(await good).toBe("refused"); // it was started in the same burst: the account was locked when its password check ended
  });

  it("a wrong password does not use up the code, so a retry with the same code works", async () => {
    const c = code(secret);
    await fail(svc.login({ username: "robin", password: "wrong wrong wrong 1", otp: c }, META));
    expect((await svc.login({ username: "robin", password: GOOD, otp: c }, META)).user.username).toBe("robin");
  });
});

describe("recovery codes", () => {
  let e: Awaited<ReturnType<typeof enroll>>;
  beforeEach(async () => { e = await enroll("robin", "operator"); nextStep(); events = []; });

  it("replace the one-time code once, with the password", async () => {
    const r = await svc.login({ username: "robin", password: GOOD, recovery: e.recoveryCodes[0]! }, META);
    expect(r).toMatchObject({ usedRecoveryCode: true, recoveryCodesLeft: 9 });
    expect(events.map((x) => x.action)).toEqual(["auth.login", "auth.recovery_code_used"]);
    expect(await fail(svc.login({ username: "robin", password: GOOD, recovery: e.recoveryCodes[0]! }, META))).toMatchObject({ statusCode: 401 });
    expect((await svc.login({ username: "robin", password: GOOD, recovery: e.recoveryCodes[1]! }, META)).recoveryCodesLeft).toBe(8);
  });

  it("are typed any way people copy them", async () => {
    const c = e.recoveryCodes[2]!;
    expect((await svc.login({ username: "robin", password: GOOD, recovery: ` ${c.toUpperCase().replace("-", " ")} ` }, META)).usedRecoveryCode).toBe(true);
  });

  it("are not used up by a wrong password, and never work without the password", async () => {
    expect(await fail(svc.login({ username: "robin", password: "wrong password here", recovery: e.recoveryCodes[0]! }, META))).toMatchObject({ statusCode: 401 });
    expect(svc.recoveryCodesLeft(e.user.id)).toBe(10);
    expect(await fail(svc.login({ username: "robin", password: "", recovery: e.recoveryCodes[0]! }, META))).toMatchObject({ statusCode: 401 });
    expect(await fail(svc.login({ username: "robin", password: GOOD, recovery: "aaaaa-bbbbb" }, META))).toMatchObject({ statusCode: 401 });
  });

  it("belong to one person: someone else's code does not work", async () => {
    const other = await enroll("anna");
    nextStep();
    expect(await fail(svc.login({ username: "robin", password: GOOD, recovery: other.recoveryCodes[0]! }, META))).toMatchObject({ statusCode: 401 });
  });

  it("can be regenerated, which invalidates the old ones", async () => {
    const session = sessions.lookup(e.session.token)!;
    const fresh = svc.regenerateRecoveryCodes(session, META);
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => e.recoveryCodes.includes(c))).toBe(false);
    expect(await fail(svc.login({ username: "robin", password: GOOD, recovery: e.recoveryCodes[0]! }, META))).toMatchObject({ statusCode: 401 });
    expect((await svc.login({ username: "robin", password: GOOD, recovery: fresh[0]! }, META)).usedRecoveryCode).toBe(true);
  });
});

describe("step-up", () => {
  let e: Awaited<ReturnType<typeof enroll>>;
  beforeEach(async () => { e = await enroll("robin", "operator"); events = []; });

  it("extends the session's fresh window after the password and a new code", async () => {
    advance(30 * 60_000);
    const session = sessions.lookup(e.session.token)!;
    expect(session.stepUpUntil).toBeLessThan(clock);
    const until = await svc.stepUp(session, { password: GOOD, otp: code(e.secret) }, META);
    expect(until).toBe(clock + sessions.policy.stepUpMs);
    expect(sessions.lookup(e.session.token)!.stepUpUntil).toBe(until);
    expect(events.map((x) => x.action)).toEqual(["auth.step_up"]);
  });

  it("refuses the code that just signed the person in (it is already used)", async () => {
    const session = sessions.lookup(e.session.token)!;
    expect(await fail(svc.stepUp(session, { password: GOOD, otp: code(e.secret) }, META))).toMatchObject({ statusCode: 401 });
  });

  it("needs the password too, and failures count toward the lockout", async () => {
    nextStep();
    const session = sessions.lookup(e.session.token)!;
    expect(await fail(svc.stepUp(session, { password: "wrong password here", otp: code(e.secret) }, META))).toMatchObject({ statusCode: 401 });
    for (let i = 0; i < 4; i++) await fail(svc.stepUp(session, { password: "wrong password here", otp: "000000" }, META));
    expect(users.isLocked(users.rowByUsername("robin")!)).toBe(true);
  });
});

describe("changing the password", () => {
  let e: Awaited<ReturnType<typeof enroll>>;
  beforeEach(async () => { e = await enroll("robin", "operator"); nextStep(); events = []; });

  it("needs the current password and a fresh code, ends the other sessions and keeps this one", async () => {
    const other = sessions.create(e.user.id, "password", null, null);
    const session = sessions.lookup(e.session.token)!;
    await svc.changePassword(session, { current: GOOD, otp: code(e.secret), next: "an entirely new passphrase" }, META);
    expect(sessions.lookup(other.token)).toBeUndefined();
    expect(sessions.lookup(e.session.token)).toBeDefined();
    expect(events).toEqual([expect.objectContaining({ action: "account.password_changed", detail: { otherSessionsEnded: 1 } })]);
    nextStep();
    expect(await fail(svc.login({ username: "robin", password: GOOD, otp: code(e.secret) }, META))).toMatchObject({ statusCode: 401 });
    nextStep();
    expect((await svc.login({ username: "robin", password: "an entirely new passphrase", otp: code(e.secret) }, META)).user.username).toBe("robin");
    expect(JSON.stringify(events)).not.toContain("an entirely new passphrase");
  });

  it("refuses with a wrong current password or a weak new one, and changes nothing", async () => {
    const session = sessions.lookup(e.session.token)!;
    expect(await fail(svc.changePassword(session, { current: "wrong password here", otp: code(e.secret), next: "an entirely new passphrase" }, META))).toMatchObject({ statusCode: 401 });
    expect(await fail(svc.changePassword(session, { current: GOOD, otp: code(e.secret), next: "short" }, META))).toMatchObject({ statusCode: 400 });
    nextStep();
    expect((await svc.login({ username: "robin", password: GOOD, otp: code(e.secret) }, META)).user.username).toBe("robin");
  });
});

describe("administration", () => {
  let root: Awaited<ReturnType<typeof enroll>>;
  beforeEach(async () => { root = await enroll("root", "admin"); events = []; });
  const actor = () => admin(root.user.id);

  it("invites a person with a link, once per name", () => {
    const r = svc.createInvite(actor(), { username: "Anna", role: "operator" }, META);
    expect(r.link).toBe(`https://ai.test:8765/invite/${r.token}`);
    expect(r.invite).toMatchObject({ username: "anna", role: "operator", createdBy: "root", purpose: "enroll" });
    expect(events[0]).toMatchObject({ action: "user.invited", target: "anna", detail: expect.objectContaining({ role: "operator" }) });
    expect(JSON.stringify(events)).not.toContain(r.token);
    expect(() => svc.createInvite(actor(), { username: "root", role: "viewer" }, META)).toThrow(/taken/);
    expect(() => svc.createInvite(actor(), { username: "x", role: "viewer" }, META)).toThrow(/username/);
  });

  it("revokes an open invite", () => {
    const r = svc.createInvite(actor(), { username: "anna", role: "viewer" }, META);
    svc.revokeInvite(actor(), r.invite.id, META);
    expect(invites.peek(r.token)).toBeUndefined();
    expect(() => svc.revokeInvite(actor(), r.invite.id, META)).toThrow(/no such open invite/);
  });

  it("changes a role and records from and to", async () => {
    const anna = await enroll("anna", "viewer");
    nextStep();
    svc.updateUser(actor(), anna.user.id, { role: "operator" }, META);
    expect(users.get(anna.user.id)!.role).toBe("operator");
    expect(events.at(-1)).toMatchObject({ action: "user.role_changed", target: "anna", detail: { from: "viewer", to: "operator" } });
  });

  it("disabling a person ends their sessions at once", async () => {
    const anna = await enroll("anna", "operator");
    svc.updateUser(actor(), anna.user.id, { disabled: true }, META);
    expect(sessions.lookup(anna.session.token)).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ action: "user.disabled" });
    svc.updateUser(actor(), anna.user.id, { disabled: false }, META);
    expect(events.at(-1)).toMatchObject({ action: "user.enabled" });
  });

  it("never lets an administrator change, disable, delete or reset themselves", () => {
    for (const fn of [
      () => svc.updateUser(actor(), root.user.id, { role: "viewer" }, META),
      () => svc.updateUser(actor(), root.user.id, { disabled: true }, META),
      () => svc.removeUser(actor(), root.user.id, META),
      () => svc.resetUser(actor(), root.user.id, META),
    ]) expect(fn).toThrow(/yourself|your own|cannot/);
    expect(users.get(root.user.id)).toMatchObject({ role: "admin", disabled: false });
  });

  it("never removes the last administrator by any route", async () => {
    const second = await enroll("second", "admin");
    const asSecond = admin(second.user.id, "second");
    svc.updateUser(actor(), second.user.id, { role: "viewer" }, META); // two admins: fine
    expect(() => svc.updateUser(asSecond, root.user.id, { role: "viewer" }, META)).toThrow(/forbidden|last administrator|cannot/);
    expect(users.enabledAdmins()).toBe(1);
    svc.updateUser(actor(), second.user.id, { role: "admin" }, META);
    svc.updateUser(asSecond, root.user.id, { disabled: true }, META); // two admins: allowed
    expect(users.enabledAdmins()).toBe(1);
    expect(() => svc.removeUser(admin(root.user.id), second.user.id, META)).toThrow(/last administrator/);
    expect(() => svc.updateUser(admin(root.user.id), second.user.id, { role: "viewer" }, META)).toThrow(/last administrator/);
    expect(() => svc.resetUser(admin(root.user.id), second.user.id, META)).toThrow(/last administrator/);
  });

  it("removes a person and their data", async () => {
    const anna = await enroll("anna", "viewer");
    svc.removeUser(actor(), anna.user.id, META);
    expect(users.get(anna.user.id)).toBeUndefined();
    expect(sessions.lookup(anna.session.token)).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ action: "user.removed", target: "anna" });
  });

  it("answers 404 for a person that does not exist", () => {
    expect(() => svc.updateUser(actor(), 999, { role: "viewer" }, META)).toThrow(/no such user/);
    expect(() => svc.removeUser(actor(), 999, META)).toThrow(/no such user/);
    expect(() => svc.resetUser(actor(), 999, META)).toThrow(/no such user/);
  });
});
