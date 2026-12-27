# Machine

## Surfaces
### Navigation bar and machine controls
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U8] | Navigation menu | `#dropdownmenu-content` | [R31], [R32], [R330], [R370], [R371] |
| [U94] | Active tool button and picker | `#tool`, `#tool-picker-dialog` | [R19], [R302] |
| [U9] | Units toggle | `#units` | [R20] |
| [U10] | (removed 2026-12-23: replaced by [D18]) |  |  |
| [U11] | Distance toggle | `#distance` | [R20] |
| [U12] | State badge / Unlock | `#active-state` | [R17], [R29], [R33] |
| [U13] | Spindle toggle | `#spindle` | [R30], [R284] |
| [U14] | Coolant toggle | `#coolant` | [R30] |
| [U15] | Primary action button | `#btn-start` | [R29], [R31], [R41] |
| [U16] | Stop program menu item | `#Stop program` | [R31], [R370], [R371] |
| [U17] | `Home all` menu item | `#Homing` | [R28], [R370] |
| [U18] | Calculator menu item | `#Calculator` | [R38], [R370] |
| [U110] | Sim panel menu item (simulator only) | `#Sim panel` | [R32], [R330], [R370] |

### DRO, jogging, lathe and MDI
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U19] | Axis work position card | `#wpos-x` | [R21], [R22], [R23.1], [R38] |
| [U20] | Axis Zero / Half / Go to 0 (in DRO numpad) | `#zero-x`, `#half-x`, `#goto0-x` | [R21], [R22], [R38] |
| [U21] | MPG axis lock toggle | `#lock-x` | [R21], [R23], [R23.1] |
| [U22] | Keyboard jog rate strip | `.keyboardJogPanelClass` | [R21], [R24], [R25], [R26], [R27] |
| [U23] | Lathe manual controls | `#lathe_rpm` | [R34] |
| [U24] | MDI command rows | `#manual-mdi`, `#mdi` | [R35], [R284], [R360] |

## Behavior
### Status, positions and modal state
- [R17] Every `<...>` status report updates {machineState} (`Idle`, `Run`, `Hold`, `Jog`, `Home`,
  `Alarm`, `Door0`, `Door1`, `Check`, `Sleep`), feed rate, spindle speed, overrides, accessory flags
  (`A:`), pin flags (`Pn:`, cleared when absent), MPG bitmask (`MPG:`), lathe RPM (`RPM:`), and SD
  progress (`SD:`, cleared when absent). When `|SD:` is present while the state tag is `Idle`,
  TouchNC promotes {machineState} to `Run`. [U12] displays `"Manual"` for `Idle`,
  `"<feed> <unit> <rpm> CW|CCW|Off"` for `Run`, and the state name otherwise ([P3]).
  - [E6] ([R17]): `<Run|MPos:0,0,0|FS:800,12000|A:S>` in `G21` → [U12] shows `800 mm/min 12000 CW`.
- [R18] Each status report updates {positions} in millimetres: when `MPos:` is present,
  `wpos = mpos - wco`; when `WPos:` is present, `mpos = wpos + wco`; `WCO:` updates `wco`. Once per
  session on first connect, TouchNC queries X and Y `homing/mpos_mm`, `homing/positive_direction`
  and `max_travel_mm` via plain HTTP ([C1]) to populate {machineLimits} for program bounds checks.
  Timing: queried once on first WebSocket open.
  Order: after UI build and `$G`/`?`.
  Overlap: guarded by a one-shot flag (`machineBboxAsked`).
  Failure: failed limit queries leave that axis limit at `Infinity`.
- [R19] Every `[GC:...]` report updates {modal} (motion, WCS, plane, units, distance, feed mode,
  program state, spindle, mist, flood, parking, tool, feed rate, spindle speed). Nav bar [U94] shows
  `T<tool>`; the plane is not shown.
