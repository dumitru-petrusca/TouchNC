# TouchNC: agent rules

## Always keep `spec/` in sync with the code

`spec/index.md` and the files listed in its `## Files` section are the source of truth for TouchNC,
written in Format 7 (run `specc explain <rule>`, e.g. `specc explain S62`, for any format rule). Every
new feature, bug fix, or change that affects machine control, safety locks, UI, G-code preview,
probing, conversational ops, file handling, configuration, or messages must update the spec **in the
same change**, without being asked. Do not leave it for later. For ambiguous or safety-critical
changes, update the spec and align with the user *before* implementing.

## Using `specc`

Validate and query `spec/` with `specc` (`specc` on `PATH` or
`node ../spec-format/specc/dist/src/cli.js`). Every command supports `--format json`.

- **Before editing:**
  - `specc context <ids or words>` — load the rules, examples, Defs/State, all Invariants, citing Flows, and referenced Messages/Contracts/Baselines in one call.
  - `specc impact <files>` — find rules and flows covered by tests for the source files you will edit.
  - `specc trace <id>` — inspect everything an item references and everything that cites it.
  - `specc questions [--ids <ids>]` — check `spec/decisions.md` open questions before making a decision.
- **While editing:**
  - `specc next R` (or `E`, `F`, `I`, `U`, `M`, `D`, `Q`, …) — get the next free ID across all spec files; never renumber, reuse, or delete IDs.
  - `specc add <prefix> --after <id> [--planned] <text>` — insert a new item safely after validation.
  - `specc rename-def <old> <new>` — rename a `{Def}` or `{state}` across all spec files.
  - `specc tombstone <id> [--by <id>]` — retire a removed item and list references to fix by hand.
  - `specc fmt` — format all spec files (100-column wrap, 2-space nesting, compact tables).
- **Before finishing:**
  - `specc check --changed` — fast check on modified items and their neighbours.
  - `specc check` — full spec + test-citation validation (must exit `0` with zero errors).
  - `specc untested --changed` / `specc coverage` — verify new or changed rules are cited by tests.
  - `specc report` — generate the `[S56]` change-report line.

## Updating the spec

- **Behavior:** add or edit `[R<n>]` rules in the right file and group using `specc next R` / `specc add`. Keep each rule testable, present-tense, and concise (≤ 6 lines of prose; no "should", "correctly", "properly", "fast", or "user-friendly"). Include an `Otherwise:` rule for groups taking input (`S62`) and `Timing:`/`Order:`/`Overlap:`/`Failure:` lines for I/O rules (`S63`).
- **Examples:** nest an `[E<n>]` example directly under the rule it verifies with concrete values tests can check (e.g. `- [E30] ([R92]): …`).
- **Surfaces, Flows, Messages, Contracts & Decisions:** update `Surfaces` `Does` columns for every rule referencing a `[U<n>]`, update `Flows` when an end-to-end journey changes, quote fixed UI wording in `spec/messages.md` (`[M<n>]`), and record architectural choices in `spec/decisions.md` (`[D<n>]`).
- **Check the whole spec, not just the new rule:** run `specc trace <id>` and update `spec/index.md` (`Defs`, `State`, `Invariants`, `Exclusions`, `Meta`) and any cross-referenced rules. Fix contradictions instead of adding exceptions.
- **No guessing:** if the code and the spec disagree, or the spec doesn't cover a decision, record a `[Q<n>]` entry in `spec/decisions.md` (`specc next Q`) and flag it to the user instead of guessing.
- **Never weaken tests or regenerate baselines to pass:** if a test or baseline disagrees with the spec, flag it; only update a baseline (`specc baseline update <id> <file> --reason "<why>"`) when the output is intentionally changing.

## Reference screenshots (`[B10]`–`[B14]`)

The five main UI screens have reference PNG baselines in `spec/ref/` (`[B10]` `Manual`, `[B11]` `Program`, `[B12]` `Tools`, `[B13]` DRO `Numpad`, `[B14]` `Settings`).

- **Check for visual regressions** after building (`npx gulp package`):
  ```bash
  npm run capture:baselines -- --only B10,B11    # writes to .tmp-baselines/ (omit --only for all 5)
  specc baseline check B10 .tmp-baselines/screen-manual.png
  ```
- **When a feature intentionally changes a screen's appearance:**
  1. Build the UI (`npx gulp package`) and capture only the affected screen(s) with `npm run capture:baselines -- --only <ids>`.
  2. Visually review the captured PNG(s) in `.tmp-baselines/`.
  3. Update each intentionally changed baseline with `specc baseline update <id> .tmp-baselines/<file>.png --reason "<why the screen changed>"` (which replaces `spec/ref/<file>.png` and records `Updated:` in `spec/baselines.md`).
  4. Delete `.tmp-baselines/` when finished. Do **not** regenerate screenshots to silence an accidental layout regression.

## Testing

- Label new or modified tests with the bracketed spec IDs they verify, most specific first (e.g.
  `test('[E9] [R29] unlock blocked when E-Stop pin is active', …)`).
- Run the relevant test suites alongside `specc check`:
  - `npm test` (Jest unit tests)
  - `npm run test:e2e` (Playwright E2E tests against `fluidnc-web-sim.py`)
  - `npm run test:sim` (Python simulator unit tests)
- Never commit `test_files/mill/localfs/touchnc.json` unless you intentionally changed default fixture preferences.

## Reporting back

End every change report with the `[S56]` summary line (from `specc report`), e.g.:

> Spec: added [R92], [E30]; changed [R25]; removed none. Open questions raised: none.
