# Plan: users, passkeys, password + OTP, audit log and OAuth for MCP

- Date: 2026-11-28
- Ticket: IMP
- Mode: interactive
- Status: implemented (steps 1-9 built and tested; step 10, the server rollout, waits for your go)

## Summary
Replace the single shared bearer token with real accounts. Users sign in with a **passkey**, or with **password + TOTP** (both always required, never one alone). Every action is checked against a role, dangerous actions need a fresh re-authentication (step-up), every action lands in a tamper-evident **audit log**, and the MCP endpoint becomes a standard **OAuth 2.1 protected resource** (so Claude Code and other MCP clients log in as a person). Scoped **API tokens** cover curl and scripts. The service serves **HTTPS** with a private CA, which passkeys require. All built in this repo, no external identity provider.

## Assumptions
You answered "build it ourselves", "HTTPS on the LAN with a self-signed cert", "passkeys and OTP", "OTP always with a password" and "OAuth for MCP". The rest are my defaults, please correct any:

1. [x] **Hostname `ai-switch.home.arpa`** (reserved for home networks), resolved by a local DNS record on your UniFi gateway (the box already uses it, `192.0.2.1`, as its DNS server). The box is on Wi-Fi with a DHCP address, so it needs a **fixed IP** (UniFi: Client, Fixed IP Address) before the record is created, and Ethernet would be better. A passkey is bound to this name: **changing it later invalidates every passkey**. A bare IP cannot work for passkeys at all.
2. [x] **Private CA, not a bare self-signed leaf.** A small script makes a CA and a server cert (SAN: the hostname, `ai`, `192.0.2.10`); you install `ca.crt` once per device. MCP clients need it too (`NODE_EXTRA_CA_CERTS`), curl needs `--cacert`.
3. [x] **Three fixed roles** (`viewer`, `operator`, `admin`) with per-action permissions, no per-service limits. Users are created by admin invite links.
4. [x] **Audit log is local**: append-only SQLite table, hash-chained, UI page, JSON/CSV export, kept forever. No alerts or external shipping in this version.
5. [x] **OAuth for MCP** is the standard flow (authorization code + PKCE S256, dynamic client registration, tokens bound to this server), approved on a consent screen with step-up. Scoped API tokens stay for scripts.
6. [x] **Migration:** the legacy shared token keeps working as an admin until the first admin has finished enrolling, then it is disabled automatically. A break-glass CLI inside the container recovers a lockout.
7. [x] **Storage:** SQLite via Node's built-in `node:sqlite` (no native dependency) in `/data`, behind a thin repository layer so it can be swapped for `better-sqlite3`.
8. If the `auth` config block is absent, the service behaves exactly as today (existing tests and deployments keep working).

## Out of scope
Per-service or per-model permissions, email, SMS, social login, external OIDC login, alerts and notifications, shipping the audit log off the box, multiple tenants, an admin UI for editing the role table, device attestation, remote key anchoring of the audit chain.

## Approach

**Principal and permissions.** One `authenticate(req)` produces a `Principal { kind: session | pat | oauth | legacy | cli, userId, role, scopes, sessionId?, tokenId?, clientId? }`. It replaces the bearer check in the `onRequest` hook of `src/app.ts`. Each route and each MCP tool declares one permission (and optionally `stepUp: true`); a `requires()` pre-handler checks it. Role to permission table in `src/auth/permissions.ts`:

| Permission | viewer | operator | admin | Step-up |
|---|:-:|:-:|:-:|:-:|
| `status.read`, `logs.read`, `models.read`, `presets.read` | x | x | x | |
| `services.control` (switch, start, stop, restart) | | x | x | |
| `models.download`, `presets.write` | | x | x | `presets.write` |
| `models.delete` | | | x | yes |
| `users.manage`, `audit.read`, `tokens.manage.all` | | | x | `users.manage` |
| own sessions, passkeys, password/OTP, API tokens, OAuth grants | x | x | x | creating tokens, changing credentials |

**Storage** (`src/auth/db.ts`, `node:sqlite`, WAL, versioned migrations, file `/data/auth.db`, mode 0600). Tables: `users`, `credentials` (passkeys), `recovery_codes`, `invites`, `sessions`, `api_tokens`, `oauth_clients`, `oauth_requests`, `oauth_codes`, `oauth_tokens`, `audit_events`, `settings`. All secrets are stored as SHA-256 hashes of 256-bit random values (sessions, API tokens, OAuth codes/tokens, invites, recovery codes). Passwords use scrypt (N=2^17, per-user salt), run behind a concurrency limit of 2 so hashing cannot be used to exhaust the box. TOTP secrets must be recoverable, so they are encrypted with AES-256-GCM using a master key in `/data/secret.key` (generated on first start, 0600; losing it means TOTP users re-enroll).

