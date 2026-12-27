# Program

## Surfaces
### Program execution and overrides
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U25] | Program tab | `#Program` | [R21], [R40], [R41], [R72], [R156], [R157] |
| [U26] | Open G-code button | `#open-gcode-file` | [R40], [R74] |
| [U27] | Filename and job status | `#filename` | [R40], [R44] |
| [U28] | Feed override controls | `#ovr-feed` | [R45] |
| [U29] | Spindle override controls | `#ovr-spindle` | [R45] |

### 3D viewer toolbar and stock settings
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U30] | 3D canvas container | `#toolpath` | [R40], [R52], [R53], [R54], [R156], [R281], [R374] |
| [U31] | Camera view buttons | `Top view` | [R52] |
| [U32] | Fit drawing button | `Centre and fit the drawing` | [R52] |
| [U33] | Layer visibility toggles | `Show toolpaths` | [R53] |
| [U34] | Stock simulation toggle | `Show the stock after material removal` | [R55], [R56], [R281] |
| [U35] | Stock settings dialog | `Stock and simulation settings` | [R54], [R55], [R56], [R57] |
| [U71] | Simulation playback bar | `#sim-bar` | [R155], [R156], [R157], [R165], [R166], [R167], [R169], [R170], [R171] |
| [U72] | (removed 2026-12-16: replaced by [R166]) |  |  |
| [U73] | (removed 2026-12-16: load gauge dropped) |  |  |
| [U74] | Hot spots dialog | `Hot spots` | [R165], [R167] |
| [U75] | (removed 2026-12-16: replaced by [R166]) |  |  |
| [U76] | (removed 2026-12-16: the load chart is always shown) |  |  |
| [U77] | Load chart | `#load-chart` | [R157], [R165], [R166], [R167], [R169], [R170], [R171] |
| [U78] | (removed 2026-12-19: spindle limit dropped) |  |  |
| [U79] | Hot spots button | `#load-hot-spots` | [R165], [R166], [R167] |

## Behavior
### Loading, safety guards, running and overrides
- [R40] On [U25] (Mill only), tapping [U26] opens the SD card file dialog ([R74]). Choosing a file
  stores it in {loadedProgram}, updates [U27] (its readable name: no leading `/`, no `.nc`,
  underscores as spaces, e.g. `/Body_-_Setup_1.nc` → `Body - Setup 1`; the tooltip has the path),
  and fetches `GET /SD<encodedPath>` ([C1]) when its
  size is strictly under `1,000,000` bytes; files `>= 1,000,000` bytes display
  `"<name> (too large to show)"`, clear the 3D view, and remain runnable by path. Stale fetches from
  earlier selections are discarded via a monotonic load token.
  Timing: async HTTP fetch; UI updates when the latest fetch completes.
  Order: only the newest `loadToken` renders to [U30].
  Overlap: disabled while {RunningOrHeld}; newer file selection cancels display of older fetches.
  Failure: fetch errors log to {messagesLog} without crashing the viewer.
  - [E14] ([R40]): selecting `/big.nc` (1,200,000 bytes) → `#filename` shows
    `big (too large to show)`, 3D preview clears, and `Run` still sends `$sd/run=/big.nc`.
- [R41] When [U25] is active and {machineState} is `Idle` with a {loadedProgram}, tapping [U15]
  (`Run`) checks [R360] first, then [R42], records the run start in the flight recorder ([R301]), queues `$#`
  (`GET_GCODE_PARAMS_CMD`) to snapshot active `G54` and `TLO`, and then sends `$sd/run=<path>`
  ([C1]).
  Timing: queued `$#` followed by queued `$sd/run=<path>` (+ `?`).
  Order: [R360] → pre-run guards [R42], all before `$#` and `$sd/run=` are sent.
  Overlap: disabled once {machineState} leaves `Idle`, and while [R360] blocks (tooltip [M91]).
  Failure: blocked by [R42] or controller `error:` logged to {messagesLog}.
