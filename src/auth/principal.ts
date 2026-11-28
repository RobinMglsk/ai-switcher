import { ROLE_PERMISSIONS, SCOPE_PERMISSIONS, STEP_UP_PERMISSIONS, isScope, type Permission, type Role } from "./permissions.js";

export type PrincipalKind = "session" | "pat" | "oauth" | "legacy" | "cli";

/** Who is making a request, after authentication. */
export interface Principal {
  kind: PrincipalKind;
  userId: number | null;
  /** Username, token name or "legacy-token": for display and the audit log */
  name: string;
  role: Role;
  /** null: not narrowed by scopes (sessions, the legacy token, the CLI) */
  scopes: readonly string[] | null;
  sessionId?: number;
  tokenId?: number;
  clientId?: string;
  /** Epoch ms until which a session counts as freshly re-authenticated */
  stepUpUntil?: number;
}

/** Role permissions, narrowed by token scopes. Evaluated per request, so a role change applies at once. */
export function effectivePermissions(p: Principal): Set<Permission> {
  const rolePerms = ROLE_PERMISSIONS[p.role];
  if (p.scopes === null) return new Set(rolePerms);
  const allowed = new Set<Permission>();
  for (const scope of p.scopes) if (isScope(scope)) for (const perm of SCOPE_PERMISSIONS[scope]) allowed.add(perm);
  return new Set([...allowed].filter((perm) => rolePerms.has(perm)));
}

export const can = (p: Principal, permission: Permission): boolean => effectivePermissions(p).has(permission);

export const needsStepUp = (permission: Permission): boolean => STEP_UP_PERMISSIONS.has(permission);

/**
 * Sessions must have re-authenticated recently. Tokens and the legacy token cannot step up: for them the grant itself was
 * the step-up (a token is created, and an OAuth client approved, behind a fresh re-authentication).
 */
export function stepUpSatisfied(p: Principal, now: number): boolean {
  return p.kind === "session" ? (p.stepUpUntil ?? 0) > now : true;
}

export const actorOf = (p: Principal): { kind: string; id: string | null; name: string } => ({
  kind: p.kind,
  id: p.userId === null ? null : String(p.userId),
  name: p.name,
});
