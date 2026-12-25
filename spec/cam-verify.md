# CAM Simulation and Verification

## Behavior
### Stock simulation and live playback
- [R119] Tapping operation cards in [U68] toggles them in a multi-selection (`1+` operations).
  Selecting one or more supported operations (`face`, `adaptive`, `contour`, `pocket`,
  `slot`, `chamfer`, `drill`, `spot_drill` or `bore`, all from the same setup) generates G-code for
  the selected operations in plan order ([R116], [R118], [R121]), simulates their combined material
  removal on the setup's starting stock ([R190], [R198]; for Setup 1 the shared stock as placed,
  [R189]; `box`, `cylinder`, or `tube`, including `WOODRUFF` undercuts via 2.5D layers or 3D
  height-grid for non-flat tools), and switches [U63] in place to show only the simulated stock and
  the setup's XYZ axes (hiding the STEP model and raw stock outline). An overlay bar
  (`#step-sim-bar`, no text label; its tooltip reads `Stock after: <op name>` or `<N> operations`
  plus any warnings) shows a `Stock` toggle (`#step-sim-stock`, on by default; off shows only the
  toolpath), a `Toolpath` toggle (`#step-sim-paths`, off by default), and `Back to model`
  (`#step-sim-back`). Deselecting all cards, tapping `Back to model`, switching to another setup tab
  or `Inspect`, opening the stock dialog ([R195]), or modifying the plan returns to the STEP model.
  Tapping op cards does not run
  the gouge check or deviation analysis (`gougeCheck: false`, `deviationCheck: false`); any
  verification rows already cached for the setup ([R127], [R135], [R146]) remain shown on the cards.
  Results are cached per selection by content ([R135]; shared with `simulate_operations`, [R123])
  keyed by their requests ([R133]); superseded requests are not shown.
  `Generate G-code` ([R116]) always generates the active setup's full operation list regardless of
  card selection.
  - [E56] ([R119]): tapping card 1 (`contour`) generates its G-code, hides the STEP
    model, and displays its simulated stock with toolpath lines hidden by default; tapping card 2
    adds it to the selection and simulates both operations together; toggling `Toolpath` shows/hides
    the lines, and tapping `Back to model` or deselecting both cards restores the STEP model.
- [R158] CAM stock simulation ([R119]) supports live animated Dexel material removal
  ([R155], [R156]) in the active setup's coordinate frame on [U63]: when the previewed G-code has
  cuts, [U80] ([R170]) adds Play/Pause (`#step-sim-play`), Prev/Next Op (`#step-sim-prev-op`,
  `#step-sim-next-op`), Speed (`#step-sim-speed`: `1×`–`50×`, default `10×`), scrub slider
  (`#step-sim-scrub`), and op/time readout (`#step-sim-info`), swapping static stock for live Dexel
  tiles, animating the 3D cutter with profile swaps, greying executed toolpaths, and respecting the
  `Stock` and `Toolpath` toggles. `#cam-file-bar` (beside `Verify`) also shows `Simulate`
  (`#cam-plan-simulate`, disabled without a model or a supported op in the
  active setup, or while generating/verifying), which shows the active setup's tab ([R193]), selects
  all its supported ops in [U68], simulates them (reusing a cached preview, [R135]), and starts live playback
  immediately; switching away from [U61] pauses playback, and exiting simulation disposes live
  tiles.
  - [E92] ([R158]): tapping `#cam-plan-simulate` on a two-op setup selects both cards, shows
    `#step-sim-bar` with live playback active, cycles `#step-sim-speed` (`10×` → `25×`), skips to Op
    2 via `#step-sim-next-op`, and returns to the STEP model with live tiles disposed on
    `#step-sim-back`.
- [R170] The CAM simulation panel [U80] is the panel of [U71] ([R165]–[R169]) with ids prefixed
  `step-`: [U77] (`#step-load-chart`) on top, then playback buttons, `#step-sim-speed`, `Hot spots`
  (`#step-load-hot-spots`), `Done` (`#step-sim-reset`), `Stock`,
  `Toolpath`, `Back to model` ([R119]), `#step-sim-scrub`, `#step-sim-info` and
  `#step-load-chart-status`. Without cuts only `Stock`, `Toolpath` and `Back to model` show. While
  it is shown, the 3D view fits the model in the area above it.