- [R42] Pre-run safety guards before sending `$sd/run=`:
  - Motion safety block ([R360]), before any other guard: E-Stop or Fault input active, or `Alarm`,
    refuses with [M91].
  - Probe spindle interlock ([I10]): if {loadedProgram} commands `M3`/`M4` while a `PROBE` tool
    ([R283]) is active — explicitly selected in the program (`T<probe> M6` or `T<probe>` with
    `M3`/`M4`) or currently loaded in `{modal}.tool` before any `M6` tool change to a non-probe tool
    — TouchNC blocks execution with [M65] (a loaded probe followed by `T<cutter> M6` before `M3` is
    allowed).
  - Unmeasured tools ([I5]): when a `PROBE` tool is configured ([R283]), every tool referenced by
    {loadedProgram} (including single-tool programs — or `{modal}.tool` when the program declares no
    `T<n>` and a tool `T1`–`T15` is loaded) and the reference probe itself must be measured in
    {tools}; when no probe is configured, only programs referencing more than one tool number
    require measured tools. Unmeasured tools block execution with [M10].
  - Offset vs. geometry mismatch ([R297]): if any tool referenced by {loadedProgram} — or
    `{modal}.tool` (`T1`–`T15`) when the program declares no `T<n>` — has a measured Z offset
    disagreeing with its configured geometry by more than `3` mm, TouchNC logs an error and blocks
    execution with [M73] (not confirmable).
  - Work-zero probing evidence ([R299]): if any axis in `X`, `Y`, `Z` is missing from
    {workZeroProbed}, TouchNC prompts with [M74] (`Cancel` aborts without sending `$sd/run=`;
    `Force run` proceeds to the validation check below).
  - If G-code validation ([R49], [R50]) reported one or more errors, TouchNC prompts with a
    confirmation dialog listing up to 4 errors before proceeding.
  - [E15] ([R42]): program uses `T1` and `T2`, `T2` is not measured → tapping `Run` opens
    `Cannot run` alert and sends no `$sd/run=` command.
  - [E248] ([R42], [I10], [M65]): with `T15` (`PROBE`) loaded, a program with `M3 S1000` before any
    `M6` or a program with `T15 M6` then `M3 S500` is blocked with [M65] and sends no `$sd/run=`; a
    program starting with `T2 M6` before `M3 S10000` is allowed once `T15` and `T2` are measured.
  - [E249] ([R42], [I5], [M10]): with `T15` (`PROBE`) configured, a single-tool program using `T2`
    is blocked with [M10] until both `T15` and `T2` are measured.
  - [E278] ([R42], [R297], [M73]): `T1` (`stickout 50 mm`) is the reference and `T2`
    (`stickout 25 mm`, expected `-25.00 mm`) has measured offset `-12.50 mm` → tapping `Run` on a
    single-tool `T2` program, a multi-tool `T1`/`T2` program, or a tool-less program while `T2` is
    loaded blocks `$sd/run=` with [M73] (`Cannot run`, not confirmable) and logs an error; fixing
    `T2`'s stickout or re-measuring to `-25.00 mm` allows `$sd/run=`.
  - [E279] ([R42], [I5], [M10]): with `T15` (`PROBE`) configured and unmeasured `T2` loaded in
    `{modal}.tool`, tapping `Run` on a tool-less program (`G21 / G0 X10 / M30`) blocks `$sd/run=`
    with [M10] naming `T15, T2` (or `T2` once `T15` is measured) and succeeds once both are
    measured; with `T0` loaded, the same tool-less program is not blocked.
- [R299] Measure work-zero evidence ({workZeroProbed}) starts with `X`, `Y`, and `Z` unprobed and is
  recorded per axis only when a Measure `Set` command (`G10 L20 P1`) succeeds ([R173]) — never by
  manual DRO zeroing ([R22]) or tool-length probing ([R63]). All three flags clear when `$sd/run=`
  is accepted, on controller reset, or on WebSocket disconnect — not when {machineState} leaves
  `Run`, because probe cycles, Measure `Go` and MDI moves also pass through `Run`.
  - [E280] ([R299], [R42], [M74]): fresh session or after manual DRO zeroing → tapping `Run` opens
    [M74] naming `X, Y, Z` (`Cancel` sends no `$sd/run=`; `Force run` proceeds to validation and
    `$sd/run=`); after Measure `Corner` `Set X0 Y0` only, [M74] names `Z`; after Measure `Z`
    `Set Z0` only, [M74] names `X, Y`; once `X`, `Y`, and `Z` are probed via Measure, `Run` skips
    [M74] and sends `$sd/run=`.
  - [E281] ([R299], [R42], [M74]): after `$sd/run=` is accepted — or after a controller reset or
    disconnect — {workZeroProbed} clears so the next `Run` prompts [M74] naming `X, Y, Z` again.
  - [E395] ([R299]): after Measure `Inside` `Set X0 Y0`, a probe cycle, a Measure `Go` move or an MDI
    `G0` (each `Idle → Run → Idle`) keeps `X` and `Y` recorded.
- [R43] Whenever {ProgramLocked} is true (`Run`, `Hold`, `Door0`, `Door1`), TouchNC sets
  `body.programRunning`, blurs focus inside `data-unsafe-while-running` containers, disables
  keyboard jogging, and blocks pointer, keyboard, focus and change events inside unsafe containers
  at the document capture phase ([I1]). Sidebar tabs, `Menu` (`Stop program`, `Calculator`,
  `Status`, `Pins`, `Flight Log`), `#units` (display-only while locked, [R20]), `#active-state`,
  `#coolant`, `#btn-start`, `#fullscreen`, 3D viewer, and overrides stay enabled. When
  {machineState} transitions `Run -> Hold` (e.g. an `M6`/`M0` tool change pause) or
  `Run`/`Hold -> Idle`, TouchNC sends `$G` ([C1]) so the active tool (`T<n>`) and modal state stay
  in sync with the controller.
- [R44] Under [U27], the read-only job status overlay shows `Estimated time ~<dur>` while idle
  before running, `<round(sdPercent)>% · ~<remaining> left` (bold) while {ProgramLocked}, and
  `Done in <elapsed>` after completion ([X3]).
