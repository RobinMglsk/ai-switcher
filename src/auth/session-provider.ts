import { parseCookies } from "./cookies.js";
import type { AuthProvider, AuthRequest, ProviderOutcome } from "./service.js";
import type { SessionStore } from "./sessions.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cross-site request forgery check for anything that changes state. The cookie is SameSite=Strict already; this is the second
 * lock: a browser always sends the Origin of a POST, so it must be this site. A request with neither Origin nor
 * Sec-Fetch-Site is not a browser, and carries no cookie to abuse.
 */
export function originAllowed(req: Pick<AuthRequest, "headers" | "method" | "protocol" | "host">, expected: string[], requireOrigin: boolean): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") return origin !== "null" && expected.includes(origin.replace(/\/+$/, ""));
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  return !requireOrigin;
}

export class SessionProvider implements AuthProvider {
  readonly name = "session";

  constructor(
    private readonly sessions: SessionStore,
    private readonly cookie: string,
    private readonly expectedOrigins: (req: AuthRequest) => string[],
  ) {}

  authenticate(req: AuthRequest): ProviderOutcome {
    if (req.headers.authorization) return null; // an explicit bearer credential wins over a cookie
    const token = parseCookies(req.headers.cookie)[this.cookie];
    if (!token) return null;
    const s = this.sessions.lookup(token);
    if (!s) return null; // unknown or expired: just "not signed in", not an attack
    if (!originAllowed(req, this.expectedOrigins(req), true)) return { forbidden: "csrf" };
    return {
      principal: { kind: "session", userId: s.userId, name: s.username, role: s.role, scopes: null, sessionId: s.id, stepUpUntil: s.stepUpUntil },
    };
  }
}
