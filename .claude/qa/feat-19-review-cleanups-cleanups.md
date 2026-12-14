# QA feat/19-review-cleanups
- Unit/HTTP: 699 pass, tsc clean.
- e2e (scripts/e2e-auth.mjs, real Chromium): 48/48 pass, covers Account + Users tabs (shared say/act helpers), consent, axe.
- Not covered: CLI list-users on a real DB (unit test only).
