<p align="center">
  <img src="docs/banner.png" alt="AI SWITCH: switch ComfyUI and llama.cpp on one GPU" width="100%">
</p>

Web UI, REST API and MCP server to switch the GPU services on the AI box (for example `ai-box.local`) between
**ComfyUI** and **llama.cpp**. They share one GPU, and on unified-memory machines also the same RAM (see [Memory](#memory)), so the default is "one at a time":
switching stops the other service first, then starts the wanted one and waits until it answers its health check.

- Web UI: `http://<server>:8765/` (asks for the token, stored in the browser's localStorage)
- REST: `http://<server>:8765/api/...`
- MCP: `http://<server>:8765/mcp` (streamable HTTP, stateless)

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
    <td colspan="2"><img src="docs/screenshots/login.png" alt="Token prompt"><br><sub>Everything is behind a bearer token.</sub></td>
  </tr>
</table>

**UI notes**

- Styled after the MGLSK "cyber terminal" look: near-black with one neon accent, square corners, hard shadows, a mono "system voice" and serif section headings, with faint scanlines and grain on the page background.
- The **Dark / Light / Auto** button switches the theme and is remembered in the browser.
- Keyboard friendly (skip link, visible focus ring, `aria-pressed` on the active mode); an automated axe scan (WCAG 2.2 AA) reports no violations in either theme.
- Fonts are bundled in `public/fonts` (Archivo, Instrument Serif, JetBrains Mono) under the SIL Open Font License, so the UI makes no external requests. Their licence texts sit next to the files.


<sub>Screenshots come from the built-in demo server (simulated containers), see <a href="#develop">Develop</a>.</sub>

Everything except `/`, its static assets and `/healthz` needs `Authorization: Bearer <token>`.
The token lives in `~/ai-switch/.env` on the server (`AI_SWITCH_TOKEN`, at least 16 characters; the service refuses to start without one).

## REST

```bash
TOKEN=...; B=http://<server>:8765; H="Authorization: Bearer $TOKEN"

curl -H "$H" $B/api/status                               # containers, ready flags, active mode, RAM/VRAM
curl -H "$H" -X POST "$B/api/mode/llama?wait=true"       # switch; wait=true blocks until ready (timeout=180 s default, max 600)
curl -H "$H" -X POST $B/api/mode/comfy
curl -H "$H" -X POST $B/api/mode/off
curl -H "$H" -X POST $B/api/containers/comfy/restart     # start | stop | restart
curl -H "$H" "$B/api/containers/comfy/logs?tail=100"     # 1..500 lines, ANSI codes stripped
```

Errors are `{"error": "..."}`: 401 bad token, 404 unknown mode/container, 409 another switch is running, 429 too many failed logins, 502 Docker refused.

## MCP

Tools: `get_status`, `switch_mode`, `start_container`, `stop_container`, `restart_container`, `get_logs`.
`switch_mode` waits until the service is ready by default. With the `models` block there are model tools too, see [Models](#models).

Claude Code:

```bash
claude mcp add --transport http ai-switch http://<server>:8765/mcp --header "Authorization: Bearer $TOKEN"
```

Smoke test: `AI_SWITCH_URL=http://<server>:8765/mcp AI_SWITCH_TOKEN=... node scripts/mcp-smoke.mjs`

## Models

The **Models** tab (shown when the `models` block is in the config) downloads models from Hugging Face, lists and deletes the files
of both stores, and edits the llama.cpp presets.

![Downloading a model](docs/screenshots/models-download.png)

![Installed models](docs/screenshots/models-installed.png)

![llama.cpp presets](docs/screenshots/models-presets.png)

- **Downloads** go from `huggingface.co` into a store (the llama.cpp GGUF folder or a ComfyUI model type folder). They are queued (one at a time),
  resumable (a `.part` file is kept and continued with a Range request), checked against the sha256 Hugging Face publishes, and refused when
  the disk would drop below a reserve (`minFreeGiB`, default 20).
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

MCP tools: `list_models`, `download_model`, `get_downloads`, `cancel_download`, `delete_model`, `get_presets`, `save_preset`, `create_preset`, `remove_preset`.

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
mounted with the socket's group id, `--restart unless-stopped`.

## Develop

```bash
pnpm install
pnpm test        # vitest: unit + HTTP + MCP end-to-end (fake Docker socket)
pnpm typecheck
AI_SWITCH_TOKEN=dev-token-0123456789 AI_SWITCH_CONFIG=config/config.json pnpm dev
pnpm demo        # same UI with simulated containers, no Docker needed (token demo-token-0123456789, port 8799)
```

Logo (`docs/logo.svg`), banner, social preview and the screenshots above are generated from the demo server:

```bash
NODE_PATH=$(npm root -g) CHROMIUM_PATH=/usr/bin/chromium pnpm docs:assets   # needs Playwright and Chromium
```

`docs/social-preview.png` (1280x640) can be uploaded under the repo's Settings, Social preview.

pnpm 12 needs `allowBuilds` (see `pnpm-workspace.yaml`) for esbuild.

## Security notes

- Whoever has the token can stop and start the listed containers. The Docker socket is root-equivalent, which is why the
  service exposes only fixed operations on names from the config and never passes user input to Docker beyond a validated name.
- The service speaks plain HTTP. Keep it on the LAN, or put a TLS reverse proxy in front before exposing it further:
  the token travels in the `Authorization` header.
- Failed logins are rate limited per address (10 per minute).
- The service can write to the model folders and the preset file, and download from Hugging Face on request. Downloads are limited to allow-listed hosts and folders (see [Models](#models)), but a token holder can still fill the disk up to the `minFreeGiB` reserve.
- Both managed containers have `--restart unless-stopped`: after a reboot Docker may start both. Run
  `docker update --restart=no comfy llama` if you want ai-switch to be the only thing that decides.