- [R171] [U80]'s loads are those of the simulated G-code on the setup's starting stock ([R198]) in the plan's
  `material` ([R161]): from the stock simulation when it used the height grid, otherwise computed
  in the background as in [R167]; a preview shown again from the [R133] cache keeps its loads.
  - [E106] ([R170], [R171]): `Simulate` on a two-op plan in `304 stainless` shows
    `#step-load-chart` above the controls with `Stock`, `Toolpath` and `Back to model` right after
    `Done`; the loads are computed with `kc = 2.5`, showing `Computing load… 50%` until done; `Hot
    spots` then lists the pocket cut (`90 W`) first; `Back to model` hides the panel; simulating
    again shows the loads without computing them again.
- [R160] Cutting load: the height grid ([R56]) records per move the removed volume `V` (mm³: drops
  of the cells it lowers inside the stock, times the cell area) and the duration `t` from its feed
  (rapids at the rapid rate), giving MRR `V / t` (mm³/min), power `P = V / t × kc` (W, [R161]; `0`
  without a duration) and engagement `ae/D = V / (XY length × deepest cell drop × D)` (`0`–`1`). It
  costs about `5 %` of the grid simulation; when it runs is set by [R167].
  - [E95] ([R160]): `100×50×10` box, `Ø10` flat plunged from `Z5` to `Z-2` at `X10 Y25` (`F300`),
    then `G1 X60 F600` → the slot move removes `1000 mm³` (±2 %) in `5 s`: MRR `12000 mm³/min`,
    `P ≈ 140 W` in aluminium, `ae/D ≈ 1`; the plunge removes `157 mm³` in `1.4 s` (`P ≈ 79 W`).
- [R161] `kc` (W·s/mm³) comes from the material name, the CAM plan's `material` or the program's
  `(MATERIAL <text>)` comment: stainless (`stainless`, `inox`, `303`, `304`, `316`, `17-4`, `410`,
  `420`) `2.5`; other steel (`steel`, `1018`, `1045`, `4140`, `4340`, `12L14`, `A36`, `A2`, `D2`,
  `O1`, `S7`) `2.0`; `brass` `0.8`; plastics (`plastic`, `delrin`, `acetal`, `POM`, `nylon`,
  `acrylic`, `PMMA`, `HDPE`, `UHMW`, `PVC`, `ABS`, `polycarbonate`, `PEEK`, `PET(G)`,
  `polypropylene`, `polyethylene`) `0.1`. Otherwise (or no material): `6061 aluminium`, `0.7`.
  - [E96] ([R161]): `(MATERIAL 304 stainless)` → `2.5`; `Mild steel 1018` → `2.0`; `C360 brass` →
    `0.8`; `Delrin` → `0.1`; `6061-T6` or no material → `0.7`.
- [R162] The height grid cannot show undercuts ([R93]): where a {NarrowNeckTool} cuts under a
  surface above its flutes, each cell tracks the band removed there, and the band's new volume adds
  to the move's `V` (so to its `P`, the gauge, the chart and the hot spots) without lowering the
  cell.
  - [E97] ([R162]): the [E30] program → the Woodruff `T2` pass has `V ≈ 2400 mm³` and `P > 0`, while
    the grid cells beside the slot stay at `Z0`; a second identical pass adds no volume.
