# CAM Operations

## Behavior
### CAM toolpath generation
- [R115] `contour` operations in {camPlan} support optional `side` (`outside` or `inside`, default
  `outside`) and `cutDirection` (`climb` or `conventional`, default `climb`). Every contour toolpath
  needs a known tool diameter (`diameterMm > 0`, parsed from the tool name or provided explicitly;
  `New` tools not yet in {tools} are allowed for preview using a placeholder tool number). Other
  operation types remain stubs ([X8]) and are skipped with a status note. Natively ([R159]), a
  contour never cuts part material: within one tool diameter of the outline the loop widens around
  material in the way, otherwise the op fails (`…covered by part material above Z…`); an inside
  contour without targets cuts only through-holes; the tool plunges only in known air (outside the
  stock or inside a tube bore, after a lead-in of at most `2` tool diameters) and otherwise ramps
  down along the path at `5°`; an open pass (open edge chain or single wall) is extended along its
  end tangents until the whole cutter is outside the stock (at most `2 × D + 10 mm`, never into the
  part), so it plunges in air and leaves the stock completely; where a curved path's chord grazes the
  part's clearance band by a sliver, the path is kept whole when the bridge stays within `0.04 mm` of
  the tool-radius clearance, instead of splitting into a second pass that must ramp in; invalid face
  or edge ids return an error.
  - [E115] ([R115]): an open wall of a `40 × 30` box in `46 × 30` stock (the wall ends at the stock's
    `±Y` sides), `Ø6` flat → the pass at `X23` runs from `Y ≥ 18` to `Y ≤ −18`, plunging in air with
    no ramped entries (it ramped zig-zag at each end before).
  - [E116] ([R115]): the user's `Top.STEP` curved open edge (faces `9`/`14`, `Ø6.35` flat, `12.7 mm`
    deep, `3.175 mm` stepdown) → `1` open path per level with no ramped entries (it split into `2`
    paths with `4` zig-zag ramps before), gouge `0`.
  - [E52] ([R115]): a `contour` operation using `New · 6mm flat 3FL` resolves diameter `6 mm` and
    generates; one using `custom endmill` (no diameter) returns an error naming the operation.
