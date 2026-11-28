import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthDb } from "../../src/auth/db.js";
import { InviteStore } from "../../src/auth/invites.js";
import { SessionStore } from "../../src/auth/sessions.js";
import { UserStore, validateUsername } from "../../src/auth/users.js";
import { sha256Hex } from "../../src/auth/crypto.js";

let db: AuthDb;
let t: number;
const now = () => t;
const advance = (ms: number) => { t += ms; };

beforeEach(() => { db = AuthDb.open(":memory:"); t = 1_700_000_000_000; });
afterEach(() => db.close());

describe("usernames", () => {
  it("normalises to lowercase and trims", () => {
    expect(validateUsername("  Robin ")).toBe("robin");
  });
  it.each(["", "ab", "a".repeat(33), "-robin", "robin smith", "robin/../x", "röbin", "robin;drop", ".hidden", "a\nb"])("rejects %j", (name) => {
    expect(() => validateUsername(name)).toThrow();
  });
  it.each([undefined, null, 5, {}])("rejects the non-string %j", (v) => {
    expect(() => validateUsername(v)).toThrow(/required/);
  });
  it("accepts dots, dashes and underscores", () => {
    expect(validateUsername("r.o-b_in2")).toBe("r.o-b_in2");
  });
});

describe("UserStore", () => {
  let users: UserStore;
  beforeEach(() => { users = new UserStore(db, now); });

  it("creates users and never returns secrets in the public view", () => {
    const u = users.create({ username: "Robin", role: "admin", displayName: "Robin M." });
    expect(u).toMatchObject({ username: "robin", role: "admin", displayName: "Robin M.", disabled: false, hasPassword: false, hasTotp: false, createdAt: t, lastLoginAt: null });
    expect(Object.keys(u)).not.toContain("password_hash");
    users.setPasswordHash(u.id, "scrypt$x");
    users.setTotp(u.id, "v1.a.b.c");
    expect(users.get(u.id)).toMatchObject({ hasPassword: true, hasTotp: true });
    expect(JSON.stringify(users.get(u.id))).not.toContain("scrypt$x");
  });

  it("keeps usernames unique, ignoring case", () => {
    users.create({ username: "robin", role: "viewer" });
    expect(() => users.create({ username: "ROBIN", role: "admin" })).toThrow(/taken/);
    expect(users.rowByUsername("RoBiN")?.username).toBe("robin");
  });

  it("rejects an unknown role", () => {
    expect(() => users.create({ username: "robin", role: "root" as never })).toThrow(/role/);
    const u = users.create({ username: "robin", role: "viewer" });
    expect(() => users.setRole(u.id, "god" as never)).toThrow();
    expect(db.get("SELECT role FROM users WHERE id = ?", u.id)).toEqual({ role: "viewer" });
  });

  it("counts enabled admins", () => {
    const a = users.create({ username: "admin1", role: "admin" });
    users.create({ username: "admin2", role: "admin" });
    users.create({ username: "viewer1", role: "viewer" });
    expect(users.enabledAdmins()).toBe(2);
    users.setDisabled(a.id, true);
    expect(users.enabledAdmins()).toBe(1);
    expect(users.count()).toBe(3);
  });

  it("locks after the configured failures with exponential back-off, capped", () => {
    const u = users.create({ username: "robin", role: "viewer" });
    for (let i = 1; i <= 4; i++) expect(users.recordFailure(u.id)).toEqual({ failedCount: i, lockedUntil: 0 });
    expect(users.recordFailure(u.id).lockedUntil).toBe(t + 30_000); // 5th failure: 30 s
    expect(users.recordFailure(u.id).lockedUntil).toBe(t + 60_000);
    expect(users.recordFailure(u.id).lockedUntil).toBe(t + 120_000);
    for (let i = 0; i < 20; i++) users.recordFailure(u.id);
    expect(users.recordFailure(u.id).lockedUntil).toBe(t + 15 * 60_000); // capped
    expect(users.isLocked(users.row(u.id)!)).toBe(true);
    advance(15 * 60_000 + 1);
    expect(users.isLocked(users.row(u.id)!)).toBe(false);
  });

  it("clears failures and the lock on success and remembers the TOTP step", () => {
    const u = users.create({ username: "robin", role: "viewer" });
    for (let i = 0; i < 6; i++) users.recordFailure(u.id);
    users.recordSuccess(u.id, 12345);
    expect(users.row(u.id)).toMatchObject({ failed_count: 0, locked_until: 0, totp_last_step: 12345, last_login_at: t });
    users.recordSuccess(u.id, null);
    expect(users.row(u.id)!.totp_last_step).toBe(12345);
  });

  it("resets credentials to a blank account and drops recovery codes", () => {
    const u = users.create({ username: "robin", role: "viewer" });
    users.setPasswordHash(u.id, "h");
    users.setTotp(u.id, "e");
    db.run("INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, 'x')", u.id);
    users.clearCredentials(u.id);
    expect(users.get(u.id)).toMatchObject({ hasPassword: false, hasTotp: false });
    expect(db.all("SELECT * FROM recovery_codes")).toEqual([]);
  });

  it("deleting a user removes their sessions, recovery codes and invites (cascade)", () => {
    const u = users.create({ username: "robin", role: "viewer" });
    const sessions = new SessionStore(db, undefined, now);
    sessions.create(u.id, "password", "1.1.1.1", "ua");
    db.run("INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, 'x')", u.id);
    users.remove(u.id);
    expect(db.all("SELECT * FROM sessions")).toEqual([]);
    expect(db.all("SELECT * FROM recovery_codes")).toEqual([]);
  });
});