- [R302] On a mill, [U94] (`#tool`) in every nav bar (`Manual`, `Program`, `Tools`) is a tappable
  button enabled while connected, `Idle`, and (on `Tools`) live ([R266]); disabled while offline,
  not `Idle`, or {RunningOrHeld}. Tapping `#tool` opens `#tool-picker-dialog` listing the defined
  tools (`T1`–`T15`, always including the reference slot and currently loaded slot; every slot when
  none is defined; no subtitle and no empty-slot toggle) with slot number, the same label as the Tools list ([R60]), badges
  (`loaded`, `reference`, `probe`, `unmeasured`, `check offset`), and signed measured Z offset in
  active units. Tapping a different slot loads it via [R59] (`T<n>`, `G43.1 Z<offset>`, `$G`) and
  closes the dialog; tapping the already-loaded slot closes without sending commands. On a lathe,
  `#tool` remains a read-only label.
  Timing: immediate dialog open; queued commands (+ `?`) on selection.
  Order: `T<n>` → `G43.1 Z<offset>` → `$G` ([R59]).
  Overlap: disabled while not `Idle` or offline ([I1]).
  Failure: controller `error:` is logged to {messagesLog}.
  - [E288] ([R302], [R59]): on Mill `Manual` in `Idle` with `T4` loaded (`-20 mm`) and `T1`
    reference (`0 mm`), tapping `#tool` opens `#tool-picker-dialog` showing `T1` (`reference`) and
    `T4` (`loaded`, `-20.00`); tapping `T1` sends `T1`, `G43.1 Z0`, `$G` and closes the dialog. When
    the machine enters `Run` or `Alarm`, `#tool` disables and ignores taps.
- [R20] Tapping [U9] sends `G21` (`mm`) or `G20` (`in`) followed by `$G` when not {ProgramLocked};
  while {ProgramLocked}, [U9] remains enabled and switches **UI display units only** (updating DRO
  and feed-rate formatting with zero commands sent to FluidNC, and syncing back to controller modal
  units when {ProgramLocked} clears). Tapping [U11] toggles `G90` (`ABS`) and `G91` (`INC`) ([C1]);
  [U11] is disabled while {RunningOrHeld} and locked while {ProgramLocked} ([I1]). No nav bar shows
  or selects the work offset: TouchNC uses only `G54` ([D18], [R272]).
  Timing: single queued command (+ `?`, plus `$G` for units).
  Order: UI updates when the controller reports the new modal state.
  Overlap: queued FIFO ([R8]).
  Failure: controller `error:` is logged to {messagesLog}.
- [R20.1] Otherwise: unknown status report fields or unsupported modal codes in `[GC:...]` are
  ignored without corrupting {machineState}, {positions}, or {modal}.

### DRO and manual axis actions
- [R21] On `Manual`, the DRO container (`#axis-position`) stacks two horizontal rows: a top row of
  equal-width axis cards (`#<axis>-dro`, one per {Axis}) showing the axis letter, work position
  [U19], muted machine position (`#mpos-<axis>`), and optional MPG lock toggle [U21] (hidden unless
  configured in {machineConfig}), above an optional horizontal jog-rate strip [U22] (hidden by
  default unless `Show Jog Bar` is enabled in {preferences}, [R24], [R78], [P1]). On [U36]
  (`Tools`), an inline strip (`#tools-dro`) embedded in the single top bar shows live
  `#wpos-<axis>` coordinates (with Z emphasized and muted `#mpos-z`; tapping an axis opens the same
  axis dialog as [U19], [R22], [U20], disabled while offline or {RunningOrHeld} and locked while
  {ProgramLocked}), an optional Z MPG lock toggle
  (`#lock-z`, hidden unless Z MPG is configured in {machineConfig}), and the optional inline
  jog-speed buttons (hidden unless `Show Jog Bar` is enabled, [R24], [P1]). On [U25] (`Program`), a
  compact coordinate card (`#compact-dro`) at the top of the right sidebar displays stacked
  `#wpos-<axis>` / `#mpos-<axis>` axis rows (with no `WORK` / `MACH` header or separate `1/2`, MPG,
  or `Go to 0` controls, [P1]); tapping an axis row opens the same axis dialog as [U19] ([R22],
  [U20]), disabled while {RunningOrHeld} and locked while {ProgramLocked} ([I1], [P5]). Coordinates
  convert from internal millimetres to active units and format with 2 decimals in `G21` (mm) and 3
  decimals in `G20` (in). While {ProgramLocked}, [U19], `#tools-dro` axes and `#compact-dro` rows
  stay readable at full opacity with input blocked ([I1]).
  - [E7] ([R21]): `wpos[0] = 25.4` mm → `#wpos-x` shows `25.40` in `G21` and `1.000` in `G20`.
