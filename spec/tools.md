# Tools

## Surfaces
### Tool table and probing
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U36] | Tools tab | `#Tools` | [R58] |
| [U37] | Tool slot list | `#tools-list` | [R58], [R59], [R61.1] |
| [U38] | Tool name input | `#tool-1-name` | [R60] |
| [U39] | Clear tool button | `Clear` | [R60] |
| [U40] | Use program tools button | `#tools-use-program` | [R61], [R61.1] |
| [U41] | Measure tool button | `#tools-measure` | [R62], [R63], [R64], [R65] |

## Behavior
### Tool table management
- [R58] Opening [U36] (Mill only, locked while {ProgramLocked}, [I1]) sends `$TT` (+ `?`) ([C2]) to
  refresh {tools}. [U37] renders 15 fixed slots (`T1`–`T15`) showing tool number, name (or muted
  `empty`), badges (`reference` on `T1`, `loaded` on `{modal}.tool`, `in program` or warning
  `in program · not measured` when {loadedProgram} uses `> 1` tool and the slot is unmeasured), and
  Z offset (`—` if unmeasured, `0.00`/`0.000` on `T1`, signed `+/-` in active units on `T2`–`T15`).
  Timing: fetched on every Tools tab selection.
  Order: `[TOOLS:...]` and `[TOOL:...]` WebSocket lines update {tools} in order.
  Overlap: disabled while {ProgramLocked}.
  Failure: controller `error:` is logged; existing in-memory slots stay visible.
- [R59] Clicking an inactive row in [U37] while {machineState} is `Idle` selects that slot and sends
  `T<n>` (+ `?`) followed by `$G` (+ `?`) ([C1]); no `M6` is sent.
  Timing: two queued commands (`T<n>`, `$G`).
  Order: `T<n>` completes before `$G`.
  Overlap: ignored while not `Idle` or when clicking the already-loaded tool.
  Failure: controller `error:` is logged to {messagesLog}.
- [R60] Editing [U38] sanitizes `[,;&#]` to spaces, truncates to 31 characters (empty falls back to
  `--`), and sends `$T<n>=<cleanName>,<offset>` ([C2]). Tapping [U39] prompts with a confirmation
  dialog; confirming removes `n` from `localStorage['touchnc.tools.measured']` and sends
  `$T<n>=--,0` ([C2]). Manual Z-offset editing is not provided; offsets are only set by measuring.
  Timing: queued command (+ `?`).
  Order: confirmation before `$T<n>=--,0`.
  Overlap: disabled while {ProgramLocked}.
  Failure: cancelling [U39] sends nothing; controller `error:` is logged.
  - [E20] ([R60]): entering `1/4" flat, 3fl` in `#tool-2-name` → sanitized to `1/4" flat  3fl` and
    sent as `$T2=1/4" flat  3fl,<offset>`.
- [R61] [U40] is enabled when {loadedProgram} defines at least one tool. Tapping it prompts with a
  confirmation dialog; confirming clears `localStorage['touchnc.tools.measured']` and writes all 15
  slots (`$T1=...` through `$T15=...`) with program tool descriptions (or `<diameter> mm <shape>`)
  and offset `0` ([C2]).
  Timing: queues 15 `$T<n>=` commands sequentially ([R8]).
  Order: confirmation → clear measured set → write slots `1`..`15`.
  Overlap: disabled while {ProgramLocked}; throws if queue depth exceeds 20 ([R8]).
  Failure: cancelling confirmation makes no changes.
- [R61.1] Otherwise: while {ProgramLocked}, [U37]–[U40] are disabled; clicking the already-loaded
  tool row or an inactive row while not `Idle` sends no `T<n>` command.

