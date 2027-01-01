# Spec: TouchNC
Type: Graphical
Format: 0.1

## Files
- [Connection](connection.md): startup, FluidNC transport, watchdog, status and pin diagnostics
- [Machine](machine.md): machine state, DRO, jogging, homing, unlock, spindle, lathe, MDI, numpad
  and the resonance test
- [Program](program.md): SD program execution, safety locks, overrides, G-code validation and 3D
  simulation
- [Tools](tools.md): 15-slot tool table and Z tool-length probing
- [Conversational](conversational.md): point positioning and conversational milling operations
- [CAM](cam.md): STEP 3D model viewer, CAM AI assistant, machining plan, setups and plan file
  persistence
- [CAM Operations](cam-ops.md): native TS/WASM toolpath generation
- [CAM Simulation and Verification](cam-verify.md): live stock simulation, agent simulation, and 3D
  gouge and leftover deviation analysis
- [Files and Configuration](files-config.md): file manager, preferences, `config.yaml`, Wi-Fi and
  messages
- [Contracts](contracts.md): FluidNC HTTP/WebSocket protocol, firmware extensions, browser APIs and
  simulator
- [Simulator](simulator.md): the local simulator's control panel (virtual machine inputs and faults)
- [Messages](messages.md): fixed dialog, error and status wording
- [Presentation](presentation.md): layout, theme, state colours and touch feedback
- [Baselines](baselines.md): G-code, ESP3D and YAML round-trip baselines
- [Decisions](decisions.md): architectural decisions and open questions

## Intent
TouchNC is a touch-friendly DRO and CNC controller interface for FluidNC mills and lathes, served
directly from the controller's ESP32 SPIFFS as a single compressed file or wrapped in Electron. Safe
machine control comes first: the operator must always know the true machine state, dangerous
controls must lock while a program runs or is held, and communication loss must never leave the UI
looking live. Clarity on a shop-floor tablet matters more than dense desktop menus.

## Meta
Owner: petrusca
Users: CNC machinists operating a FluidNC-controlled mill or lathe on a touch tablet, browser or
Electron window.
Platform: Modern desktop and tablet web browsers (served from ESP32 SPIFFS as `index.html.gz`), or
Electron desktop shell (`1366x768` default window) ([D1], [D2]).
Deployment: Single gzipped HTML bundle `index.html.gz` (~478 KB) uploaded to ESP32 LocalFS, or
Electron package (`dmg`, `nsis`, `AppImage`).
Input: Touch screen, pointer and keyboard; FluidNC HTTP/WebSocket telemetry; SD card, LocalFS and
Dropbox files.
External: FluidNC controller ([C1], [C2]), browser platform APIs ([C3]), local Python simulator and
proxy ([C4]), Google Gemini Interactions API ([C5]), Dropbox API v2 for CAM STEP files and the
holder library, fixture library and tool table exports ([C8]).
Units: Millimetres (`G21`) internally for positions, limits, preferences and toolpaths; displayed in
millimetres (2 decimals) or inches (`G20`, 3 decimals); feed in `mm/min` or `in/min`; durations in
milliseconds; sizes in bytes.
Status: Implemented; specification authored retroactively from the codebase. Existing tests do not
yet cite Format 0.1 IDs.
Next I: 11
Next T: 4
Next U: 117
Next R: 401
Next E: 424
Next F: 8
Next N: 6
Next C: 10
Next M: 96
Next P: 13
Next B: 15
Next D: 53
Next X: 11
Next Q: 18

## Defs
- def {MachineType} = `MILL` or `LATHE`, declared by FluidNC in `[ESP800]` `meta:machine=...`
  (default `MILL`) and cached with `axisCount` in `localStorage['touchnc.machine']` ([R2])
- def {Axis} = one of `x`, `y`, `z`, `a`, `b`, `c`, taking the first `axisCount` entries reported by
  `[ESP800]` (default 3: `x`, `y`, `z`)
- def {MachineState} = one of `Idle`, `Run`, `Hold`, `Jog`, `Home`, `Alarm`, `Door0`, `Door1`,
  `Check`, `Sleep`, or empty before the first status report
- def {ConnectionStatus} = one of `DISCONNECTED`, `CONNECTING`, `CONNECTED`
- def {Position} = list of coordinates in millimetres, one per {Axis}: machine position (`mpos`),
  work position (`wpos`), and work coordinate offset (`wco`), related by `wpos = mpos - wco`