- [R22] DRO axis actions send work-coordinate commands ([C1]) and are locked while {ProgramLocked}:
  tapping [U19] (or anywhere on its axis card outside the MPG lock button) opens the 4-column float
  numpad pre-loaded with the axis's current work position (axis badge in the compact display bar,
  uniform action row [U20]: `Zero`, `1/2`, `Go to 0`, `C`, and bottom row `=`, `Go`, `Set`, red
  `Cancel` on the right); `Zero` sends `G10 L20 P1 <AXIS>0`, `1/2` sends `G10 L20 P1 <AXIS><wpos/2>`
  in current units, and `Go to 0` sends `G90 G0 <AXIS>0`, each closing the dialog; `Set` sends
  `G10 L20 P1 <axis><v>` ([R272]) and `Go` sends `G90 G0 <axis><v>`. `Go` and `Go to 0` are
  refused per [R360] and, while it blocks, disabled with [M91] as their tooltip.
  Timing: queued command (+ `?`).
  Order: FIFO via [R8].
  Overlap: disabled during {RunningOrHeld}.
  Failure: controller `error:` is logged to {messagesLog}.
- [R272] Every work zero TouchNC sets writes `G54`, the only work offset it uses ([D18]): DRO
  `Zero`, `1/2` and `Set` ([R22]), tool touch-off ([R63], [R64]), Measure `Set` ([R173]) send `G10 L20 P1 <axis words>`, preceded by `G54` while {modal} reports
  another work offset (`G55`–`G59`), and on a Mill when `<axis words>` sets Z, guarded and preceded
  by `G43.1 Z<offset>` per [R300], so the DRO, the zero and CAM programs ([R116]) all use `G54`
  with a synchronized tool length offset.
  Timing: queued commands (+ `?` after each).
  Order: `G54` (only when needed) → `G43.1 Z<offset>` (Mill Z zeros per [R300]) → `G10 L20 P1`,
  FIFO via [R8].
  Overlap: as the action that sets the zero ([R22], [R63], [R64], [R173]).
  Failure: controller `error:` is logged to {messagesLog}; blocked Z zeros send nothing ([R300]).
  - [E232] ([R272]): with `[GC:G0 G55 …]` reported and `T0` active, DRO `Zero` on X sends `G54` then
    `G10 L20 P1 X0`, and Measure `Set Z0` with the `25.4` mm block sends `G54` then
    `G10 L20 P1 Z25.4`; with `G54` reported, each sends only its `G10 L20 P1 …` line.
- [R300] Tool length offset sync and reference-tool-only work-Z zero guard: on a Mill, whenever
  [R272] writes a Z work coordinate (`Z` word in `G10 L20 P1`, case-insensitive) while a tool table
  slot `T1`–`T15` is active in `{modal}.tool`, TouchNC checks the active tool before sending any
  command. Whenever any tool is measured (`hasMeasuredTools()`) or a probe tool is configured
  (`hasProbeTool()`), work-Z zeroing (DRO `Zero`/`1/2`/`Set` [R22], and Measure `Set Z0` [R173])
  requires the master reference tool `T<ref>` (`PROBE` slot else
  `T1`, [R283]): if a non-reference slot `T<n>` (`n != ref`, whether measured or unmeasured) is
  active, TouchNC blocks the Z zero with [M75] (logging to {messagesLog} and opening an
  `AlertDialog` titled `Cannot zero Z`), rejects the write so Measure does not record Z probed
  ([R299]), and sends no commands (`G54`, `G43.1`, or `G10 L20`). Otherwise (for `T<ref>`, when no
  tools or probe are measured yet, or during tool-length measurement on the Tools page [R63]/
  [R64]), TouchNC sends `G43.1 Z<offset>` in active `G20`/`G21` units (`0` for `T<ref>` or
  unmeasured slots, else slot `n`'s measured offset) immediately before `G10 L20 P1` (after any
  `G54` switch), guaranteeing any stale TLO is cleared or matched before `G10 L20`. X-only/Y-only
  zeros, Lathe zeros, and `T0` (no tool) are unaffected.
  Timing: synchronous tool check before queueing; queued `G43.1 Z<offset>` (+ `?`) before
  `G10 L20 P1`.
  Order: reference-tool check → `G54` (if needed) → `G43.1 Z<offset>` → `G10 L20 P1`.
  Overlap: applies to all Mill Z work-zero paths ([R22], [R63], [R64], [R173]).
  Failure: blocked non-reference tool shows [M75] and sends nothing; controller `error:` is logged.
  - [E283] ([R300], [R59], [R64]): with `T1` (reference) measured and `T4` measured at `-20.00` mm,
    loading `T4` sends `T4`, `G43.1 Z-20`, `$G` (`G43.1 Z-0.7874` in `G20`), measuring `T4` on the
    Tools page sends `$T4=<name>,-20`, `G43.1 Z-20`, and `G10 L20 P1 Z<plate>` before retracting
    (allowed for tool measurement), and zeroing Z with `T1` loaded via DRO `Zero` or Measure `Set
    Z0` sends `G43.1 Z0` then `G10 L20 P1 Z0` while X/Y-only zeroing sends no `G43.1`.
  - [E284] ([R300], [M75]): with `T1` measured (or `T15` configured as `PROBE`) and any
    non-reference tool `T4` (measured or unmeasured) loaded, tapping DRO Z `Zero`, Measure `Set
    Z0`, or setup origin `Set G54` shows `Cannot zero Z with T4 selected. Load reference tool T1 to
    zero Z.` (or `T15`), sends no `G54`, `G43.1`, or `G10 L20`, and leaves Z unprobed; X/Y-only
    zeroing with `T4` still works, and zeroing Z with `T0`, `T<ref>`, or when no tools or probe are
    measured succeeds.
