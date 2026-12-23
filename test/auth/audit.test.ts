import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog, GENESIS, chainHash, csvCell, csvHeader, csvRow, sanitizeDetail, type AuditInput } from "../../src/auth/audit.js";
import { AuthDb } from "../../src/auth/db.js";

let db: AuthDb;
let log: AuditLog;
let clock: number;

const ev = (over: Partial<AuditInput> = {}): AuditInput => ({ actor: { kind: "session", id: "1", name: "robin" }, action: "mode.switch", target: "llama", outcome: "allowed", ip: "10.0.0.5", userAgent: "vitest", requestId: "req-1", ...over });

/** What an attacker with write access to the database file could do: remove the guard triggers first. */
const dropGuards = () => db.raw.exec("DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;");

beforeEach(() => {
  db = AuthDb.open(":memory:");
  clock = 1_700_000_000_000;
  log = new AuditLog(db, () => (clock += 1000));
});
afterEach(() => db.close());

describe("recording", () => {
  it("stores every field and links the first event to the genesis hash", () => {
    const r = log.record(ev({ detail: { status: 200, keys: ["a", "b"] } }));
    expect(r).toMatchObject({ id: 1, actor: { kind: "session", id: "1", name: "robin" }, ip: "10.0.0.5", userAgent: "vitest", action: "mode.switch", target: "llama", outcome: "allowed", requestId: "req-1", prevHash: GENESIS });
    expect(r.ts).toBe(new Date(1_700_000_001_000).toISOString());
    expect(r.detail).toEqual({ keys: ["a", "b"], status: 200 });
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("chains each event to the one before", () => {
    const a = log.record(ev());
    const b = log.record(ev({ action: "container.stop" }));
    const c = log.record(ev({ action: "container.start" }));
    expect(b.prevHash).toBe(a.hash);
    expect(c.prevHash).toBe(b.hash);
    expect(new Set([a.hash, b.hash, c.hash]).size).toBe(3);
  });

  it("hashes deterministically (same facts, same hash) and covers every field", () => {
    const base = { ts: 1, actor_kind: "s", actor_id: "1", actor_name: "n", ip: "i", user_agent: "u", action: "a", target: "t", outcome: "allowed" as const, detail: "", request_id: "r" };
    const h = chainHash(GENESIS, base);
    expect(chainHash(GENESIS, { ...base })).toBe(h);
    for (const [k, v] of Object.entries({ ts: 2, actor_kind: "x", actor_id: "2", actor_name: "m", ip: "j", user_agent: "v", action: "b", target: "u", outcome: "denied", detail: "{}", request_id: "q" })) {
      expect(chainHash(GENESIS, { ...base, [k]: v }), k).not.toBe(h);
    }
    expect(chainHash("1".repeat(64), base)).not.toBe(h);
  });

  it("rejects an unknown outcome at the database level", () => {
    expect(() => log.record(ev({ outcome: "maybe" as never }))).toThrow();
    expect(log.head()).toBeNull();
  });

  it("clips oversized fields instead of storing them", () => {
    const r = log.record(ev({ actor: { kind: "session", id: "9", name: "x".repeat(500) }, userAgent: "u".repeat(900), target: "t".repeat(900), action: "a".repeat(400) }));
    expect(r.actor.name).toHaveLength(100);
    expect(r.userAgent).toHaveLength(200);
    expect(r.target).toHaveLength(300);
    expect(r.action).toHaveLength(100);
  });

  it("is append-only at the database level", () => {
    log.record(ev());
    expect(() => db.run("UPDATE audit_events SET action = 'x'")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM audit_events")).toThrow(/append-only/);
    expect(log.list()).toHaveLength(1);
  });

  it("keeps a valid chain when two connections append in turn (server and CLI)", () => {
    const dir = mkdtempSync(join(tmpdir(), "aisw-audit-"));
    try {
      const path = join(dir, "auth.db");
      const a = new AuditLog(AuthDb.open(path));
      const b = new AuditLog(AuthDb.open(path));
      for (let i = 0; i < 30; i++) (i % 2 ? a : b).record(ev({ action: `n.${i}` }));
      const result = a.verify();
      expect(result).toMatchObject({ ok: true, count: 30 });
      expect(b.verify().head).toBe(result.head);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verify and tamper detection", () => {
  beforeEach(() => { for (let i = 0; i < 6; i++) log.record(ev({ action: `step.${i}`, detail: { i } })); });

  it("accepts an untouched log and an empty one", () => {
    expect(log.verify()).toMatchObject({ ok: true, count: 6, head: log.head()!.hash });
    expect(new AuditLog(AuthDb.open(":memory:")).verify()).toEqual({ ok: true, count: 0, head: null });
  });

  it("detects an edited event", () => {
    dropGuards();
    db.run("UPDATE audit_events SET outcome = 'allowed', actor_name = 'someone-else' WHERE id = 3");
    const r = log.verify();
    expect(r.ok).toBe(false);
    expect(r.problem).toMatchObject({ id: 3 });
    expect(r.problem!.reason).toContain("edited");
  });

  it("detects an edited detail and an edited timestamp", () => {
    dropGuards();
    db.run("UPDATE audit_events SET detail = '{\"i\":99}' WHERE id = 2");
    expect(log.verify().problem?.id).toBe(2);
    db.run("UPDATE audit_events SET detail = '{\"i\":1}' WHERE id = 2");
    expect(log.verify().ok).toBe(true);
    db.run("UPDATE audit_events SET ts = ts + 1 WHERE id = 5");
    expect(log.verify().problem?.id).toBe(5);
  });

  it("detects a removed event in the middle", () => {
    dropGuards();
    db.run("DELETE FROM audit_events WHERE id = 3");
    const r = log.verify();
    expect(r.ok).toBe(false);
    expect(r.problem).toMatchObject({ id: 4 });
    expect(r.problem!.reason).toContain("broken");
  });

  it("detects a removed first event", () => {
    dropGuards();
    db.run("DELETE FROM audit_events WHERE id = 1");
    expect(log.verify().problem?.id).toBe(2);
  });

  it("detects reordered events", () => {
    dropGuards();
    db.run("UPDATE audit_events SET id = 100 WHERE id = 2");
    db.run("UPDATE audit_events SET id = 2 WHERE id = 3");
    db.run("UPDATE audit_events SET id = 3 WHERE id = 100");
    expect(log.verify().ok).toBe(false);
  });

  it("detects a forged event with a made-up hash", () => {
    dropGuards();
    db.run(`INSERT INTO audit_events (ts, actor_kind, action, outcome, detail, prev_hash, hash) VALUES (1, 'x', 'forged', 'allowed', '', '${GENESIS}', '${"a".repeat(64)}')`);
    expect(log.verify().ok).toBe(false);
  });

  it("detects truncated history only when you saved the head (the chain alone cannot)", () => {
    const savedHead = log.head()!.hash;
    dropGuards();
    db.run("DELETE FROM audit_events WHERE id > 4");
    expect(log.verify()).toMatchObject({ ok: true, count: 4 }); // a shorter chain is still a valid chain
    const r = log.verify({ expectedHead: savedHead });
    expect(r.ok).toBe(false);
    expect(r.problem!.reason).toContain("truncated");
  });

  it("documents the limit: a rewritten chain verifies, unless you compare with a saved head", () => {
    const savedHead = log.head()!.hash;
    dropGuards();
    // an attacker recomputes every hash after editing event 2
    db.run("UPDATE audit_events SET actor_name = 'innocent' WHERE id = 2");
    let prev = GENESIS;
    for (const r of db.all<Record<string, never>>("SELECT * FROM audit_events ORDER BY id")) {
      const row = r as unknown as Parameters<typeof chainHash>[1] & { id: number };
      const hash = chainHash(prev, row);
      db.run("UPDATE audit_events SET prev_hash = ?, hash = ? WHERE id = ?", prev, hash, row.id);
      prev = hash;
    }
    expect(log.verify().ok).toBe(true);
    expect(log.verify({ expectedHead: savedHead }).ok).toBe(false);
  });

  it("accepts the right saved head", () => {
    expect(log.verify({ expectedHead: log.head()!.hash }).ok).toBe(true);
  });

  it("keeps verifying across more than one page of events", () => {
    for (let i = 0; i < 2100; i++) log.record(ev({ action: "bulk" }));
    expect(log.verify()).toMatchObject({ ok: true, count: 2106 });
  });
});

describe("listing and filtering", () => {
  beforeEach(() => {
    log.record(ev({ actor: { kind: "session", id: "1", name: "robin" }, action: "mode.switch", outcome: "allowed" }));
    log.record(ev({ actor: { kind: "pat", id: "2", name: "ci" }, action: "preset.save", outcome: "allowed" }));
    log.record(ev({ actor: { kind: "pat", id: "2", name: "ci" }, action: "preset.remove", outcome: "denied" }));
    log.record(ev({ actor: { kind: "anonymous", id: null, name: null }, action: "auth.failed", outcome: "denied" }));
    log.record(ev({ actor: { kind: "session", id: "1", name: "robin" }, action: "model.delete", outcome: "error" }));
  });

  it("returns the newest first", () => {
    expect(log.list().map((r) => r.action)).toEqual(["model.delete", "auth.failed", "preset.remove", "preset.save", "mode.switch"]);
  });
  it("filters by actor name or id", () => {
    expect(log.list({ actor: "robin" })).toHaveLength(2);
    expect(log.list({ actor: "2" })).toHaveLength(2);
  });
  it("filters by exact action and by prefix", () => {
    expect(log.list({ action: "preset.save" })).toHaveLength(1);
    expect(log.list({ action: "preset." })).toHaveLength(2);
    expect(log.list({ action: "preset" })).toHaveLength(0);
    expect(log.list({ action: "%" })).toHaveLength(0); // LIKE wildcards are escaped
    expect(log.list({ action: "_." })).toHaveLength(0);
  });
  it("filters by outcome and by time", () => {
    expect(log.list({ outcome: "denied" })).toHaveLength(2);
    expect(log.list({ from: 1_700_000_003_000, to: 1_700_000_004_000 }).map((r) => r.id)).toEqual([4, 3]);
  });
  it("combines filters", () => {
    expect(log.list({ actor: "ci", outcome: "denied" }).map((r) => r.action)).toEqual(["preset.remove"]);
  });
  it("pages with before and clamps the limit", () => {
    expect(log.list({ limit: 2 }).map((r) => r.id)).toEqual([5, 4]);
    expect(log.list({ limit: 2, before: 4 }).map((r) => r.id)).toEqual([3, 2]);
    expect(log.list({ limit: 0 })).toHaveLength(5);
    expect(log.list({ limit: 100000 })).toHaveLength(5);
  });
  it("treats filter values as data, never as SQL", () => {
    expect(log.list({ actor: "x' OR '1'='1" })).toEqual([]);
    expect(log.list({ action: "'; DROP TABLE audit_events; --" })).toEqual([]);
    expect(log.head()).not.toBeNull();
  });
  it("pages oldest first, filtered, up to a given id", async () => {
    const ids = async (...args: Parameters<AuditLog["pages"]>) => {
      const seen: number[] = [];
      for await (const page of log.pages(...args)) seen.push(...page.map((r) => r.id));
      return seen;
    };
    expect(await ids({ actor: "robin" })).toEqual([1, 5]);
    expect(await ids({}, 3)).toEqual([1, 2, 3]);
  });
  it("reports the head and the count", () => {
    expect(log.head()).toMatchObject({ id: 5, count: 5 });
  });
});

describe("detail sanitising", () => {
  it("redacts anything that looks like a secret, at any depth", () => {
    const out = JSON.parse(sanitizeDetail({ password: "hunter2", nested: { Authorization: "Bearer abc", api_key: "k", ok: 1 }, token_hint: "x", list: [{ secret: "s" }], status: 200 }));
    expect(out.password).toBe("[redacted]");
    expect(out.nested).toEqual({ Authorization: "[redacted]", api_key: "[redacted]", ok: 1 });
    expect(out.token_hint).toBe("[redacted]");
    expect(out.list).toEqual([{ secret: "[redacted]" }]);
    expect(out.status).toBe(200);
  });
  it("keeps ids and yes/no facts whose names only look secret, but not a string under the same name", () => {
    expect(JSON.parse(sanitizeDetail({ tokenId: 7, recoveryCode: true }))).toEqual({ tokenId: 7, recoveryCode: true });
    expect(JSON.parse(sanitizeDetail({ tokenId: "aisw_1_x", recoveryCode: "abcde-fghij" }))).toEqual({ tokenId: "[redacted]", recoveryCode: "[redacted]" });
  });
  it("keeps harmless key names such as the list of preset keys", () => {
    expect(JSON.parse(sanitizeDetail({ keys: ["c", "model"], restart: false }))).toEqual({ keys: ["c", "model"], restart: false });
  });
  it("is stable regardless of key order", () => {
    expect(sanitizeDetail({ b: 1, a: 2 })).toBe(sanitizeDetail({ a: 2, b: 1 }));
  });
  it("copes with circular structures, bigints, huge strings and deep nesting", () => {
    const circ: Record<string, unknown> = { a: 1 };
    circ.self = circ;
    expect(JSON.parse(sanitizeDetail(circ)).self).toBe("[circular]");
    expect(JSON.parse(sanitizeDetail({ n: 10n })).n).toBe("10");
    expect(JSON.parse(sanitizeDetail({ s: "x".repeat(1000) })).s).toHaveLength(303);
    expect(JSON.parse(sanitizeDetail({ a: { b: { c: { d: { e: 1 } } } } })).a.b.c.d).toBe("[omitted]");
    expect(JSON.parse(sanitizeDetail({ n: Number.NaN })).n).toBeNull();
  });
  it("replaces an oversized detail with a marker", () => {
    const big = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, "v".repeat(290)]));
    expect(JSON.parse(sanitizeDetail(big))).toMatchObject({ truncated: true });
  });
  it("stores nothing for an empty detail", () => {
    expect(sanitizeDetail(undefined)).toBe("");
    expect(sanitizeDetail({})).toBe("");
    expect(log.record(ev()).detail).toBeNull();
  });
  it("never lets a secret reach the database through record()", () => {
    log.record(ev({ detail: { password: "hunter2-secret", note: "fine" } }));
    expect(JSON.stringify(db.all("SELECT * FROM audit_events"))).not.toContain("hunter2");
  });
});

describe("CSV export", () => {
  it("quotes commas, quotes and newlines", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });
  it("neutralises spreadsheet formulas", () => {
    for (const evil of ["=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", "\tcmd"]) expect(csvCell(evil).replace(/^"/, "")).toMatch(/^'/);
  });
  it("writes a header and rows with the same number of columns", () => {
    const r = log.record(ev({ target: "=evil, \"x\"", detail: { a: 1 } }));
    const cols = (line: string) => line.trimEnd().match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.filter((x) => x !== "").length;
    expect(cols(csvRow(r))).toBe(csvHeader().trimEnd().split(",").length);
    expect(csvRow(r)).toContain("'=evil");
  });
});