**Sign-in methods** (`src/auth/routes.ts`).
- *Passkey:* `POST /auth/passkey/options` then `POST /auth/passkey/verify`, usernameless (discoverable credentials), `userVerification: required`, challenge kept server-side for 5 minutes and single use. `@simplewebauthn/server` does the CBOR/COSE/signature work (the one new runtime dependency, plus a tiny QR library for the OTP enrollment screen).
- *Password + TOTP:* `POST /auth/password` takes username, password **and** 6-digit code in one request. Same generic error for unknown user, wrong password and wrong code, with a dummy hash for unknown users. TOTP is RFC 6238 (SHA-1, 30 s, +/-1 step), a used step can never be reused. Per-user lockout (5 failures, exponential up to 15 min) on top of the existing per-address limiter.
- Enrollment is only through an **invite** (`/invite/<token>`, single use, 24 h): the invitee registers a passkey, or sets a password and scans the TOTP QR and confirms a code (then gets 10 recovery codes, each usable instead of the OTP once). Every user must keep at least one complete method.

**Sessions.** Cookie `__Host-aisw` (`Secure; HttpOnly; SameSite=Strict; Path=/`), server-side record with idle (8 h) and absolute (7 d) timeouts, rotated on login and on privilege change. CSRF: SameSite plus an `Origin` header check on every non-GET cookie request. The UI no longer stores a token in `localStorage`. **Step-up:** `POST /auth/step-up` (passkey, or password + fresh OTP) sets `step_up_until = now + 10 min` on the session; routes that need it answer `403 {"error":"step_up_required"}` and the UI opens a modal.

**API tokens.** `aisw_<id>_<secret>`, named, scoped (`read`, `operate`, `delete`), expiring (default 90 days), created with step-up, shown once, listed with last used time and address, revocable. Accepted on `/api/*` and `/mcp`.

