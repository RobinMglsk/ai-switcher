import { join } from "node:path";
import { buildApp } from "./app.js";
import { AuditLog } from "./auth/audit.js";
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
if (config.auth) {
  process.umask(0o077); // the database and its WAL files are private to the service user
  audit = new AuditLog(AuthDb.open(join(config.auth.dataDir, "auth.db")));
  audit.record({ actor: { kind: "system", id: null, name: "ai-switch" }, action: "system.start", outcome: "allowed", detail: { node: process.version } });
}

const app = buildApp({ manager, models, audit, token, publicDir, logger: true });
await app.listen({ port, host });
