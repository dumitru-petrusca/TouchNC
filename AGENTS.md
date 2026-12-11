# TouchNC: agent rules

## Living spec (`spec/`)

`spec/index.md` and the files in its `## Files` list are the source of truth for TouchNC
(LiveSpec Format 0.1). **Use the `live-spec` skill** for any change to behaviour, tests or the spec;
it has the workflow, the `specc` commands and the guardrails. Run `specc` as
`python3 ../live-spec/skills/live-spec/scripts/specc.py` (or `specc` on `PATH`).

- Every change that affects machine control, safety locks, UI, G-code preview, probing,
  conversational ops, file handling, configuration or messages updates the spec **in the same
  change**, without being asked.
- For ambiguous or safety-critical changes, update the spec and agree it with the user *before*
  implementing.
- Never guess when the spec and code disagree or a decision is open: raise a `[Q<n>]` in
  `spec/decisions.md` and ask.
- End every change report with an `[S56]` line that you write yourself from what you changed,
  e.g. `Spec: added [R71], [E29]; changed [R40]; removed none. Open questions raised: none.`

## Reference screenshots (`[B10]`–`[B14]`)

The five main UI screens have reference PNG baselines in `spec/ref/` (`[B10]` `Manual`, `[B11]`
`Program`, `[B12]` `Tools`, `[B13]` DRO `Numpad`, `[B14]` `Settings`).

- **Check for visual regressions** after building (`npx gulp package`):
  ```bash
  npm run capture:baselines -- --only B10,B11    # writes to .tmp-baselines/ (omit --only for all 5)
  specc baseline check B10 .tmp-baselines/screen-manual.png
  ```
- **When a feature intentionally changes a screen's appearance:**
  1. Build the UI (`npx gulp package`) and capture only the affected screen(s) with
     `npm run capture:baselines -- --only <ids>`.
  2. Visually review the captured PNG(s) in `.tmp-baselines/`.
  3. Update each intentionally changed baseline with
     `specc baseline update <id> .tmp-baselines/<file>.png --reason "<why the screen changed>"`.
  4. Delete `.tmp-baselines/` when finished. Do **not** regenerate screenshots to silence an
     accidental layout regression.

## Testing

- Label tests with the spec IDs they verify, most specific first (e.g.
  `test('[E9] [R29] unlock blocked when E-Stop pin is active', …)`).
- Run the relevant suites alongside `specc check`:
  - `npm test` (Jest unit tests)
  - `npm run test:e2e` (Playwright E2E tests against `fluidnc-web-sim.py`)
  - `npm run test:sim` (Python simulator unit tests)
- Never commit `test_files/mill/localfs/touchnc.json` unless you intentionally changed default
  fixture preferences.
