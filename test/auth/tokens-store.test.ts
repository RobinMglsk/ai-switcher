import { describe, expect, it } from "vitest";
import { AuthDb, MIGRATIONS } from "../../src/auth/db.js";
import { TokenStore } from "../../src/auth/tokens.js";

describe("TokenStore disable", () => {
  const setup = () => {
    const db = AuthDb.open(":memory:");
    db.run("INSERT INTO users (username, role, created_at) VALUES ('a', 'admin', 1)");
    return { db, store: new TokenStore(db, () => 1_000) };
  };

  it("refuses a disabled token with its own reason, accepts it again once enabled", () => {
    const { store } = setup();
    const { token, info } = store.create(1, "t", ["ai-switch:read"], 1);
    expect(store.setDisabled(info.id, true)).toBe(true);
    expect(store.setDisabled(info.id, true)).toBe(false);
    expect(store.verify(token, null)).toEqual({ ok: false, reason: "disabled" });
    expect(store.setDisabled(info.id, false)).toBe(true);
    expect(store.verify(token, null).ok).toBe(true);
  });

  it("cannot switch a revoked token back on", () => {
    const { store } = setup();
    const { token, info } = store.create(1, "t", ["ai-switch:read"], 1);
    store.revoke(info.id);
    expect(store.setDisabled(info.id, true)).toBe(false);
    expect(store.verify(token, null)).toEqual({ ok: false, reason: "revoked" });
  });

  it("migration 7 keeps tokens that already exist, enabled", () => {
    const db = AuthDb.open(":memory:", MIGRATIONS.filter((m) => m.version < 7));
    db.run("INSERT INTO users (username, role, created_at) VALUES ('a', 'admin', 1)");
    db.run("INSERT INTO api_tokens (user_id, name, secret_hash, scopes, created_at, expires_at) VALUES (1, 'old', 'x', '[]', 1, 9)");
    db.raw.exec(MIGRATIONS.find((m) => m.version === 7)!.sql);
    expect(db.all("SELECT disabled_at FROM api_tokens")).toEqual([{ disabled_at: null }]);
  });
});
