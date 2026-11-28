/** Just enough cookie handling for one session cookie, without a dependency. */

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || name in out) continue; // the first one wins, so a later duplicate cannot override it
    try {
      out[name] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore a malformed value */
    }
  }
  return out;
}

export interface CookieOptions {
  maxAgeSeconds: number;
  secure: boolean;
}

/** HttpOnly (no script can read it), SameSite=Strict (never sent cross-site), Path=/; Secure on HTTPS, where the __Host- prefix also pins it to this host. */
export function serializeCookie(name: string, value: string, o: CookieOptions): string {
  return [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.max(0, Math.trunc(o.maxAgeSeconds))}`, ...(o.secure ? ["Secure"] : [])].join("; ");
}

export const clearCookie = (name: string, secure: boolean): string => serializeCookie(name, "", { maxAgeSeconds: 0, secure });

export const cookieName = (secure: boolean): string => (secure ? "__Host-aisw" : "aisw");