- [R45] [U28] (`-10%`, `F <rate> · <ovr>%`, `+10%`) sends real-time bytes `0x92`, `0x90`, `0x91`;
  [U29] (`-10%`, `S <rpm> · <ovr>%`, `+10%`) sends `0x9b`, `0x99`, `0x9a` ([I9], [C1]). Both
  override panels are enabled only when {RunningOrHeld} is true.
  Timing: immediate real-time HTTP request.
  Order: bypasses line queue ([I9]).
  Overlap: disabled in `Idle`, `Alarm`, `Jog`, `Home`, `Check`, `Sleep`.
  Failure: HTTP errors are logged; telemetry shows actual controller override percentages.
- [R46] Otherwise: tapping `Run` with no file loaded is a no-op (`#btn-start` disabled); cancelling
  the work-zero ([M74]) or validation-error confirmation sends no `$sd/run=` command.

### G-code parsing, comments, validation and job time
- [R47] The G-code parser strips `(...)`/`;...` comments, skips `$` lines, checks `*` XOR checksums,
  runs non-motion words before motion, and outputs work-coordinate mm ([B1]). It handles `G0`/`G1`,
  `G2`/`G3` (incremental `I`/`J`/`K` or `R`, helical Z, `P` turns), `G17`–`G19`, `G20`/`G21`,
  `G90`/`G91`, `G54`–`G59`, `G92`/`G92.1`, `G40`, `G43.1`, `G49`, `G4`, `G80`, `G93`–`G95`,
  `M0`–`M9`, `M30`, `T`, `F`. `G17` arcs chordalize at `0.01` mm (2–10,000 segments); radial error
  `> 0.005` mm and `> 0.001 * r` is flagged as a bad arc.
- [R48] Tool and stock metadata are parsed from comments in active units (`G20`/`G21`), in the
  CAM-neutral format of `docs/gcode-comments.md`:
  - `(TOOL T<n> TYPE=<type> D=<dia> [CR=] [FL=] [SD=] [ANGLE=] [TAPER=])`: corner radius, flute
    length, shank diameter (`0` or missing: the cutting diameter), point angle (`0` or missing: the
    type's default), and side taper (tapered types only). `TYPE` is a standard type (`FLAT`, `BALL`,
    `BULL`, `TAPER_FLAT`, `DRILL`, `WOODRUFF`, … per the document), which sets the simulated shape,
    else a CAMWorks code or a shape word (`BALL`, `V`).
  - Older follow-up comments `(TOOL_CR=...)`, `(TOOL_FL=...)`, `(TOOL_SD=...)`,
    `(TOOL_TYPE=201..223)`, `(TOOL_SHAPE=...)`, `(TOOL_ANGLE=...)` amend the `(TOOL ...)` before
    them.
  - [E33] ([R48]): `(TOOL T2 TYPE=WOODRUFF D=20. CR=0 FL=3. SD=8.)` in `G21` → tool `T2` `Ø20 mm`
    flat, type `WOODRUFF`, flute length `3 mm`, shank `Ø8 mm`.
  - Free-text tool descriptions (when no explicit `(TOOL ... D=)` has appeared) parse mm, fractional
    inch, or decimal inch diameters and shapes. If no tool is found, TouchNC assumes a `Ø6.35 mm`
    flat end mill and emits a warning when cutting below `Z0`.
  - `(STOCK L=<len> W=<wid> H=<ht> [SHAPE=BOX|CYLINDER|TUBE] [ID=<inner>] [X=<x> Y=<y> Z=<z>])` sets
    explicit stock dimensions (and optional shape / tube inner diameter) when `L > 0` and `W > 0`;
    `X`, `Y` and `Z` (all three) give the stock's lowest corner in work coordinates ([R54]).
  - [E16] ([R48]): `(TOOL T1 D=6.35 TYPE=FLAT)` and `(STOCK L=100 W=80 H=25.4)` in `G21` →
    {GCodeModel} records tool `T1` (`Ø6.35 mm` flat) and stock `100 × 80 × 25.4` mm.
- [R49] Validation checks every program against FluidNC / GRBL 1.1 rules ([B1]) and reports errors
  for: lines `> 255` characters, unreadable text, unsupported word letters or G/M codes (including
  `G41`/`G42`, `G43`, `G64`, `G73`/`G76`/`G81`–`G89`, `G90.1`, `G95`, `G98`/`G99`), `G1`/`G2`/`G3`
  with axis words and no `F > 0` (or missing per-line `F` under `G93`), bad arcs, `G0` rapid moves
  below stock top moving sideways or downward (with a starting solid's top surface, [R198]: only
  where the move, sampled every `0.5 mm`, dips below that surface; [R211], [R230]), and cutting
  below stock top with the spindle off.
  - [E17] ([R49]): `G0 Z-2` followed by `G0 X20` below stock top `Z0` → validation error
    `Rapid move (G0) into the stock`.
- [R50] Validation reports warnings (deduplicated by severity and message, logged once per file and
  stock configuration) for: `$` lines inside a program, `#`/`[`/`<` parameters or `O`-words, `G53`/
  `G28`/`G30` machine moves, cutting with `S0`, cutting below `stock.bottom - 0.001` mm, no cuts
  below `Z0`, X/Y travel exceeding {machineLimits} by `> 0.01` mm, default tool assumption, and
  missing `M2`/`M30`.
