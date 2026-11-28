#!/usr/bin/env node
// Break-glass and maintenance commands, run inside the container: docker exec ai-switch node dist/cli.js <command>
import { join } from "node:path";
import { AuditLog } from "./auth/audit.js";
import { AuthDb } from "./auth/db.js";
import { loadConfig } from "./config.js";

const USAGE = `usage: node dist/cli.js <command>

  audit-verify [--head <hash>]   recompute the audit hash chain (and compare with a head hash you saved earlier)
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
    out("error: the config has no \"auth\" block, so there is no accounts database");
    return 2;
  }
  const db = AuthDb.open(join(config.auth.dataDir, "auth.db"));
  try {
    const audit = new AuditLog(db);
    if (command === "audit-verify") {
      const result = audit.verify({ expectedHead: option(args, "--head") });
      out(result.ok ? `ok: ${result.count} events, head ${result.head ?? "(empty log)"}` : `FAILED at event ${result.problem?.id ?? "?"}: ${result.problem?.reason}`);
      return result.ok ? 0 : 1;
    }
    out(`unknown command "${command}"\n${USAGE}`);
    return 1;
  } finally {
    db.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = run(process.argv.slice(2), process.env.AI_SWITCH_CONFIG ?? "config/config.json", (l) => console.log(l));
}