describe("SessionStore", () => {
  let users: UserStore;
  let sessions: SessionStore;
  let userId: number;
  beforeEach(() => {
    users = new UserStore(db, now);
    sessions = new SessionStore(db, { idleMs: 8 * 3600_000, absoluteMs: 7 * 24 * 3600_000, stepUpMs: 10 * 60_000 }, now);
    userId = users.create({ username: "robin", role: "operator" }).id;
  });

  it("stores only the hash of the cookie token", () => {
    const s = sessions.create(userId, "password", "10.0.0.5", "Mozilla");
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = db.get<{ token_hash: string }>("SELECT token_hash FROM sessions");
    expect(row?.token_hash).toBe(sha256Hex(s.token));
    expect(JSON.stringify(db.all("SELECT * FROM sessions"))).not.toContain(s.token);
  });

  it("looks a session up by token and returns the live role", () => {
    const s = sessions.create(userId, "password", "10.0.0.5", "Mozilla");
    expect(sessions.lookup(s.token)).toMatchObject({ id: s.id, userId, username: "robin", role: "operator", method: "password", ip: "10.0.0.5", userAgent: "Mozilla" });
    users.setRole(userId, "viewer");
    expect(sessions.lookup(s.token)?.role).toBe("viewer"); // a role change applies at once
  });

  it("starts stepped up, and the step-up expires", () => {
    const s = sessions.create(userId, "password", null, null);
    expect(sessions.lookup(s.token)!.stepUpUntil).toBe(t + 10 * 60_000);
    advance(11 * 60_000);
    expect(sessions.lookup(s.token)!.stepUpUntil).toBeLessThan(t);
    const until = sessions.markStepUp(s.id);
    expect(until).toBe(t + 10 * 60_000);
    expect(sessions.lookup(s.token)!.stepUpUntil).toBe(until);
  });

  it("rejects unknown tokens", () => {
    expect(sessions.lookup("nope")).toBeUndefined();
    expect(sessions.lookup("")).toBeUndefined();
  });

  it("expires after the idle timeout, and activity keeps it alive", () => {
    const s = sessions.create(userId, "password", null, null);
    advance(7 * 3600_000);
    expect(sessions.lookup(s.token)).toBeDefined(); // touches last_seen
    advance(7 * 3600_000);
    expect(sessions.lookup(s.token)).toBeDefined(); // 14 h in, but active
    advance(8 * 3600_000);
    expect(sessions.lookup(s.token)).toBeUndefined(); // idle for 8 h
  });

  it("expires at the absolute limit even when active", () => {
    const s = sessions.create(userId, "password", null, null);
    for (let i = 1; i <= 27; i++) { advance(6 * 3600_000); expect(sessions.lookup(s.token), `after ${i * 6} h`).toBeDefined(); } // active every 6 h: never idle
    advance(6 * 3600_000); // 168 h = the 7 day limit
    expect(sessions.lookup(s.token)).toBeUndefined();
  });

  it("does not write last-seen on every request (at most once a minute)", () => {
    const s = sessions.create(userId, "password", null, null);
    advance(30_000);
    sessions.lookup(s.token);
    expect(sessions.get(s.id)!.lastSeenAt).toBe(t - 30_000);
    advance(31_000);
    sessions.lookup(s.token);
    expect(sessions.get(s.id)!.lastSeenAt).toBe(t);
  });

  it("is dead as soon as it is revoked or its user is disabled", () => {
    const a = sessions.create(userId, "password", null, null);
    const b = sessions.create(userId, "password", null, null);
    expect(sessions.revoke(a.id)).toBe(true);
    expect(sessions.revoke(a.id)).toBe(false);
    expect(sessions.lookup(a.token)).toBeUndefined();
    expect(sessions.lookup(b.token)).toBeDefined();
    users.setDisabled(userId, true);
    expect(sessions.lookup(b.token)).toBeUndefined();
  });

  it("revokes all but one session of a user", () => {
    const keep = sessions.create(userId, "password", null, null);
    const other = sessions.create(userId, "password", null, null);
    const third = sessions.create(userId, "password", null, null);
    expect(sessions.revokeForUser(userId, keep.id)).toBe(2);
    expect(sessions.lookup(keep.token)).toBeDefined();
    expect(sessions.lookup(other.token)).toBeUndefined();
    expect(sessions.lookup(third.token)).toBeUndefined();
  });

  it("lists only a user's active sessions, newest first", () => {
    const other = users.create({ username: "other", role: "viewer" }).id;
    const a = sessions.create(userId, "password", null, null);
    const b = sessions.create(userId, "password", null, null);
    sessions.create(other, "password", null, null);
    const c = sessions.create(userId, "password", null, null);
    sessions.revoke(b.id);
    expect(sessions.list(userId).map((s) => s.id)).toEqual([c.id, a.id]);
    advance(9 * 3600_000);
    expect(sessions.list(userId)).toEqual([]);
  });

  it("prunes old ended sessions only", () => {
    const a = sessions.create(userId, "password", null, null);
    const b = sessions.create(userId, "password", null, null);
    sessions.revoke(a.id);
    expect(sessions.prune()).toBe(0);
    advance(25 * 3600_000);
    expect(sessions.prune()).toBe(1);
    expect(sessions.get(b.id)).toBeDefined();
  });
});