- [R51] Job time estimation sums rapid move durations (`max(|dx|/rx, |dy|/ry, |dz|/rz)`, using
  configured axis `max_rate_mm_per_min` or `5,000 mm/min` fallback) and feed durations
  (`moveLength / feed`), ignoring acceleration, dwells and tool changes. Remaining time during a run
  uses binary search over move end character offsets at `sdPercent / 100 * model.length`.
  - [E18] ([R51]): single `G1 X100 F600` (100 mm at 600 mm/min) → estimated time `10 s`.
- [R154] Operation boundaries on {GCodeModel} are parsed from `(OP ...)`, `(begin operation: ...)`,
  standalone operation label comments (excluding tool, stock, fixture ([R280]) and machine
  metadata), and tool changes (`T<n> M6`, `M6 T<n>`, or mid-program `(TOOL ...)` comments). Moves
  are partitioned into contiguous `operations` with index, name, move range, estimated time range
  and primary tool, falling back to one operation covering the whole program when no boundaries
  exist.
  - [E85] ([R154]): program with `(OP Rough)` and `(OP Finish)` on `T1` → two contiguous operations
    covering all moves in order.
  - [E86] ([R154]): multi-tool program (`T1 M6` then `T2 M6`) without operation comments → two
    operations named `T1` and `T2`.
- [R280] `(FIXTURE …)` comments (`docs/gcode-comments.md`, [R282]) give {GCodeModel} its workholding
  in work coordinates, read in active units: `(FIXTURE VISE Z=<z> H=<h> [PRESET=KURT-4|KURT-6])` (or
  `STYLE=KURT|PLAIN` with the body keys `JH`, `BH`, `HD`, `BW`, `FW`, `FH` of [R282]; a missing body
  key drops `STYLE`) or `(FIXTURE CHUCK X=<x> Y=<y> D=<dia> Z=<z> H=<h> [BH=…] [JZ=…] [STEPS=…])`,
  then one `(FIXTURE JAW X=<x> Y=<y> A=<deg> W=<w> T=<t>)` per jaw. The last `VISE`/`CHUCK` line
  counts, with the `JAW` lines after it; it is dropped when a key is missing, a size is not
  positive, or a vise does not have 2 jaws (a chuck at least 2). They are never operation names
  ([R154]).
  - [E242] ([R280]): `(FIXTURE VISE Z=-20.000 H=10.000 PRESET=KURT-4)`,
    `(FIXTURE JAW X=0.000 Y=-15.000 A=270.000 W=101.600 T=15.880)` and
    `(FIXTURE JAW X=0.000 Y=15.000 A=90.000 W=101.600 T=15.880)` in `G21` → a `kurt-4` vise on
    `Z-20`, jaws `10 mm` high facing `−Y` and `+Y`, the operations named as without them; in `G20` a
    chuck's `D=4` is `Ø101.6 mm`.
  - [E243] ([R280], [R154]): a vise with one `JAW` line, a `JAW` without `T`, `JAW` lines without a
    `VISE` line, `H=0`, or a chuck without `D` → no fixture, and the same moves, tools and
    operations as without these lines; `(FIXTURE VISE Z=-10 H=5)` before the first move names no
    operation (`Program`), while `(Fixture vise setup)` still does.

### 3D toolpath viewer and stock simulation
- [R52] [U30] renders the {GCodeModel} with Three.js WebGL using an orthographic Z-up camera and
  orbit/pan/zoom controls (touch: 1-finger rotate, 2-finger dolly/pan) ([C3], [N4]). [U31] switches
  between `Top`, `Front`, `Left`, `Right` and `Iso` preset views; [U32] frames currently visible
  layers while preserving the camera angle. The work origin `X0 Y0 Z0` shows the same axis triad as
  the CAM setup view ([R111]): arrows `X` red, `Y` green, `Z` blue, labelled, drawn on top of the
  stock, toolpaths and fixture, 22% of the largest stock (else program) dimension, between 2.5 and
  40 mm.
  Timing: renders on demand via `requestAnimationFrame`.
  Order: viewport resizes and camera moves schedule one frame.
  Overlap: multiple invalidations coalesce into one frame.
  Failure: if WebGL context creation fails, the rest of TouchNC remains operational.
- [R53] Toolpaths render as separate cutting and rapid line segments shifted `+0.02` mm in Z: feeds
  in blue (`#1f5fd6`), plunges in teal (`#00a0a0`), rapids in orange (`#e8590c`), and executed
  segments (from `sdPercent`) in grey (`#b0b0b0`). [U33] toggles cutting paths (default on, except
  auto-hidden when 3D height-grid simulation is chosen) and rapids (default off). A translucent
  magenta tool marker (`#d400d4`) tracks live work position using the program's last tool profile.