- def {ModalState} = controller modal group snapshot parsed from `[GC:...]`: motion, WCS
  (`G54`–`G59`), plane (`G17`–`G19`), units (`G20`/`G21`), distance (`G90`/`G91`), feed mode
  (`G93`/`G94`), program (`M0`/`M1`/`M2`/`M30`), spindle (`M3`/`M4`/`M5`), mist (`M7`/`M9`), flood
  (`M8`/`M9`), parking (`M56`), active tool number (`T`), feed rate (`F`), and spindle speed (`S`)
- def {ToolSlot} = one of 15 numbered tool entries `T1`–`T15` with a name (max 31 characters, `--`
  when empty), a Z length offset in millimetres relative to the master reference tool (`PROBE` slot
  when configured, else `T1`, [R283]), and optional structured CAM geometry stored in LocalFS
  `tools.json` ([R122])
- def {GCodeFile} = a file entry on SD card or LocalFS with `name`, `path`, `size` (bytes, `-1` for
  a directory), and `isDir`
- def {GCodeModel} = parsed mill toolpath in work millimetres containing moves (`Rapid`, `Feed`,
  `Plunge`), exact `G17` arcs, bounds, tools, operations, optional stock dimensions (and lowest
  corner), an optional workholding fixture ([R280]), character offsets for progress tracking, and
  parser warnings
- def {StockBox} = workpiece geometry (`box`, `cylinder`, or `tube`) with origin (`center` or one of
  the four corners), dimensions in millimetres, and `top` (`0`, or where CAM places it, [R54]) to
  `bottom` (`top` minus the thickness)
- def {StepModel} = a parsed STEP CAD model in millimetres containing named parts (triangle meshes,
  optional colours, numbered B-rep faces with area/planarity/cylinder/adjacency metadata, and
  numbered B-rep edges with length/curve/incident-face metadata) plus overall axis-aligned bounds
- def {MachiningPlan} = a named, ordered list of planned CAM operations for the loaded {StepModel}
  (plan name, material, stock note, notes, one shared stock ([R188]) and {CamSetup}s; per operation:
  id, name, type, setup, tool, target faces and edges, and optional side, cut direction, depth,
  stepdown, stepover, stock to leave, spindle speed, feed and notes)
