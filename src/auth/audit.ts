import { sha256Hex } from "./crypto.js";
import type { AuthDb } from "./db.js";

export type AuditOutcome = "allowed" | "denied" | "error";

export interface AuditActor {
  kind: string;
  id: string | null;
  name: string | null;
}

export interface AuditInput {
  actor: AuditActor;
  ip?: string | null;
  userAgent?: string | null;
  action: string;
  target?: string | null;
  outcome: AuditOutcome;
  /** Facts about the action. Never credentials: obvious secret keys are redacted as a safety net */
  detail?: Record<string, unknown>;
  requestId?: string | null;
  ts?: number;
}

export interface AuditRecord {
  id: number;
  ts: string;
  actor: AuditActor;
  ip: string | null;
  userAgent: string | null;
  action: string;
  target: string | null;
  outcome: AuditOutcome;
  detail: Record<string, unknown> | null;
  requestId: string | null;
  prevHash: string;
  hash: string;
}

export interface AuditFilter {
  /** Exact actor name or id */
  actor?: string;
  /** Exact action, or a prefix ending in ".", e.g. "preset." */
  action?: string;
  outcome?: AuditOutcome;
  /** Epoch ms, inclusive */
  from?: number;
  to?: number;
  limit?: number;
  /** Only events with a smaller id (paging, newest first) */
  before?: number;
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  /** Hash of the newest event: copy it somewhere else to detect truncation later */
  head: string | null;
  problem?: { id: number | null; reason: string };
}

export const GENESIS = "0".repeat(64);
const MAX_LIMIT = 500;
const PAGE = 500;
const THROTTLE_MIN_MS = 10_000;
const THROTTLE_MAX_MS = 3_600_000;
const THROTTLE_KEYS = 2000;
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const SECRET_KEY = /pass(word)?|secret|token|otp|totp|credential|authorization|cookie|private|code|key(?!s$)|signature/i;
/** Numbers and flags under these names are ids and yes/no facts, not secrets, though the names look like it. */
const PLAIN_KEYS = new Set(["tokenId", "recoveryCode"]);
const MAX_STRING = 300;
const MAX_DETAIL_JSON = 4000;