- [R54] When no `(STOCK ...)` comment is present, TouchNC guesses a {StockBox} from cut bounds
  (checking edge-0 and symmetric-0 origins, snapping within `0.3` mm to whole mm or `1/16"` in
  `G20`, thickness `max(depth * 1.5, depth + 3)`). A comment's size is placed with its top at `Z0`
  and the centre or a corner at the origin (the first that holds the cuts), or, when it gives the
  lowest corner ([R48]), there with its top at `Z + H`, possibly above `Z0` (a typed thickness keeps
  that top; a typed length, width or origin places X and Y as without it). When a program is loaded
  via CAM `Post` ([R116]) with a non-plain in-process starting solid ([R190], [R198]), the Program
  tab uses that carried starting {StockBox} (including `startMesh`, `startTop` and `startBottom`)
  for static simulation ([R55], [R56]), live Dexel playback ([R156]), passive live carving ([R157])
  and validation until the user edits stock shape, dimensions or origin in [U35] (toggling
  simulation mode `2.5D`/`3D` keeps it, `Reset` restores it) or loads a regular SD file ([R40]) or
  clears the program. [U35] lets the user override stock shape (`Box`, `Cylinder`, `Tube`),
  dimensions, thickness, box origin, and simulation mode (`2.5D` / `3D`), or `Reset` to defaults;
  overrides persist in memory per file path for the session ([X7]).
  - [E245] ([R54], [R48]): `(STOCK L=80 W=30 H=20 X=-30 Y=-10 Z=-18)` → stock `X-30` to `X50`,
    `Y-10` to `Y20`, `Z-18` to `Z2`; a typed thickness `10` gives `Z-8` to `Z2`; origin `centre`
    gives `X±40 Y±15` with the same top; `(STOCK L=40 W=20 H=10 X=0 Y=0 Z=0)` with cuts from `Z8` is
    simulated; without `X Y Z` the stock is centred on the cuts with its top at `Z0`.
- [R55] Simulation method selection chooses `unsupported` when there are no cuts below `Z0`, rotary
  axes (`A`/`B`/`C`) are used, or 3D grid cell size would exceed `1.0` mm; it chooses `layers`
  (2.5D) for any program with a {NarrowNeckTool} ([R93]); otherwise `grid` (3D) for non-flat tools
  (`ball`, `bull`, `v`), more than 50 flat Z levels, or rising sideways cut fraction `> 0.2`;
  otherwise `layers`. In `layers`, ball, bull-nose and V tips are drawn as stacked discs at most
  `0.05` mm thick (the radius at each slice's middle), so chamfers next to undercuts show as fine
  steps. [U34] toggles simulated stock visibility (default on). 2.5D simulation uses inlined
  `manifold-3d` WASM on the main thread (debounced 30 ms, 1 µm depth quantisation) ([N4]).
- [R56] 3D simulation uses a height-grid Z-buffer in an inline Blob Web Worker
  (`MAX_GRID_CELLS = 1,500,000`, cell size `0.05`–`1.0` mm) supporting flat, ball, bull-nose and
  V-bit profiles, falling back to the main thread if `Worker` is unavailable ([C3], [N3]).
  Timing: starts after debounce; terminates any superseded worker on new input.
  Order: only the latest simulation job updates the scene mesh.
  Overlap: older worker results are discarded.
  Failure: unsupported geometry hides the stock mesh and displays `Not supported for this program`
  in [U35].
  - [E19] ([R55], [R56]): program with a `TYPE=BALL` tool cutting below `Z0` → auto-selects `3D`
    height-grid worker simulation and hides toolpath overlay lines by default.
- [R92] When a tool has a flute length `FL`, only its flutes cut. 2.5D: a move piece whose tip spans
  `zLow`–`zHigh` removes material from `zLow` up to `zHigh + FL` (the stock top when higher), and
  the undersides of undercuts are drawn in the wall colour. 3D: a grid cell is lowered only when its
  height is at most the move's highest tip Z over the cell plus `FL`. Tools without a flute length
  cut all the way up.
  - [E30] ([R92], [R93], [R94]): `T1` `Ø10` slot to `Z-3` along `Y10` from `X-10` to `X50`, then
    Woodruff `T2` `Ø20` `TOOL_FL=3` `TOOL_SD=8` along the same line at `Z-6` → 2.5D, material
    remains above `Z-3` beside the slot, an undercut ceiling at `Z-3`, and no [M17].
- [R93] A program that cuts with a {NarrowNeckTool} chooses `layers` (2.5D), even with ball or V
  tools, because the 3D grid cannot represent undercuts. When the 3D grid runs anyway, its undercuts
  are not shown and [M18] is reported for each {NarrowNeckTool}. The tool marker ([R53]) draws the
  shank above the flutes whenever `TOOL_SD` differs from the cutting diameter.
- [R94] The shank (diameter `TOOL_SD`, else the cutting diameter) never cuts. Where its footprint,
  `0.02` mm narrower, passes through stock above the flutes (2.5D: the material left at the end; 3D:
  the cell height at that move), [M17] is reported with the program lines.
  Timing: [M17] and [M18] reach the messages panel when the simulation result arrives.
  Order: after the validation messages; once per file and stock configuration.
  Overlap: results of superseded simulations are discarded and report nothing.
  Failure: a failed simulation reports no [M17] or [M18].
  - [E31] ([R94]): the [E30] Woodruff pass without the `T1` slot → [M17]
    `T2 shank hits the stock above its 3.00 mm flute length`.
  - [E32] ([R94]): `T2` `Ø6` `TOOL_FL=3` cutting `Z-2` then `Z-4` along the same path → no [M17]
    (the first pass cleared the band above the second).
- [R95] A tool with a `TAPER` (tapered types only) cuts with a cone tangent to its tip shape (flat,
  ball or bull nose), out to where the cone reaches the flute length or the stock top. Such programs
  choose `grid` (3D), and the tool marker ([R53]) widens along the taper.
  - [E34] ([R95]): `(TOOL T1 TYPE=TAPER_FLAT D=2 FL=10 TAPER=10)` cutting at `Z-5` → floor `Ø2 mm`
    wide, wall `0.5 mm` beyond it at `Z-5 + 0.5 / tan 10°`, reaching the top `1.88 mm` from the
    path.
- [R260] Generated `(TOOL ...)` comments include `SO=<stickoutMm>` when configured, and omit
  serialized `HOLDER=` geometry so lines stay well within FluidNC's 256-byte line buffer ([C4]);
  holders resolve from the active `T<n>` slot's configured holder (and stickout when `SO=` is
  absent) in {tools} ([R258], [R259]). The G-code parser still accepts legacy or external `HOLDER=`
  (compact bottom-up `d0-d1xh[:finish]` list) and `SO=` comments, attaching `stickout` and `holder`
  to `Tool`.
  - [E212] ([R260]):
    `(TOOL T1 TYPE=FLAT D=6.350 FL=19.000 SD=6.350 SO=25.000 HOLDER=28-28x18:nut,32-32x25:steel)`
    parses into `Tool.stickout = 25` and a 2-segment holder profile; generated CAM `(TOOL ...)`
    omits `HOLDER=` and resolves `T1`'s holder from {tools}.
