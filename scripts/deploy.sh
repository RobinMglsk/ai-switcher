#!/usr/bin/env bash
# Build ai-switch on the GPU server and (re)start it as a container.
# Usage: DEPLOY_HOST=user@ai-box.local [SSH_KEY=~/.ssh/id] [PORT=8765] scripts/deploy.sh
# HTTPS: TLS_DIR=./tls (from scripts/make-ca.sh) copies server.crt and server.key to data/tls on the server.
# Model management mounts (each is added only if the path exists on the server; override with env vars):
#   MODELS_DIR=/srv/ai/models  COMFY_MODELS_DIR=\$HOME/comfy-models  PRESETS_FILE=/srv/ai/models.ini
set -euo pipefail

HOST="${DEPLOY_HOST:?set DEPLOY_HOST, e.g. user@ai-box.local}"
PORT="${PORT:-8765}"
REMOTE_DIR="${REMOTE_DIR:-ai-switch}" # relative to the remote home
SSH_OPTS=(-o BatchMode=yes ${SSH_KEY:+-i "$SSH_KEY"} ${KNOWN_HOSTS:+-o UserKnownHostsFile="$KNOWN_HOSTS"})
ssh_() { ssh "${SSH_OPTS[@]}" "$HOST" "$@"; }

cd "$(dirname "$0")/.."

echo "==> uploading source"
ssh_ "mkdir -p $REMOTE_DIR/src"
tar --exclude=node_modules --exclude=dist --exclude=.env --exclude=test -czf - \
  package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json src public config Dockerfile .dockerignore \
  | ssh_ "tar -xzf - -C $REMOTE_DIR/src"
# config is only seeded; edits on the server are kept
scp "${SSH_OPTS[@]}" -q -o StrictHostKeyChecking=accept-new config/config.json "$HOST:$REMOTE_DIR/config.json.new"
ssh_ "cd $REMOTE_DIR && { [ -f config.json ] && rm config.json.new || mv config.json.new config.json; }"

ssh_ "mkdir -p $REMOTE_DIR/tls-staging"
if [ -n "${TLS_DIR:-}" ]; then
  [ -f "$TLS_DIR/server.crt" ] && [ -f "$TLS_DIR/server.key" ] || { echo "TLS_DIR must hold server.crt and server.key (see scripts/make-ca.sh)" >&2; exit 1; }
  echo "==> uploading the TLS certificate"
  scp "${SSH_OPTS[@]}" -q "$TLS_DIR/server.crt" "$TLS_DIR/server.key" "$HOST:$REMOTE_DIR/tls-staging/"
fi

echo "==> token"
ssh_ "cd $REMOTE_DIR && [ -f .env ] || { umask 077; echo AI_SWITCH_TOKEN=\$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n') > .env; echo created .env; }"

echo "==> building image"
ssh_ "cd $REMOTE_DIR/src && docker build -t ai-switch:latest ." | tail -5

# The service runs as the "node" user (uid 1000) whatever user owns the folder on the server: one throwaway root container
# puts the data folder (accounts database, master key, TLS key) in its hands and installs an uploaded certificate.
echo "==> preparing the data folder"
ssh_ "cd $REMOTE_DIR && mkdir -p data/backups && docker run --rm --user 0 --entrypoint sh -v \"\$PWD/data:/data\" -v \"\$PWD/tls-staging:/staging:ro\" ai-switch:latest -c 'mkdir -p /data/tls && if [ -f /staging/server.key ]; then cp /staging/server.crt /staging/server.key /data/tls/; fi; chmod 700 /data/tls; chmod 600 /data/tls/server.key 2>/dev/null || true; chown -R 1000:1000 /data' && rm -rf tls-staging"

echo "==> (re)starting container"
DOCKER_GID="$(ssh_ "stat -c %g /var/run/docker.sock")"
ssh_ bash -s <<REMOTE
set -euo pipefail
docker rm -f ai-switch >/dev/null 2>&1 || true
cd "\$HOME/$REMOTE_DIR"
mkdir -p data/backups
MODELS_DIR="${MODELS_DIR:-/srv/ai/models}"
COMFY_MODELS_DIR="${COMFY_MODELS_DIR:-\$HOME/comfy-models}"
PRESETS_FILE="${PRESETS_FILE:-/srv/ai/models.ini}"
MOUNTS=(-v "\$PWD/data:/data")
[ -d "\$MODELS_DIR" ] && MOUNTS+=(-v "\$MODELS_DIR:/models")
[ -d "\$COMFY_MODELS_DIR" ] && MOUNTS+=(-v "\$COMFY_MODELS_DIR:/comfy-models")
[ -f "\$PRESETS_FILE" ] && MOUNTS+=(-v "\$PRESETS_FILE:/config/models.ini")  # a single file: ai-switch edits it in place
docker run -d --name ai-switch --restart unless-stopped \\
  --network host --env-file .env -e PORT=$PORT -e AI_SWITCH_CONFIG=/app/config/config.json \\
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \\
  --group-add $DOCKER_GID \\
  -v /var/run/docker.sock:/var/run/docker.sock \\
  -v "\$PWD/config.json:/app/config/config.json:ro" \\
  "\${MOUNTS[@]}" \\
  ai-switch:latest
REMOTE

sleep 3
ssh_ "curl -fsSk https://127.0.0.1:$PORT/healthz || curl -fsS http://127.0.0.1:$PORT/healthz" && echo
echo "==> done. With an \"auth\" block in $REMOTE_DIR/config.json (README, Accounts), create the first administrator with:"
echo "    ssh $HOST 'docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js setup'"
echo "    (the shared token in $REMOTE_DIR/.env keeps working until that administrator has enrolled; without an auth block it is the only credential)"
