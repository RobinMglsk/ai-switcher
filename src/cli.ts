#!/usr/bin/env node
// Break-glass and maintenance commands, run inside the container:
//   docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js <command>
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { AccountService, type RequestMeta } from "./auth/accounts.js";
import { AuditLog } from "./auth/audit.js";
import { loadOrCreateMasterKey } from "./auth/crypto.js";
import { AuthDb } from "./auth/db.js";
import { InviteStore } from "./auth/invites.js";
import { isRole, ROLES } from "./auth/permissions.js";
import type { Principal } from "./auth/principal.js";
import { SessionStore } from "./auth/sessions.js";
import { OAuthStore } from "./auth/oauth.js";
import { PasskeyStore } from "./auth/passkeys.js";
import { TokenStore } from "./auth/tokens.js";
import { UserStore } from "./auth/users.js";
import { createBackup } from "./backup.js";
import { loadConfig } from "./config.js";

const USAGE = `usage: node dist/cli.js <command>

  setup                                  print a one-hour link for creating the first administrator
  invite --username <name> --role <viewer|operator|admin>
                                         print an enrollment link (valid 24 hours)
  reset-user <username>                  wipe a person's password, one-time codes and sessions, print a fresh enrollment link
                                         (works for the last administrator too: this is the way back in)
  unlock <username>                      clear a temporary lock after too many failed sign-ins
  list-users                             show everybody and their role
  disable-legacy | enable-legacy         turn the old shared bearer token off or on
  backup [--out <dir>]                   write auth.db, secret.key and the presets as one .tar.gz (default: <dataDir>/backups).
                                         Keep it private: it holds the master key. Copy it off the machine with docker cp
  audit-verify [--head <hash>]           recompute the audit hash chain (and compare with a head hash you saved earlier)
`;

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function run(argv: string[], configPath: string, out: (line: string) => void): number {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help") {
    out(USAGE);
    return command ? 0 : 1;
  }
  const config = loadConfig(configPath);
  if (!config.auth) {
    out('error: the config has no "auth" block, so there is no accounts database');
    return 2;
  }
  const dir = config.auth.dataDir;
  const db = AuthDb.open(join(dir, "auth.db"));
  try {
    const audit = new AuditLog(db);
    const actorName = `cli:${userInfo().username}`;
    const me: Principal = { kind: "cli", userId: null, name: actorName, role: "admin", scopes: null };
    const meta: RequestMeta = { ip: null, userAgent: "cli", requestId: null };
    const users = new UserStore(db);
    const sessions = new SessionStore(db);
    const invites = new InviteStore(db);
    // the master key is only created when a command really needs it, so read-only commands leave no trace
    const service = () =>
      new AccountService({
        db, users, sessions, tokens: new TokenStore(db), oauth: new OAuthStore(db), invites, masterKey: loadOrCreateMasterKey(join(dir, "secret.key"), () => db.holdsMasterKeySecrets()), origin: config.auth!.origin, issuer: config.auth!.issuer,
        audit: { record: (e) => { audit.record(e); }, throttled: (_k, e) => { audit.record(e); } },
      });
    const link = (l: string) => (config.auth!.origin ? l : `${l}   (no "origin" in the config: put it after your site's address)`);

    switch (command) {
      case "audit-verify": {
        const result = audit.verify({ expectedHead: option(args, "--head") });
        out(result.ok ? `ok: ${result.count} events, head ${result.head ?? "(empty log)"}` : `FAILED at event ${result.problem?.id ?? "?"}: ${result.problem?.reason}`);
        return result.ok ? 0 : 1;
      }
      case "backup": {
        const target = option(args, "--out") ?? join(dir, "backups");
        const b = createBackup({ db, keyPath: join(dir, "secret.key"), presetsFile: config.models?.presets?.file });
        mkdirSync(target, { recursive: true, mode: 0o700 });
        const file = join(target, b.filename);
        writeFileSync(file, b.data, { mode: 0o600, flag: "wx" });
        chmodSync(file, 0o600);
        audit.record({ actor: { kind: "cli", id: null, name: actorName }, action: "backup.create", target: b.filename, outcome: "allowed", detail: { via: "cli" } });
        out(`backup written: ${file}\n${b.files.map((f) => `  ${f.name} (${f.bytes} bytes, sha256 ${f.sha256.slice(0, 12)}...)`).join("\n")}\nit holds the master key: store it as carefully as the key itself`);
        return 0;
      }
      case "setup": {
        const r = service().createSetupInvite(me, meta);
        out(`open this link in a browser within an hour to create the first administrator:\n${link(r.link)}`);
        return 0;
      }
      case "invite": {
        const username = option(args, "--username");
        const role = option(args, "--role") ?? "viewer";
        if (!username || !isRole(role)) {
          out(`error: --username and --role (${ROLES.join(", ")}) are required`);
          return 1;
        }
        out(link(service().createInvite(me, { username, role }, meta).link));
        return 0;
      }
      case "reset-user": {
        const name = args[0];
        const row = name ? users.rowByUsername(name) : undefined;
        if (!row) {
          out(`error: no such user${name ? ` "${name}"` : ""}`);
          return 1;
        }
        out(`${row.username} was signed out everywhere and must enroll again:\n${link(service().resetUser(me, row.id, meta).link)}`);
        return 0;
      }
      case "unlock": {
        const name = args[0];
        if (!name || !users.rowByUsername(name)) {
          out(`error: no such user${name ? ` "${name}"` : ""}`);
          return 1;
        }
        service().unlock(me, name, meta);
        out(`${name} can sign in again`);
        return 0;
      }
      case "list-users": {
        const passkeys = new PasskeyStore(db);
        for (const u of users.list()) {
          const enrolled = (u.hasPassword && u.hasTotp) || passkeys.count(u.id) > 0; // a passkey alone is a complete way to sign in
          out(`${u.username.padEnd(20)} ${u.role.padEnd(9)} ${u.disabled ? "disabled" : "active"}${enrolled ? "" : "  (not enrolled)"}`);
        }
        if (users.count() === 0) out("(no users yet: run setup)");
        return 0;
      }
      case "disable-legacy":
      case "enable-legacy": {
        const off = command === "disable-legacy";
        db.setSetting("legacy_disabled", off ? "1" : "0");
        audit.record({ actor: { kind: "cli", id: null, name: actorName }, action: off ? "auth.legacy_token_disabled" : "auth.legacy_token_enabled", outcome: "allowed", detail: { via: "cli" } });
        out(off ? "the shared bearer token no longer works" : `the shared bearer token works again (unless the config says legacyToken: "off")`);
        return 0;
      }
    }
    out(`unknown command "${command}"\n${USAGE}`);
    return 1;
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.umask(0o077); // a database, WAL file or backup created here must not be readable by other users (same as the service)
  try {
    process.exitCode = run(process.argv.slice(2), process.env.AI_SWITCH_CONFIG ?? "config/config.json", (l) => console.log(l));
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