- [R261] In every 3D toolpath viewer (CAM simulation, Program dry-run simulation, live Program
  execution [R157], and conversational previews), a tool with a holder renders as a multi-material
  3D assembly: cutting flutes at the tip, brushed-steel shank up to `stickout`, and revolved holder
  segments (`LatheGeometry`) shaded by finish (`nut` dark-oxide and `steel-nut` bright steel collet
  nuts, both with hook-spanner slots, `steel` turned metallic, `dark` matte body, `knurled` fluted
  chuck sleeve; sharp profile corners such as cone-to-shoulder edges render as crisp creases, not
  blended into rounded domes). Nut slots are parallel, open at the nut's nose (bottom) face and
  flat-floored: the ER32 `Ø50 × 22.5 mm` nut has 6 slots 5.2 mm wide, 2.75 mm deep and 19 mm long
  (ending 3.5 mm below the nut top); other nuts scale width and depth by Ø and length by height,
  with 6 slots from Ø40 mm and 4 below. Slots are render-only: collision and simulation keep the
  revolved segment envelope. When the holder's name identifies an ER or TG collet system (parsed as
  in [R293]) and its nose segment is such a slotted `nut` / `steel-nut`, a non-probe tool's nut nose
  shows its collet: a front opening (lip) slightly smaller than the collet with a small 45° chamfer,
  and behind it, recessed about 1 mm (at most 15 % of the nut height), the bright-steel collet face,
  an annulus from the tool's shank diameter (bore, with the shank continuing up into it) to the
  collet front diameter (ER per DIN 6499: ER8 8.5, ER11 11.5, ER16 17, ER20 21, ER25 26, ER32 33,
  ER40 41, ER50 52 mm; TG approximate: TG75 25, TG100 33, TG150 46 mm), clamped 0.5 mm inside the
  spanner-slot floors, with 8 thin dark radial slits from ER20 / for TG and 6 below. No collet is
  drawn when the shank leaves less than 0.4 mm of face inside the lip. The collet, opening and slits
  are render-only (like the slots); the Tools preview and holder editor 3D previews ([R258]) draw
  the same assembly. A `PROBE` tool ([R283]) renders as a 3D touch probe (dark-anodized and silver
  housing, tapered stainless stylus, ruby-red spherical ball tip sized to `diameterMm`) fitted below
  any holder. Without a holder, the existing single-mesh cutter/shank rendering is unchanged for
  non-probe tools.
  - [E293] ([R261]): `T1` (Ø10 end mill, `SD=10`, stickout 28) in `ER32` shows, inside the nut's
    nose face at z = 28, a Ø33 bright collet face at z = 29 with a Ø10 bore holding the shank and 8
    radial slits, behind a lip of about Ø29.7; a `Weldon 1/2"` holder, or the ER32 profile given
    only as `HOLDER=` without a resolvable holder name, shows the plain closed nut face; collision
    still uses the Ø50 nut envelope.
