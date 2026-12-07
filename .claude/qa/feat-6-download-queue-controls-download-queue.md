# QA: download queue controls

- Branch: `feat/6-download-queue-controls` against `main` (head 32fe506 + review fixes uncommitted at time of run)
- Date: 2026-12-07
- Summary: pause/resume, queue reorder, shared speed limit, restart restore of unfinished downloads (API, MCP, UI on the Models tab).

## Environment
Demo server `scripts/demo.ts` (fake Hugging Face, 600 MiB files at 30 MiB/s, simulated Docker), `DEMO_DATA_DIR=/workspace/qa-dlq/data` for the restart case (demo patched to honour it), PORT 8799, token demo-token-0123456789. node v26.10.0, chromium /usr/bin/chromium, no ffmpeg (no video).

## Coverage
| Changed file | Cases |
|---|---|
| src/models/download.ts | TC-01..TC-06 |
| src/app.ts (routes) | TC-01, TC-02, TC-03, TC-07 |
| src/mcp.ts | not run (no MCP client; covered by unit access tests only) |
| public/models.js, style.css, index.html | TC-08..TC-10 |
| src/config.ts, service.ts, store.ts | TC-05, TC-06 |
| README.md | docs only |

## Test cases
- TC-01 API: start 3 downloads, pause running -> 2nd starts, paused keeps bytes
- TC-02 API: move top/up/down/bottom changes queuePosition; bad `to` -> 400; moving the running one -> 409
- TC-03 API: resume paused -> queued, finishes with Range (206) and verified sha256
- TC-04 API: speed limit 1 MiB/s measured over ~10 s; null lifts it; <16 KiB/s -> 400
- TC-05 Restart: SIGKILL the server mid-download, start again on same data dir -> paused + restored, Resume completes
- TC-06 Restart: a cancelled download is NOT offered again; the limit survives the restart
- TC-07 Auth: no token -> 401 on all new routes; unknown id -> 404
- TC-08 UI: cards show Pause/Resume/Run next/up/down, queue position, paused text; screenshot
- TC-09 UI: restored card text + speed limit form, narrow (400px) and dark
- TC-10 UI: keyboard operation of Pause/Resume, no console errors

## Results
| TC | Result | Evidence |
|---|---|---|
| TC-01 pause/next starts | PASS | a paused at 75 MiB, b started (API) |
| TC-02 move | PASS | top/bottom/up positions, bad `to` 400, running/paused 409 |
| TC-03 resume completes, sha256 verified | PASS | restored job finished, verified true, 629145600 bytes |
| TC-04 limit | PASS | measured 1.03 MiB/s at 1 MiB/s; 30 MiB/s unlimited; 5 B/s -> 400; set via UI (3 MiB/s) too |
| TC-05 restart restore | PASS | SIGKILL mid-download, 4 jobs back as paused+restored with their bytes |
| TC-06 cancelled not offered / limit persists | PASS | |
| TC-07 auth/404 | PASS | all 4 new routes 401 without token, unknown id 404 |
| TC-08 UI states | PASS | `.claude/tmp/feat-6-download-queue-controls-download-queue/TC-08-cards.png`, TC-08-limit.png |
| TC-09 restored text, narrow+dark | PASS | TC-09-restored.png, TC-09-narrow-dark.png (400px, no horizontal overflow) |
| TC-10 keyboard resume | PASS | Enter on focused Resume; TC-10-after-resume.png |

Notes: no page errors or 5xx in any browser script. Not run: MCP tools (no client), axe scan, offline/500 states, video (no ffmpeg), real Docker. An early script run failed only because my test client sent a JSON content-type with an empty body (400 from Fastify, same as other POST routes), not an app bug.
