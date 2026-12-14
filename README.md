<p align="center">
  <img src="docs/banner.png" alt="AI SWITCH: switch ComfyUI and llama.cpp on one GPU" width="100%">
</p>

Web UI, REST API and MCP server to switch the GPU services on the AI box (for example `ai-box.local`) between
**ComfyUI** and **llama.cpp**. They share one GPU, and on unified-memory machines also the same RAM (see [Memory](#memory)), so the default is "one at a time":
switching stops the other service first, then starts the wanted one and waits until it answers its health check.

- Web UI: `https://<server>:8765/` (sign in with a passkey, or a password and a one-time code; see [Accounts](#accounts-and-sign-in))
- REST: `https://<server>:8765/api/...` (session cookie or API token)
- MCP: `https://<server>:8765/mcp` (streamable HTTP, stateless; sign in with OAuth or an API token)

Without an `auth` block in the config the service still works the old way, over plain http with one shared bearer token.

## Screenshots

![Dashboard with ComfyUI active](docs/screenshots/dashboard.png)

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/switching.png" alt="Switching to llama.cpp while waiting for it to be ready"><br><sub>Switching: the other service stops first, then the new one starts and the UI waits for its health check.</sub></td>
    <td width="50%"><img src="docs/screenshots/logs.png" alt="Container logs in the web UI"><br><sub>Logs, memory use and per-service controls.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/light.png" alt="Light theme"><br><sub>Light theme (dark is the default, Auto follows the system).</sub></td>
    <td width="50%"><img src="docs/screenshots/mobile.png" alt="Mobile layout"><br><sub>Works on a phone.</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/login.png" alt="Token prompt"><br><sub>A server without accounts asks for the shared token (with accounts see Accounts and sign-in below).</sub></td>
  </tr>
</table>

**UI notes**

- Styled after the MGLSK "cyber terminal" look: near-black with one neon accent, square corners, hard shadows, a mono "system voice" and serif section headings, with faint scanlines and grain on the page background.
- The **Dark / Light / Auto** button switches the theme and is remembered in the browser.
- Keyboard friendly (skip link, visible focus ring, `aria-pressed` on the active mode); an automated axe scan (WCAG 2.2 AA) reports no violations in either theme.
- Fonts are bundled in `public/fonts` (Archivo, Instrument Serif, JetBrains Mono) under the SIL Open Font License, so the UI makes no external requests. Their licence texts sit next to the files.


<sub>Screenshots come from the built-in demo server (simulated containers), see <a href="#develop">Develop</a>.</sub>

Everything except `/`, its static assets, `/healthz` and the sign-in and OAuth endpoints needs a credential: a browser session, an API token or an OAuth token. Without accounts configured the credential is the shared token in `~/ai-switch/.env` (`AI_SWITCH_TOKEN`, at least 16 characters; the service refuses to start without one).

## REST

```bash
TOKEN=aisw_...; B=https://ai-switch.home.arpa:8765; H="Authorization: Bearer $TOKEN"   # add --cacert ca.crt to curl, see HTTPS below

curl -H "$H" $B/api/status                               # containers, ready flags, active mode, RAM/VRAM
curl -H "$H" -X POST "$B/api/mode/llama?wait=true"       # switch; wait=true blocks until ready (timeout=180 s default, max 600)
curl -H "$H" -X POST $B/api/mode/comfy
curl -H "$H" -X POST $B/api/mode/off
curl -H "$H" -X POST $B/api/containers/comfy/restart     # start | stop | restart
curl -H "$H" "$B/api/containers/comfy/logs?tail=100"     # 1..500 lines, ANSI codes stripped
```

Errors are `{"error": "..."}`: 401 bad or missing credential, 403 not allowed for this role or scope (or `step_up_required`), 404 unknown mode/container, 409 another switch is running, 429 too many failed logins, 502 Docker refused.

## MCP

Tools: `get_status`, `switch_mode`, `start_container`, `stop_container`, `restart_container`, `get_logs`.
`switch_mode` waits until the service is ready by default. With the `models` block there are model tools too, see [Models](#models).

Claude Code signs in with OAuth, as a person:

```bash
export NODE_EXTRA_CA_CERTS=/path/to/ca.crt     # the private CA, see HTTPS
claude mcp add --transport http ai-switch https://ai-switch.home.arpa:8765/mcp
# then run /mcp in Claude Code and choose Authenticate: a browser opens on the consent screen
```

or with an [API token](#api-tokens) instead of OAuth: `--header "Authorization: Bearer $TOKEN"`.
A client only sees the tools its role and scopes allow.

Smoke test: `AI_SWITCH_URL=https://<server>:8765/mcp AI_SWITCH_TOKEN=aisw_... NODE_EXTRA_CA_CERTS=ca.crt node scripts/mcp-smoke.mjs`

## Accounts and sign-in

Everything is built into the service (SQLite in `/data`, no external identity provider).

![Sign in](docs/screenshots/auth-login.png)

- **Two ways in, never one factor alone.** A **passkey** (fingerprint, face or PIN on your phone, laptop or security key), or a **password and a one-time code** (TOTP from an authenticator app). A password is never enough by itself, and neither is a code. Each person gets ten single-use **recovery codes** with a password account.
- **People** are created by an administrator with a single-use invite link (24 hours). Three roles: **viewer** (look), **operator** (switch services, download models, edit presets), **admin** (also delete models, manage people, read the audit log).
- **Step-up.** Sensitive actions (delete a model, edit presets, manage people, create tokens, add a passkey, approve an app) ask you to confirm again with your passkey or password and code. It stays fresh for 10 minutes.
- **Lockout.** Repeated wrong guesses lock the account for a while (exponential back-off) and are rate limited per address.
- **Sessions** are an HttpOnly, SameSite=Strict cookie (`__Host-` prefixed over https) with an 8 hour idle and 7 day absolute limit. State-changing requests are also checked against the `Origin`.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/auth-account.png" alt="Account page"><br><sub>Account: passkeys, password sign-in, sessions, API tokens and connected apps.</sub></td>
    <td width="50%"><img src="docs/screenshots/auth-users.png" alt="Users page"><br><sub>Users (admins): roles, disable, reset, invite links.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/auth-audit.png" alt="Audit log"><br><sub>Audit log: filter, export, verify the hash chain.</sub></td>
    <td width="50%"><img src="docs/screenshots/auth-stepup.png" alt="Step-up dialog"><br><sub>Step-up before a sensitive action.</sub></td>
  </tr>
</table>

### Audit log

Every sign-in, failure, denial and change is written to an append-only, **hash-chained** table (each row holds the hash of the one before it, and the database refuses updates and deletes). **Audit** in the UI filters it, exports JSON or CSV, and **Verify the chain** recomputes it. To catch a rewrite of the whole chain, note the latest hash somewhere else and compare later: `dist/cli.js audit-verify --head <hash>`. Secrets (passwords, codes, tokens) are never logged.

### API tokens

For scripts and curl. **Account, API tokens** creates one: a name, scopes `ai-switch:read`, `ai-switch:operate`, `ai-switch:delete` (a token can only *narrow* what its owner's role allows), and an expiry (90 days by default, one year at most). The token (`aisw_...`) is shown once; only a hash is stored. Last use is listed and a token can be disabled (refused with 401 until you enable it again) or revoked for good at any time. It stops working when its owner is disabled or reset.

### Connect MCP clients with OAuth

The service is an OAuth 2.1 authorization server for the MCP endpoint: discovery (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`), dynamic client registration, authorization code with **PKCE (S256)**, refresh-token rotation with reuse detection, and revocation. Approving an app happens on a consent screen behind a step-up, where you can tick fewer permissions than the app asked for. Access tokens live one hour; **Account, Connected apps** lists and disconnects them.

![Consent screen](docs/screenshots/auth-consent.png)

Anyone on the network can register an app under any name, so the consent screen shows where it will send you back to and warns you. OAuth tokens only work on `/mcp`.

### Break-glass CLI (inside the container)

```bash
docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js <command>
```

| Command | What it does |
|---|---|
| `setup` | print a one-hour link that creates the first administrator |
| `invite --username <name> --role <viewer\|operator\|admin>` | print an enrollment link |
| `reset-user <name>` | wipe a person's sign-in, sessions, tokens and connected apps, print a new enrollment link (works for the last admin too) |
| `unlock <name>` | clear a lockout |
| `list-users` | everybody and their role |
| `disable-legacy` / `enable-legacy` | turn the old shared token off or on |
| `audit-verify [--head <hash>]` | recompute the audit chain |
| `backup [--out <dir>]` | write `auth.db`, `secret.key` and the presets as one `.tar.gz` (default `<dataDir>/backups`) |

### Backup and restore

`auth.db` and `secret.key` belong together: without the key the one-time-code secrets in the database cannot be read. Both come from one archive, made in one moment. The database is copied with SQLite's `VACUUM INTO` (one consistent snapshot, safe while the service runs in WAL mode; the copy is integrity-checked), never by copying the file. The archive also holds `models.ini` (when presets are configured) and a `MANIFEST.json` with SHA-256 sums.

Make one with the **Download backup** button on the Users page (admins, needs a fresh sign-in; API tokens and MCP cannot) or `GET /api/backup`, or on the server with `docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js backup` and `docker cp`. Every backup is written to the audit log. The archive holds the master key, so store it as carefully as the key.

To restore: stop ai-switch, extract the archive, put `auth.db` and `secret.key` in `dataDir`, delete any `auth.db-wal` and `auth.db-shm` next to the old file, copy `models.ini` back, start ai-switch, then run `audit-verify`.

### Upgrading from the shared token

Add the `auth` block (below), deploy, run `setup` and enroll yourself. With `legacyToken: "auto"` (the default) the shared token keeps working until the first administrator has enrolled, then switches itself off. `"on"` keeps it, `"off"` never allows it.

### HTTPS and the private CA

Passkeys only work on `https://` (or `localhost`) and on a **host name, not an IP address**, and a passkey is bound to that name for good: pick it once. The service serves https itself with a certificate from a tiny private CA:

```bash
scripts/make-ca.sh --host ai-switch.home.arpa --ip <server-ip> --out ./tls --ca-dir ./tls-ca
TLS_DIR=./tls DEPLOY_HOST=user@<server> scripts/deploy.sh      # copies server.crt and server.key to data/tls
```

- The CA is limited by name constraints to that host name, so a leaked CA key cannot impersonate other sites on your devices. Keep `tls-ca/ca.key` **off the server**. Run the script again with the same `--ca-dir` to renew the server certificate (825 days); devices need nothing new.
- **Install `ca.crt` once per device** and compare the fingerprint the script prints: macOS (Keychain Access, then Always Trust), iOS (install the profile, then Settings, General, About, Certificate Trust Settings), Windows (`certutil -addstore -f Root ca.crt`), Linux (`update-ca-certificates`), Firefox (its own store, or `security.enterprise_roots.enabled`). CLI clients: `curl --cacert ca.crt`, `NODE_EXTRA_CA_CERTS=ca.crt`.
- **DNS.** Give the server a fixed IP, then add a local DNS record for the name (UniFi: Settings, Policy Table or Routing, DNS Records; most routers have an equivalent). Secure DNS and iCloud Private Relay can bypass local DNS: check that the name resolves on each device.
- The service answers only the host names in `origin` (plus `localhost`); another `Host` header gets 421 (DNS rebinding protection). More names: `allowedHosts`. HSTS is sent over https.

### The `auth` block

Add to `config.json` (all optional except what you want to turn on):

```json
{
  "auth": {
    "origin": "https://ai-switch.home.arpa:8765",
    "tls": { "cert": "/data/tls/server.crt", "key": "/data/tls/server.key" },
    "legacyToken": "auto"
  }
}
```

Other keys: `dataDir` (default `/data`), `issuer` (name shown in authenticator apps), `passkeys` (set `false` for password and code only, which also works without a host name), `rpId`, `allowedHosts`, `session` (`idleMinutes`, `absoluteDays`, `stepUpMinutes`) and `lockout` (`maxFailures`, `baseSeconds`, `maxMinutes`). Without `tls` the service speaks plain http (fine on `localhost`, not for passkeys elsewhere).

## Models

The **Models** tab (shown when the `models` block is in the config) downloads models from Hugging Face, lists and deletes the files
of both stores, and edits the llama.cpp presets.

![Downloading a model](docs/screenshots/models-download.png)

![Installed models](docs/screenshots/models-installed.png)

![llama.cpp presets](docs/screenshots/models-presets.png)

- **Downloads** go from `huggingface.co` into a store (the llama.cpp GGUF folder or a ComfyUI model type folder). They are queued (one at a time),
  resumable (a `.part` file is kept and continued with a Range request), checked against the sha256 Hugging Face publishes, and refused when
  the disk would drop below a reserve (`minFreeGiB`, default 20).
  - **Pause / Resume** keeps the `.part` file. **Run next**, **↑** and **↓** reorder the waiting downloads (a split model moves as one).
  - **Verify** (installed files) re-hashes a file in the background and compares it with the sha256 Hugging Face publishes, for a download that looked fine but loads badly. You name the repo (prefilled for files downloaded since the last restart); only LFS files have a published sha256. `POST /api/models/verify`, `GET /api/models/verify`, MCP `verify_model` / `get_verifications`. Results are kept in memory (last 20 jobs).
  - **Speed limit** (MiB/s, all downloads together) keeps a big download from saturating the Wi-Fi. It applies at once and is remembered in
    `downloads.json` next to the backup folder (`download.stateFile` moves it); `download.speedLimitMiBps` sets the first value.
  - **Notifications**: set `DOWNLOAD_WEBHOOK_URL` (an https URL; it is a secret, so it lives in the environment, not in `config.json`) and ai-switch POSTs JSON when a download finishes or fails, once per download (a split model counts once, with the total size). Cancel and pause stay quiet. The body has `event` (`download.done` / `download.failed`), `title`, `text` and `content` (the same message, so Slack and Discord incoming webhooks work as they are) and a `download` object; with ntfy or Home Assistant use the JSON endpoint. `DOWNLOAD_WEBHOOK_AUTH` adds an `Authorization` header value (for example `Bearer ...`). Optional `models.download.notify` renames the variables (`urlEnv`, `authEnv`) and sets a `label` shown as `[label]` in the message. Redirects are refused and a failing webhook is ignored (it never delays downloads).
  - **After a restart** of ai-switch (or its container) every unfinished download is listed again as *paused, interrupted by a restart* with its
    size on disk; Resume continues it with a Range request. This works through a small `<file>.part.json` note next to each `.part` file;
    partial files without a note (older ones) only show under Installed. Nothing resumes by itself.
- **Browse Hugging Face** in the Download section: search repos (GGUF only by default, most downloaded first), open one to see its files with quant
  and size, and press Download. A split model (`name-00001-of-00003.gguf`) is one entry and one download card: all parts are fetched into the same
  folder, in order, and cancelled together; if one part fails the rest are dropped. Asking for any part by hand (form, API or MCP) does the same,
  and parts already on disk are skipped, so this also completes a half-downloaded split model. A preset whose split model misses a part shows
  a problem naming the missing parts. API: `GET /api/models/hf/search?q=`, `GET /api/models/hf/files?repo=&store=`.
- **Installed** shows every model file with its size, the presets that use it, unfinished downloads and Hugging Face cache links. Deleting
  takes two clicks, and a model that a preset still uses needs "Delete anyway". Deleting a cache link also removes the blob it points to,
  unless another link still uses it.
- **Presets** edit `models.ini` for llama.cpp: the `[*]` defaults and one section per model, with a list of problems (for example a model
  file that does not exist). Saving keeps every comment and every line you did not touch, writes a backup first, and can restart llama.cpp
  (only if it is running) so the change applies.

### Setup

Add the `models` block to `config.json` (see `config/config.json`) and mount the folders into the ai-switch container. `scripts/deploy.sh`
does the mounts for you when the paths exist on the server (`MODELS_DIR`, `COMFY_MODELS_DIR`, `PRESETS_FILE`).

- **Permissions:** ai-switch runs as an unprivileged user, so the model folders and the preset file must be writable by that user.
  Folders created by a root container (such as the Hugging Face cache) are not, for example
  `docker run --rm -v /srv/ai/models:/m -v /srv/ai/models.ini:/f python:3.12-slim sh -c "chown -R -h 1000:1000 /m && chown 1000:1000 /f"`.
  Without it the tab still lists everything, but downloads, deletes and preset saves report why they cannot write.
- **The preset file is a single-file bind mount** into the llama container, so ai-switch edits it in place (same inode) instead of replacing it.
  Backups go to `backupDir`, the newest `keepBackups` are kept.
- **Gated repos** need a token: add `HF_TOKEN=hf_...` to `~/ai-switch/.env` and restart the container. The token is only sent to `huggingface.co`
  and never shown in the UI or the API.
- Preset model paths are paths inside the llama container, so they must start with `containerPrefix` (default `/models`).

### API

| Request | What it does |
|---|---|
| `GET /api/models` | Stores with their files, free space, downloads and whether presets are editable |
| `POST /api/models/downloads` | `{"store": "comfy", "folder": "loras", "repo": "owner/name", "file": "x.safetensors", "revision": "main"}`, answers 202 with the job |
| `GET /api/models/downloads` | Progress, speed, ETA, errors |
| `DELETE /api/models/downloads/:id[?discard=true]` | Cancel (the partial file stays, unless `discard`) or dismiss a finished one |
| `DELETE /api/models/files?store=&path=[&force=true]` | Delete a model file; 409 while a preset uses it |
| `GET /api/models/presets` | Defaults, presets with problems, the model paths to choose from |
| `POST /api/models/presets` | `{"name": "x", "entries": {"model": "/models/..."}, "restart": false}` |
| `PUT /api/models/presets/:name` | `{"entries": {...}, "restart": true}` replaces the keys of a preset (`*` edits the defaults) |
| `DELETE /api/models/presets/:name[?restart=true]` | Remove a preset (the model file stays) |
| `POST /api/models/presets/:name/bench` | Start a tokens-per-second benchmark in the background (202). Needs llama.cpp running; permission `services.control`, no step-up |
| `POST /api/models/presets/:name/load` | Make llama.cpp serve a preset: switches to the llama mode when it is off (stops ComfyUI), otherwise restarts llama.cpp (`?restart=false` keeps it), waits until it is ready, asks the router to load the preset and answers with `loaded` (id, context size, whether the size came from the server or the preset). Refuses a preset with problems (409). Can take minutes; permission `services.control` |
| `GET /api/models/info?store=&path=[&ctx=]` | Reads the header of a `.gguf` file (architecture, parameters, quantisation, trained context) and estimates the memory needed (weights + KV cache + overhead) against the GPU memory: `fit.verdict` is `fits`, `fits-when-free` (stop other GPU services first) or `too-big`. Split models are added up. An estimate, not a guarantee; permission `models.read` |
| `GET /api/models/presets/:name/fit` | Same for the model of a preset, using its `c` and `cache-type-k/v` (`error` instead of a verdict when the model is missing). The Models tab shows it as a badge and asks "Load anyway" for `too-big`; permission `presets.read` |
| `GET /api/models/loaded` | What llama.cpp has in memory now (router `/models` and `/props`, or a single-model server) with context sizes |
| `GET /api/models/bench` | Results per preset (newest first, up to 10, with the settings and quantisation measured) and the running or last job |

MCP tools: `list_models`, `search_huggingface`, `list_repo_files`, `download_model`, `get_downloads`, `pause_download`, `resume_download`, `move_download`, `set_download_speed_limit`, `cancel_download`, `delete_model`, `verify_model`, `get_verifications`, `get_presets`, `get_loaded_model`, `inspect_model`, `load_preset`, `get_benchmarks`, `benchmark_preset`, `save_preset`, `create_preset`, `remove_preset`.

**Benchmark.** Each preset card has a Benchmark button. It sends the same fixed prompt (about 90 tokens, 128 generated, temperature 0, prompt cache off) to
llama.cpp with the preset name as `model`, once as a discarded warm-up (this loads the model, so it can take minutes) and three times measured, and stores the
mean prompt and generation speed from llama.cpp's own `timings`. Results live in `bench.json` next to the preset backups (override with `models.presets.benchFile`),
are marked "preset changed since" when the preset's settings differ from the measured ones, and are dropped when the preset is removed. With two or more measured
presets a comparison table shows quant, context size and speed side by side.

### What it will not do

Downloads go only to the configured folders, only from the allow-listed hosts (every redirect hop is checked, the token never follows a
redirect), only for the configured file extensions, and never overwrite an existing file. Paths are validated against traversal and symlinks
that leave the store. Preset keys, names and values are validated, so a value can never inject another section.

## Memory

The three bars in the UI come from `/proc/meminfo` and `/sys/class/drm/card0/device/mem_info_*` (so the GPU must be `card0`;
a missing file simply hides its bar).

| Bar | Meaning |
|---|---|
| System RAM | What Linux can use for programs and the page cache |
| GPU VRAM (reserved) | Memory carved out for the GPU in the BIOS ("UMA frame buffer"). Only the GPU can use it |
| GPU shared memory (GTT) | System RAM the GPU is allowed to map. It is the same physical memory as System RAM, not an extra pool |

On unified-memory APUs (for example AMD Strix Halo) the GPU and CPU share one pool of physical RAM, and the BIOS decides how much
is reserved for the GPU. That matters for large models: **a model is read into system RAM before it reaches the GPU**, so with a
big reservation (say 96 of 128 GB) a 40 GB model can be killed by the kernel's out-of-memory handler even though the GPU has room.
It then shows up as the container dying and "Connection reset by peer" from ComfyUI.

The usual fix is the opposite split:

1. In the BIOS, set the dedicated GPU memory (UMA frame buffer) to the minimum.
2. Let the GPU borrow system RAM through GTT with kernel boot parameters, for example for about 110 GiB:

   ```
   amdgpu.gttsize=112640 ttm.pages_limit=28835840
   ```

   `gttsize` is in MiB and `pages_limit` in 4 KiB pages (`GiB * 1024` and `GiB * 262144`). Leave headroom for the OS: the GPU
   and the system compete for the same RAM. The parameter names and defaults depend on the kernel version, so check its documentation.
3. Verify after the reboot: `MemTotal` is close to the full RAM, `mem_info_vram_total` is small, and `mem_info_gtt_total`
   matches the limit you set. `cat /sys/module/ttm/parameters/pages_limit` shows the active page limit.

Until then, prefer quantised models (for example GGUF) that fit in the system RAM, and keep one service running at a time.

## Config (`~/ai-switch/config.json` on the server, mounted read-only)

Only containers listed here can be touched, and only start/stop/restart/logs. Modes say what to stop and start. The optional `models` block turns on the [Models](#models) tab (stores, preset file, download rules).
Edit the file, then `docker restart ai-switch`.

```json
{
  "containers": [{ "name": "comfy", "label": "ComfyUI", "description": "...", "url": "http://...", "healthUrl": "http://127.0.0.1:8188/system_stats" }],
  "modes": { "comfy": { "label": "ComfyUI", "start": ["comfy"], "stop": ["llama"] } }
}
```

`healthUrl` is probed from inside the container (it runs with `--network host`), so use `127.0.0.1`.

## Deploy

```bash
DEPLOY_HOST=user@<server> [SSH_KEY=...] [KNOWN_HOSTS=...] scripts/deploy.sh
```

Uploads the source, builds the image on the server, creates `.env` with a random token on first run, keeps an existing
`config.json`, and (re)starts the container: non-root, read-only filesystem, all capabilities dropped, Docker socket
mounted with the socket's group id, `--restart unless-stopped`. `TLS_DIR=./tls` installs the certificate from `scripts/make-ca.sh`
(see [HTTPS](#https-and-the-private-ca)); the data folder (`~/ai-switch/data`: accounts, master key, TLS key) is handed to the service user.

## Develop

```bash
pnpm install
pnpm test        # vitest: unit + HTTP + MCP end-to-end (fake Docker socket)
pnpm typecheck
AI_SWITCH_TOKEN=dev-token-0123456789 AI_SWITCH_CONFIG=config/config.json pnpm dev
pnpm demo        # same UI with simulated containers, no Docker needed (token demo-token-0123456789, port 8799)
DEMO_AUTH=1 pnpm demo   # ... with accounts: prints a setup link for the first administrator (http://localhost only)
pnpm build && NODE_PATH=$(npm root -g) CHROMIUM_PATH=/usr/bin/chromium node scripts/e2e-auth.mjs
                 # browser test of sign-in, passkeys (virtual authenticator), tokens, OAuth consent and a11y; needs Playwright, axe-core
```

The `auth-*` screenshots come from the same run: `E2E_DOCS_DIR=docs/screenshots node scripts/e2e-auth.mjs`.

Logo (`docs/logo.svg`), banner, social preview and the screenshots above are generated from the demo server:

```bash
NODE_PATH=$(npm root -g) CHROMIUM_PATH=/usr/bin/chromium pnpm docs:assets   # needs Playwright and Chromium
```

`docs/social-preview.png` (1280x640) can be uploaded under the repo's Settings, Social preview.

pnpm 12 needs `allowBuilds` (see `pnpm-workspace.yaml`) for esbuild.

## Security notes

- Whoever can sign in as an operator or admin can stop and start the listed containers. The Docker socket is root-equivalent, which is why the
  service exposes only fixed operations on names from the config and never passes user input to Docker beyond a validated name.
- Without `auth.tls` the service speaks plain HTTP and credentials travel in the clear: keep that to `localhost` or a trusted LAN. With accounts configured, use https (see [HTTPS](#https-and-the-private-ca)); the service is meant for a home or office LAN, not the open internet.
- Failed credentials are rate limited per address (10 per minute), accounts lock after repeated wrong guesses, and every sign-in, denial and change is in the [audit log](#audit-log).
- The accounts database, its master key (which encrypts the one-time-code secrets) and the TLS key live in `/data`, readable only by the service user. Back up the master key with the database: without it the one-time-code secrets cannot be read.
- The service can write to the model folders and the preset file, and download from Hugging Face on request. Downloads are limited to allow-listed hosts and folders (see [Models](#models)), but a token holder can still fill the disk up to the `minFreeGiB` reserve.
- Both managed containers have `--restart unless-stopped`: after a reboot Docker may start both. Run
  `docker update --restart=no comfy llama` if you want ai-switch to be the only thing that decides.
