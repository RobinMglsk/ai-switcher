# QA: status history chart

- Branch: `feat/13-status-history` against `main` (merge base `279d277`, head `a4adba8`)
- Date: 2026-12-21
- Summary of changes: server-side sampler + in-memory ring buffer (1/min, 24 h), `GET /api/history`, History section on the Services tab (SVG chart, mode-change markers).

## Environment
Demo server (`scripts/demo.ts`, port 8799, seeded with 1400 fake samples), token demo-token-0123456789. node v26.10.0, chromium /usr/bin/chromium, ffmpeg present (no video recorded: static chart). axe-core with bypassCSP (the page CSP blocks inline injection). Backend mocked with page.route only for TC-06 to TC-09.

## Coverage
| Changed file | Test cases |
|---|---|
| `src/history.ts` | TC-01..TC-03 (via API; ring logic covered by unit tests, not re-run) |
| `src/app.ts`, `src/index.ts` | TC-01, TC-02, TC-11 |
| `public/history.js`, `app.js`, `index.html`, `style.css` | TC-04..TC-10 |
| `README.md`, `scripts/demo.ts` | (docs/demo only) |

## Test cases
| TC | Case | Result | Evidence |
|---|---|---|---|
| TC-01 | GET /api/history without token and with a wrong token: 401 | PASS | curl: 401, 401 |
| TC-02 | With token: 200, keys intervalMs, windowMs, ramTotal, vramTotal, gttTotal, samples, changes; sample keys t, mode, ramUsed, vramUsed, gttUsed; changes from/to | PASS | 1399 samples, 2 changes |
| TC-03 | POST /api/history is not a route | PASS | 404 |
| TC-04 | Dark, 1000px: 3 lines, 2 mode markers, 3 legend items, no console errors | PASS | .claude/tmp/feat-13-status-history-history-chart/TC-ui-dark.png |
| TC-05 | Light theme: same, readable colours | PASS | TC-ui-light.png |
| TC-06 | 390px dark and light: no horizontal overflow, chart and legend visible | PASS (S4 note: axis text scales to about 4px, legend text is larger than chart text) | TC-ui-narrow-dark.png, TC-ui-narrow-light.png |
| TC-07 | axe on #history (4 variants): no violations | PASS | axe [] x4 |
| TC-08 | /api/history returns 500: "history not available", rest of page works | PASS | TC-ui-error500.png (2 service cards still rendered) |
| TC-09 | Empty samples: "collecting samples" text | PASS | text observed |
| TC-10 | Null VRAM/GTT, gap in samples, no changes: only RAM in legend, line breaks at gap, no errors | PASS | TC-ui-nulls-gap.png |
| TC-11 | Mode id with HTML (<img onerror>) does not execute or render | PASS | no img, handler not fired |
| TC-12 | Real sampler on the box, restart gap | SKIPPED (no real box; demo seeds fake history) | |

## Results
12 cases: 11 PASS, 0 FAIL, 0 FLAKY, 1 SKIPPED. Not covered: real sampler timing in a running service, keyboard (chart is not interactive), 401 handling in the browser while signed out.