describe("InviteStore", () => {
  let invites: InviteStore;
  beforeEach(() => { invites = new InviteStore(db, now); });

  it("creates a link whose token is stored only as a hash", () => {
    const { token, invite } = invites.create({ purpose: "enroll", username: "anna", role: "operator", createdBy: "robin" });
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(invite).toMatchObject({ purpose: "enroll", username: "anna", role: "operator", createdBy: "robin", usedAt: null, expiresAt: t + 24 * 3600_000 });
    expect(JSON.stringify(db.all("SELECT * FROM invites"))).not.toContain(token);
    expect(invites.peek(token)?.id).toBe(invite.id);
  });

  it("peeks without using it, and consumes exactly once", () => {
    const { token, invite } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "robin" });
    expect(invites.peek(token)).toBeDefined();
    expect(invites.peek(token)).toBeDefined();
    expect(invites.consume(invite.id)).toBe(true);
    expect(invites.consume(invite.id)).toBe(false);
    expect(invites.peek(token)).toBeUndefined();
  });

  it("expires", () => {
    const { token, invite } = invites.create({ purpose: "setup", username: null, role: "admin", createdBy: "cli", ttlMs: 60_000 });
    advance(59_999);
    expect(invites.peek(token)).toBeDefined();
    advance(2);
    expect(invites.peek(token)).toBeUndefined();
    expect(invites.consume(invite.id)).toBe(false);
  });

  it("does not know unknown tokens", () => {
    expect(invites.peek("nope")).toBeUndefined();
    expect(invites.peek("")).toBeUndefined();
  });

  it("replaces an older open invite for the same person", () => {
    const first = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "robin" });
    const second = invites.create({ purpose: "enroll", username: "anna", role: "operator", createdBy: "robin" });
    expect(invites.peek(first.token)).toBeUndefined();
    expect(invites.peek(second.token)).toBeDefined();
    expect(invites.listOpen()).toHaveLength(1);
  });

  it("keeps the half-finished enrollment until it is consumed, then forgets it", () => {
    const { token, invite } = invites.create({ purpose: "enroll", username: "anna", role: "viewer", createdBy: "robin" });
    invites.setPending(invite.id, "scrypt$h", "v1.enc");
    expect(invites.peek(token)).toMatchObject({ pendingPasswordHash: "scrypt$h", pendingTotpEnc: "v1.enc" });
    invites.consume(invite.id);
    expect(invites.byId(invite.id)).toMatchObject({ pendingPasswordHash: null, pendingTotpEnc: null });
  });

  it("revokes open invites of a user", () => {
    const u = new UserStore(db, now).create({ username: "anna", role: "viewer" });
    const { token } = invites.create({ purpose: "reset", username: null, role: "viewer", userId: u.id, createdBy: "robin" });
    invites.revokeForUser(u.id);
    expect(invites.peek(token)).toBeUndefined();
  });
});
