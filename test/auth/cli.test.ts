import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/auth/audit.js";
import { AuthDb } from "../../src/auth/db.js";
import { PasskeyStore } from "../../src/auth/passkeys.js";
import { SessionStore } from "../../src/auth/sessions.js";
import { TokenStore } from "../../src/auth/tokens.js";
import { UserStore } from "../../src/auth/users.js";
import { run } from "../../src/cli.js";
import { testConfig } from "../helpers.js";

let dir: string;
let configPath: string;
const lines: string[] = [];
const out = (l: string) => lines.push(l);

function writeConfig(auth?: unknown) {
  configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ ...testConfig, ...(auth ? { auth } : {}) }));
}
function seed(n: number): string {
  const db = AuthDb.open(join(dir, "auth.db"));
  const log = new AuditLog(db);
  for (let i = 0; i < n; i++) log.record({ actor: { kind: "cli", id: null, name: "test" }, action: `seed.${i}`, outcome: "allowed" });
  const head = log.head()?.hash ?? "";
  db.close();
  return head;
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "aisw-cli-")); lines.length = 0; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("cli", () => {
  it("prints usage without a command and for help", () => {
    writeConfig({ dataDir: dir });
    expect(run([], configPath, out)).toBe(1);
    expect(run(["help"], configPath, out)).toBe(0);
    expect(lines.join("\n")).toContain("audit-verify");
  });

  it("verifies an intact chain and prints the head", () => {
    writeConfig({ dataDir: dir });
    const head = seed(5);
    expect(run(["audit-verify"], configPath, out)).toBe(0);
    expect(lines.at(-1)).toBe(`ok: 5 events, head ${head}`);
  });

  it("verifies an empty log", () => {
    writeConfig({ dataDir: dir });
    expect(run(["audit-verify"], configPath, out)).toBe(0);
    expect(lines.at(-1)).toContain("empty log");
  });

  it("compares with a saved head and fails when history was cut", () => {
    writeConfig({ dataDir: dir });
    const head = seed(5);
    expect(run(["audit-verify", "--head", head], configPath, out)).toBe(0);
    const db = AuthDb.open(join(dir, "auth.db"));
    db.raw.exec("DROP TRIGGER audit_no_delete");
    db.run("DELETE FROM audit_events WHERE id = 5");
    db.close();
    expect(run(["audit-verify", "--head", head], configPath, out)).toBe(1);
    expect(lines.at(-1)).toContain("FAILED");
    expect(lines.at(-1)).toContain("truncated");
  });

  it("reports a broken chain with the event id and exits non-zero", () => {
    writeConfig({ dataDir: dir });
    seed(4);
    const db = AuthDb.open(join(dir, "auth.db"));
    db.raw.exec("DROP TRIGGER audit_no_update");
    db.run("UPDATE audit_events SET action = 'tampered' WHERE id = 2");
    db.close();
    expect(run(["audit-verify"], configPath, out)).toBe(1);
    expect(lines.at(-1)).toContain("FAILED at event 2");
  });

  it("explains when the config has no auth block, and rejects unknown commands", () => {
    writeConfig();
    expect(run(["audit-verify"], configPath, out)).toBe(2);
    expect(lines.at(-1)).toContain("no \"auth\" block");
    writeConfig({ dataDir: dir });
    expect(run(["nope"], configPath, out)).toBe(1);
    expect(lines.at(-1)).toContain("unknown command");
  });

  describe("account commands", () => {
    const ORIGIN = "https://ai.test:8765";
    beforeEach(() => writeConfig({ dataDir: dir, origin: ORIGIN }));
    const open = () => AuthDb.open(join(dir, "auth.db"));
    const linkIn = (line: string) => /https:\/\/\S+/.exec(line)![0];

    it("setup prints a one-hour first-admin link once, and refuses when people exist", () => {
      expect(run(["setup"], configPath, out)).toBe(0);
      const link = linkIn(lines.join("\n"));
      expect(link).toMatch(new RegExp(`^${ORIGIN}/invite/[A-Za-z0-9_-]{43}$`));
      const db = open();
      const invite = db.get<{ purpose: string; role: string; expires_at: number; created_at: number; created_by: string }>("SELECT * FROM invites");
      expect(invite).toMatchObject({ purpose: "setup", role: "admin" });
      expect(invite!.expires_at - invite!.created_at).toBe(3600_000);
      expect(invite!.created_by).toMatch(/^cli:/);
      expect(new AuditLog(db).list({ action: "user.setup_link_created" })[0]).toMatchObject({ actor: { kind: "cli" } });
      db.run("INSERT INTO users (username, role, created_at) VALUES ('robin', 'admin', 1)");
      db.close();
      lines.length = 0;
      expect(() => run(["setup"], configPath, out)).toThrow(/already has users/);
    });

    it("invite needs a username and a valid role, and prints a link", () => {
      expect(run(["invite", "--username", "anna"], configPath, out)).toBe(0); // role defaults to viewer
      expect(lines.at(-1)).toMatch(new RegExp(`^${ORIGIN}/invite/`));
      expect(run(["invite", "--role", "admin"], configPath, out)).toBe(1);
      expect(run(["invite", "--username", "bob", "--role", "root"], configPath, out)).toBe(1);
      expect(lines.at(-1)).toContain("--username and --role");
      const db = open();
      expect(db.all("SELECT username, role FROM invites")).toEqual([{ username: "anna", role: "viewer" }]);
      db.close();
    });

    it("warns when the config has no origin, so the link is not a full address", () => {
      writeConfig({ dataDir: dir });
      expect(run(["invite", "--username", "anna"], configPath, out)).toBe(0);
      expect(lines.at(-1)).toMatch(/^\/invite\/\S+ +\(no "origin"/);
    });

    it("reset-user works for the last administrator: it signs them out and gives a way back in", () => {
      writeFileSync(join(dir, "secret.key"), Buffer.alloc(32, 1).toString("base64url") + "\n", { mode: 0o600 }); // the database below holds a one-time-code secret
      const db = open();
      const users = new UserStore(db);
      const root = users.create({ username: "robin", role: "admin" });
      users.setPasswordHash(root.id, "scrypt$x");
      users.setTotp(root.id, "v1.a.b.c");
      const s = new SessionStore(db).create(root.id, "password", null, null);
      const tokens = new TokenStore(db);
      const { token } = tokens.create(root.id, "ci", ["ai-switch:read"], 30);
      expect(tokens.verify(token, null).ok).toBe(true);
      db.close();
      expect(run(["reset-user", "robin"], configPath, out)).toBe(0);
      expect(lines.join("\n")).toContain("signed out everywhere");
      const after = open();
      expect(new SessionStore(after).lookup(s.token)).toBeUndefined();
      expect(new TokenStore(after).verify(token, null)).toEqual({ ok: false, reason: "revoked" });
      expect(after.get("SELECT password_hash, totp_secret_enc FROM users")).toEqual({ password_hash: null, totp_secret_enc: null });
      expect(after.get<{ purpose: string; user_id: number }>("SELECT purpose, user_id FROM invites")).toEqual({ purpose: "reset", user_id: root.id });
      expect(new AuditLog(after).list({ action: "user.reset" })[0]).toMatchObject({ actor: { kind: "cli" }, target: "robin" });
      after.close();
      expect(run(["reset-user", "nobody"], configPath, out)).toBe(1);
      expect(run(["reset-user"], configPath, out)).toBe(1);
    });

    it("unlock clears a lock", () => {
      const db = open();
      const users = new UserStore(db);
      const u = users.create({ username: "anna", role: "viewer" });
      for (let i = 0; i < 5; i++) users.recordFailure(u.id);
      expect(users.isLocked(users.row(u.id)!)).toBe(true);
      db.close();
      expect(run(["unlock", "anna"], configPath, out)).toBe(0);
      const after = open();
      expect(new UserStore(after).isLocked(new UserStore(after).row(u.id)!)).toBe(false);
      after.close();
      expect(run(["unlock", "ghost"], configPath, out)).toBe(1);
    });

    it("list-users shows everyone and who has not finished enrolling", () => {
      expect(run(["list-users"], configPath, out)).toBe(0);
      expect(lines.at(-1)).toContain("no users yet");
      const db = open();
      const users = new UserStore(db);
      const a = users.create({ username: "robin", role: "admin" });
      users.setPasswordHash(a.id, "h");
      users.setTotp(a.id, "e");
      users.create({ username: "anna", role: "viewer" });
      const p = users.create({ username: "pia", role: "viewer" });
      new PasskeyStore(db).add(p.id, { credentialId: "cred-pia", publicKey: "k", counter: 0, transports: [], deviceType: "multiDevice", backedUp: true, name: "phone" });
      db.close();
      lines.length = 0;
      run(["list-users"], configPath, out);
      expect(lines[0]).toMatch(/^anna\s+viewer\s+active\s+\(not enrolled\)/);
      expect(lines[1]).toMatch(/^pia\s+viewer\s+active$/); // passkey only: enrolled
      expect(lines[2]).toMatch(/^robin\s+admin\s+active$/);
    });

    it("turns the legacy token off and on and records it", () => {
      expect(run(["disable-legacy"], configPath, out)).toBe(0);
      let db = open();
      expect(db.getSetting("legacy_disabled")).toBe("1");
      expect(new AuditLog(db).list({ action: "auth.legacy_token_disabled" })).toHaveLength(1);
      db.close();
      expect(run(["enable-legacy"], configPath, out)).toBe(0);
      db = open();
      expect(db.getSetting("legacy_disabled")).toBe("0");
      db.close();
    });

    it("read-only commands do not create a master key", () => {
      run(["list-users"], configPath, out);
      run(["audit-verify"], configPath, out);
      expect(existsSync(join(dir, "secret.key"))).toBe(false);
      run(["invite", "--username", "anna"], configPath, out);
      expect(existsSync(join(dir, "secret.key"))).toBe(true);
    });
  });
});
