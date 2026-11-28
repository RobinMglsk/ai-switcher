import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/auth/audit.js";
import { AuthDb } from "../../src/auth/db.js";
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
});