- [R23] Each axis card's [U21] button — and the Tools strip's `#lock-z` button ([R21]) — toggles its
  MPG handwheel lock via `$TL<AXIS>` ([C2]). When `/axes/<axis>/mpg/a_pin` is not configured in
  {machineConfig}, the button stays hidden and disabled. Otherwise it is shown as a borderless
  transparent icon-only lock button: green open-lock icon (`aria-label` `"<AXIS> MPG unlocked"`)
  when bit `1 << axisIndex` is set in `MPG:`, or red (`--msg-error`) closed-lock icon (`aria-label`
  `"<AXIS> MPG locked"`) when clear; tapping it shows no [P6] ripple or flash.
  Timing: queued command (+ `?`).
  Order: state reflects live `MPG:` telemetry.
  Overlap: disabled during {RunningOrHeld} or when no MPG pin is configured.
  Failure: unsupported firmware returns `error:`, logged to {messagesLog}.
- [R23.1] Otherwise: while {RunningOrHeld}, all Manual DRO controls ([U19], axis card taps, and
  [U21]) ignore taps, do not open the axis dialog, and send no commands ([I1]).

### Keyboard jogging
- [R24] [U22] presents six speed buttons in a single horizontal row (`Step` plus `Rate 1`–`Rate 5`
  percentages from {preferences}, default `10%`, `25%`, `50%`, `75%`, `100%`) below the axis cards
  (or inline on `Tools`). [U22] is hidden by default and shown only when `Show Jog Bar` is enabled
  in {preferences} ([R78]); toggling it updates visibility immediately without disabling keyboard
  jogging. Step mode jogs `0.01` mm in `G21` or `0.001` in in `G20` at `F100 mm/min`; rate modes jog
  continuously at `maxRate * percent` (default fallback `1,000 mm/min`, see [Q2]).
- [R25] When jogging is allowed (not {ProgramLocked}, no input/textarea/select/numpad focused,
  [I8]; a jog refused per [R360] sends nothing), keyboard arrows and page keys send jog commands ([C1]): `ArrowLeft` (`X+`), `ArrowRight`
  (`X-`), `ArrowUp` (`Y-`), `ArrowDown` (`Y+`), `PageUp` (`Z+`), `PageDown` (`Z-`). Step mode sends
  `$J=G91 F<feed> <axis><dir><step>` directly; continuous mode debounces key-repeat gaps with a 100
  ms `STOPPING` window and sends `$J=G91 F<feed> <axis><dir>1000` (see [Q1]).
  Timing: 100 ms debounce window on release; immediate cancel on explicit keyup after window.
  Order: switching to another jog key cancels any pending `STOPPING` timer first.
  Overlap: at most one continuous jog command active per key; disabled while {ProgramLocked}.
  Failure: jog rejection is logged to {messagesLog}.
  - [E8] ([R25]): `Rate 1 (10%)` selected, `ArrowLeft` held then released → sends
    `$J=G91 F... X+1000` on press and sends `0x85` (jog cancel) after release.