- [R374] Outside dry-run playback, the [U30] tool assembly shows the loaded tool `T<n>` ({modal}
  `T`): the program's matching `(TOOL …)` tool when it has one, else slot `T<n>`'s cutter geometry,
  holder and stickout from {tools} when the slot has a diameter, else the program's first tool
  ([R261]). It redraws when the loaded tool or {tools} changes.
  - [E399] ([R374]): a program using only `T3` and `T6`, with `T1` (`6.35mm flat 2FL`) loaded and
    the machine `Idle` → the 3D view shows a Ø6.35 flat `T1`, not `T3`; loading `T3` → it shows the
    program's `T3`.
- [R281] [U30] draws the {GCodeModel}'s fixture ([R280]) as the CAM viewport draws it ([R191]), with
  the posted style and body sizes ([R282]): the Kurt-style vise (jaw plates with cap screws, jaw
  bodies, swooped cast-iron body with side windows, slotted base flange) and parallels, custom jaw
  blocks, or the hollow chuck body under stepped radial jaws, translucent with edges in the light or
  dark theme's colours. It shows in the static preview, dry-run playback ([R156]) and live run
  ([R157]), shows and hides with the stock ([U34]), and leaves the camera framing to the toolpaths
  and stock ([R52]). A program without one shows none.
  - [E244] ([R281], [R280]): the program of [E242] → `program-fixture` with 2 jaw plates (the `−Y`
    one from `Y-30.88` to `Y-15`, `X-50.8` to `X50.8`, top `Z-10`), 4 cap screws, 2 jaw bodies, a
    body, 2 side windows, a base and 2 parallels, framing unchanged; turning [U34] off hides it; the
    dark theme turns the plate fill `#a3afbb` into `#e2e8f0`; a 3-jaw `Ø100` chuck draws its body
    below `Z-20`; a program without `(FIXTURE …)` shows none.
- [R57] Otherwise: invalid or non-positive numbers entered in [U35] are ignored and do not corrupt
  the stock mesh.
- [R155] Live incremental Dexel simulation partitions {StockBox} (`box`, `cylinder`, or `tube`) into
  `32×32`-column spatial tiles (capped at `500,000` columns, cell size `0.08`–`1.0` mm) of sorted
  solid Z intervals, supporting `flat`, `ball`, `bull`, `v`, tapered and {NarrowNeckTool} cutters
  across linear and exact XY arc moves, re-meshing only dirty tiles with [P4] colours and `3×3`
  Sobel-smoothed curved wall and slope normals. When {StockBox} carries an in-process starting solid
  mesh (`startMesh`, [R198]), the simulator slices the closed mesh vertically at each column centre
  into `0`, `1` or multiple disjoint solid Z intervals clamped to `[bottom, top]` (caching the
  initial columns once so `reset()` and backward scrubbing are instant), keeping side holes,
  horizontal bores and overhangs from earlier setups open at `t = 0` and during cutting. Stepping
  backward restores the latest cached operation-start snapshot (or initial stock) and replays
  forward.
  - [E87] ([R155]): Woodruff `Ø20` `FL=3` `SD=8` cutting `Z-7` after a `Ø10` `Z-4` entry slot → side
    columns retain two disjoint solid Z intervals with an undercut ceiling at `Z-4`.
  - [E88] ([R155]): stepping a single short move dirties only the 1–4 spatial tiles touched by the
    cutter footprint rather than re-meshing the full grid.
  - [E218] ([R155], [R198]): a `40 × 20 × 20 mm` starting solid mesh with a horizontal through-hole
    spanning `Z-12` to `Z-6` initializes columns over the bore with two disjoint solid intervals
    `[-20, -12]` and `[-6, 0]` at `t = 0`, renders internal ceiling (`-Z`) and bore wall triangles,
    preserves the bore while cutting above it, and restores the exact multi-interval state on
    `reset()`.