### Z tool-length measurement
- [R62] The side panel selects the measurement method (`Probe` or `Manual`, stored in {preferences}
  `type`) and edits mm-backed probe settings via the float numpad (requiring finite values `>= 0`):
  `Plate thickness` (`Offset`), and in `Probe` mode also `Probe feed` (`Feed`), `Max travel`
  (`Travel`) and `Retract` (`Retract`). [U41] (`Measure T<n>`) is enabled only when slot `n` is the
  currently loaded tool and {machineState} is `Idle` ([X1]).
- [R63] In `Probe` mode, tapping [U41] sends `G38.6 Z-<travel> F<feed> P<plate>` ([C2], see [Q1])
  with a client timeout of `clamp((|travel| / feed) * 60,000 + 15,000, 30,000, 300,000)` ms. On
  `[PRB:x,y,z:1]`, TouchNC records `z` via [R64], retracts with `$J=G91 G21 F1000 Z<retract>`, and
  logs [M12] or [M13]. On `[PRB:...:0]`, error, timeout, reset or disconnect, it cancels the probe,
  beeps, and opens an error alert ([M11]).
  Timing: dynamic timeout between 30,000 ms and 300,000 ms.
  Order: `G38.6` → `[PRB:]` → `$T<n>=...` → retract `$J=G91 G21 F1000 Z<retract>`.
  Overlap: at most one active probe; reset/alarm/disconnect cancels it ([I4], [R7]).
  Failure: `[PRB:...:0]` shows `Probe failed`; timeout shows `Probe timed out` ([M11]).
  - [E21] ([R63]): `T1` loaded, `Probe` mode (`Travel=50`, `Feed=100`, `Plate=15`, `Retract=10`),
    controller returns `[PRB:0,0,-30.000:1]` → saves `T1` reference Z `-30.000` in `localStorage`,
    sends `$T1=<name>,0`, retracts `Z10`, and logs `T1 measured: reference set`.
- [R64] In `Manual` mode, tapping [U41] records current machine Z (`mpos[2]`) via this rule and
  sends `G10 L20 P0 Z<plate>` in active units ([C1]). For `T1`, TouchNC saves `z` to
  `localStorage['touchnc.tools.referenceZ']`, marks `1` measured, and writes offset `0`; for
  `T2`–`T15`, it computes `offset = z - referenceZ`, marks `n` measured, and sends
  `$T<n>=<name>,<offset>` in active units (3 decimals mm / 5 decimals in) ([C2], see [Q1], [Q4]).
  Timing: queued commands (+ `?`).
  Order: save reference / send `$T<n>=...` (and `G10 L20` in manual mode).
  Overlap: disabled unless loaded and `Idle`.
  Failure: controller `error:` is logged to {messagesLog}.
  - [E22] ([R64]): `T1` reference Z is `-30.000` mm, `T2` touches at `-25.500` mm → `T2` offset is
    `+4.500` mm; logs `T2 measured: +4.50`.
- [R65] Otherwise: negative or non-finite values entered for probe settings are rejected; clicking
  [U41] when the selected tool is not loaded or the machine is not `Idle` does nothing.

## Flows
### [F4] Load and measure two tools before running a multi-tool program
Goal: the operator imports tools from a two-tool program and measures `T1` (reference) and `T2` so
the program can run.
Start: TouchNC is in `Idle` with a two-tool program (`T1`, `T2`) loaded and `Probe` mode selected.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Opens `Tools` tab and taps `Use program tools` | Confirms, writes all 15 slots (`T1`, `T2` populated), marks both unmeasured | [R58], [R61] |
| 2 | Loads `T1` and taps `Measure T1` | Runs `G38.6`, stores `T1` reference Z, retracts, marks `T1` measured | [R59], [R63], [R64] |
| 3 | Loads `T2` and taps `Measure T2` | Runs `G38.6`, computes `T2` offset relative to `T1`, sends `$T2=`, retracts | [R59], [R63], [R64] |
| 4 | Switches to `Program` and taps `Run` | Multi-tool guard passes; sends `$sd/run=` | [R41], [R42], [I5] |

End: both tools are measured and the multi-tool program runs safely.