- [R26] Releasing a jog key after continuous motion sends the real-time jog-cancel byte `0x85`.
  Blurring the browser window (`window.blur`) resets all jog debouncers and sends `0x85` only while
  a jog is active ({machineState} `Jog` or a jog debouncer jogging or stopping); otherwise, e.g.
  during a program run, it sends nothing ([I8], [I9], [C1]).
  Timing: immediate real-time HTTP request.
  Order: debouncers reset before `0x85` is sent.
  Overlap: bypasses line queue ([I9]).
  Failure: HTTP errors are logged; controller remains in `Idle` or stops on disconnect.
  - [E372] ([R26], [I8]): window blur while {machineState} is `Run` sends no `0x85`; blur while
    `Jog`, or while `ArrowLeft` is held in continuous mode, sends `0x85` once.
- [R27] Otherwise: when an input element or modal numpad has focus, or while {ProgramLocked}, jog
  keys are not intercepted by [U22] and send no commands ([I1], [I8]).

### Homing, unlock, stop, spindle and coolant
- [R360] Motion safety block: while `Pn:` contains `E` (E-Stop) or `F` (Fault), or {machineState}
  is `Alarm`, TouchNC refuses every action that moves the machine or starts the spindle — `Run`
  ([R41], [R42]), conversational op `Run`, moving [U24] lines ([R35]), jogging ([R25]), DRO `Go` /
  `Go to 0` ([R22]), Measure ([R63], [R64]) and spindle on ([R30]) — logging [M91] as an error,
  opening a `Machine not ready` alert and sending nothing. Homing ([R28]) is refused only on `E`/`F`.
  Their buttons are disabled with [M91] as tooltip.
  Timing: checked on every tap or key press; buttons follow every status report.
  Order: before any other check of the action.
  Overlap: feed hold, resume, reset, unlock, `Stop program`, coolant and spindle off stay usable.
  Failure: a refusal sends no command.
  - [E370] ([R360], [R41], [M91]): a reset with the E-Stop still latched leaves FluidNC `Idle` with
    `Pn:E` → `#btn-start` (`Run`) is disabled with tooltip
    `E-Stop is active. Release E-Stop, then reset and unlock.`; running the loaded program logs that
    error, opens `Machine not ready` and sends no `$#` or `$sd/run=`.
  - [E371] ([R360], [R28], [R35], [R30]): in `Alarm` with no pins → MDI `G0 X10`, `M3 S1000`, an
    `ArrowLeft` jog, DRO `Go to 0` and Measure send nothing and log `Machine is in alarm. Unlock
    first.`; MDI `$X`, `G21` and `M5`, `Homing` (`$H`), coolant and unlock are sent. With `Pn:E`,
    `Homing` is refused too.
- [R28] Tapping [U17] sends `$H` (+ `?`) with a 330,000 ms command timeout ([C1]); refused while
  E-Stop or Fault is active, but allowed in `Alarm` ([R360]). Disabled while {ProgramLocked} ([I1]).
  Timing: up to 330,000 ms reply timeout ([R8]).
  Order: queued FIFO.
  Overlap: disabled during {RunningOrHeld}.
  Failure: homing alarm or timeout is logged as an error.
- [R29] Tapping [U15] in `Alarm` (on Mill `Program` or Lathe `Manual`) or [U12] in Mill mode runs
  unlock ([C1]): if `Pn:` contains `E`, `F`, or `R`, TouchNC refuses and logs [M9] ([I3]).
  Otherwise, if {criticalAlarm} is set, it sends soft reset (`0x18`, waits up to 350 ms for
  `Grbl `), then `$X` and `$G`; otherwise it sends `$X` and falls back to reset + `$X` + `$G` if the
  controller is still in `Alarm` after 300 ms.
  Timing: 300 ms check after `$X`; 350 ms wait for `Grbl ` after `0x18`.
  Order: pin check → `$X` (or reset → `$X` → `$G`).
  Overlap: guarded by `unlockInFlight` so double-taps do not stack.
  Failure: active safety pin shows [M9] and sends no command ([I3]).
  - [E9] ([R29]): machine is in `Alarm` with `Pn:E` → tapping `Unlock` logs
    `E-Stop is still active. Release E-Stop before unlocking.` and sends nothing.
  - [E10] ([R29]): machine has `ALARM:1` ({criticalAlarm} true) with no safety pins active → tapping
    `Unlock` sends `0x18`, waits for `Grbl `, sends `$X`, then sends `$G`.
