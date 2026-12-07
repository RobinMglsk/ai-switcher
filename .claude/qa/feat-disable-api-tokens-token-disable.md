# QA: disable API tokens

- Branch: `feat/disable-api-tokens` against `main`, head 0c16607
- Date: 2026-12-07
- Summary: API tokens can be disabled/enabled (migration 7, owner + admin routes, Account tab buttons).

## Environment
Built dist, `scripts/e2e-auth.mjs` (demo server with accounts, headless Chromium + virtual passkey, port 18766). node 26.10. No ffmpeg, no video.

## Coverage
| Changed file | Cases |
|---|---|
| src/auth/db.ts, tokens.ts, routes.ts | TC-01..03 |
| public/account.js | TC-01, TC-02 |
| test/*, README | (not QA) |

## Test cases
- TC-01 UI: create token, click Disable -> row shows "(disabled)", Bearer call gets 401. PASS. Evidence: `.claude/tmp/feat-disable-api-tokens-token-disable/e6-token-disabled.png`
- TC-02 UI: click Enable -> Bearer call returns 200 again. PASS (e2e "E6 enabling it again restores access").
- TC-03 Regression: create/step-up/dismiss/cancel token flow, users, audit, OAuth consent, backup. PASS (48/48 e2e checks).
- TC-04 API: admin route, other-user 404, viewer 403, unauthenticated rejection. SKIPPED as black-box; covered only by HTTP tests (tokens-http, route-permission table).
- TC-05 Narrow viewport / dark mode of the new buttons: NOT RUN (e2e screenshot above is dark only).

## Results
PASS 3, SKIPPED 1, NOT RUN 1. No failures.
