import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { AuditLog } from "../../src/auth/audit.js";
import { AuthDb } from "../../src/auth/db.js";
import { FailureLimiter } from "../../src/auth/legacy.js";
import type { Role } from "../../src/auth/permissions.js";
import type { AuthProvider, AuthRequest, ProviderOutcome } from "../../src/auth/service.js";
import type { ModelsConfig } from "../../src/config.js";
import { ModelService } from "../../src/models/service.js";
import { ServiceManager } from "../../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "../helpers.js";

const LEGACY = "legacy-token-1234567890";

class RoleProvider implements AuthProvider {
  readonly name = "test";
  authenticate(req: AuthRequest): ProviderOutcome {
    const m = /^Bearer role-(viewer|operator|admin)$/.exec(req.headers.authorization ?? "");
    return m ? { principal: { kind: "oauth", userId: 7, name: `user-${m[1]}`, role: m[1] as Role, scopes: null } } : null;
  }
}

let dir: string;
let db: AuthDb;
let audit: AuditLog;
let docker: FakeDocker;
let manager: ServiceManager;
let models: ModelService;
let app: ReturnType<typeof buildApp>;

const make = (extra: Partial<Parameters<typeof buildApp>[0]> = {}) =>
  buildApp({ manager, models, audit, token: LEGACY, publicDir: "public", providers: [new RoleProvider()], limiter: new FailureLimiter(10_000), ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aisw-auditapp-"));
  mkdirSync(join(dir, "llama"), { recursive: true });
  writeFileSync(join(dir, "models.ini"), "[*]\nflash-attn = on\n");
  db = AuthDb.open(":memory:");
  audit = new AuditLog(db);
  docker = new FakeDocker();
  manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  const config = {
    stores: [{ id: "llama", label: "llama.cpp", dir: join(dir, "llama"), extensions: [".gguf"] }],
    presets: { file: join(dir, "models.ini"), service: "llama", store: "llama", containerPrefix: "/models" },
    download: { hosts: ["127.0.0.1"], minFreeGiB: 0, tokenEnv: "HF_TOKEN" },
  } as ModelsConfig;
  models = new ModelService({ config, manager, env: {} });
  app = make();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); db.close(); });

const as = (role: string) => ({ authorization: `Bearer role-${role}`, "user-agent": "vitest-agent" });
const inject = (method: string, url: string, role: string, payload?: unknown) =>
  app.inject({ method: method as "GET", url, headers: as(role), ...(payload === undefined ? {} : { payload: payload as object }) });
const events = () => audit.list({ limit: 500 }).reverse();

describe("what gets recorded", () => {
  it("records a mode switch with who, from where, and the result", async () => {
    await inject("POST", "/api/mode/llama?wait=false", "operator");
    expect(events()).toEqual([
      expect.objectContaining({
        action: "mode.switch", target: "llama", outcome: "allowed",
        actor: { kind: "oauth", id: "7", name: "user-operator" }, ip: "127.0.0.1", userAgent: "vitest-agent",
        detail: { status: 200, wait: false },
      }),
    ]);
    expect(events()[0]!.requestId).toMatch(/^req-/);
  });

  it("records container actions, log reads, downloads, deletes and preset changes", async () => {
    await inject("POST", "/api/containers/llama/restart", "operator");
    await inject("GET", "/api/containers/comfy/logs?tail=20", "viewer");
    await inject("POST", "/api/models/downloads", "operator", { store: "llama", repo: "org/repo", file: "m.gguf" });
    await inject("DELETE", "/api/models/files?store=llama&path=a.gguf&force=true", "admin");
    await inject("POST", "/api/models/presets", "operator", { name: "p1", entries: { model: "/models/a.gguf", c: "4096" }, restart: false });
    await inject("PUT", "/api/models/presets/p1", "operator", { entries: { model: "/models/a.gguf" } });
    await inject("DELETE", "/api/models/presets/p1", "operator");
    const got = events().map((e) => [e.action, e.target, e.outcome]);
    expect(got).toEqual([
      ["container.restart", "llama", "allowed"],
      ["logs.read", "comfy", "allowed"],
      ["download.start", "llama:org/repo/m.gguf", "allowed"],
      ["model.delete", "llama:a.gguf", "error"], // the file does not exist: the attempt is still recorded, as an error
      ["preset.create", "p1", "allowed"],
      ["preset.save", "p1", "allowed"],
      ["preset.remove", "p1", "allowed"],
    ]);
    expect(events()[3]!.detail).toEqual({ force: true, status: 404 });
  });

  it("records failed attempts as errors, with the status", async () => {
    await inject("POST", "/api/mode/nope", "operator");
    expect(events()[0]).toMatchObject({ action: "mode.switch", target: "nope", outcome: "error", detail: { status: 404 } });
  });

  it("does not record plain reads or health checks", async () => {
    await inject("GET", "/api/status", "viewer");
    await inject("GET", "/api/models", "viewer");
    await inject("GET", "/api/models/presets", "viewer");
    await app.inject({ url: "/healthz" });
    await app.inject({ url: "/" });
    expect(events()).toEqual([]);
  });

  it("records preset key names but never their values", async () => {
    await inject("POST", "/api/models/presets", "operator", { name: "p2", entries: { model: "/models/a.gguf", note: "super-secret-value-123" } });
    const row = events().find((e) => e.action === "preset.create")!;
    expect(row.detail).toMatchObject({ keys: ["model", "note"] });
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain("super-secret-value-123");
  });

  it("records the legacy token as the legacy actor", async () => {
    await app.inject({ method: "POST", url: "/api/containers/llama/stop", headers: { authorization: `Bearer ${LEGACY}` } });
    expect(events()[0]!.actor).toEqual({ kind: "legacy", id: null, name: "legacy-token" });
  });

  it("does not record an action that failed validation before reaching its handler", async () => {
    await inject("POST", "/api/models/presets", "operator", "not json");
    expect(events().filter((e) => e.action === "preset.create")).toHaveLength(0);
  });
});