- [R30] Tapping [U13] (`Spindle`) sends `M5` if {modal} spindle is `M3`/`M4`, or `M3` otherwise
  (blocked when a touch probe is loaded per [R284], [I10], and per [R360], which disables it with
  [M91] as tooltip while off); locked while {ProgramLocked} ([I1]).
  Tapping [U14] (`Coolant`) sends `M9` if mist or flood is on, or `M7` otherwise, and stays unlocked
  during program execution ([C1]).
  Timing: queued command (+ `?`).
  Order: FIFO via [R8].
  Overlap: [U13] is disabled during {RunningOrHeld}; [U14] remains usable.
  Failure: controller `error:` is logged to {messagesLog}.
- [R284] Probe spindle interlock ([I10]): whenever `{modal}.tool` is a `PROBE` slot ([R283]), [U13]
  is disabled and marked with [M64] while the spindle is off (calling `toggleSpindleState()` logs
  [M64] and sends nothing; `M5` stays enabled when already spinning), and [U24] refuses any line
  commanding `M3`/`M03`/`M4`/`M04` while a probe tool is loaded (unless the same line changes to a
  non-probe tool with `M6`) or selecting a `PROBE` slot alongside `M3`/`M4`, logging [M64] without
  sending or flashing.
  - [E247] ([R284], [I10], [M64]): with `T15` (`PROBE`) loaded and spindle off, `#spindle` is
    disabled with tooltip `Cannot start spindle while touch probe T15 is loaded`,
    `toggleSpindleState()` sends nothing and logs [M64], and submitting `M3 S1000` or `T15 M6 M04`
    in [U24] sends nothing and logs [M64]; while spindle is `M3`, `#spindle` stays enabled and sends
    `M5`.
- [R31] [U15] (shown on Mill `Program` and Lathe `Manual`; omitted on Mill `Manual`, [P1]) acts by
  {machineState} ([C1]): `Idle` runs the active tab's primary action or loaded program;
  `Run`/`Jog`/`Home` sends `!` (`Pause`); `Hold`/`Door0` sends `~` (`Resume`); `Sleep` resets
  (`Wake up`); `Alarm` runs [R29]; `Door1` and `Check` disable it. [U16] (enabled on `Run`/
  `Hold`/`Door0`/`Door1`/`Home`/`Check`; otherwise shown disabled in place, [R371]) sends `0x85` on
  `Jog`, reset on `Home`, or `!`, polls every 100 ms up to 10,000 ms until stopped, and resets
  (`0x18`).
  Timing: real-time `!`/`~`/`0x18`/`0x85` bypass the queue ([I9]); stop polls every 100 ms (10 s).
  Order: for `Stop program`, feed hold completes before soft reset (`0x18`) is sent.
  Overlap: `0x18` drops all queued line commands ([R8]).
  Failure: if `Hold:1` does not settle within 10,000 ms, reset is sent anyway.
  - [E11] ([R31]): program is in `Run` → user opens [U8] and taps [U16] → sends `!`, waits until
    `Hold:0` (not `Hold:1`), then sends `0x18`, `$G`, and `?`.
- [R32] Otherwise: on every mill and lathe tab, tapping the sidebar logo [U3] toggles [U8] beside
  it (no separate menu button; a second tap closes it). Tapping outside, choosing an enabled item or
  switching tabs closes it. Items keep their machine and connection locks; disabled items ignore
  taps; offline only `Calculator` and `Flight Log` work. `Sim panel` ([R330]) is simulator-only.
  Keyboard: `role="menu"`/`menuitem`; arrows, `Home`, `End` move focus between usable items;
  `Escape` closes and refocuses the logo. Layout: [R370].
  - [E223] ([R32], [R13]): on every tab, including `CAM`, `Settings`, `WiFi` and `Preferences`, tap
    the logo once → one menu opens; tap again → the menu closes without opening `System Properties`
    or issuing a command. Open the menu and choose `Status` → `System Properties` opens.