- [R123] The agent tool `simulate_operations` verifies `face`, `adaptive`, `contour`,
  `pocket`, `slot`, `chamfer`, `drill`, `spot_drill` and `bore` operations without confirmation and
  without touching the machine, the SD card, the tool table, the plan or the live [U63] view
  (camera, selection, [R119] preview and `#step-sim-bar` stay as they were). For `operationIds`
  (default: the supported operations of the active setup; operations of several setups are simulated
  per setup, at most `3` setups per call; stub types are listed as `skipped`) it generates G-code
  ([R116], [R159]), validates it against the setup stock ([R49], [R50]), simulates stock removal
  ([R119]) and, unless `gougeCheck` is `false`, runs the CAD gouge check and deviation analysis
  ([R124], [R126]). It returns compact JSON: per operation `status` (`ok`, `empty`, `error` or
  `skipped`) and message, moves,
  descending `zLevelsMm` (at most 16, with `zLevelCount`), `deepestZMm`, `cutBoundsMm` (work mm),
  cycle time and a `deviation` block (verdict, reason, tolerance, gouge max depth/volume/up to 3
  locations with the nearest G-code `line`, leftover summary and up to 4 worst faces); a `verdicts`
  count; the stock; validator error and warning counts with up to 8 issues; simulation method,
  removed and remaining stock volume (mm³) and up to 6 warnings; and the gouge report. Unless
  `includeImage` is `false`, it adds a PNG of the simulated stock (one per setup) from `view` (`iso`
  by default, `top`, `front`, `left`, `right`), with cutting toolpath lines when `showToolpath` is
  `true`, rendered silently: the live scene is swapped and fully restored within one synchronous
  render. Results go into the [R119] preview cache, so tapping those operation cards afterwards
  shows the stock without regenerating. Its chip reads `Simulated <n> operations`
  (`Simulated operations` for the default selection) and `#cam-agent-status` shows
  `Simulating <n> operations…` while it runs ([R100]).
  Timing: asynchronous (generation, gouge check and stock simulation); it counts toward the
  `20`-call cap ([R101]).
  Order: setups in order of their first operation, operations in plan order; per setup: generate
  (with gouge check), validate, simulate, then render the image.
  Overlap: `Stop` or `Clear` cancels the turn and discards a late result (nothing is cached or shown).
  Failure: without a loaded STEP model it returns `{ error }`; unknown ids, more than `3` setups or only stub operations return `{ error }`; a failed generation
  returns `ok: false` with each operation's status and message; without WebGL capture the data is
  returned without an image.
  - [E61] ([R123]): in a browser, after `set_plan` with `Outer contour` (stock to leave `0.5`) and
    `Finish contour` on `rounded-cube.step`, `simulate_operations {}` returns both operations with
    status `ok`, their Z levels, the gouge check, a verdict each and a PNG, and leaves [U63] on the
    STEP model; tapping card 1 (a new selection) then card 2 shows the stock for both operations
    (tooltip `Stock after: 2 operations`) from the agent's result. Without a loaded STEP model it
    returns `{ error }`.

### 3D gouge and leftover verification
- [R124] With `gougeCheck: true`, TouchNC's native TS/WASM verifier (`src/cam/native/nativeGouge.ts`
  and `nativeSweep.ts`, [R159])
  intersects every generated operation's cutter swept volume with the finished part solid (with
  cylindrical/conical faces analytically refined natively, and planned chamfer wedges subtracted) in
  setup work coordinates: per Z level, the moves' 2D Minkowski sum with the cutter radius (lines,
  arcs and helices; ramps split into pieces of at most `0.25 mm` Z drop, each at its lowest Z;
  rapids below the stock top included as emitted), extruded over the tool profile (flat; ball and
  bull tips under-approximated in 4 slices, pointed tips in slices of at most `0.1 mm` (4–40) and
  `0.02 mm` within a chamfer's own depth, [R131]; Woodruff disc then shank) up to above the stock
  top; a plunge or retract is one piece at its lowest Z (for Woodruff cutters, a vertical plunge or
  retract sweeps one disc corridor from its lowest Z to its highest Z plus flute thickness, then the
  shank above). A conservative tessellated-mesh pre-filter skips 3D boolean intersections for slices
  provably disjoint from the part solid; any slice that may touch the part runs the exact
  OpenCascade intersection. The cutter is shrunk by the operation's tolerance (`toleranceMm`,
  default `0.02 mm`) radially and raised by it at the tip, so touching walls or floors and
  stock-to-leave clearance are not gouges; only deeper penetration counts. It reports `ok`, total
  gouge volume (mm³), per-operation volumes and max penetration depth (largest distance from sample
  points on each of the 6 largest gouge regions to the original part surface, plus the shrink), and
  up to 8 largest locations (operation, centre X/Y/Z, Z range, volume, depth). `Generate G-code`
  ([R116]) does not request it.
  Timing: about `1.3 s` for the full 4-op `Body.STEP` plan; stopped
  after `90 s` with `checked: false`.
  Order: after all operations are generated and before the response is written.
  Overlap: one check per request; operations are checked in plan order.
  Failure: errors return `{ checked: false, error }` without failing generation.
  - [E62] ([R124]): on an `80 × 40 × 20 mm` block with a blind `30 × 20 × 8 mm` and a `Ø16 × 6 mm`
    pocket, both pockets cut with a `6mm flat 3FL` report gouge volume `0`; an `inside` contour on
    the block's top face, or an `inside` contour on the `Ø16` pocket wall `3 mm` below its floor,
    reports gouge volume `> 0` at that operation.