describe("denials and failed authentication", () => {
  it("records a permission denial and does NOT record the action it prevented", async () => {
    const res = await inject("POST", "/api/mode/llama", "viewer");
    expect(res.statusCode).toBe(403);
    expect(events()).toEqual([
      expect.objectContaining({ action: "access.denied", target: "POST /api/mode/:mode", outcome: "denied", actor: { kind: "oauth", id: "7", name: "user-viewer" }, detail: { reason: "permission", permission: "services.control" } }),
    ]);
    expect(docker.calls).toEqual([]);
  });

  it("records failed authentication as anonymous, with the reason and no credential", async () => {
    await app.inject({ method: "GET", url: "/api/status", headers: { authorization: "Bearer wrong-secret-value" } });
    const e = events()[0]!;
    expect(e).toMatchObject({ action: "auth.failed", outcome: "denied", actor: { kind: "anonymous", id: null, name: null }, detail: { reason: "invalid_credentials", path: "/api/status" } });
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain("wrong-secret-value");
  });

  it("throttles repeated failures so an attacker cannot flood the log", async () => {
    for (let i = 0; i < 50; i++) await app.inject({ method: "GET", url: "/api/status", headers: { authorization: `Bearer guess-${i}` } });
    expect(events().filter((e) => e.action === "auth.failed")).toHaveLength(1);
    for (let i = 0; i < 50; i++) await inject("POST", "/api/mode/llama", "viewer");
    expect(events().filter((e) => e.action === "access.denied")).toHaveLength(1);
  });

  it("backs off while a client keeps failing, and says how many attempts it left out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    app = make();
    const stale = () => app.inject({ method: "GET", url: "/api/status", headers: { authorization: "Bearer stale-token" } });
    // a day of one attempt every 10 s
    for (let i = 0; i < 8640; i++) {
      await stale();
      vi.setSystemTime(Date.now() + 10_000);
    }
    const rows = events();
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.length).toBeLessThan(40);
    expect(rows[0]!.detail).not.toHaveProperty("repeats");
    expect(rows.at(-1)!.detail).toMatchObject({ repeats: 359 });
    // every attempt is accounted for, except the ones after the last row
    const counted = rows.reduce((n, e) => n + 1 + Number(e.detail!.repeats ?? 0), 0);
    expect(counted).toBeLessThanOrEqual(8640);
    expect(counted).toBeGreaterThan(8640 - 360);

    // an hour of silence starts over: the next failure and one 10 s later are both written
    vi.setSystemTime(Date.now() + 3_600_000);
    await stale();
    vi.setSystemTime(Date.now() + 10_000);
    await stale();
    expect(events()).toHaveLength(rows.length + 2);
    vi.useRealTimers();
  }, 60_000);

  it("records the lockout", async () => {
    app = make({ limiter: new FailureLimiter(3) });
    for (let i = 0; i < 6; i++) await app.inject({ method: "GET", url: "/api/status", headers: { authorization: `Bearer guess-${i}` } });
    expect(events().map((e) => e.action)).toEqual(["auth.failed", "auth.blocked"]);
  });
});