/** Stable JSON: object keys sorted, so the same facts always hash the same. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
}

/** Keeps the detail small, JSON-safe and free of anything that looks like a secret. */
export function sanitizeDetail(detail: Record<string, unknown> | undefined): string {
  if (!detail || Object.keys(detail).length === 0) return "";
  const seen = new WeakSet<object>();
  const clean = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v === "boolean" || typeof v === "number") return Number.isFinite(v as number) || typeof v !== "number" ? v : null;
    if (typeof v === "string") return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}...` : v;
    if (typeof v === "bigint") return v.toString();
    if (typeof v !== "object" || depth >= 4) return "[omitted]";
    if (seen.has(v)) return "[circular]";
    seen.add(v);
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && !(PLAIN_KEYS.has(k) && (typeof x === "number" || typeof x === "boolean")) ? "[redacted]" : clean(x, depth + 1)]));
  };
  const out = stableStringify(clean(detail, 0));
  return out.length > MAX_DETAIL_JSON ? stableStringify({ truncated: true, bytes: out.length }) : out;
}

interface Row {
  id: number;
  ts: number;
  actor_kind: string;
  actor_id: string | null;
  actor_name: string | null;
  ip: string | null;
  user_agent: string | null;
  action: string;
  target: string | null;
  outcome: AuditOutcome;
  detail: string;
  request_id: string | null;
  prev_hash: string;
  hash: string;
}

const canonical = (r: Pick<Row, "ts" | "actor_kind" | "actor_id" | "actor_name" | "ip" | "user_agent" | "action" | "target" | "outcome" | "detail" | "request_id">): string =>
  JSON.stringify([r.ts, r.actor_kind, r.actor_id, r.actor_name, r.ip, r.user_agent, r.action, r.target, r.outcome, r.detail, r.request_id]);

export const chainHash = (prev: string, row: Parameters<typeof canonical>[0]): string => sha256Hex(`${prev}\n${canonical(row)}`);

const toRecord = (r: Row): AuditRecord => ({
  id: r.id,
  ts: new Date(r.ts).toISOString(),
  actor: { kind: r.actor_kind, id: r.actor_id, name: r.actor_name },
  ip: r.ip,
  userAgent: r.user_agent,
  action: r.action,
  target: r.target,
  outcome: r.outcome,
  detail: r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) : null,
  requestId: r.request_id,
  prevHash: r.prev_hash,
  hash: r.hash,
});

const clip = (v: string | null | undefined, n: number): string | null => (v ? (v.length > n ? v.slice(0, n) : v) : null);

/**
 * Append-only, hash-chained event log. Each event's hash covers the previous hash, so editing, deleting, inserting or
 * reordering a row breaks every hash after it. Triggers make accidental changes fail; the chain catches deliberate ones.
 * Honest limit: whoever can write the database can rebuild the whole chain, so keep the head hash somewhere else.
 */
export class AuditLog {
  constructor(
    private readonly db: AuthDb,
    private readonly now: () => number = Date.now,
  ) {}

  record(input: AuditInput): AuditRecord {
    const row = this.db.transaction(() => {
      const prev = this.db.get<{ hash: string }>("SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1")?.hash ?? GENESIS;
      const data = {
        ts: input.ts ?? this.now(),
        actor_kind: input.actor.kind,
        actor_id: clip(input.actor.id, 100),
        actor_name: clip(input.actor.name, 100),
        ip: clip(input.ip, 64),
        user_agent: clip(input.userAgent, 200),
        action: input.action.slice(0, 100),
        target: clip(input.target, 300),
        outcome: input.outcome,
        detail: sanitizeDetail(input.detail),
        request_id: clip(input.requestId, 64),
      };
      const hash = chainHash(prev, data);
      const { lastInsertRowid } = this.db.run(
        `INSERT INTO audit_events (ts, actor_kind, actor_id, actor_name, ip, user_agent, action, target, outcome, detail, request_id, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        data.ts, data.actor_kind, data.actor_id, data.actor_name, data.ip, data.user_agent, data.action, data.target, data.outcome, data.detail, data.request_id, prev, hash,
      );
      return { id: lastInsertRowid, prev_hash: prev, hash, ...data } as Row;
    });
    return toRecord(row);
  }

  private where(f: AuditFilter): { sql: string; params: (string | number)[] } {
    const parts: string[] = [];
    const params: (string | number)[] = [];
    if (f.actor) { parts.push("(actor_name = ? OR actor_id = ?)"); params.push(f.actor, f.actor); }
    if (f.action) {
      if (f.action.endsWith(".")) { parts.push("action LIKE ? ESCAPE '\\'"); params.push(f.action.replace(/[\\%_]/g, "\\$&") + "%"); }
      else { parts.push("action = ?"); params.push(f.action); }
    }
    if (f.outcome) { parts.push("outcome = ?"); params.push(f.outcome); }
    if (f.from !== undefined) { parts.push("ts >= ?"); params.push(f.from); }
    if (f.to !== undefined) { parts.push("ts <= ?"); params.push(f.to); }
    if (f.before !== undefined) { parts.push("id < ?"); params.push(f.before); }
    return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
  }

  /** Newest first. */
  list(filter: AuditFilter = {}): AuditRecord[] {
    const { sql, params } = this.where(filter);
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100) || 100, 1), MAX_LIMIT);
    return this.db.all<Row & Record<string, never>>(`SELECT * FROM audit_events ${sql} ORDER BY id DESC LIMIT ${limit}`, ...params).map((r) => toRecord(r as unknown as Row));
  }

  /**
   * Oldest first, one page at a time, up to the id `upTo`. SQLite here is synchronous, so the event loop gets a turn
   * between pages: a long log must not stall the service while it is exported (or verified, see verifyYielding).
   */
  async *pages(filter: AuditFilter = {}, upTo = this.lastId()): AsyncGenerator<AuditRecord[]> {
    for (const rows of this.rowPages(filter, upTo)) {
      yield rows.map(toRecord);
      await nextTurn();
    }
  }

  private lastId(): number {
    return this.db.get<{ id: number }>("SELECT id FROM audit_events ORDER BY id DESC LIMIT 1")?.id ?? 0;
  }

  private *rowPages(filter: AuditFilter, upTo: number): Generator<Row[]> {
    const { sql, params } = this.where({ ...filter, before: undefined, limit: undefined });
    const clause = `${sql ? `${sql} AND` : "WHERE"} id > ? AND id <= ?`;
    let after = 0;
    for (;;) {
      const rows = this.db.all<Row & Record<string, never>>(`SELECT * FROM audit_events ${clause} ORDER BY id ASC LIMIT ${PAGE}`, ...params, after, upTo) as unknown as Row[];
      if (rows.length === 0) return;
      yield rows;
      after = rows[rows.length - 1]!.id;
    }
  }

  head(): { id: number; hash: string; count: number } | null {
    const last = this.db.get<{ id: number; hash: string }>("SELECT id, hash FROM audit_events ORDER BY id DESC LIMIT 1");
    if (!last) return null;
    return { ...last, count: Number(this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_events")?.c ?? 0) };
  }

  /** Recomputes the whole chain in one go, for the CLI. Pass a head hash you saved earlier to also detect truncated history. */
  verify(opts: { expectedHead?: string } = {}): VerifyResult {
    const steps = this.verifySteps(opts);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  }

  /** The same check for the running service: other requests are answered between pages. */
  async verifyYielding(opts: { expectedHead?: string } = {}): Promise<VerifyResult> {
    const steps = this.verifySteps(opts);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
      await nextTurn();
    }
  }

  /** Stops after each page. Events written after the start are left for the next run, so it always ends. */
  private *verifySteps(opts: { expectedHead?: string }): Generator<void, VerifyResult> {
    let prev = GENESIS;
    let count = 0;
    let lastId: number | null = null;
    for (const rows of this.rowPages({}, this.lastId())) {
      for (const r of rows) {
        if (r.prev_hash !== prev) return { ok: false, count, head: null, problem: { id: r.id, reason: "the chain is broken here: an event before this one was changed, removed or reordered" } };
        if (chainHash(prev, r) !== r.hash) return { ok: false, count, head: null, problem: { id: r.id, reason: "this event does not match its hash: it was edited" } };
        prev = r.hash;
        lastId = r.id;
        count++;
      }
      yield;
    }
    const head = count === 0 ? null : prev;
    if (opts.expectedHead !== undefined && opts.expectedHead !== (head ?? GENESIS)) {
      return { ok: false, count, head, problem: { id: lastId, reason: "the newest event does not match the head you saved: history was truncated or rewritten" } };
    }
    return { ok: true, count, head };
  }
}