- [R262] Tool holder collision detection: when a tool has `stickout` and a holder profile
  ([R258]–[R260]), every holder segment above `tipZ + stickout` is checked against: (a) the setup's
  vise jaws ([R191], exact frustum radius on linear, arc and drill moves; [M29] wins over holder),
  refusing the op with [M55]; (b) the finished part during verification ([R124], cylindrical/stepped
  taper slices skipped when above `part.zMax` and omitted from leftover bands), flagging a gouge
  (`holderCollision: true`, location `holder: true`); and (c) remaining / in-process stock during
  2.5D and starting-solid simulation ([R94], [R190], [R198], including rapids), reporting [M56].
  - [E213] ([R262], [M55], [M56]): a `Ø6.35` endmill with `ER32` (`Ø50` nut) and `15 mm` stickout
    cutting `18 mm` below a raised tilted or stepped corner or beside a tall vise jaw is flagged
    with a holder collision ([M55] for jaws, `holderCollision: true` gouge for the part, [M56] for
    stock / in-process stock); increasing stickout to `30 mm` clears the collision.
- [R125] The CAM agent's system prompt requires it, after creating or editing `face`, `adaptive`,
  `contour`, `pocket`, `slot`, `chamfer`, `drill`, `spot_drill` or `bore` operations, to call
  `simulate_operations` before answering; compare statuses, Z levels, cut bounds, gouges, validator
  errors, removed volume and the image with the request; fix problems with `update_operation` (or
  other plan and setup tools) and simulate again until correct within the `20`-call cap ([R101]);
  treat any deviation verdict other than `pass` ([R126]) as something to fix, or, for rest material
  the tool cannot reach (corners, undercuts, slopes), to explain with a follow-up proposal; material
  left for a later operation ([R129]) is not a fault; the plan-level `afterAllOperations` result
  ([R130]) is the final acceptance check; then report briefly what it verified, saying that stub
  operation types and failed simulations could not be verified.