describe("resilience", () => {
  it("still completes the action when the audit log cannot be written", async () => {
    const broken = { record: () => { throw new Error("disk full"); }, list: () => [], head: () => null, verify: () => ({ ok: true, count: 0, head: null }) } as unknown as AuditLog;
    app = make({ audit: broken });
    const res = await inject("POST", "/api/containers/llama/start", "operator");
    expect(res.statusCode).toBe(200);
    expect(docker.calls).toContain("start:llama");
  });

  it("turns /healthz unhealthy after three failed audit writes in a row, and healthy again after one that works", async () => {
    let broken = true;
    const flaky = { record: (e: Parameters<AuditLog["record"]>[0]) => { if (broken) throw new Error("disk full"); return audit.record(e); }, list: () => [], head: () => null, verify: () => ({ ok: true, count: 0, head: null }) } as unknown as AuditLog;
    app = make({ audit: flaky });
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
    for (let i = 0; i < 2; i++) await inject("POST", "/api/containers/llama/start", "operator");
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200); // two is not yet a pattern
    await inject("POST", "/api/containers/llama/start", "operator");
    const bad = await app.inject({ url: "/healthz" });
    expect([bad.statusCode, bad.json()]).toEqual([503, { ok: false, audit: "failing" }]);
    broken = false;
    await inject("POST", "/api/containers/llama/start", "operator");
    expect((await app.inject({ url: "/healthz" })).statusCode).toBe(200);
  });
});