- [R116] In the Electron desktop app, each setup tab's header ([R192]) shows a `Generate G-code`
  button (`#cam-plan-generate`, hidden outside Electron) that generates ONE program for that setup
  (the active setup, [R109], [R193]): only that setup's supported operations, tools and work offset.
  With more than one setup its title names the target
  (`Generate G-code for Setup 2 and open in Program`) and the file name gets the setup name as
  suffix (`/<plan>_<setup>.nc`, e.g. `/Body_Setup_2.nc`; one setup keeps `/<plan>.nc`). It is
  disabled when the active setup has no supported operation (title
  `<setup> has no supported operations to generate; select another setup`, or the add-an-operation
  hint when the plan has none). Operations of several setups are never concatenated into one
  program: each setup is a separate complete program with its own safe start and end, so the
  operator re-fixtures the part between setups; a generation request spanning setups is refused with
  an error. Tapping it generates the setup's supported operations with the native TS/WASM engine
  ([R159]); the FreeCAD reference backend (`engine: 'freecad'`) instead sends the loaded STEP bytes,
  active {CamSetup} transform, placed stock ([R189]), origin and WCS, and supported operations over
  Electron IPC (`cam:generate-gcode`) to `scripts/touchnc_cam.py` run by `freecadcmd` (only
  operations missing from the [R133] toolpath cache are generated; a fully cached plan needs no
  FreeCAD run, [R134]). Both emit the same FluidNC program layout (`assembleNativeProgram`, or
  FreeCAD's `grbl` post-processor with FluidNC fixups): safety reset block
  `G0 <WCS> G17 G21 G40 G90 G94` after `(STOCK …)`, no `G43 Hn`, no canned drill cycles
  `G81`–`G83`/`G98`/`G99` ([R149]), safe tool-change sequence `G90 G0 Z<stockTop+25>` / `M9` / `M5`
  / `T<n> M6` / `G90 <WCS>` on each tool change for FluidNC `atc_tool_table` / `M6_macro`, `G4 P3`
  spindle spin-up dwell when starting a stopped spindle, sub-surface rapids converted to `G1`,
  diagonal retracts split, TouchNC `(STOCK …)`, `(tool name)` and `(TOOL …)` comments, safe end
  `G90 G0 Z<stockTop+25>` / `M9` / `M5` / `M30`. Before generating, TouchNC ensures the tool table
  has been read and compares every tool the program (that setup) uses with its slot in {tools}: when
  every program tool matches the tool in its slot (same geometry and material; cosmetic names
  ignored), the tool table and all measured length offsets are left untouched (unused slots are kept
  too); when at least one program tool is missing from the table or differs and any tool currently
  has a measured length or non-zero offset, TouchNC warns ([M23]) before generating (`Cancel` /
  `Replace & Generate`), and on confirmation (or when no tool lengths are measured) replaces the
  tool table ({tools}) on success with the generated program's tools and structured parameters
  (emptying unused slots, saving `tools.json` per [R122], and clearing all length measurements). On
  success, TouchNC loads the generated program in memory into the `Program` tab ([R40]) for 3D
  preview, stock simulation and program check — never saving to SD or running automatically ([I1]);
  pressing `Run` uploads it to the SD card first before sending `$sd/run=`.
  Timing: native generation runs in the renderer (milliseconds to a few hundred ms per operation);
  the FreeCAD backend uses asynchronous Electron IPC with a `300 s` timeout; the button shows
  `Generating…` while in flight.
  Order: the active setup's operations emit in plan order, in its coordinates and work offset.
  Overlap: one generation in flight at a time; disabled while {ProgramLocked} ([I1]).
  Failure: a missing tool diameter, a refused target, an empty toolpath, or (FreeCAD backend) a
  missing `freecadcmd` or timeout displays an inline error on [U68] without leaving the CAM tab.
  - [E53] ([R116]): generating a `contour` plan on `rounded-cube.step` with a `3mm flat` tool
    produces valid FluidNC G-code (0 validator errors, `(STOCK …)` and `(TOOL …)` comments, no
    `G43 H`), switches to `Program`, and displays the toolpath and simulated stock.
  - [E120] ([R116]): plan `Body` with `Setup 1` (`G54`) and `Setup 2` (`G55`) and operations in
    both: with `Setup 2` active, `Generate G-code` sends only Setup 2's operations and tools, loads
    `/Body_Setup_2.nc` starting `G0 G55 …` and ending `M5` / `M30`; generating both setups' operations
    in one request is refused (no concatenated program); a single-setup plan keeps `/<plan>.nc`.
- [R225] While {connectionStatus} is not `CONNECTED` ([R220]), `Generate G-code` ([R116]) generates
  from the cached tool table ([R223]) without reading or replacing the controller's tool table: no
  [M23] prompt, and [M33] is logged when the table would have been replaced. On success the
  program is loaded in memory into `Program` without switching tabs (`Program` is disabled
  offline), and [M34] is shown as plan status and logged; it runs from `Program` once connected
  (uploading to SD first, [R116]). The tool table is not replaced later on connect.
  Timing: as [R116], without the tool-table read wait.
  Order: generate → load into `Program` → [M33] (if needed) → [M34].
  Overlap: as [R116].
  Failure: as [R116].
  - [E175] ([R225]): offline, cached table `T1 6mm flat`, plan uses `T1 6mm flat` and
    `T2 3mm ball` → G-code `/Body.nc` is generated and loaded into `Program`, the CAM tab stays
    shown, no `$T` command is attempted, and [M33] then
    `/Body.nc is loaded in Program; run it once FluidNC is connected` are logged.
- [R117] `PlanTool` supports optional `fluteLengthMm` (parsed from names such as `12mm woodruff 4mm`
  or `12x4 woodruff`, or given as `toolFluteLengthMm`) and `shankDiameterMm` (`toolShankDiameterMm`,
  default `min(diameterMm / 2, 8)` for `WOODRUFF`). `slot` operations accept an optional clear
  plunge/retract `entryPoint` (`[x, y]` work mm) or `entryFaceId`.
  - [E54] ([R117]): `12mm woodruff 4mm` parses `type: WOODRUFF`, `diameterMm: 12`,
    `fluteLengthMm: 4`, emitting `(TOOL T<n> TYPE=WOODRUFF D=12.000 FL=4.000 SD=6.000)` ([R93]).
- [R118] `slot` operations generate G-code natively ([R159]; FreeCAD reference alongside `contour`
  and `pocket`, [R116], [R121]): a slot is an undercut when it uses a `WOODRUFF` cutter, names an
  entry point or entry face, or targets a downward-facing ceiling; other (open) slots are cut like a
  pocket ([R121]); undercut/`WOODRUFF` slots require `fluteLengthMm <= slotHeight`, offset the 2D
  B-rep mid-slot air cavity (`makeOffset2D` with arc joins so concave fillets smaller than the
  cutter radius trim cleanly without gouging), verify a 3D collision-free vertical entry/retract
  corridor and shank clearance against the STEP solid, plunge at the entry point, feed radially
  across Z levels (`z_floor` to `z_ceiling − fluteLengthMm`) and radial passes—natively ([R159])
  balancing radial stepover on full-flute top Z passes when subsequent Z stepdowns are shallower
  (never exceeding `stepoverPercent`), optionally (`cornerPeel: true`, default `false`; shown as
  `Corner peel: On` on [U68] cards) morphologically rounding concave corners (`(cs ⊖ B_r) ⊕ B_r ∩ cs`)
  on main radial passes and peeling each remaining concave corner locally via a constant-engagement
  radius schedule down to `< 0.02 mm` cusp (guarding fitted arcs against cavity overshoot),
  bridging short shank-clear corner gaps along the offset cavity loop into continuous curves,
  ordering remaining chains by nearest neighbour, trimming/fast-linking (`(LINK)`) already-cleared
  open-air sections from same-setup IPW (`restMachining !== false`, [R159]) and proven cleared cavity
  interiors, linking directly through the open cavity (or via minimal pull-in waypoints with extra
  wall and shank clearance, falling back to the entry point when not provably clear), and stepping
  down axially only at a verified vertical-clear point—and return to the entry point once at the end
  before lifting `Z` (any collision or blocked entry returns an error).
  - [E55] ([R118]): a `16mm woodruff 4mm` (`SD=6 mm`) slot in a `5.2 mm` tall, `3.5 mm` deep
    internal undercut off an open bore plunges in the bore, cuts 2 Z levels in radial arc passes,
    and returns to the bore before lifting `Z`; a `6 mm` thick cutter, colliding shank, or blocked
    entry returns an error.
  - [E109] ([R118]): `Body.STEP` embedded Ops 1 (`adaptive`) + 2 (`slot`, `T2 Ø15.32 × 2.35 mm`
    Woodruff, `8 %` stepover, `400 mm/min`, 3 Z levels `-7.35`, `-8.78`, `-10.20`, `cornerPeel: true`) →
    concave-corner peeling, top-Z axial/radial balancing, and IPW open-air fast-linking reduce Op 2
    peak cutting power from `51.6 W` (`31.6 W` for `≥ 0.5 mm³`) to `≤ 20 W` (`~19.2 W`, peak /
    time-weighted median `≤ 2.2 ×` vs `10.1 ×`), shorten Op 2 cycle time from `272 s` to `≤ 210 s`
    (`~186 s`), and pass with `0` gouge, `≥ 99 %` leftover in tolerance (`100 %`), and `0` validator
    errors.
- [R121] `pocket` operations generate G-code natively ([R159]; FreeCAD reference
  `Path.Op.PocketShape`, [R116]): accepting horizontal floor faces (filtering redundant sidewalls of
  selected floors), vertical walls (blind or through), or closed edge loops; using concentric
  `Offset` clearing, `cutDirection` (`Climb`/`Conventional`), `stepoverPercent` (`1`–`100%`, default
  `50%`), `stepdownMm`, positive `ExtraOffset` for `stockToLeaveMm`, and floor-clamped depths (never
  gouging below a selected horizontal floor). For coplanar floor faces with open inner bores/holes
  (adjacent walls extending only downward), solid overhangs above the floor (such as undercut lugs),
  or `tube` stock, TouchNC builds a 2D open-sky clearing face via `Path.Area` that keeps rising
  solid islands, opens downward bores/holes so cutters wider than an annular ledge can cut freely,
  clips out any overhanging solid's XY shadow to avoid collisions, and skips redundant center
  air-cutting inside an open tube bore. A pocket targeted by a single flat closed edge loop on
  `tube` stock likewise clears only the loop's region minus the bore's air (keeping a tool diameter
  + 2 mm plunge band inside the bore), falling back to the full loop when that ring is too narrow.
    Empty targets or zero cutting moves return an error. Natively, entries never plunge into solid
    (a plunge in pre-cleared air such as a tube bore, else a `5°` helix, else a ramp along the
    ring), links stay at depth only through already-cleared material ([R132]), rings that would only
    cut air are skipped, floors selected at several heights are pocketed one height at a time from
    the top (keeping the floor clamping), and stepovers above `50%` add rings where the next ring
    would leave an uncut core.
  - [E59] ([R121]): a blind `30 × 20 × 8 mm` rectangular pocket targeted by its floor face with a
    `6mm flat 3FL` cutter, `stepdownMm = 4`, `stepoverPercent = 50`, `stockToLeaveMm = 0.5`,
    `cutDirection = climb`, and `depthMm = 8` cuts 2 Z levels (`-4`, `-8`) inset `0.5 mm` from the
    pocket walls with 0 validator errors and removes material in stock simulation; a `Ø25 mm` cutter
    larger than a `16 mm` pocket fails with no cutting moves.
- [R131] `chamfer` operations generate G-code natively ([R159]; FreeCAD reference `Path.Op.Deburr`,
  [R116]) with a `CHAMFER`, `V`, `SPOT_DRILL` or `COUNTER` tool of known diameter and included tip
  angle (`tipAngleDeg` from {tools}, else from the name such as `12mm 90deg chamfer`; `CHAMFER`,
  `SPOT_DRILL` and `COUNTER` default to `90°`, a `V`-bit without one or another tool type is refused
  before FreeCAD runs; the cutter has a sharp tip and its `(TOOL …)` comment carries `ANGLE=`).
  Targets: convex top edges in `edgeIds` (horizontal, between an up-facing horizontal face and a
  face hanging down from it), a horizontal face or wall in `faceIds` (its convex top edges), or a
  planar or conical chamfer face of the model (normal pointing up and sideways). Sharp edges are
  chamfered `chamferWidthMm` wide (`0.01`–`100 mm`, the horizontal width on the top face; required
  for them). A chamfer face is cut through its bottom edge to its own width; `chamferWidthMm`
  (measured from the virtual sharp corner) overrides it and the checks show the difference. The tip
  runs `extraDepthMm` (`0`–`10 mm`, default `0.1 mm`) below the chamfer, offset
  `extraDepthMm · tan(angle / 2)` to the open side, at
  `Z = edge Z − width / tan(angle / 2) − extraDepthMm` (a chamfer face ending on a floor uses no
  extra depth); `stepdownMm` splits it into passes. The open side is found from the part (pocket and
  hole rims inside, outer outlines outside), so `side` is ignored (and not shown on the card); each
  closed edge loop is its own Deburr operation and each open multi-edge chain is computed per edge
  (since Deburr follows only the first edge of an open wire) and stitched back into one continuous
  pass per Z level without retracting and re-plunging at connected vertices, oriented so `climb`
  keeps the part on the cutter's right (`conventional` on its left). Errors: no `chamferWidthMm` for
  sharp edges, an edge that is not a convex top edge, a face that is not a top face, wall or chamfer
  face, a chamfer face whose slope needs a tool angle more than `1°` off, a concave bevel under a
  rising wall, or `width + extraDepthMm · tan(angle / 2)` beyond the tool radius. The gouge check
  ([R124]) measures against the part with the planned chamfers of sharp edges cut (the widest per
  edge); leftover ([R126]) is measured on targeted chamfer faces, so a gouge-free chamfer of sharp
  edges is `pass` with the reason `leftover not measured (no modelled chamfer face)`. [U68] cards
  show `Chamfer` and `Extra depth` in active units.
  - [E68] ([R131]): on an `80 × 40 × 20 mm` block with a `30 × 20 × 8 mm` pocket and a `Ø10` through
    hole, a `12mm 90deg chamfer` chamfers the pocket rim `1 mm` wide in one CCW loop at `Z-1.100`
    `0.1 mm` inside the pocket walls (0 validator errors, a `1.1 mm` groove in the simulated stock,
    no gouge) and the outer outline in one CW loop `0.1 mm` outside with rounded corners; a modelled
    `1 mm` 45° countersink and front edge chamfer are cut to their own width (the countersink CCW at
    `R4.9`) and pass; `chamferWidthMm = 1.5` on the countersink gouges `≈ 0.35 mm`; a `60°` tool on
    it, or a `6 mm` chamfer (needs radius `6.1 mm`), is refused. On the user's `Body.STEP` the
    counterbore floor's bore rim chamfers `0.5 mm` with a `6mm 90deg chamfer` down to `Z-14.6`
    without gouging, and the concave 45° counterbore bevel is refused.
- [R147] `face` operations generate G-code natively ([R159]; FreeCAD reference `Path.Op.MillFace`,
  [R116]) with a `FLAT`, `BULL`, `FACE` or untyped tool of known diameter (`diameterMm > 0`; drills,
  ball endmills, Woodruff cutters, chamfer/V/spot/countersink/center tools, taps, reamers, boring
  bars and thread mills are refused before FreeCAD runs). Targets:
  - Explicit horizontal upward-facing planar `faceIds`: faces those surfaces from `stock_z_top` down
    to their Z (or `stock_z_top − depthMm` when `depthMm` is set, matching step height from model
    top when facing a lower shelf) plus axial `stockToLeaveMm`. Any non-horizontal or
    downward-facing face is refused. Raised solid areas of the part above final Z (bosses, walls)
    are projected and subtracted via `Path.Area` (`ExcludeRaisedAreas = true`, `Offset` clearing
    around islands) so the cutter clears open outer edges and corners (`+ R + 0.2 mm`) without
    gouging taller features.
  - No `faceIds` (whole stock top): faces the entire stock top (`box`, `cylinder` or `tube`,
    skipping the hollow centre of large tube bores) from `stock_z_top` down to model top Z (or
    `stock_z_top − depthMm`) plus axial `stockToLeaveMm`, using `ZigZag` clearing (`Angle = 0`) when
    clear of islands. Parameters: `stepoverPercent` (`1`–`100%`, default `60%`), `stepdownMm`, axial
    `stockToLeaveMm` above final Z, `cutDirection` (`Climb`/`Conventional`), `keepToolDown` ([R132],
    default `true`), `spindleRpm` and `feedMmPerMin`; `side` is ignored (and not shown on [U68]
    cards). Verification ([R124], [R126]): swept bands at and above model top are recorded for
    leftover analysis, `target_faces` selects the targeted `faceIds` (or all horizontal
    upward-facing model faces at the nominal target Z when `faceIds` is empty), and expected
    leftover on horizontal faced surfaces equals the axial `stockToLeaveMm`.
  - Native ([R159]): raised areas are also excluded when whole-stock facing goes below the model
    top, each level is entered from air beside the stock, from already-faced area or on a `5°` ramp
    (never a straight plunge), rings that only cut air are skipped, and `ZigZag` levels alternate
    direction so the tool can stay down between levels.
  - [E78] ([R147]): on a `60 × 40 × 10 mm` block with `2 mm` top and `3 mm` side stock margin, a
    whole-stock `face` op (`16mm face mill`, `stepdownMm = 1`) cuts `Z-1` and `Z-2` with `0`
    validator errors, `0 mm³` gouge and `100%` leftover in tolerance (`pass`), and works on cylinder
    stock; an explicit top-face op with `stockToLeaveMm = 0.5` stops at `Z-1.5` and passes at
    `0.5 mm` expected leftover; on a stepped part with a raised `20 × 20 × 10 mm` centre boss,
    facing the lower shelf clears it (`100%` in tolerance) with `0 mm³` gouge against the boss and
    honours `keepToolDown`; drill/ball/Woodruff tools and vertical wall faces are refused.
- [R149] `drill` and `spot_drill` operations generate G-code natively ([R159]; FreeCAD reference
  `Path.Op.Drilling`, [R116]), targeting vertical ([R181]) cylindrical hole faces in `faceIds` and/or
  horizontal circular hole-rim edges in `edgeIds` (multiple holes share one operation, deduplicated
  by XY centre and grouped by `(StartDepth, FinalDepth)` when tops or depths differ; outer bosses
  and non-hole faces/edges are refused). Tool validation (before FreeCAD runs): `drill` accepts
  `DRILL` (default `118°` tip), `CENTER` (`90°`), `SPOT_DRILL` (`90°`), `FLAT` or untyped tools and
  refuses other types; `spot_drill` accepts `SPOT_DRILL`, `CENTER`, `CHAMFER`, `V` (requiring
  `tipAngleDeg`), `COUNTER` or `DRILL` and refuses `FLAT`, `BALL`, `BULL`, `FACE`, `WOODRUFF`,
  `THREAD_*` and untyped tools. Depths: omitting `depthMm` on `drill` drills to each hole's bottom —
  extending through holes that reach the part bottom by the tool tip cone height
  (`r / tan(tipAngle / 2)`) so the full diameter breaks cleanly through, stopping at the coaxial
  conical bottom apex when present, or stopping at a blind hole's bottom `ZMin`; explicit `depthMm`
  drills to exact tip depth `holeTop − depthMm`. `drill` supports optional `peckDepthMm`
  (`0.05`–`1000 mm`, displayed as `Peck` on [U68] cards in active units), setting FreeCAD
  `PeckEnabled`/`PeckDepth`. `spot_drill` plunges `depthMm` below the hole top, or
  `min(1.5, toolRadius · 0.6, holeRadius · 0.8 / tan(angle / 2))` (clamped to hole depth, at least
  `0.2 mm`) when omitted. FluidNC compatibility: FreeCAD's `grbl` post
  (`translate_drill_cycles = True`) and `fluidnc_fixups` defensively expand all `G81`/`G82`/`G83`
  canned cycles and strip `G80`/`G98`/`G99` into pure `G0`/`G1` (+ `G4` dwell) moves with zero
  canned cycle words in the output. Pure vertical plunges (including `G81`–`G83` commands in
  `op.Path.Commands`) sweep vertical cylinder/cone bands in [R124]/[R126] (with pointed tip cones
  via `tool_profile`) and remove round holes in both 2.5D layer (`stockSim`) and 3D height grid
  (`heightGrid`) stock simulation; `drill` targets its hole wall faces (and coaxial cone bottom) for
  leftover, while `spot_drill` has no leftover target faces (`unchecked`, still gouge-checked).
  Natively, holes covered by part material above their top, or whose centre is solid just below the
  top, are refused (FreeCAD would drill through the part), `peckDepthMm` outside `0.05`–`1000 mm` is
  refused, and each depth group after the first continues from the previous group's last hole.
  Start and retract heights, and the optional `startZ`: [R230].
  - [E80] ([R149], [R124], [R126]): on a `60 × 30 × 15 mm` block with two `Ø6 mm` through holes at
    `X-15 Y0` and `X15 Y0`, a `6mm drill` (`peckDepthMm = 4`) emits pure `G0`/`G1` peck plunges at
    both centres down to `Z-16.803` with zero `G81`/`G82`/`G83`/`G98`/`G99` words, `0` validator
    errors, `gouge.ok = true` (`volumeMm3 = 0`), and `100%` hole-wall leftover in tolerance; an
    oversized `8mm drill` on the `Ø6` holes reports `gouge.ok = false` (`maxDepthMm ≈ 1.0 mm`); a
    `10mm 90deg spot drill` spots both centres to `Z-1.500` with `gouge.ok = true`.
  - [E124] ([R149], [R179], [R180], [R181]): the same plate (`60 × 30 × 15 mm`, `Ø6` through holes at `X±15 Y0`)
    turned `−10°` about model Y, in `Setup 2` (`G55`) with tilt `Y 10°` and Z0 at `model top`, drills both holes straight
    down along Z at `X±15 Y0` to `Z-16.803` (the untilted plate's plunges) in a `G0 G55 …` program
    with no `G68`; without the tilt the leaning holes are refused with `Face #<n>: hole axis 10.0° off
    vertical; tilt the setup Y 10.0° to drill it.` Turned `0.3°` they drill; `−1°` gives `1.0° … tilt
    the setup Y 1.0°` for drill, spot drill and rim edges; `12°` about X gives `tilt the setup X
    -12.0° to bore/ream/thread-mill it`; `8°` about both axes says no single tilt makes it vertical;
    `60°` keeps `is not a vertical cylindrical hole face`.
- [R230] A `drill` / `spot_drill` cycle ([R149]) starts at each hole's top (the highest point of its
  targeted faces or rim), lowered to the starting solid's highest point within the tool radius of the
  hole axis ([R200]) when that is lower and above the hole bottom; an optional `startZ` (work Z, mm)
  replaces it for every hole of the operation (depths still count from the hole top). Holes group
  by (start, final depth). The travel plane stays FreeCAD's `max(stock top + 3, start + 2)`; the
  retract plane R, from which pecks count and to which every peck retracts, is the travel plane for a
  start at or above the stock top (FreeCAD parity) and `start + 1 mm` below it (e.g. a counterbore
  floor). Descent: without a starting solid a rapid to the travel plane; with one a rapid to `2 mm`
  above the solid's highest point within the tool radius `+ 3 mm` of the axis (the [R211] rule, not
  below R, at most the travel plane); then pecking feeds to R, a single plunge feeds straight to its
  depth and retracts to the travel plane. Between holes the tool retracts to the travel plane.
  Failure: `startZ` at or below a hole's final depth is refused with `startZ <z> is not above the
  bottom of the hole at X<x> Y<y> (Z<final>).`, outside `±10000` with `startZ must be a number from
  -10000 to 10000.`; a `startZ` below the automatic start appends `; start Z<z> is below the material
  over <the hole | all n holes | k of n holes>: the first peck|plunge cuts from the material top`.
  - [E180] ([R230], [R211]): the [E124] plate with `Ø9.5 × 6` counterbores over `Ø6.35` through
    holes, from the turned stock block, `peckDepthMm = 1.5`: pecks count from and retract to `1 mm`
    above the counterbore floor (over `9 mm` below the stock top), the rapid stops `2 mm` above the
    block within `6.175 mm` of each axis, the post keeps it and the program checks clean; `startZ`
    `2 mm` below the floor starts there (noted), `3 mm` above starts higher; `startZ` below the hole
    bottom or `20000` is refused. On the flat [E80] plate without `startZ` the G-code is unchanged;
    `startZ = -2` pecks from `Z-1`. (Session Setup 2: 15 pecks per hole from `Z9.304`; now a rapid to
    `Z4.580`, a feed to `Z-4.696` and 5 pecks.)
- [R181] Hole axes (cylindrical hole/bore walls and circular rim edges) count as vertical only within
  `0.5°` of work Z, for `drill`, `spot_drill`, `bore`, `ream` and `thread_mill` targets and for
  circle snapping and exact-circle slicing in `contour`, `engrave`, stock slicing and gouge checks.
  A targeted hole leaning `0.5°`–`45°` is refused with `hole axis <a>° off vertical; tilt the setup
  <X|Y> <t>° to <verb> it` ([R179]; the tilt is relative to the current frame), or, when it leans in
  both X and Y, that no single tilt makes it vertical.
- [R151] `bore` operations generate helical boring G-code natively ([R159]; FreeCAD reference
  `Path.Op.Helix`, [R116]) using a `FLAT`, `BULL` or `BALL` endmill (or untyped, defaulting to
  `FLAT`; `DRILL`, `WOODRUFF`, `V`, `CHAMFER`, `SPOT_DRILL`, `COUNTER`, `CENTER`, `THREAD_*`, `TAP`
  and other non-endmill types are refused before FreeCAD runs) whose diameter is strictly smaller
  than every targeted bore diameter (minus `2 · stockToLeaveMm`). Targets: one or more vertical
  internal cylindrical bore wall faces (deduplicating split half-cylinders and accepting circular
  blind-bore floors) and/or horizontal circular hole-rim edges in `edgeIds`; external bosses and
  non-circular targets are refused. Parameters: `stepdownMm` sets `HelixMaxPitch` (helical descent
  per revolution with `StepDown = StartDepth − FinalDepth`), `stepoverPercent` (`1`–`100%`, default
  `50%`) sets concentric radial passes starting from `StartAt = Inside`
  (`inner_radius = toolRadius`) outward to
  `outer_radius = boreRadius − toolRadius − RadialStockToLeaveOuter`, positive `stockToLeaveMm` sets
  `RadialStockToLeaveOuter` (leaving wall stock without overcutting), `cutDirection` (`climb` = CCW
  `G3` inside hole, `conventional` = CW `G2`), `depthMm` (optional override from hole top),
  `FinishHelixCircle = true`, and vertical retract (`RetractFromWall = false`). Holes of different
  `(StartDepth, FinalDepth)` group top-down into separate `Helix` ops. Helical `G2`/`G3 X Y Z I J`
  moves are preserved by `fluidnc_fixups`, split per Z slice (`GOUGE_Z_BIN`) for the gouge and
  leftover checks ([R124], [R126]; shrink-artifact center pinholes `<= 2 · tolerance` are omitted
  from leftover bands), and simulated cleanly in stock preview (`stockSim` / `heightGrid`); target
  faces include the cylindrical bore wall(s) and, when reached, any blind bore floor or counterbore
  seat. [U68] op cards omit `Side` for `bore`. Natively, a bore is refused when part material lies
  inside its swept circle between the bore bottom and top (e.g. lugs or a post) or covers the hole
  above its top.
  - [E82] ([R151]): on an `80 × 40 × 20 mm` block with a `Ø12 × 10 mm` blind bore, a `Ø20` through
    bore and a `Ø6 × 10 mm` small hole, a `6mm flat 3FL` bores the `Ø12` hole in helical `G3` arcs
    (`R = 3 mm`, `stepdownMm = 2`, 0 validator errors, stock simulation removes the bore); with
    `stockToLeaveMm = 0.5` it leaves `≈ 0.50 mm` on the bore wall with `gouge.ok === true` and
    `Pass`; with `stockToLeaveMm = 0` it achieves `gouge.ok === true` and `inTolPercent >= 99%`
    (`Pass`); boring the `Ø20` hole with `stepoverPercent = 50` emits concentric inner-to-outer
    passes clearing the center and wall (`Pass`); a `Ø10` endmill on the `Ø6` hole or a `DRILL` tool
    returns an error.
- [R153] `adaptive` operations generate constant-engagement adaptive clearing G-code natively
  ([R159]; FreeCAD reference `Path.Op.Adaptive`, [R116]) using a `FLAT`, `BULL`, or untyped endmill
  (`diameterMm > 0`; `DRILL`, `WOODRUFF`, `V`, `CHAMFER`, `SPOT_DRILL`, `COUNTER`, `TAP`, `BALL` and
  other types are refused before FreeCAD runs). `cutDirection` defaults to `climb`; `both` (accepted
  only on `adaptive` operations — rejected on other operation types, displayed as `Cut: Both` on
  [U68] cards) enables native bidirectional/mixed roughing on open active peel chains (reversing a
  chain when its end is closer to the cutter so successive passes step directly outward at cutting
  depth with zero lift and zero return glide, while closed peel rings and the final perimeter
  profile pass remain strictly climb-only; `conventional` still climb-mills with a notice, and the
  FreeCAD reference backend climb-mills only). `side` defaults to `inside` (floors, walls, or edge
  loops with helical ramp entry `5°`, `10`–`100%` helix diameter, reusing [R121] open-sky/overhang
  helpers; on `tube` stock the open center bore is passed via `Adaptive2d`'s `clearedArea` rather
  than punching a fake inner island so the tool plunges in open air and spirals smoothly outward
  when the bore exceeds the tool diameter); `outside` clears only the exterior around a boss or
  filled outer silhouette (`UseOutline = true`, filling interior holes of hollow rings/tubes and
  treating tube bores as pre-cleared air so the cutter never enters an internal bore), with
  `OperationType = "Clearing"`, `FinishingProfile = true`, `Tolerance = 0.12`,
  `LiftDistance = 0.25 mm`, `StepOverPercent` (`1`–`100%`, default `20%`), `StockToLeave`, and
  `KeepToolDown` (`keepToolDown !== false`). Natively, when remaining uncut material splits into
  disconnected lobes or corners, each lobe is cleared locally (depth-first, nearest-neighbor order)
  before moving on; chain starts that push into thick stock (a radial step out of cleared air, or a
  chain running up a wall into a new band) get lead-in ramps on which the stock taken grows only as
  fast as keeps the modelled radial width within the stepover (closed rings spiral on and overlap
  the ramp, climb only; open chains ramp back toward their start against the cut direction, then cut
  forward), and open chains whose radial width elsewhere exceeds `1.2 ×` the stepover get a
  half-stepover sub-peel; between cuts and Z levels (when `keepToolDown` is enabled), the cutter
  eases smoothly off the wall into cleared air with a `+0.25 mm` floor lift and glides along a
  collision-free string-pulled route through the eroded cleared interior (up to `max(25·D, 200 mm)`)
  instead of retracting to safe Z. When same-setup rest machining is active
  (`restMachining !== false`, [R159]), each Z level unions prior-cleared stock into pre-cleared air
  and subtracts it from stock material before peeling — skipping already-cleared Z levels
  (`< 0.02 mm²` uncut), plunging directly in open cleared air (`0` helix), peeling only remaining
  uncut corners/walls, and caching 2D plans across Z levels with identical IPW slice keys. The
  native perimeter finishing profile (exact `StockToLeave` on the walls) runs once per clearing
  region at its deepest Z level, after the last peel there, since it follows the same XY walls at
  every level and its flutes clean the wall above; it is added at a higher level only where the
  wall band above that level would be beyond `fluteLengthMm` of the deepest pass (no flute length:
  deepest level only). `finishPass: false` (`adaptive` only, default `true`; shown as
  `Finish pass: Off` on [U68] cards; FreeCAD `FinishingProfile = False`) skips the finishing profile,
  e.g. when a following `contour` finishes the walls or the loop would run around walls that need no
  finishing. Gouge
  checks ([R124]) retain bands `20 mm` beyond part bounds so outside leftover ([R126]) verifies
  outer walls.
  - [E112] ([R153]): an `adaptive` op on the `30 × 20 × 8 mm` rectangular pocket (`Ø6` flat,
    `stepdownMm = 3`, levels `Z-3`, `-6`, `-8`, `stockToLeaveMm = 0.2`) runs the perimeter loop only
    at `Z-8` with `20 mm` flutes; with `6 mm` flutes it also runs at `Z-3` (the `Z0`…`Z-3` band is
    above the `Z-8` pass's reach of `Z-2`) but not at `Z-6`.
  - [E117] ([R153]): the same op with `finishPass: false` runs no perimeter loop at any level and
    has a shorter cycle time.
  - [E84] ([R153]): on an `80 × 40 × 20 mm` block with a `Ø16 × 6 mm` circular pocket and a
    `30 × 20 × 8 mm` rectangular pocket, an `adaptive` op (`6mm flat 3FL`, `stepoverPercent = 20`,
    `stepdownMm = 3`, `stockToLeaveMm = 0.2`) clears the circular pocket with helical `G3` ramp
    entry, `0` validator errors, gouge `0`, and wall leftover `≈ 0.20 mm` (`Pass`); outside clearing
    (`side: "outside"`) on a `40 × 30 × 15 mm` block in `60 × 50 × 15 mm` stock (`depthMm = 10`,
    `stockToLeaveMm = 0.2`) clears outside the perimeter with gouge `0` and all four outer walls at
    `0.20 mm` (`100%` in tolerance); on a `Ø80 OD / Ø50 ID` `tube` stock with an annular
    `Ø64 × 6 mm` counterbore, inside `adaptive` clearing plunges in the open bore and spirals
    outward with gouge `0`, `0` rapid-cut warnings, and wall leftover `≈ 0.20 mm` (`Pass`);
    `cutDirection: "both"` on the rectangular pocket and `Body.STEP` completes with `0` validator
    errors, `0` deep gouge, strictly fewer `G1 Z` lifts and shorter cycle time than `climb`, and a
    climb-only final perimeter pass; a `DRILL` or `WOODRUFF` tool is refused before FreeCAD runs.
  - [E107] ([R153]): `Body.STEP` embedded Op 1 (`adaptive`, `T1 Ø6.35 mm` flat, `400 mm/min`, `20 %`
    stepover, `Cut: Both`, tube stock) → no radial push after the bore plunge and no head-on push at
    the bayonet lobe corners: the peak move power (moves removing `≥ 0.5 mm³`) is at most `1.5 ×`
    the time-weighted median power (was `4.1 ×`, `87 W` vs `21 W`), the cycle time is no longer than
    before (`5:34` vs `6:02`; `Climb` `5:47` vs `6:30`), and gouge is `0`.
- [R172] Native ops with `feedOptimize: true` (default off; `Feed opt` on [U68] cards) keep their path
  but split cutting moves into `≤ 1 mm` segments (arcs into sub-arcs), take each segment's power `P`
  from a height-grid simulation ([R160]) after the setup's earlier ops, and set its feed to `F ×
  clamp(target / P, feedOptMinPercent (50 %), feedOptMaxPercent (100 %: reduce only; ≤ 300 %))`;
  target = the op's time-weighted `p75` (default) or `median` segment power, or `feedOptTargetW` W
  ([R161]). Equal-feed segments merge back; the op result notes target, peak and cutting time.
  - [E108] ([R172]): `Body.STEP` embedded Op 1 with `feedOptimize: true` (`p75`, `50`–`100 %`) →
    peak move power `40.5 W` → `33.6 W` (peak / time-weighted median `1.28` → `1.09`), cycle time
    `5:34` → `5:35`, no feed above `400 mm/min`, gouge `0`; with `feedOptimize` off the G-code is
    unchanged.
- [R159] Native TypeScript + `manifold-3d` WASM CAM generators and verifiers (`src/cam/native/`)
  implement all 13 generated op types (`face`, `adaptive`, `contour`, `pocket`, `slot`, `chamfer`,
  `drill`, `spot_drill`, `bore`, `thread_mill`, `ream`, `engrave`, `surface_3d`) plus 3D gouge
  checking ([R124]) and 3D leftover/deviation analysis ([R126]–[R130]) directly from the loaded
  {StepModel} without requiring FreeCAD, emitting FluidPost-compatible G-code ([R116]). Specifically
  for the four native-only ops:
  - `thread_mill`: single- or multi-pass helical internal/external thread milling (`threadPitchMm`,
    optional `threadMajorDiameterMm`, `threadHand`, `threadDirection`) using pure `G0`–`G3` moves
    (no canned cycles), tangential arc lead-in/out, and internal centerline feed compensation.
  - `ream`: precision hole finishing (`REAMER` or `FLAT` within `+0.05/−0.5 mm` of hole diameter)
    with single continuous feed plunge, bottom dwell, and `G1` feed-out retract (no pecking or rapid
    retract inside the hole).
  - `engrave`: 2D/3D edge chaining (`edgeIds` or `faceIds` outlines) at shallow `depthMm` (default
    `0.2 mm`) with optional multi-pass `stepdownMm` and continuous closed-loop `keepToolDown`.
  - `surface_3d`: exact analytic ball/bull/flat 3D drop-cutter over the full part mesh bounded by
    `manifold-3d` WASM 2D face unions, supporting parallel raster finishing (`surfaceAngleDeg`,
    `stepoverPercent`), 3D normal `stockToLeaveMm`, and top-down multi-level `stepdownMm`.
    Generators never plunge straight into uncut material (air plunges, helical or ramped entries),
    keep the tool down only through cleared material or air ([R132]), skip passes that only cut air,
    and refuse targets whose toolpath would cut the part. The FreeCAD Python backend
    (`scripts/touchnc_cam.py`) is retained intact as the reference implementation.
    `generateContourGCode` and `simulatePlanOperations` accept
    `engine: 'auto' | 'native' | 'freecad'` (default `'auto'`: runs generation and optional
    `gougeCheck`/`deviationCheck`/`planCheck` verification natively in TS/WASM, merging any
    FreeCAD-only op type into the program in plan order with shared tool changes;
    `engine: 'freecad'` or an explicit bridge uses FreeCAD).
  - Same-setup rest machining (in-process stock / IPW, `src/cam/native/nativeIpw.ts`): enabled by
    default (`restMachining` omitted or `true`; opt out per operation with `restMachining: false`).
    Within each setup, `generateNativeRequest` records every cutting move (`G1`–`G3`, `G81`–`G83`;
    ignoring `G0` rapids and moves above `stockTop`) into cumulative per-Z-slice `manifold-3d`
    `CrossSection` layers (`FLAT`/`FACE`/`REAMER` clear full radius `R` for `z >= zCut`,
    `BALL`/`BULL`/pointed cutters apply effective radius at `zQuery - zCut` inside their tip height,
    and `WOODRUFF` clears strictly within `[zCut, zCut + fluteLengthMm]` — never above the cutter
    body), disposing all WASM objects in `finally`. `adaptive`, `pocket` and `face` skip Z levels
    with `< 0.02 mm²` uncut target material and restrict cuts to remaining stock (with clean
    `0.25·D` overlap for `pocket`/`face`, open-air plunges, and per-IPW-key plan caching across Z
    levels); `contour` skips only intermediate upper Z levels strictly above `finalZ` whose entire
    swept stock band is already cleared (never fragmenting wall loops or skipping `finalZ` / spring
    passes); undercut `slot` ([R118]) intersects prior cleared IPW across the Woodruff slab
    `[z, z + fluteLengthMm]` to measure actual radial stock protrusion, skip cleared corner pockets,
    and fast-link (`(LINK)`) cleared open-air spans; other finish/feature ops machine their full
    target while still recording cuts into IPW.
    Single-op native previews include preceding setup ops as `contextOnly` so rest machining matches
    full-setup generation.
  - [E93] ([R159]): on `Body.STEP` (`-Y` up, `Ø84.8 / Ø59.1` tube stock), an all-native plan
    combining `adaptive`, an inside finish `contour`, Woodruff `slot`, and `chamfer` generates
    FluidPost G-code with one `T1` tool change shared by the first two ops, `T2`/`T3` tool changes,
    `0` validator errors, 4 parsed `(OP ...)` operations, and completes full 3D gouge + leftover +
    plan-level verification without any FreeCAD bridge; an open slot cut with a flat endmill is
    generated like a pocket; hybrid routing delegates only a FreeCAD-only op type to the bridge
    while sharing tool changes.
  - [E94] ([R159], [R153], [R121], [R147]): on a `60 × 50 × 15 mm` block with a `40 × 30 × 6 mm`
    pocket having `R2` corner fillets, `10 mm` flat `adaptive` roughing followed by `3 mm` flat
    `adaptive` or `pocket` rest cleanup skips the cleared center, plunges in cleared air (`0`
    helix), finishes the `R2` corners with `0` validator errors, `0` gouge, `>= 95%` in tolerance,
    and drastically fewer moves and shorter cycle time than `restMachining: false`; after a top
    `face` op (`Z = 0..-2 mm`), follow-up `adaptive`, `pocket`, `contour` and deeper `face` ops skip
    the already-faced upper Z level; a finish `contour` spring pass (`stockToLeaveMm: 0` after
    `stockToLeaveMm: 0`) still runs its full continuous wall pass at `finalZ`.
- [R132] `face`, `adaptive`, `pocket` and `contour` operations keep the tool down between passes and
  Z levels by default (`keepToolDown`, default `true`): `scripts/touchnc_cam.py` sets FreeCAD's
  `RetractThreshold` to `2` tool diameters, so linking moves shorter than that stay at depth (when
  FreeCAD finds them collision-free) and longer links still retract to the safe height (unlimited
  links let FreeCAD clip an overhang's corner). `keepToolDown: false` keeps FreeCAD's retract to the
  safe height after every pass and shows a `Retract: Each pass` row on the card. The native
  generators ([R159]) apply the same `2`-diameter limit but keep a link at depth only when it runs
  through already-cleared material or air.
  - [E69] ([R132]): on the user's `Body.STEP` rough pocket (`Ø6.35`, stepdown `2 mm`, `6` levels)
    the default retracts out of the stock once instead of `18` times natively (`24` with the FreeCAD
    reference) and still reports gouge `0`; on a recess under bayonet lugs it retracts `19` instead
    of `42` times natively (`48` with FreeCAD) with gouge `0`.
- [R133] Electron keeps a per-operation toolpath cache in `<userData>/cam-cache` ([C6], [D11]): for
  each `ok` operation its FreeCAD toolpath, check fields, result and `grbl` blocks posted alone
  (`ops/`), its gouge result and swept bands (`gouge/`), and per setup the leftover verdicts
  (`leftover/`). Keys are sha256 of all inputs: `touchnc_cam.py` and `touchnc_cam_post.py`, the
  `freecadcmd` executable, the STEP bytes without the CAM block ([R137]), the setup payload without
  its name, the operation's tool, and the operation payload without `contextOnly` (gouge: plus every
  `chamfer` operation of the request; leftover: the ordered gouge keys and `planCheck`). A FreeCAD
  run generates and checks only what is missing; operation results report `cached`.
  Timing: cache files are read and written inside the [R116] request; only successful operations,
  finished gouge results and leftover checks within their time budget are stored.
  Order: operations, gouge results and leftover verdicts are reused or computed in plan order.
  Overlap: identical requests in flight share one run; the cache keeps at most `512 MB` and `4,000`
  files, deleting least recently used entries (never those used in the last `2 min`).
  Failure: an unreadable or missing entry is generated again; errors and empty toolpaths are never
  cached.
  - [E70] ([R133], [R134]): on an `80 × 40 × 20 mm` block with a `30 × 20 × 8 mm` pocket, rough
    pocket and outline (`T1`, `12000` RPM), rim chamfer (`T2`) and finish pocket (`T1`, `15000` RPM)
    emit `T1 M6`, `T2 M6`, `T1 M6`; repeating the request reuses every operation (`cached: true`)
    without FreeCAD within `3 s`; changing the outline regenerates only it; both programs equal a
    fresh uncached generation byte for byte; a cached deviation analysis answers another selection
    of the setup; a cache-only lookup after another operation changed returns `null`.
- [R134] Every program is assembled from its operations' blocks by `scripts/touchnc_cam_post.py` (no
  FreeCAD import): FreeCAD's header with one `(T<n>=…)` line per tool, a tool change only when the
  tool number, spindle speed or direction changes, then the [R116] FluidNC fixups, so fresh, partly
  cached and fully cached programs are byte-identical. When every operation and requested check is
  cached, Electron runs it with a plain Python 3 (FreeCAD's own, else `python3`) instead of FreeCAD
  (`cached: true`); `cam:cached-result` answers only such requests, else `null`.
  Timing: a fully cached request returns within about `0.1 s`; `cam:cached-result` never starts
  FreeCAD.
  Order: the operations' blocks are joined in plan order, context-only operations left out.
  Overlap: n/a (one assembly per request).
  Failure: without a usable Python 3 or with an entry gone meanwhile, the request runs in FreeCAD.
- [R135] The CAM tab caches stock previews ([R119]) per selection by its FreeCAD request payloads (8
  most recent) and each setup's verification results ([R126], [R130]) in [U68] by the payloads of
  all its supported operations: a plan edit drops only what it changes (an edited operation drops
  its setup's rows; other and unchanged setups keep theirs), a model change drops all. After a plan
  commit or model load (also after a restart), setups without rows ask `cam:cached-result` for their
  deviation analysis and show its rows when cached.
  Timing: asynchronous after the commit or load; rows appear when the cached result arrives.
  Order: per setup in plan order; a result for a plan or model that changed meanwhile is dropped.
  Overlap: a newer commit supersedes pending lookups.
  Failure: a cache miss or bridge error shows no row and runs nothing.
  - [E71] ([R135], [R127]): after `set_plan` with two pockets of one setup whose analysis is cached,
    both cards show `Pass` without a FreeCAD call; removing one shows no row (a miss); reloading the
    model restores the saved plan and its row from the cache; a setup action that changes nothing
    keeps the rows, a stock shape change removes them.
