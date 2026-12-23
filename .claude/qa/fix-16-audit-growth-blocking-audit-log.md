# QA: audit log growth and non-blocking verify/export (#16)

- Branch: `fix/16-audit-growth-blocking` against `main` (merge base `8538346`, head `e2ac886`)
- Date: 2026-12-23
- Summary of changes: repeated denials back off from 10 s to 1 h and report `repeats`; OAuth token failures are throttled; verify yields between pages; export is streamed without the 100,000 cap; abandoned exports are recorded.

## Environment
The production entry points (`dist/index.js`, `dist/cli.js`) on 127.0.0.1:18790, temporary data dir, origin http://localhost:18790, passkeys off, no Docker socket, 200,000 seeded events. Node 26.10.0, /usr/bin/chromium with playwright-core.

## Coverage
| Changed file | Test cases |
|---|---|
| `src/auth/audit.ts` | TC-01, 05, 07, 09, 12 |
| `src/app.ts` | TC-01, 04-08, 10, 11 |
| `src/auth/oauth.ts` | TC-03 (refresh reuse: unit tests only) |
| `src/auth/accounts.ts` | TC-02 |
| `src/auth/passkeys.ts` | not covered here (passkeys off); e2e-auth ran the passkey sign-in flows before the key change |
| `README.md` | docs only |

## Test cases

### TC-01 Stale token backs off
- Type: API
- Covers: src/auth/audit.ts createThrottle
- Steps: 13 requests with a dead bearer token, one every 7 s, from 127.0.0.2
- Expected: rows at about 0/14/35/77 s with repeats 0,1,2,5
- Result: PASS
- Evidence: 4 rows at +0,14,35,77 s, repeats 0,1,2,5; script output

### TC-02 Guesses at real accounts are not hidden
- Type: API
- Covers: src/auth/accounts.ts noteFailure
- Steps: POST /auth/password as nobody1, nobody2, qaadmin, qaadmin, qaviewer from one address
- Expected: rows for nobody1, qaadmin, qaviewer
- Result: PASS
- Evidence: as expected; script output

### TC-03 OAuth bad codes are throttled
- Type: API
- Covers: src/auth/oauth.ts token
- Steps: 12 token requests with a bad code
- Expected: 400 then 429; one oauth.token_failed row
- Result: PASS
- Evidence: 400..429, 1 row; script output

### TC-04 Verify and export need an admin
- Type: API
- Covers: src/app.ts audit routes
- Steps: anonymous and viewer call both
- Expected: 401 / 403
- Result: PASS
- Evidence: 401,403,401,403; script output

### TC-05 Full JSON and CSV export of 200k events
- Type: API
- Covers: src/app.ts export
- Steps: download both formats
- Expected: all events, ends at the reported head, right headers
- Result: PASS
- Evidence: 200020 JSON events = head count; 200021 CSV rows; script output

### TC-06 Export with a filter that matches nothing
- Type: API
- Covers: src/app.ts export
- Steps: ?actor=nobody-at-all
- Expected: valid JSON, no events
- Result: PASS
- Evidence: as expected; script output

### TC-07 Service stays responsive
- Type: API
- Covers: audit.ts pages / verifySteps
- Steps: poll /healthz during verify and both exports, 200k events
- Expected: verify ok; no probe slower than 500 ms
- Result: PASS
- Evidence: verify ok in 3.0 s; slowest probe 29 ms (verify), 20 ms (JSON), 14 ms (CSV); script output

### TC-08 Abandoned export is recorded
- Type: API
- Covers: src/app.ts close listener
- Steps: drop the connection after the first chunk
- Expected: one audit.export row with aborted: true
- Result: PASS
- Evidence: as expected; script output

### TC-09 CLI audit-verify
- Type: CLI
- Covers: audit.ts verify
- Steps: cli.js audit-verify on the same database
- Expected: ok
- Result: PASS
- Evidence: ok: 200026 events; script output

### TC-10 Bad format and HEAD
- Type: API
- Covers: src/app.ts export
- Steps: ?format=xml; HEAD
- Expected: 400; 200 with empty body
- Result: PASS
- Evidence: as expected; script output

### TC-11 Audit tab: verify and export buttons
- Type: UI
- Covers: public/admin.js (unchanged) against new responses
- Steps: sign in, Verify the chain, Export CSV, Export JSON
- Expected: intact badge; two downloads; JSON parses; no errors from audit calls
- Result: PASS
- Evidence: intact, 200028 events, both downloaded. Only browser error: GET /api/status 500, because this setup has no Docker socket (not an audit call); `.claude/tmp/fix-16-audit-growth-blocking-audit-log/TC-11-audit-verified.png`

### TC-12 Tampering is still reported
- Type: UI
- Covers: audit.ts verifySteps
- Steps: edit row 150000 in the database, Verify again
- Expected: broken at event 150000
- Result: PASS
- Evidence: as expected; `.claude/tmp/fix-16-audit-growth-blocking-audit-log/TC-12-audit-tampered.png`

## Results
| TC | Title | Result |
|---|---|---|
| 01 | Stale token backs off | PASS |
| 02 | Guesses at real accounts are not hidden | PASS |
| 03 | OAuth bad codes are throttled | PASS |
| 04 | Verify and export need an admin | PASS |
| 05 | Full JSON and CSV export of 200k events | PASS |
| 06 | Export with a filter that matches nothing | PASS |
| 07 | Service stays responsive | PASS |
| 08 | Abandoned export is recorded | PASS |
| 09 | CLI audit-verify | PASS |
| 10 | Bad format and HEAD | PASS |
| 11 | Audit tab: verify and export buttons | PASS |
| 12 | Tampering is still reported | PASS |

12 passed, 0 failed. Not covered: the real box, passkey failure throttling, the 1 h ceiling in real time (unit test with a fake clock).
