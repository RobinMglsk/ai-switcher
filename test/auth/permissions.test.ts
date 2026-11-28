import { describe, expect, it } from "vitest";
import { PERMISSIONS, ROLE_PERMISSIONS, ROLES, SCOPES, SCOPE_PERMISSIONS, STEP_UP_PERMISSIONS, isRole, isScope } from "../../src/auth/permissions.js";
import { actorOf, can, effectivePermissions, needsStepUp, stepUpSatisfied, type Principal } from "../../src/auth/principal.js";

const p = (over: Partial<Principal> = {}): Principal => ({ kind: "session", userId: 1, name: "robin", role: "operator", scopes: null, ...over });

describe("role table", () => {
  it("grows strictly from viewer to operator to admin", () => {
    const v = ROLE_PERMISSIONS.viewer;
    const o = ROLE_PERMISSIONS.operator;
    const a = ROLE_PERMISSIONS.admin;
    expect([...v].every((x) => o.has(x))).toBe(true);
    expect([...o].every((x) => a.has(x))).toBe(true);
    expect(v.size).toBeLessThan(o.size);
    expect(o.size).toBeLessThan(a.size);
  });

  it("gives admin every permission and no role anything unknown", () => {
    expect([...ROLE_PERMISSIONS.admin].sort()).toEqual([...PERMISSIONS].sort());
    for (const r of ROLES) for (const perm of ROLE_PERMISSIONS[r]) expect(PERMISSIONS).toContain(perm);
  });

  it("keeps the dangerous permissions away from viewers and operators", () => {
    for (const perm of ["models.delete", "users.read", "users.manage", "audit.read", "tokens.manage.all", "backup.create"] as const) {
      expect(ROLE_PERMISSIONS.viewer.has(perm), `viewer ${perm}`).toBe(false);
      expect(ROLE_PERMISSIONS.operator.has(perm), `operator ${perm}`).toBe(false);
    }
    expect(ROLE_PERMISSIONS.viewer.has("services.control")).toBe(false);
    expect(ROLE_PERMISSIONS.viewer.has("presets.write")).toBe(false);
    expect(ROLE_PERMISSIONS.operator.has("services.control")).toBe(true);
  });

  it("requires step-up for deleting models, writing presets and managing users, and only those", () => {
    expect([...STEP_UP_PERMISSIONS].sort()).toEqual(["backup.create", "models.delete", "presets.write", "users.manage"]);
    expect(needsStepUp("models.delete")).toBe(true);
    expect(needsStepUp("status.read")).toBe(false);
  });

  it("validates roles and scopes", () => {
    expect(isRole("admin")).toBe(true);
    expect(isRole("root")).toBe(false);
    expect(isRole(undefined)).toBe(false);
    expect(isScope("ai-switch:read")).toBe(true);
    expect(isScope("ai-switch:admin")).toBe(false);
  });
});

describe("effective permissions", () => {
  it("is the role for sessions, the legacy token and the CLI (no scopes)", () => {
    expect(effectivePermissions(p({ role: "viewer" }))).toEqual(ROLE_PERMISSIONS.viewer);
    expect(can(p({ role: "admin", kind: "legacy" }), "users.manage")).toBe(true);
  });

  it("narrows a role by token scopes and never widens it", () => {
    const readOnly = p({ kind: "pat", role: "admin", scopes: ["ai-switch:read"] });
    expect(can(readOnly, "status.read")).toBe(true);
    expect(can(readOnly, "services.control")).toBe(false);
    expect(can(readOnly, "users.manage")).toBe(false);

    const viewerWithOperateScope = p({ kind: "oauth", role: "viewer", scopes: ["ai-switch:operate"] });
    expect(can(viewerWithOperateScope, "status.read")).toBe(true);
    expect(can(viewerWithOperateScope, "services.control")).toBe(false); // the role does not allow it
    expect(can(viewerWithOperateScope, "presets.write")).toBe(false);
  });

  it("delete is its own scope, and no scope reaches admin-only permissions", () => {
    expect(can(p({ kind: "pat", role: "admin", scopes: ["ai-switch:operate"] }), "models.delete")).toBe(false);
    expect(can(p({ kind: "pat", role: "admin", scopes: ["ai-switch:delete"] }), "models.delete")).toBe(true);
    for (const s of SCOPES) {
      for (const perm of SCOPE_PERMISSIONS[s]) expect(["users.read", "users.manage", "audit.read", "tokens.manage.all", "account.self"]).not.toContain(perm);
    }
  });

  it("ignores unknown scopes and an empty scope list grants nothing", () => {
    expect(effectivePermissions(p({ kind: "pat", role: "admin", scopes: ["bogus", "ai-switch:admin"] })).size).toBe(0);
    expect(effectivePermissions(p({ kind: "pat", role: "admin", scopes: [] })).size).toBe(0);
  });

  it("applies a role change immediately because it is evaluated per call", () => {
    const user = p({ kind: "oauth", role: "admin", scopes: ["ai-switch:operate"] });
    expect(can(user, "services.control")).toBe(true);
    user.role = "viewer";
    expect(can(user, "services.control")).toBe(false);
  });
});

describe("step-up", () => {
  const now = 1_000_000;
  it("sessions need a fresh re-authentication", () => {
    expect(stepUpSatisfied(p(), now)).toBe(false);
    expect(stepUpSatisfied(p({ stepUpUntil: now - 1 }), now)).toBe(false);
    expect(stepUpSatisfied(p({ stepUpUntil: now + 1 }), now)).toBe(true);
  });
  it("tokens, OAuth, the legacy token and the CLI are satisfied by the grant itself", () => {
    for (const kind of ["pat", "oauth", "legacy", "cli"] as const) expect(stepUpSatisfied(p({ kind }), now)).toBe(true);
  });
});

it("describes the actor for the audit log", () => {
  expect(actorOf(p({ userId: 7, name: "robin" }))).toEqual({ kind: "session", id: "7", name: "robin" });
  expect(actorOf(p({ kind: "legacy", userId: null, name: "legacy-token" }))).toEqual({ kind: "legacy", id: null, name: "legacy-token" });
});