**OAuth for MCP** (`src/auth/oauth.ts`, our own Fastify endpoints; the SDK's auth helpers are Express-only, its zod schemas are reused).
- `GET /.well-known/oauth-protected-resource` (resource = `https://<host>/mcp`) and `GET /.well-known/oauth-authorization-server` (S256 only, public clients, `none` auth method, scopes `ai-switch:read|operate|delete`).
- `POST /oauth/register` (dynamic client registration): redirect URIs must be `https` or loopback `http` (`127.0.0.1`, `[::1]`, `localhost`, any port), capped number of clients, rate limited, unused ones pruned after 30 days.
- `GET /oauth/authorize` validates client, redirect URI (exact, loopback port-agnostic), `code_challenge` S256, `resource`, scope; stores a pending request and sends the browser to the SPA consent view. The consent view shows the client name **and the redirect host** (flagged unverified), the requested scopes limited to what the user's role allows, and requires step-up to approve. `POST /api/oauth/consent` returns the redirect with a one-minute single-use code.
- `POST /oauth/token`: `authorization_code` (PKCE, redirect URI and client checked) and `refresh_token` (rotating; reuse of an old refresh token revokes the whole family and is audited). Opaque tokens, access 1 h, refresh 30 d, `Cache-Control: no-store`. CORS `*` only on the metadata, register and token endpoints. `POST /oauth/revoke` (RFC 7009).
- `/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata="..."`, 403 `insufficient_scope`. OAuth tokens are valid on `/mcp` only (audience bound); the effective permissions are the token scopes intersected with the user's **current** role. Tools that need step-up (`delete_model`, preset writes) work only when the token carries the matching scope, which the user granted with step-up at consent.

**Audit log** (`src/auth/audit.ts`). Event: time, actor (kind, id, name), address, user agent, action, target, outcome (`allowed` / `denied` / `error`), detail (JSON, never secrets or values of credentials), request id. `hash = sha256(prev_hash || canonical_json(event))`, appended in one transaction. Covers sign-ins and failures, lockouts, sessions, credential and user changes, invites, tokens, OAuth grants and refresh reuse, every mutating action (mode switch, container action, download start/cancel, file delete, preset change with the changed key names), reading container logs, audit export, permission denials and every break-glass CLI use. Admin UI page with filters (actor, action, outcome, date), paging, JSON/CSV export and a "verify chain" button; the same check exists as a CLI command. Honest limit: someone who can write the database can rebuild the whole chain, so the head hash is shown for copying elsewhere.

**HTTPS.** `src/index.ts` starts Fastify with `https` using `/data/tls/server.crt|key`; port stays 8765, plain HTTP is gone. `scripts/make-ca.sh` (openssl) creates the CA, the server cert and prints install notes. A host allow-list answers `421` for other `Host` values (DNS rebinding), HSTS is sent, the container health check becomes a Node one-liner that ignores the cert. `auth.origin` and `auth.rpId` are validated at start (rpId must be a hostname, not an IP).

**Break-glass CLI** (`src/cli.ts` -> `dist/cli.js`, used with `docker exec ai-switch node dist/cli.js ...`): `setup` (one-time admin enrollment link when no user exists), `invite --role`, `reset-user <name>` (revoke sessions and credentials, issue an enrollment link), `audit-verify`, `disable-legacy`. Each writes an audit event as actor `cli`.

**UI** (`public/`, plain modules as today). New login view with two methods ("Sign in with passkey" and "Password and code"), a user menu, and three views next to Services and Models: **Account** (sessions, passkeys, password/OTP, recovery codes, API tokens, OAuth grants), **Users** (admin: list, invite, role, disable, reset) and **Audit** (admin). Small `webauthn.js` helper for base64url conversion, no bundler. Brand styles are reused.

**Config** (`config.json`): `auth: { origin, rpId, rpName, dataDir, session: { idleMinutes, absoluteDays, stepUpMinutes }, tls: { cert, key }, legacyToken: "admin" | "off" }`, optional as a whole.

## Steps
0. [ ] **Prerequisite (not met, see Deviations):** merge PR #3 (models). This touches the same files.
1. **Foundation, no behavior change:** `src/auth/{db,crypto,permissions,principal}.ts`, `auth` schema in `src/config.ts`, `authenticate()` wired into `src/app.ts` with the legacy token mapped to an admin principal, a permission on every existing route and MCP tool (`src/mcp.ts`). Existing 189 tests stay green.
2. **Audit log:** `src/auth/audit.ts`, hash chain, hooks on every mutating route and denial, `GET /api/audit` (+ export, verify), CLI `audit-verify`.
3. **Users, invites, sessions, password + TOTP:** `users.ts`, `totp.ts`, `sessions.ts`, auth routes, lockout, step-up, CSRF origin check, recovery codes, CLI `setup|invite|reset-user`.
4. **Passkeys:** `webauthn.ts` (add `@simplewebauthn/server`), register/verify/remove, passkey step-up.
5. **API tokens:** `tokens.ts`, routes, scopes, `Authorization: Bearer aisw_...` on `/api` and `/mcp`.
6. **OAuth for MCP:** `oauth.ts`, metadata, register, authorize, consent, token, revoke, `WWW-Authenticate` on `/mcp`, scope-to-permission mapping.
7. **UI:** login, user menu, Account, Users, Audit, consent and step-up modal in `public/`, `webauthn.js`; remove the token paste login (keep a legacy field only while `legacyToken` is on).
8. [x] **TLS and deploy:** `scripts/make-ca.sh`, HTTPS in `src/index.ts`, host allow-list and HSTS, `scripts/deploy.sh` (mount `data/tls`, https health check), `Dockerfile` health check and `dist/cli.js`.
9. [x] **Docs:** README (auth, HTTPS and CA install per device, DNS record, CLI, OAuth with `claude mcp add`), screenshots from the demo server (`scripts/demo.ts` gets a demo user and a virtual passkey path), update the `ai-switch` skill to use a scoped API token and `--cacert`.
10. [ ] **Server rollout** (needs your go): give the box a fixed IP in UniFi, add the local DNS record (Settings, Policy Table or Routing, DNS) and check it resolves on every device (secure-DNS and Private Relay can bypass it), create CA and cert on the server, install `ca.crt` on your devices, add the `auth` block to the server `config.json`, deploy, run `setup`, enroll your admin passkey (and a second device), create a scoped token for me, register MCP through OAuth, confirm, then let the legacy token switch itself off.

## Testing
Project tooling is vitest plus Playwright (Chromium with a virtual authenticator over CDP).
- **Unit:** TOTP against the RFC 6238 test vectors, scrypt and AES-GCM round trips, hash chain verify and tamper detection (edit, delete, reorder a row), the permission matrix as a table test (every route and MCP tool x every role x step-up), session idle/absolute/rotation/step-up expiry, CSRF origin check, password + TOTP (wrong password, wrong code, replayed code, unknown user gives the same answer, lockout and backoff, neither factor alone ever succeeds), passkeys with a virtual authenticator helper (register, sign in, wrong origin, wrong rpId, replayed or cloned counter, removing the last credential refused), invite lifecycle, token scopes and expiry, OAuth (PKCE failure, wrong redirect URI, code reuse, refresh rotation and reuse revocation, audience, scope intersected with the current role, role downgrade takes effect at once).
- **Integration:** the official MCP SDK client with an OAuth provider runs discovery, dynamic registration, consent and token exchange against the service, then calls tools; a denied tool shows up in the audit log.
- **E2E (Playwright, demo server):** passkey enrollment and sign-in with a virtual authenticator, password + OTP sign-in, step-up modal on delete, consent screen, token creation shown once, audit page filters and verify, admin invites a user, axe scan in both themes, phone viewport.
- **Manual on the server:** HTTPS with the private CA in a laptop browser and on a phone, passkey enrollment on two devices, MCP login from Claude Code, lockout recovery with the CLI, legacy token disabled afterwards.

## Risks / open questions
- **Network:** the box is on Wi-Fi with a dynamic address today; a changed IP would break the DNS record and the certificate's IP SAN. Devices that do not use the gateway for DNS will not resolve the name.
- **Hostname is permanent for passkeys.** Confirm `ai-switch.home.arpa` (or another name) before step 10. Safari and iOS can be fussy with private CAs, so check a phone early.
- **Lockout:** mitigated by recovery codes, a second enrolled device and the break-glass CLI. Do not disable the legacy token until the second device works.
- **`node:sqlite` is still marked experimental** in Node 22; the repository layer keeps a swap to `better-sqlite3` cheap. Backups: copy `/data/auth.db` and `/data/secret.key` together.
- **Secret key loss** makes stored TOTP secrets unreadable (those users re-enroll).
- **Dynamic client registration is open** to anything that can reach the port, but nothing is granted without a consent with step-up; the consent screen must make the redirect host and scopes impossible to miss.
- **Clock skew** breaks TOTP; the box should run NTP.
- **The audit chain is tamper-evident, not tamper-proof** (see Approach).
- **Breaking change:** port 8765 becomes HTTPS, so every existing `http://` use (skills, curl, the MCP registration, bookmarks) must be updated in step 10.
- **Size:** this is several PRs. I suggest steps 1-2 together, then 3, 4, 5, 6, 7, 8-9, so each stays reviewable and shippable.

## Deviations
- **Step 0 (merge PR #3 first) was not waited for.** The work is stacked on the models branch (PR #4 targets it); retarget to `main` when #3 merges.
- **Added `users.read`** (list people) next to `users.manage`, and route options `optionalAuth`, `stepUp`, `sessionOnly`, `bearerOnly` beside `permission`/`public`/`authOnly`. The fail-closed route guard covers `/api`, `/auth`, `/oauth`, `/.well-known` and `/mcp`.
- **`legacyToken` is `auto | on | off`** (auto: off once the first admin enrolled). A password account can be added to a passkey account and removed again while a passkey remains; `passkeys: false` gives a password-and-code-only mode.
- **Token ids in the audit log** are the grant or token id, never a secret; recovery codes are HMAC-hashed with the master key (not scrypt: they are random, not guessable).
- **The authenticator-app QR code is not drawn**: the setup key is shown with copy and an `otpauth://` link (a QR encoder is a follow-up).
- **The CA is limited by name constraints** to the host name and `localhost`; the short name `ai` from the plan is not in the certificate (it would be refused by the constraint). Use the full name.
- **OAuth tokens are only valid on `/mcp`** (audience binding by path), refresh tokens rotate with reuse detection, and registration is rate limited per address and capped at 200 clients.
- **Host allow-list and HSTS** (180 days, this host only) are on whenever an `origin` / `tls` is configured. A plain-http request to the https port is simply dropped by Node.
- **Tests:** passkey and OAuth flows are covered by a virtual authenticator helper (unit level) and by `scripts/e2e-auth.mjs` (real Chromium with a CDP virtual authenticator, axe, phone viewport) rather than inside vitest; the MCP SDK client interop test is in vitest.
- **Calling a tool the caller may not see** answers "not found" (hidden, as designed) and is written to the audit log as `access.denied`.

## Follow-ups
- QR code for the authenticator-app setup key.
- CORS for browser-based MCP clients (OAuth endpoints are for native/CLI clients today).
- Admin list/revoke of other people's OAuth grants (API tokens already have `tokens.manage.all`).
- Certificate reload without a restart, and a reminder in the UI when the certificate is close to expiry (a warning is logged at start).
- Audit log retention/rotation and shipping off the box (out of scope here; the log grows slowly).
- Replace `node:sqlite` by `better-sqlite3` if Node removes the experimental flag differently.
- Rollout (step 10): fixed IP, local DNS record, install the CA on devices, `auth` block, deploy, `setup`, second device, scoped token and OAuth for Claude Code, then let the legacy token switch itself off.