- [R126] Deviation analysis ("stock vs model" compare): with `deviationCheck: true` (sent by
  `Verify` [R146] and by `simulate_operations` [R123]), TouchNC runs the gouge check ([R124],
  measured against the whole part) and a leftover check (`src/cam/native/nativeLeftover.ts`,
  [R159]) on each operation's target faces: its
  `faceIds` (a contour's horizontal outline face is replaced by the walls hanging from that outline
  on the cut side; a pocket or slot floor adds the walls rising from it) plus the walls hanging from
  its edges (and, for pockets, the floors at their foot). Leftover is cumulative in plan order:
  every supported operation of the same setup is sent with the request, those not selected as
  `contextOnly` (generated for their swept volume, left out of the G-code), and verdicts come back
  for all of them; each operation is measured after its own and all earlier bands. Each target face
  is sampled on a UV grid (spacing `√(area / points)`, at least `0.5 mm`, up to 400 points per face
  and 3,000 per operation, inset `0.1 mm` from the face boundary plus the stock to leave on
  horizontal faces); a ray along the outward normal measures the material thickness until it enters
  a swept cutter band of this or an earlier operation (minus the band's cutter shrink), leaves the
  raw stock (the setup's starting solid, [R200]), or re-enters the finished part (exact intersection with a `0.01 mm` tessellation of the
  part for every sample, ignoring hits closer than `0.05 mm`; capped at `20 mm`), so no value
  exceeds the true gap. Horizontal moves keep their exact Z in the swept bands (only ramp and plunge
  pieces are binned), so a bounded cutter slice such as a Woodruff disc keeps its exact top.
  Expected leftover is the operation's stock to leave on non-horizontal faces and `0` on horizontal
  ones for radial operations, or axial `stockToLeaveMm` on upward horizontal faces for `face`
  operations ([R147]). Per face it reports kind (`floor`, `ceiling`, `wall`, `slope`), expected,
  samples, resolution, raw max, robust max ([R128]), mean and min leftover, the share of samples
  within expected ± tolerance, above and below, the share left for later operations ([R129]) and,
  for up to 120 labelled samples per request, the share that is rest material (a tangent cutter
  column of the tool radius would cut the part, a flat cutter on a slope, or anything a Woodruff
  disc leaves) or undercut (the part lies straight above the sample, for vertical cutters); per
  operation the area-weighted summary with the raw worst sample (face, X/Y/Z). The verdict per
  operation is `gouge` (gouge deeper than its tolerance; wins over leftover), `leftover` (the robust
  rule [R128] on the samples it owns, with a reason: rest material this cutter cannot reach (at
  least 90% of labelled over-tolerance samples are rest or undercut: corners, narrow areas or
  slopes, or under an overhang), too shallow (most excess on floors), walls, or less than stock to
  leave), `pass`, or `unchecked` (stub type, no toolpath, no target faces, a failed or timed-out
  check); a gouge-free chamfer of sharp edges (no target faces) is `pass`
  ([R131]).
  Timing: runs after the gouge check; the leftover check stops after `60 s` (remaining operations
  `checked: false`). On the user's `Body.STEP` 4-op plan, native generation + gouge + leftover +
  plan check takes about `2.2 s` total (generation `~0.35 s`, gouge `~1.3 s`, leftover `~0.55 s`).
  Order: operations in plan order, each measured after its own and all earlier bands.
  Overlap: one analysis per request.
  Failure: a failed gouge or leftover check returns `{ checked: false, error }` and the verdict
  `unchecked`; generation is unaffected.
  - [E63] ([R126]): on [E62]'s block with a `6mm flat 3FL`: the `Ø16 × 6 mm` pocket by its floor
    passes (leftover `≈ 0` on floor and wall); with `stockToLeaveMm = 0.5` it passes with wall
    leftover `≈ 0.5` and floor `0`; the same pocket by its rim edge with `depthMm = 4` is `leftover`
    (too shallow) with floor leftover `≈ 2 mm`; an `inside` contour on its wall `3 mm` below the
    floor is `gouge` with depth `≈ 3 mm`; the square-cornered `30 × 20 × 8 mm` pocket is `leftover`
    with rest material in its corners.
- [R127] Each op card header in [U68] shows a clickable verification status badge (`.camPlanVerify`,
  `data-verdict`) on its right: `Unverified` (muted outline) before verification, or `Pass` (green),
  `Leftover` (amber), `Gouge` (red) or `Unchecked` (grey) once a deviation result exists ([R126],
  from `Verify` [R146], `simulate_operations` [R123]; kept per [R135]). Tapping the badge
  (without toggling the card) opens a details dialog (`#cam-verify-dialog`) showing the verdict,
  reason, gouge max depth and locations, robust and raw leftover max (with face and X/Y/Z),
  tolerance `%`, any "left for later" notes ([R129]), and out-of-tolerance faces in active units
  (or, when `Unverified`, an explanation and a `Verify` button). Verdicts stay while the
  setup's operations, tools and stock are unchanged ([R135]); a model or setup change resets badges to `Unverified`.
  - [E64] ([R127]): after a simulation whose `Inner pocket` deviation is `pass` with gouge `0` and
    leftover max `0.004 mm`, its header badge shows `Pass`; tapping it opens `#cam-verify-dialog`
    with `Gouge 0.00 mm`, `Leftover max 0.00 mm` and `Tolerance 100%` (in inches in `G20`); editing
    an operation or setup resets the badge to `Unverified`.
- [R128] Robust leftover statistic: the headline leftover of an operation, face or plan is the
  area-weighted 99th percentile of its samples (`robustMaxMm`; samples weigh their grid cell area),
  so isolated samples at face edges or fillet tangencies cannot dominate; the raw maximum and its
  location stay available (`maxMm`, `worst`). An operation or plan is `leftover` only when more than
  `1%` (area-weighted) of its own samples exceed expected + tolerance AND the 99th-percentile excess
  over expected is above the tolerance; likewise for less than stock to leave (`1%` below expected −
  tolerance AND the 1st-percentile deficit below −tolerance). `Tolerance` is the area-weighted share
  within expected ± tolerance.
  - [E65] ([R128], [R126]): a correct Woodruff undercut reads leftover `≈ 0` (within tolerance) on
    its ceiling, floor and outer wall; a floor point under an overhang `5.2 mm` above it reads
    `5.2 mm`, not the distance to the stock top; one outlier sample out of 200 does not make an
    operation `leftover`.
- [R129] Attribution to later operations: when over-tolerance material on an operation's target
  faces is removed or cut into by a LATER operation of the same setup (its swept bands are added one
  at a time in plan order), it is handed to that later operation: to the first one that brings it
  within tolerance, or else to the last one that removes more than the tolerance there. It is
  reported as `leftForLater` (operation id, name, share of samples, robust and raw max, and for
  material still over tolerance afterwards `residualPercent` / `residualMaxMm`) with the note
  `<mm> mm left for op <N> (<name>)[, <mm> mm still left after it]` (N = the op number within the setup, [R108]), and does
  not count against this operation: its statistics and verdict use only the samples it owns, so an
  operation that cannot reach material a later operation cuts is not blamed for what that operation
  leaves. That residual instead counts against the later operation: when it exceeds the tolerance
  on more than `1%` of the earlier operation's samples, the later operation is `leftover` with
  `leaves <mm> mm on faces of op <N> (<name>) where it cuts` (shown as `Left on op <N>` in
  `#cam-verify-dialog`, `leftOnEarlierOpsFaces` for the agent), and the plan-level result ([R130])
  still reports it.
  - [E66] ([R129], [R130]): a flat end mill pocket that cannot reach an undercut followed by a
    Woodruff slot that clears it gives the pocket `pass` with `left for op 2`, and the plan-level
    result `pass`.
  - [E111] ([R129]): on the user's `Body.STEP` 6-op plan, the adaptive recess (op 1) is followed by
    four Woodruff undercut slots that cut the `5.20 mm` under the overhang but leave `0.09 mm` on
    `0.1%` of op 1's samples: op 1 is `pass` (`5.20 mm left for op 2 (…), 0.09 mm still left after
    it`) instead of `leftover`; a slot leaving `0.65 mm` on `5%` of op 1's samples would be
    `leftover` with `leaves 0.65 mm on faces of op 1 (…) where it cuts`.
- [R130] Plan-level verification ("after all operations"): with `planCheck: true` (set together with
  `deviationCheck` by `Verify` [R146] and `simulate_operations` [R123]), TouchNC compares the final
  in-process stock after every operation of the request with the union of their target faces
  (expected = stock to leave of the LAST operation finishing each face, axial on horizontal faces
  for `face` [R147] and `0` on horizontal faces for radial ops; tolerance = the smallest operation
  tolerance) and returns `leftover.plan` (same statistics as an operation, without attribution). The
  plan verdict is `gouge` when any operation gouges deeper than its tolerance, else the robust rule
  [R128], else `pass`, or `unchecked`. It is not shown in the UI (no plan summary box; `Verify`
  [R146] populates the op cards' verification rows); `simulate_operations` returns it to the agent
  as `afterAllOperations`, which uses it as the final acceptance check. Results follow the op rows'
  lifetime ([R127], [R135]).
  - [E67] ([R130]): on the user's `Body.STEP` plan (rough pocket leave `0.2`, finish contour,
    `15.32 × 2.35 mm` Woodruff slots) the rough pocket is `pass` (walls `0.20` = leave) with
    `10.20 mm left for op 2` (loop corners the finish contour clears) and `5.20 mm left for op 3`
    (under the lugs), the finish contour `pass` with `3.50 mm left for op 3`, the slots `leftover`
    with rest material `≈ 0.15 mm` on the `R6.5` fillets the `Ø15.32` disc cannot reach, and the
    plan-level result `leftover` (robust `≈ 0.15 mm`, `96%` in tolerance, worst the fillets).
- [R146] The CAM top bar (`#cam-file-bar`, right-aligned beside
  `Simulate`, [R158]) shows a secondary `Verify` button (`#cam-plan-verify`, disabled without a loaded model or a `face`, `adaptive`, `contour`, `pocket`, `slot`,
  `chamfer`, `drill`, `spot_drill` or `bore` operation in the active setup, or while generating or
  verifying). Tapping it runs the deviation analysis (`deviationCheck: true`, `gougeCheck: true`,
  `planCheck: true`, [R126], [R130]) for the active setup ([R193]) and updates the op cards'
  verification badges ([R127]) without switching tabs, touching the machine or showing a toast on
  success.
  Timing: asynchronous (runs in TS/WASM, [R159]); the button reads `Verifying…` while in
  flight.
  Order: results for a model or setup whose payload changed meanwhile are dropped.
  Overlap: one verification in flight at a time (also prevented while generating); locked while
  {ProgramLocked} ([I1]).
  Failure: errors display inline in `#cam-plan-status` and log to {messagesLog}.
  - [E77] ([R146], [R119]): with a two-pocket plan, tapping op card 2 generates and
    simulates only op 2 without requesting `gougeCheck` or `deviationCheck` (badges stay
    `Unverified`); tapping `#cam-plan-verify` sends `deviationCheck: true`, `gougeCheck: true` and
    `planCheck: true` for the setup and updates the header badges to `Pass`/`Leftover`/`Gouge`.