- [R156] On [U25], when a loaded {GCodeModel} has cuts and supported stock, [U71] overlays the
  bottom of [U30] with Play/Pause (`#sim-play`), Prev/Next Op (`#sim-prev-op`, `#sim-next-op`),
  Speed (`#sim-speed`: `1×`, `2×`, `5×`, `10×`, `25×`, `50×`, default `10×`), scrub slider
  (`#sim-scrub`), op/time readout (`#sim-info`), and Reset/Done (`#sim-reset`). Activating playback
  swaps the static stock for live Dexel tiles, animates the 3D cutter (swapping profile on tool
  changes, with `G0` rapids slowed to half the machine rapid rate for visibility and without carving
  the initial rapid from the machine's prior work position or pure vertical upward retracts), and
  greys executed toolpaths; `#sim-reset` returns to the finished stock.
  - [E89] ([R156]): tapping `#sim-next-op` during Op 1 immediately carves Op 1, positions the cutter
    at Op 2's start with Op 2's tool profile, and updates `#sim-info` and `#sim-scrub`.
  - [E90] ([R156]): tapping `#sim-prev-op` more than `0.5` s into Op 2 jumps to Op 2's start;
    tapping `#sim-prev-op` again within `0.5` s jumps to Op 1's start.
- [R157] While {ProgramLocked} is true (`Run`, `Hold`, `Door0`, `Door1`), TouchNC immediately stops
  any active dry-run playback, restores live tool position and SD progress, and hides/blocks the
  playback controls (`#sim-controls`) of [U71] ([I1]); when cutting loads are ready ([R167]), [U77]
  stays visible inside [U71] (read-only, full opacity, tap/drag seeking disabled) with its cursor
  tracking live SD-job progress, and [U71] hides otherwise. On [U25], when a cuttable program and
  supported stock are loaded and an SD job is running (`SD:` reported — not on plain MDI moves),
  TouchNC automatically starts passive live Dexel carving from uncut stock synced to the machine's
  live work position, active tool and `SD:` upper bound (sequential contiguous matching within
  `0.75` mm XY / `0.35` mm Z without jumping ahead of `SD:` or across passes, Z levels, or tool
  changes, freezing on `Hold` and restoring the finished static stock mesh and `#sim-controls` once
  {ProgramLocked} clears). [U71] is also hidden when no cuttable program is loaded.
  - [E91] ([R157], [I1]): dry-run playback running in `Idle`, controller enters `Run` with `SD:` →
    dry-run playback stops, `#sim-controls` hides, `#load-chart` stays visible (read-only) with its
    cursor tracking live progress, passive live Dexel carving tracks live machine position and SD
    progress, and returning to `Idle` restores static finished stock and `#sim-controls`.
- [R163] (removed 2026-12-16: replaced by [R166])
- [R164] (removed 2026-12-16: the load gauge was dropped; the load chart shows the load)
- [R165] [U79] (`Hot spots`, in [U71]) opens [U74], which lists up to `5` moves with the highest
  `P > 0`, highest first, as `Line <n> · <P> W · <MRR> mm³/min · ae <x>% · <op name>` (`ae` only for
  moves with an XY length, op name when known), or `No cutting load`. Tapping a row closes it,
  pauses and jumps live playback to the start of that move.
  - [E100] ([R165]): [E95] → `Line 5 · 140 W · 12000 mm³/min · ae 100%` then `Line 4 · 79 W · …`;
    tapping line 5 puts the cutter at `X10 Y25 Z-2` with playback paused.
- [R166] [U71] is one panel: [U77] on top and the controls row below: playback buttons,
  `#sim-speed`, [U79], `#sim-reset`, then `#sim-info` and `#load-chart-status`. [U77] plots `P` (y,
  `0` to `10 %` above the peak) against playback time (x, [R156]): the highest `P` per pixel column
  as bars, operations as shaded bands, and a cursor at the playback time while playback is active.
  Tapping or dragging on it jumps playback to the start of the move at that time. [U77] hides when
  loads are not available ([R167]).
  - [E98] (removed 2026-12-16: replaced by [R166])
  - [E102] ([R166], [R169]): [U77] open on a two-op program, tapping at `75 %` of its width →
    playback pauses at the start of the move running at `75 %` of the time, `#sim-info` names op 2,
    the cursor at `75 %`.
- [R169] `#sim-info` names the operation under the pointer (or the last tap) on [U77] until the
  pointer leaves, and [U77] replaces `#sim-scrub` once it has loads (`#sim-scrub` is shown
  otherwise).
- [R167] Loads are computed when a program is loaded: 2.5D programs ([R55]) start a background
  height grid, showing `Computing load… <n>%` in `#load-chart-status` (in [U71]) until done; 3D
  programs ([R56]) take them from their stock simulation (`Computing load…` until it finishes).
  [U79] appears once loads are known. A stock too large for the grid shows
  `Load not available: stock too large`.
  Timing: asynchronous (Web Worker); progress updates at least every `2 %` of the toolpath.
  Order: the chart and [U79] update together when the result arrives.
  Overlap: loading another program, or changing the stock, discards a computation in progress.
  Failure: a failed computation shows `Load not available`; playback is unaffected.
  - [E103] ([R167]): loading a 2.5D program starts the height grid, [U71] shows `Computing load… 0%`
    … and then the chart replaces `#sim-scrub` and [U79] appears.
- [R168] (removed 2026-12-19: spindle power limit dropped)
- [E104] (removed 2026-12-19: spindle power limit dropped)

## Flows
### [F3] Load, validate, run and override an SD card CNC program
Goal: the operator loads a G-code program from SD, verifies its 3D stock preview, runs it, adjusts
feed override, and watches it complete.
Start: TouchNC is connected to a Mill in `Idle` with all required tools measured.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Opens `Program` tab and taps `#open-gcode-file` | Lists SD card files; operator picks `/part.nc` | [R40], [R74] |
| 2 | Inspects 3D preview | Parses G-code, runs validation, simulates stock removal, displays estimated time | [R47]–[R56] |
| 3 | Taps `#btn-start` (`Run`) | Passes tool, work-zero, and validation guards, sends `$sd/run=/part.nc`, locks unsafe controls, enables overrides | [R41], [R42], [R299], [R43], [I1] |
| 4 | Taps `#ovr-feed` `+10%` during cut | Sends real-time `0x91` immediately; greys completed toolpath and updates `% · ~left` | [R44], [R45], [R53], [I9] |
| 5 | Program finishes (`M30`) | State returns to `Idle`, unlocks controls, shows `Done in <elapsed>` | [R43], [R44] |

End: the part finishes, all controls unlock, and total runtime is displayed.