describe("audit endpoints", () => {
  beforeEach(async () => {
    await inject("POST", "/api/containers/llama/start", "operator");
    await inject("POST", "/api/containers/comfy/stop", "operator");
    await inject("POST", "/api/mode/nope", "operator");
  });

  it("are admin only", async () => {
    for (const url of ["/api/audit", "/api/audit/verify", "/api/audit/export"]) {
      expect((await inject("GET", url, "viewer")).statusCode, url).toBe(403);
      expect((await inject("GET", url, "operator")).statusCode, url).toBe(403);
      expect((await inject("GET", url, "admin")).statusCode, url).toBe(200);
      expect((await app.inject({ url })).statusCode, url).toBe(401);
    }
  });

  it("do not exist when no audit log is configured", async () => {
    app = buildApp({ manager, token: LEGACY, publicDir: "public" });
    expect((await app.inject({ url: "/api/audit", headers: { authorization: `Bearer ${LEGACY}` } })).statusCode).toBe(404);
  });

  it("list newest first with the head, and filter", async () => {
    const all = (await inject("GET", "/api/audit", "admin")).json();
    expect(all.events.map((e: { action: string }) => e.action)).toEqual(["mode.switch", "container.stop", "container.start"]);
    expect(all.head).toMatchObject({ count: 3 });
    const filtered = (await inject("GET", "/api/audit?action=container.&outcome=allowed&actor=user-operator&limit=1", "admin")).json();
    expect(filtered.events).toHaveLength(1);
    expect(filtered.events[0].action).toBe("container.stop");
    const paged = (await inject("GET", `/api/audit?before=${all.events[0].id}`, "admin")).json();
    expect(paged.events).toHaveLength(2);
  });

  it("accept ISO dates and epoch milliseconds, and reject bad outcomes", async () => {
    expect((await inject("GET", `/api/audit?from=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`, "admin")).json().events).toHaveLength(3);
    expect((await inject("GET", `/api/audit?from=${Date.now() + 60_000}`, "admin")).json().events).toHaveLength(0);
    expect((await inject("GET", "/api/audit?outcome=fine", "admin")).statusCode).toBe(400);
    expect((await inject("GET", "/api/audit?from=garbage", "admin")).statusCode).toBe(200); // an unparsable date is ignored
  });

  it("verify the chain and report tampering", async () => {
    expect((await inject("GET", "/api/audit/verify", "admin")).json()).toMatchObject({ ok: true, count: 3 });
    const head = (await inject("GET", "/api/audit", "admin")).json().head.hash;
    expect((await inject("GET", `/api/audit/verify?head=${head}`, "admin")).json().ok).toBe(true);
    expect((await inject("GET", `/api/audit/verify?head=${"0".repeat(64)}`, "admin")).json().ok).toBe(false);
    db.raw.exec("DROP TRIGGER audit_no_update");
    db.run("UPDATE audit_events SET actor_name = 'mallory' WHERE id = 2");
    const bad = (await inject("GET", "/api/audit/verify", "admin")).json();
    expect(bad.ok).toBe(false);
    expect(bad.problem.id).toBe(2);
  });

  it("answer other requests while verifying and exporting a long log", async () => {
    for (let i = 0; i < 3000; i++) audit.record({ actor: { kind: "system", id: null, name: "t" }, action: "filler", outcome: "allowed" });
    for (const url of ["/api/audit/verify", "/api/audit/export?format=json", "/api/audit/export?format=csv"]) {
      let done = false;
      let turns = 0;
      const count = (): void => { if (!done) { turns++; setImmediate(count); } };
      setImmediate(count);
      const res = await inject("GET", url, "admin");
      done = true;
      expect(res.statusCode, url).toBe(200);
      expect(turns, url).toBeGreaterThanOrEqual(6); // 3000 events in pages of 500
    }
    const json = (await inject("GET", "/api/audit/export", "admin")).json();
    expect(json.events).toHaveLength(json.head.count);
  });

  it("record an export that the client abandons halfway", async () => {
    for (let i = 0; i < 5000; i++) audit.record({ actor: { kind: "system", id: null, name: "t" }, action: "filler", outcome: "allowed", detail: { pad: "x".repeat(250) } });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    const abort = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/api/audit/export`, { headers: as("admin"), signal: abort.signal });
    await res.body!.getReader().read();
    abort.abort();
    await vi.waitFor(() => expect(audit.list({ action: "audit.export" })).toEqual([expect.objectContaining({ outcome: "allowed", detail: expect.objectContaining({ aborted: true }) })]));
  });

  it("export as JSON and CSV, and record the export itself", async () => {
    const json = await inject("GET", "/api/audit/export?format=json", "admin");
    expect(json.headers["content-type"]).toContain("application/json");
    expect(json.headers["content-disposition"]).toMatch(/attachment; filename="ai-switch-audit-\d{4}-\d{2}-\d{2}\.json"/);
    expect(json.json().events).toHaveLength(3);
    expect(events().at(-1)!.detail).not.toHaveProperty("aborted");
    const csv = await inject("GET", "/api/audit/export?format=csv&action=container.", "admin");
    expect(csv.headers["content-type"]).toContain("text/csv");
    const lines = csv.body.trimEnd().split("\n");
    expect(lines[0]).toBe("id,time,actor_kind,actor_id,actor_name,ip,action,target,outcome,detail,request_id,hash");
    expect(lines).toHaveLength(3); // header + two container events
    expect((await inject("GET", "/api/audit/export?format=xml", "admin")).statusCode).toBe(400);
    // all three attempts are recorded, including the rejected one
    expect(events().filter((e) => e.action === "audit.export").map((e) => e.outcome)).toEqual(["allowed", "allowed", "error"]);
  });
});

describe("MCP calls are audited with the same actor", () => {
  it("records tool calls made over HTTP", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const url = new URL(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer role-operator" } } }));
    await client.callTool({ name: "stop_container", arguments: { name: "llama" } });
    const viewer = new Client({ name: "t2", version: "1" });
    await viewer.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer role-viewer" } } }));
    expect((await viewer.listTools()).tools.map((t) => t.name)).not.toContain("stop_container");
    await client.close();
    await viewer.close();
    expect(events().find((e) => e.action === "container.stop")).toMatchObject({ target: "llama", outcome: "allowed", actor: { kind: "oauth", name: "user-operator" }, detail: { via: "mcp" } });
  });
});

describe("backup endpoint", () => {
  beforeEach(() => {
    writeFileSync(join(dir, "secret.key"), "K".repeat(43) + "\n");
    app = make({ backup: { db, keyPath: join(dir, "secret.key"), presetsFile: join(dir, "models.ini") } });
  });

  it("is admin only, and every download is audited", async () => {
    expect((await inject("GET", "/api/backup", "viewer")).statusCode).toBe(403);
    expect((await inject("GET", "/api/backup", "operator")).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/backup" })).statusCode).toBe(401);
    const res = await inject("GET", "/api/backup", "admin");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/gzip");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="ai-switch-backup-\d{8}T\d{6}Z\.tar\.gz"$/);
    expect(res.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
    expect(events().at(-1)).toMatchObject({ action: "backup.create", outcome: "allowed" });
  });

  it("is not available to a token scope, only to a role", async () => {
    const { SCOPE_PERMISSIONS } = await import("../../src/auth/permissions.js");
    for (const perms of Object.values(SCOPE_PERMISSIONS)) expect(perms).not.toContain("backup.create");
  });

  it("does not exist without a backup source", async () => {
    app = make();
    expect((await inject("GET", "/api/backup", "admin")).statusCode).toBe(404);
  });
});