- [R370] [U8] groups its rows under muted uppercase headers (not focusable, labelling each
  `role="group"`) split by thin lines: `Machine` — [U17], [U16], [U6]; `Files & tools` — `Files`,
  [U18]; `Diagnostics` — `Status`, `Pins`, `Flight Log`, [U110]. Rows: icon plus `--text-md` label,
  ≥ 48 px tall, theme colours; [U16] and [U6] use the danger colour while enabled. The menu is at
  most the window height minus 16 px and scrolls inside itself; 1366×768 fits every row.
  Timing: n/a.
  Order: groups and rows in the order above.
  Overlap: a group whose rows are all hidden is hidden with its header.
  Failure: n/a.
  - [E390] ([R370], [U8]): connected to the simulator at 1366×768 → open [U8] → headers `MACHINE`,
    `FILES & TOOLS`, `DIAGNOSTICS` with rows `Home all`, `Stop program`, `Restart FluidNC` |
    `Files`, `Calculator` | `Status`, `Pins`, `Flight Log`, `Sim panel`, each with an icon, all
    visible with no scrolling; element IDs stay `Homing`, `Stop program`, `Restart`, `Files`, ….
  - [E391] ([R370]): window 1366×480 → open [U8] → the menu ends 8 px above the window bottom and
    scrolls inside itself to reach `Sim panel`; the page does not scroll.
- [R371] A disabled [U8] item keeps its place (it is greyed out, not hidden) and its tooltip says
  why where TouchNC knows it: `Not connected to FluidNC` while offline; `Waiting for live machine
  data` on `Tools` before fresh reports and the tool draft sync ([R266]); `No program running` for `Stop program` when nothing can be
  stopped. Items locked by {ProgramLocked} ([I1]) are dimmed with tooltip `Locked while a program
  runs`. Enabled items have no tooltip.
  Timing: rechecked whenever the menu refreshes (opening it, connection, tool table or state name
  changes).
  Order: n/a.
  Overlap: an item without a known reason is disabled without a tooltip.
  Failure: n/a.
  - [E392] ([R371], [R31]): connected and `Idle` → open [U8] → `Stop program` is disabled in the
    `Machine` group with tooltip `No program running`; disconnect → `Home all`, `Stop program`,
    `Restart FluidNC`, `Files`, `Status` and `Pins` show `Not connected to FluidNC`; `Calculator` has
    no tooltip; while a program runs → `Home all` shows `Locked while a program runs`.
- [R330] `Sim panel` ([U110]), the last item of [U8], is shown only while {connectionStatus} is
  `CONNECTED` and {firmware}`.simulator` is true ([C4]); it stays usable while a program runs.
  Tapping it opens `<serverUrl>/__sim/` ([R331]) with
  `window.open(url, 'touchnc-sim-panel', 'popup,width=420,height=800')`, reusing that window while
  it is open, and focuses it. In Electron that request opens a separate app window instead ([C3]).
  Timing: visibility is rechecked whenever the menu refreshes (opening it, connection changes).
  Order: n/a.
  Overlap: one panel window; another tap reloads and focuses it.
  Failure: a blocked popup does nothing; a hidden item ignores taps.
  - [E330] ([R330]): connected to `fluidnc-web-sim.py` → the menu shows `Sim panel` after
    `Flight Log`; connected to a real FluidNC (no `simulator:yes`) or offline → it is hidden.
  - [E331] ([R330]): server `http://localhost:8090` → tapping opens `http://localhost:8090/__sim/`
    in window `touchnc-sim-panel`; tapping again reuses and focuses it.
  - [E332] ([R330], [C3]): Electron, `window.open('http://localhost:8080/__sim/', 'touchnc-sim-panel')`
    → one 420×800 app window without preload bridges; `…/__sim/api/state`, `file:///__sim/`, a query
    string or another window name keep today's behaviour; a link to `https://example.com` inside the
    panel does not navigate, and a second request focuses the same window.

### Lathe controls and MDI
- [R33] When {MachineType} is `LATHE`, TouchNC displays only `Manual`, `Settings`, `WiFi` and
  `Preferences` tabs (no `Program` or `Tools` tabs), omits the sidebar messages drawer in favour of
  an inline messages panel, and renders [U12] as a non-clickable label.
- [R34] On Lathe `Manual`, [U23] shows three mm-backed coordinate buttons (`min`, `max`, `pitch`),
  live spindle RPM (`#lathe-rpm`), and four motion triggers ([C1]): `Cut Left`
  (`F<pitch> G32 X<min>`), `Cut Right` (`F<pitch> G32 X<max>`), `Rapid Left` (`G0 X<min>`), and
  `Rapid Right` (`G0 X<max>`).
  Timing: queued command (+ `?`).
  Order: FIFO via [R8].
  Overlap: locked while {ProgramLocked} ([I1]).
  Failure: controller `error:` is logged to {messagesLog}.