/**
 * For failures and denials, which anyone can trigger: one event per key, then a pause that doubles from 10 seconds to an
 * hour for as long as the attempts keep coming. The next event says how many were left out (`repeats`). An hour without
 * any attempt starts over. So a client stuck on a stale token adds about 24 events a day, not thousands.
 */
export function createThrottle(write: (input: AuditInput) => void, now: () => number = Date.now): (key: string, input: AuditInput) => void {
  const keys = new Map<string, { tried: number; wrote: number; wait: number; repeats: number }>();
  return (key, input) => {
    const t = now();
    const k = keys.get(key) ?? { tried: t, wrote: -Infinity, wait: 0, repeats: 0 };
    if (t - k.tried >= THROTTLE_MAX_MS) Object.assign(k, { wrote: -Infinity, wait: 0 });
    k.tried = t;
    // insertion order is the eviction order: the key that was quiet longest goes first
    keys.delete(key);
    keys.set(key, k);
    if (keys.size > THROTTLE_KEYS) keys.delete(keys.keys().next().value!);
    if (t - k.wrote < k.wait) {
      k.repeats++;
      return;
    }
    write(k.repeats ? { ...input, detail: { ...input.detail, repeats: k.repeats } } : input);
    Object.assign(k, { wrote: t, wait: k.wait ? Math.min(k.wait * 2, THROTTLE_MAX_MS) : THROTTLE_MIN_MS, repeats: 0 });
  };
}

const CSV_COLUMNS = ["id", "time", "actor_kind", "actor_id", "actor_name", "ip", "action", "target", "outcome", "detail", "request_id", "hash"] as const;

/** One CSV cell: quoted, and neutralised against spreadsheet formula injection. */
export function csvCell(value: string | number | null): string {
  let s = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function csvHeader(): string {
  return CSV_COLUMNS.join(",") + "\n";
}

export function csvRow(r: AuditRecord): string {
  return [r.id, r.ts, r.actor.kind, r.actor.id, r.actor.name, r.ip, r.action, r.target, r.outcome, r.detail ? JSON.stringify(r.detail) : "", r.requestId, r.hash].map(csvCell).join(",") + "\n";
}
