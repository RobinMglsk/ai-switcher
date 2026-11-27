# ai-switch

Web UI, REST API and MCP server to switch the GPU services on the AI box (for example `ai-box.local`) between
**ComfyUI** and **llama.cpp**. They share one GPU and 31 GB of RAM, so the default is "one at a time":
switching stops the other service first, then starts the wanted one and waits until it answers its health check.

- Web UI: `http://<server>:8765/` (asks for the token, stored in the browser's localStorage)
- REST: `http://<server>:8765/api/...`
- MCP: `http://<server>:8765/mcp` (streamable HTTP, stateless)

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
`switch_mode` waits until the service is ready by default.

Claude Code:

```bash
claude mcp add --transport http ai-switch http://<server>:8765/mcp --header "Authorization: Bearer $TOKEN"
```

Smoke test: `AI_SWITCH_URL=http://<server>:8765/mcp AI_SWITCH_TOKEN=... node scripts/mcp-smoke.mjs`

## Config (`~/ai-switch/config.json` on the server, mounted read-only)

Only containers listed here can be touched, and only start/stop/restart/logs. Modes say what to stop and start.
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
```

pnpm 12 needs `allowBuilds` (see `pnpm-workspace.yaml`) for esbuild.

## Security notes

- Whoever has the token can stop and start the listed containers. The Docker socket is root-equivalent, which is why the
  service exposes only fixed operations on names from the config and never passes user input to Docker beyond a validated name.
- The service speaks plain HTTP. Keep it on the LAN, or put a TLS reverse proxy in front before exposing it further:
  the token travels in the `Authorization` header.
- Failed logins are rate limited per address (10 per minute).
- Both managed containers have `--restart unless-stopped`: after a reboot Docker may start both. Run
  `docker update --restart=no comfy llama` if you want ai-switch to be the only thing that decides.