- [R35] [U24] provides 8 persisted MDI rows (`localStorage['touchnc.mdi.0'..'7']`) on Mill `Manual`
  and 3 non-persisted rows on Lathe `Manual`. Clicking a row's play button or pressing `Enter` in
  its text field checks [R360] for lines that move or start the spindle (`G0`–`G3`, `G28`/`G30`,
  `G38.x`, axis words outside `G10`/`G92`/`G43.1`, or `M3`/`M4`; never `$` lines), then [R284]
  ([I10]) and, if allowed, sends the line via `sendCommandAndGetStatus`
  ([C1]) and flashes the play button green (`#3f9a3f`) for 200 ms.
  Timing: queued command (+ `?`); 200 ms visual flash.
  Order: FIFO via [R8].
  Overlap: locked while {ProgramLocked} ([I1]).
  Failure: controller `error:` is logged to {messagesLog}.
- [R36] Otherwise: empty or non-submitted MDI rows send no commands; pressing keys other than
  `Enter` only edits the input field.

### Numpad and calculator
- [R37] The calculator engine supports `+`, `−`, `×`, `÷` with standard operator precedence (`×`/`÷`
  before `+`/`−`), live preview, `+/-` sign toggle, `⌫` backspace, `C` clear, `=`, and `in→mm`
  (`× 25.4`) / `mm→in` (`÷ 25.4`) conversions. Results round to 6 decimals stripping trailing zeros
  (values with `|n| < 1e-9` display `0`); division by zero, non-finite values, or `|n| >= 1e12`
  display `Error` and block committing.
  - [E12] ([R37]): `2 + 3 × 4 =` → `14`; `1` then `in→mm` → `25.4`; `5 ÷ 0 =` → `Error`.
- [R38] All numpad dialogs use a uniform 4-column button grid below a compact display bar, preload
  the current value from their getter on open (so typing replaces it while operators act on it),
  omit `Get`, backspace, and unit-conversion buttons, and place red `Cancel` / `Close` on the right.
  Tapping [U18] opens the standalone float calculator (`C`, `=`, `Close`); tapping [U19] opens the
  DRO numpad (axis badge in the display bar, top action row [U20]: `Zero`, `1/2`, `Go to 0`, `C`;
  bottom row: `=`, `Go`, `Set`, red `Cancel`); numeric settings open the setting numpad (`C`, `=`,
  `Set`, red `Cancel`); IP settings open the 4-column IP numpad (digits, `.` up to 3 dots, `C`,
  `Set`, red `Cancel`, see [Q7]). While open, window capture-phase keyboard handlers accept `0`–`9`,
  `.`, `+`/`-`/`*`/`/`, `=`, `Enter`, `Backspace`/`Delete`, `c`, `g`, `q` and `Escape`, blocking
  keys from reaching jog controls ([I8]).
  - [E13] ([R38]): DRO numpad open on `#wpos-x`, user types `12.5` and presses `Enter` → commits
    `Set`, sending `G10 L20 P1 X12.5` and closing the numpad.
- [R39] Otherwise: pressing `Set` or `Go` when the display is `Error` keeps the numpad open and
  invokes no callback; `Cancel`, `Close`, `Escape` or `q` closes with no change.

## Flows
### [F2] Home, jog, zero an axis and recover from an alarm
Goal: the operator clears a startup alarm, homes the mill, jogs to a workpiece edge and zeros X.
Start: TouchNC is connected to a Mill in `Alarm` with no safety pins active.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Taps `#active-state` (or `#btn-start` on `Program`) | Sends `$X` (with reset fallback if critical), state transitions to `Idle` | [R29], [R31] |
| 2 | Opens Menu → `Home all` | Sends `$H`, state shows `Home` then `Idle`, DRO updates machine positions | [R17], [R18], [R28] |
| 3 | Selects `Rate 2 (25%)` and holds `ArrowLeft` | Sends continuous `$J=G91 ... X+1000`; on release sends `0x85` | [R24], [R25], [R26] |
| 4 | Taps `#wpos-x`, then `#zero-x` (`Zero`) | Opens axis dialog, sends `G10 L20 P1 X0` and closes; `#wpos-x` reads `0.00` | [R21], [R22], [R272], [R38] |

End: the mill is homed, stationary in `Idle`, and work X is zeroed.