- def {CamSetup} = a machining setup for the loaded {StepModel}: name, orientation (the model
  direction or planar face that points up the machine's `+Z`, a rotation about it, and an optional
  free tilt of `−45`–`45°` about the setup's X or Y axis), which places the plan's shared stock
  ([R188], [R189]), and the work origin (`X0 Y0 Z0`): a stock-box choice per axis, optionally
  overridden by origin references to model features plus an offset ([R182]); it carries no stock and
  no work offset of its own (every setup runs in `G54`, [D18])
- def {NarrowNeckTool} = a program tool with a known flute length whose shank diameter (`TOOL_SD`)
  is smaller than its cutting diameter, e.g. a Woodruff, keyway or T-slot cutter
- def {PinConfig} = an ESP32/FluidNC pin assignment (`NO_PIN`, `gpio.<n>`, `i2so.<n>`,
  `uart_channel1.<n>`, or `uart_channel2.<n>`) with optional bias (`:pu`/`:pd`) and polarity
  (`:high`/`:low`)
- def {RunningOrHeld} = true when {machineState} is `Run` or `Hold`
- def {ProgramLocked} = true when {machineState} is `Run`, `Hold`, `Door0`, or `Door1`

## State
- {connectionStatus}: {ConnectionStatus}, initial `DISCONNECTED`; lifetime page session ([R2])
- {pageId}: string, assigned by FluidNC WebSocket `CURRENT_ID:` or `PING:` frames; lifetime
  connection ([R3])
- {firmware}: FluidNC metadata parsed from `[ESP800]` (version, target, hardware, WebSocket port,
  `axisCount`, {MachineType}, `simulator` flag [C4]); lifetime page session ([R2])
- {machineState}: {MachineState} plus optional sub-state message, feed rate, spindle speed,
  overrides, pins string, MPG bitmask, lathe RPM, SD percent and SD filename; updated on every
  `<...>` report ([R17])
- {positions}: {Position} (`mpos`, `wpos`, `wco`), initial `[0, 0, 0]`; updated on every `<...>`
  report ([R18])
- {machineLimits}: per-axis `{ maxTravel, homePos, homeDir }` queried for `x` and `y` on first
  connect; lifetime page session ([R18])
- {modal}: {ModalState}, initial `G54`, `G17`, `G21`, `G90`, `M5`, `M9`, `T0`; updated on every
  `[GC:...]` report ([R19])
- {criticalAlarm}: boolean, set on `ALARM:1`, `ALARM:2`, `ALARM:13` or
  `[MSG:ERR:...reset to continue...]`; cleared on reset or unlock ([R29])
- {tools}: list of 15 {ToolSlot}s plus browser-local reference tool Z
  (`localStorage['touchnc.tools.referenceZ']`) and measured tool set
  (`localStorage['touchnc.tools.measured']`) ([R58], [R283]), cached in
  `localStorage['touchnc.tools.cache']` for offline use ([R223])
- {preferences}: client settings persisted in `touchnc.json` on LocalFS and cached in
  `localStorage['touchnc.preferences']`, falling back to built-in defaults when neither is readable
  ([R78], [R79], [R222])
- {machineConfig}: parsed `config.yaml` AST and dirty state loaded from LocalFS; lifetime page
  session ([R82])
- {loadedProgram}: currently selected SD {GCodeFile} and its {GCodeModel} (if under 1,000,000
  bytes), plus in-memory per-file stock/simulation overrides; lifetime page session ([R40])
- {workZeroProbed}: per-axis flags (`X`, `Y`, `Z`), all initially false; set per axis on successful
  Measure zeroing ([R173]) and cleared on accepted `$sd/run=`, leaving `Run`, reset, or disconnect
  ([R299])
- {manualPrefs}: active Manual tab operation, point-op parameters and conversational milling
  parameters persisted in `localStorage['touchnc.manual']` ([R66])
- {camPlan}: {MachiningPlan} for the loaded STEP model, with one stock in model coordinates shared
  by its setups ([R188]), in memory only; emptied when the model is cleared or another model is
  loaded ([R106])
- {messagesLog}: ring buffer of up to 100 timestamped info, warning and error entries; lifetime page
  session ([R90])

## Data
- [T1] `touchnc.json` on LocalFS: flat JSON object storing {preferences} keys (`Default Tab`,
  `Feedback`, `Theme`, `Report Type`, `Report Interval (ms)`, `Connection Monitoring`,
  `Recover After`, `type`, `Offset`, `Feed`, `Travel`, `Retract`, `Rate 1 (%)`–`Rate 5 (%)`,
  `Gemini API Key`, `Gemini Model`, and `Gemini Thinking`). Missing or invalid files fall back to
  defaults with a warning ([R79]).
- [T2] `config.yaml` on LocalFS: FluidNC machine configuration YAML edited in place while preserving
  comments, blank lines, line endings, key order and unrecognized keys ([R82], [B3]).
- [T3] Browser `localStorage` keys: `touchnc.theme` (`Light`/`Dark`), `touchnc.manual` (JSON
  conversational state), `touchnc.mdi.0`–`touchnc.mdi.7` (Mill MDI lines),
  `touchnc.tools.referenceZ` (T1 machine Z), and `touchnc.tools.measured` (JSON list of measured
  tool numbers), `touchnc.tools.draft` (offline edits, source and baseline) and
  `touchnc.tools.unmeasured` (invalidated lengths that override cached measurements, [R266]).

## Invariants
- [I1] While {ProgramLocked} is true (`Run`, `Hold`, `Door0`, `Door1`), every control marked unsafe
  while running is visually dimmed and blocked from pointer, keyboard, focus and change events at
  the document capture phase, and keyboard jogging is disabled ([R43]).
  - [E1] ([I1]): program enters `Run` → clicking `#wpos-x`, `#spindle`, `#open-gcode-file`, or
    pressing `ArrowLeft` sends no command to FluidNC (and does not open the axis dialog);
    `#btn-start` (Pause), `#coolant`, and `#ovr-controls` stay active.
- [I2] While {machineState} is `Hold`, `Run`, `Jog`, or `Home`, attempting to close or reload the
  page triggers the browser's `beforeunload` confirmation prompt ([R1]).
- [I3] TouchNC never sends an unlock (`$X`) while any of the safety input pins `E` (E-Stop), `F`
  (Fault), or `R` (Reset) is active ([R29]).
- [I4] When the WebSocket connection drops or status reports stop arriving past the configured
  recovery period, TouchNC cancels any active probe, drops pending queued commands, sends no line or
  real-time command, and keeps machine-only tabs and live Tools controls disabled with `Connecting…`
  shown until reconnected ([R4], [R5], [R220], [R221]).
- [I5] A multi-tool CNC program (referencing more than one tool number) — or, when a master touch
  probe is configured ([R283]), any CNC program referencing a tool (or running with an active tool
  loaded) — cannot be started from `Run` while any of its tools or the reference probe is unmeasured
  ([R42]).
- [I6] Failed `config.yaml` loads leave the machine configuration unset and disable saving so a
  broken read never overwrites the controller's configuration with defaults ([R82]).
- [I7] Saving `config.yaml` preserves all comments, blank lines, line endings, key order, and
  unrecognized sections/keys byte-for-byte on unchanged lines ([R83], [B3]).
- [I8] Keyboard jogging always cancels motion (`0x85`) on key release or on window blur while a jog
  is active, and never triggers while a text input, textarea, select or modal numpad has focus
  ([R25], [R26]).
- [I9] Real-time single-byte commands (`?`, `!`, `~`, `0x18`, `0x85`, and `>= 0x80` overrides)
  bypass the line command queue so Pause, Reset, Jog Cancel and Overrides are never stuck behind
  queued G-code ([R8]).
- [I10] TouchNC never starts the spindle (`M3`/`M4`) via [U13], [U24], or `$sd/run=` while a touch
  probe tool (`type: PROBE`, [R283]) is loaded or active in the program ([R284], [R42]).

## Qualities
- [N1] Single-file ESP32 deployment bundle (`index.html.gz`) builds cleanly via `gulp package` with
  zero external runtime network fetches during startup or machine operation (all JS, CSS and
  `manifold-3d` WASM inlined; currently ~495 KB gzipped) ([D1]). The optional `occt-import-js`
  OpenCascade WASM is never inlined into `index.html.gz` and is loaded only on demand when opening a
  STEP file ([D9]). The model edit engine (`replicad-opencascadejs`) likewise loads only for a STEP
  file with model edits or a first edit ([R251], [D17]).
- [N2] Status telemetry updates the DRO, nav bar and live 3D tool position at up to 20 Hz (default
  50 ms auto-report interval) without redundant DOM writes for unchanged values ([R10], [R17]).
- [N3] 3D height-grid stock simulation runs off the main thread in a Web Worker, capping grid
  resolution at `1,500,000` cells (cell size `0.05`–`1.0` mm) and terminating superseded workers on
  new input ([R56]).
- [N4] 2.5D `manifold-3d` stock simulation is debounced (`30` ms in Program view, `90` ms in
  Conversational preview) and renders WebGL frames on demand rather than in a continuous loop
  ([R52], [R55]). A 3D view in a tab that is not shown draws nothing (status reports keep its scene
  current and it draws when its tab is shown again), and the Program and Tools tabs create their
  WebGL viewers the first time the tab is shown, not at startup.
- [N5] Automated test suites (Jest unit tests, Playwright E2E tests against `fluidnc-web-sim.py`,
  and Python simulator unit tests) run without physical CNC hardware ([C4]).

## Exclusions
- [X1] TouchNC does not perform X/Y edge, corner, or bore-centre probing; probing is limited to Z
  tool-length measurement (`G38.6` or manual touch-off).
- [X2] TouchNC does not support diameter/radius lathe mode (`G7`/`G8`) or custom axis remapping
  beyond the prefix of `X, Y, Z, A, B, C`.
- [X3] TouchNC does not display an editable G-code text editor or live highlighted source-line view
  in the Program tab.
- [X4] TouchNC does not render canned drill cycles (`G73`, `G76`, `G81`–`G89`), cutter radius
  compensation (`G41`/`G42`), `#` macro parameters/expressions, or `O`-word subroutines in the 3D
  preview.
- [X5] TouchNC does not support multi-operation conversational job lists, drilling, outside
  profiling, chamfering, or threading in Conversational mode.
- [X6] TouchNC does not support controller authentication prompts, HTTPS/WSS transport (see [Q3]),
  or multi-machine simultaneous connections.
- [X7] TouchNC does not persist Program viewer stock/simulation overrides across page reloads.
- [X8] The CAM machining plan ([R106]) does not generate toolpaths for stub operations (`tap`,
  `fillet`, `other`).
- [X9] TouchNC does not support multi-offset or gang (multi-fixture) machining: its CAM programs and
  zeroing use only `G54`, and it has no work offset selector ([D18]).
- [X10] The resonance test ([R383]) detects nothing itself (no accelerometer, microphone or audio
  analysis), runs only on a Mill, and keeps its results on screen for the session: no bands are
  saved to {preferences}, `localStorage`, files or `config.yaml`, nothing is exported, and FluidNC
  does not skip resonant feeds (future firmware work).

## Discretionary
- Exact icon artwork, minor CSS spacing, and wording of non-quoted informational messages not listed
  in Messages.
- Choice of Three.js lighting angles and camera transition details beyond [P1]–[P6].
- Anything not covered above is recorded as an Open question in `decisions.md`, not guessed.
