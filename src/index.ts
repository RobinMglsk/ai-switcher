import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildApp, type AccountsSetup } from "./app.js";
import { AuditLog } from "./auth/audit.js";
import { loadOrCreateMasterKey } from "./auth/crypto.js";
import { AuthDb } from "./auth/db.js";
import { loadConfig } from "./config.js";
import { SocketDockerClient } from "./docker.js";
import { ModelService } from "./models/service.js";
import { ServiceManager } from "./service.js";
import { LinuxSystemReader } from "./system.js";

const token = process.env.AI_SWITCH_TOKEN ?? "";
const port = Number(process.env.PORT ?? 8765);
const host = process.env.HOST ?? "0.0.0.0";
const configPath = process.env.AI_SWITCH_CONFIG ?? "config/config.json";
const publicDir = process.env.AI_SWITCH_PUBLIC ?? "public";

const config = loadConfig(configPath);
const manager = new ServiceManager(config, new SocketDockerClient(process.env.DOCKER_SOCKET ?? "/var/run/docker.sock"), new LinuxSystemReader());
const models = config.models ? new ModelService({ config: config.models, manager }) : undefined;

let audit: AuditLog | undefined;
let accounts: AccountsSetup | undefined;
if (config.auth) {
  const a = config.auth;
  process.umask(0o077); // the database, its WAL files and the master key are private to the service user
  const db = AuthDb.open(join(a.dataDir, "auth.db"));
  audit = new AuditLog(db);
  audit.record({ actor: { kind: "system", id: null, name: "ai-switch" }, action: "system.start", outcome: "allowed", detail: { node: process.version } });
  accounts = {
    db,
    masterKey: loadOrCreateMasterKey(join(a.dataDir, "secret.key"), () => db.holdsMasterKeySecrets()),
    origin: a.origin,
    issuer: a.issuer,
    session: { idleMs: a.session.idleMinutes * 60_000, absoluteMs: a.session.absoluteDays * 24 * 3600_000, stepUpMs: a.session.stepUpMinutes * 60_000 },
    lockout: { maxFailures: a.lockout.maxFailures, baseSeconds: a.lockout.baseSeconds, maxSeconds: a.lockout.maxMinutes * 60 },
    legacyToken: a.legacyToken,
    passkeys: a.origin && a.passkeys ? { rpId: a.rpId ?? new URL(a.origin).hostname, rpName: a.issuer, origin: a.origin } : undefined,
  };
}

let tls: { key: Buffer; cert: Buffer } | undefined;
let allowedHosts: string[] | undefined;
if (config.auth?.tls) {
  tls = { key: readFileSync(config.auth.tls.key), cert: readFileSync(config.auth.tls.cert) };
  const cert = new X509Certificate(tls.cert);
  const daysLeft = Math.floor((new Date(cert.validTo).getTime() - Date.now()) / 86_400_000);
  if (daysLeft < 0) throw new Error(`the TLS certificate expired on ${cert.validTo}: make a new one with scripts/make-ca.sh`);
  if (daysLeft < 30) console.warn(`warning: the TLS certificate expires in ${daysLeft} days (${cert.validTo})`);
}
if (config.auth?.origin) allowedHosts = [new URL(config.auth.origin).hostname.replace(/^\[|\]$/g, ""), "localhost", "127.0.0.1", "::1", ...config.auth.allowedHosts];

const backup = accounts ? { db: accounts.db, keyPath: join(config.auth!.dataDir, "secret.key"), presetsFile: config.models?.presets?.file } : undefined;
const app = buildApp({ manager, models, audit, accounts, backup, token, publicDir, logger: true, tls, allowedHosts });
await app.listen({ port, host });
