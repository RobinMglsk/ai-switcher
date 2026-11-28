# QA feat/IMP-load-model (PR #7)
Run against `pnpm demo` with headless chromium (/workspace/qa-load/shot.mjs) and curl.
- PASS banner says llama is not running before the load
- PASS Load on a preset: switches mode, message "gpt-oss-20b loaded, context 32,768 tokens", banner + badge update
- PASS unknown preset -> 404
- PASS no page errors
Unit/API: test/models/load.test.ts (8 cases: switch, restart, keep, fallbacks, single server, 409/404/502, background load, one at a time).
Result: 4 pass, 0 fail. Not covered: real llama.cpp router.
