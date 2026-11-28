/** Roles, permissions and OAuth/API-token scopes. The single source of truth for "who may do what". */

export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "status.read",
  "logs.read",
  "models.read",
  "presets.read",
  "services.control",
  "models.download",
  "presets.write",
  "models.delete",
  "users.read",
  "users.manage",
  "audit.read",
  "tokens.manage.all",
  "backup.create",
  "account.self",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ: readonly Permission[] = ["status.read", "logs.read", "models.read", "presets.read", "account.self"];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  viewer: new Set(READ),
  operator: new Set<Permission>([...READ, "services.control", "models.download", "presets.write"]),
  admin: new Set(PERMISSIONS),
};

/** Actions that need a fresh re-authentication of the person (sessions) or an explicit grant (tokens). */
export const STEP_UP_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>(["models.delete", "presets.write", "users.manage", "backup.create"]);

export const SCOPES = ["ai-switch:read", "ai-switch:operate", "ai-switch:delete"] as const;
export type Scope = (typeof SCOPES)[number];

const SCOPE_READ: readonly Permission[] = ["status.read", "logs.read", "models.read", "presets.read"];

/** What a token scope may do. Scopes only ever narrow a role, never widen it. */
export const SCOPE_PERMISSIONS: Record<Scope, readonly Permission[]> = {
  "ai-switch:read": SCOPE_READ,
  "ai-switch:operate": [...SCOPE_READ, "services.control", "models.download", "presets.write"],
  "ai-switch:delete": ["models.delete"],
};

export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);
export const isScope = (v: unknown): v is Scope => typeof v === "string" && (SCOPES as readonly string[]).includes(v);
