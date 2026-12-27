# Conversational

## Surfaces
### Manual sidebar and conversational controls
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U42] | Manual op sidebar | `#manual-ops` | [R66], [R67.1] |
| [U81] | Measure mode & actions | `#manual-op-measure`, `#center-record`, `#center-zero`, `#center-go` | [R66], [R173] |
| [U85] | (removed 2026-12-25) |  |  |
| [U43] | Point op buttons | `#manual-op-circle`, `#manual-op-grid` | [R66], [R67] |
| [U44] | Point op Next button | `#manual-go` | [R67], [R67.1] |
| [U45] | Milling op buttons | `#manual-op-face`, `#manual-op-circ-pocket`, `#manual-op-rect-pocket`, `#manual-op-slot` | [R66], [R68], [R69] |
| [U46] | Geometry / Cutting tabs | `#conv-tab-geom`, `#conv-tab-cut` | [R68] |
| [U47] | Use current XY / active tool | `#conv-here`, `#conv-from-tool` | [R68] |
| [U48] | Conversational 3D preview | `#conv-preview-3d` | [R70] |
| [U49] | Run / Program buttons | `#conv-run`, `#conv-program` | [R72], [R73] |
| [U50] | Save button | `#conv-save` | [R73] |

## Behavior
### Manual operations and point positioning
- [R66] On the Mill `Manual` tab (locked while {ProgramLocked}, [I1]), [U42] switches between
  `Measure` ([U81], [R173]), `MDI` ([R35]), two positioning ops ([U43]: `Circle`, `Grid`), and four
  conversational milling ops ([U45]: `Face`, `Circ Pocket`, `Rect Pocket`, `Slot`) ([X5]); a saved
  selection that no longer exists (e.g. the former `CAM` sub-tab) falls back to `MDI`. Active
  selection and per-op parameters persist in {manualPrefs} (`localStorage['touchnc.manual']`, [T3]).
- [R375] The Manual setup panels show each numeric field as an inline-labelled `--card-bg` button
  (muted label left, bold value right; tap opens the numpad), as on `Tools` and `Settings` ([P1]):
  `Circle`/`Grid` fields two per row, an odd last field spanning the row; milling fields one or two
  per row with `X`/`Y` beside `Here`, feed labels naming their unit and lengths in the nav bar's
  units; a full-row `Use T<n> (Ø…)` card labelled with the active tool's name under `Tool Ø`;
  Measure's `Probe / Tip Ø` or `Gauge / Block Z` as one full-row button.
  - [E400] ([R375]): `Circle` shows `Centre X`|`Centre Y`, `Diameter`|`Holes`, `Start angle`|`Span`
    and a full-row `Clearance Z` `5.00`; `Face` in inches labels `Feed (ipm)` and `Tool Ø` (no
    unit).
- [R173] [U81] (`Measure`) provides 15 explicit modes across four categories — **Center** (`ID`,
  `OD`, `Inside`, `Outside`), **Edge** (`X+`, `X−`, `Y+`, `Y−`), **Corner** (`BL`, `BR`, `TL`,
  `TR`), and **Inspect** (`Angle`, `Dist`, `Z`) — plus a configurable `Probe / Tip Ø` (default
  `2.54` mm / `0.100"`, auto-initialized and re-synced from a configured `PROBE` tool's `diameterMm`
  when `> 0` while preserving manual overrides until the probe tool's `diameterMm` changes, [R283])
  and `Gauge / Block Z` (default `0` mm), persisted with the active mode in {manualPrefs} ([T3]). XY
  modes record independent work XY touch snapshots (stored in mm, rejecting duplicate taps within
  `0.005` mm so changing an axis in the DRO does not alter earlier touches) and render a live 2D
  diagram showing shaded material walls/circles/half-planes/corners, each recorded touch as a scaled
  probe-tip circle tangent to the wall, the live green probe-tip circle tracking the machine, and an
  illustrative schematic before any points are recorded (no "Touch N more points" hint text while
  points are still needed, no empty result box, and no divider line above the action buttons):
  - `ID` (bore) / `OD` (boss): 2 points give a provisional circle assuming they are diametrically
    opposite (center = their midpoint, `~` diameter, dashed wall), enabling only `Go Center` so the
    next 2 touches can be taken 90° away from a centered position; 3 points = exact circumcircle; 4+
    points = geometric least-squares fit with per-point residuals, RMS/max error, and worst-outlier
    highlighting when `maxError > 0.02` mm. Wall radius offsets by `±Tip Ø / 2` (`+` for `ID`, `-`
    for `OD`); flags collinear touches and arcs `< 90°`.
  - `Inside` (inner walls/pocket) / `Outside` (outer walls/block): 2 points fit opposing parallel
    planes along the dominant axis (`X` or `Y`), offsetting wall positions by `±Tip Ø / 2` and
    enabling single-axis `Set X0`/`Go X` or `Set Y0`/`Go Y`; adding a perpendicular 3rd & 4th point
    fits all four walls of the pocket/block and enables `Set X0 Y0` and `Go Center`.
  - `X+` / `X−` / `Y+` / `Y−` (single edge): 1+ points locate the edge along that axis
    (`mean ± Tip Ø / 2`, matching the probe approach / material side) and render the shaded material
    half-plane; 2+ points average the edge and report parallelism spread; enables
    `Set X0`/`Go X Edge` or `Set Y0`/`Go Y Edge`.
  - `BL` / `BR` / `TL` / `TR` (part corners): 2 points touching one X wall and one Y wall in any
    order automatically identify each wall and offset by `(±Tip Ø / 2, ±Tip Ø / 2)`, rendering the
    shaded corner quadrant and enabling `Set X0 Y0` and `Go Corner`.
  - `Angle` (tramming): 2+ points fit the edge line and display skew angle from the nearest cardinal
    axis, runout per `100` mm (or per `in`), span, and straightness deviation (for 3+ points);
    read-only (`Set` and `Go` disabled).
  - `Dist` (2-point caliper): 1 point shows live `Dist`, `ΔX`, `ΔY` and angle to the current machine
    position; 2 points lock the measurement and also display `ID / OD` spans (`±Tip Ø`); read-only
    (`Set` and `Go` disabled).
  - `Z` (surface touch-off): renders an XZ side view with live `Work Z` and optional gauge-block /
    feeler thickness presets (`0`, `0.10` mm / `0.004"`, `25.4` mm / `1.000"`); `Set Z0` (`Idle`
    only) sends `G10 L20 P1 Z<offset>` (`Go` disabled).
  - `Set X0 Y0` / `Set X0` / `Set Y0` / `Set Z0` (`#center-zero`, `Idle` only) sends `G10 L20 P1`
    for the measured axis/axes in active units ([C1], [R272]) without moving the machine, shifts
    recorded XY points into the new origin, and on controller acceptance records the zeroed
    axis/axes in {workZeroProbed} (`Z` for `Z`; `X, Y` for `ID`/`OD`/4-pt `Inside`/`Outside`/Corner;
    `X` or `Y` for 2-pt `Inside`/`Outside` or `Edge`, [R299]).
  - `Go Center` / `Go X` / `Go Y` / `Go X Edge` / `Go Y Edge` / `Go Corner` (`#center-go`, `Idle`
    only) confirms first (moving at current Z) and sends `G90 G0` for the measured axis/axes ([C1]).
    Timing: queued command (+ `?`).
    Order: confirmation precedes `Go` motion; `Set` zero sends immediately.
    Overlap: actions disabled unless a valid center exists and {machineState} is `Idle`; locked
    while {ProgramLocked} ([I1]).
    Failure: collinear points disable `Set` and `Go` with a warning; controller `error:` logs to
    {messagesLog}.
  - [E110] ([R173]): in `ID` mode with `Tip Ø = 4` mm, touches at `(10, 0)`, `(0, 10)`, `(-10, 0)`,
    `(0, -10.02)` → fits center `(0, -0.01)`, `ID Ø = 24.01` mm (`wallRadius = 12.005` mm),
    `maxError ≈ 0.005` mm; tapping `Set X0 Y0` while at `(0, -10.02)` sends `G10 L20 P1 X0 Y-10.01`.
  - [E251] ([R173], [R283]): configuring `T15` (`PROBE`, `Tip Ø = 2` mm) initializes Measure's
    `Probe / Tip Ø` to `2.00 mm`; manually editing it to `4` mm preserves `4.00 mm` across refreshes
    until `T15`'s `Tip Ø` changes to `3` mm, which re-syncs Measure to `3.00 mm`.
- [R186] (removed 2026-12-25)
- [R187] (removed 2026-12-25)
- [R67] [U43] generates a 2D point pattern (`Circle`: centre X/Y, diameter, 1–360 holes, start
  angle, span; `Grid`: start X/Y, 1–100 count X/Y, spacing X/Y, angle, zig-zag order) with a shared
  `Clearance Z` (default `5`) and interactive 2D canvas preview. Tapping a point selects it; tapping
  [U44] (`Next`) raises Z (`G90 G0 Z<clearance>` only if current work Z is below
  `clearance - 1e-6`), rapids `G0 X<x> Y<y>` ([C1]), marks the point visited, and advances to the
  next unvisited point (see [Q5]).
  Timing: one or two queued `G0` commands (+ `?`).
  Order: Z clearance retract precedes XY rapid whenever below clearance.
  Overlap: disabled while {ProgramLocked}.
  Failure: controller `error:` is logged to {messagesLog}.
  - [E23] ([R67]): `Circle` with 6 holes, diameter `50`, start angle `90°`, clearance Z `5`, current
    Z `-2` → tapping `Next` sends `G90 G0 Z5` then `G0 X0 Y25` and selects hole 2.
- [R67.1] Otherwise: while {ProgramLocked}, [U42]–[U44] are locked and ignore input ([I1]); invalid
  point-op counts are clamped to their valid bounds.

### Conversational milling operations and G-code emission
- [R68] [U45] provides four single-op milling generators (`Face`, `Circ Pocket`, `Rect Pocket`,
  `Slot`) split across [U46] (`Geometry`, `Cutting`). Parameters are stored in mm and `mm/min` and
  displayed in active units: `Tool Ø` (`0.1`–`200`), `RPM` (`0`–`60,000`), `Feed` (`1`–`20,000`),
  `Plunge` (`1`–`10,000`), `Safe Z` (`0.5`–`200`), `Stepdown` (`0.05`–`100`), `Stepover` `Stepover`
  (`5`–`95%`), and `Finish`/`Finish Z` (`0`–`50`). [U47] fills `Work XY` (`Here`) or `Tool Ø`
  (`Use T<n>`, hidden when the active tool is a `PROBE` slot, [R283]).
- [R69] Operation-specific geometry and toolpath rules:
  - `Face`: origin (`Corner`/`Center`), `Width X`, `Length Y`, `Top Z`, `Depth`, axis
    (`Along X`/`Along Y`), passes (`Zig-Zag`/`One-Way`).
  - `Circ Pocket`: centre X/Y, `Diameter`, `Top Z`, `Depth`, radial `Finish` (capped at
    `0.45 * rFinal`), `Ramp °`, `Cut` (`Climb` `G3` / `Conv` `G2`), `Entry` (`Helix`/`Plunge`).
  - `Rect Pocket`: origin (`Center`/`Corner`), `Width X`, `Length Y`, `Corner R`, `Top Z`, `Depth`,
    `Stepover` clamped `<= 0.68 * D` to avoid corner islands, `Entry` (`Ramp`/`Helix`/`Plunge`,
    falling back from `Helix` to `Ramp` when too narrow).
  - `Slot`: origin (`Center`/`Start`), `Length`, `Width`, `Angle °`, `Top Z`, `Depth`, `Entry`
    (`Ramp`/`Plunge`).
  - [E24] ([R69]): `Circ Pocket` with `Diameter = 20` mm and `Tool Ø = 25` mm → generator reports a
    validation error (tool larger than pocket) and disables `Run`, `Program` and `Save…`.
- [R70] [U48] previews the generated G-code live using the 2.5D `manifold-3d` simulator (debounced
  90 ms, [N4]) with preset view/fit/layer toolbar buttons, live tool marker, pass count, estimated
  duration, and the first generator or [R49]/[R50] validation error/warning badge.
- [R71] Generated G-code formats coordinates to 3 decimals (mm) or 4 decimals (in), feeds to 0
  decimals (mm/min) or 1 decimal (ipm), emits full circles as two 180° `G2`/`G3` arcs with
  incremental `I`/`J`, and wraps passes between preamble (`G21`/`G20 G90 G17 G94`,
  `(TOOL T<n> D=<dia> TYPE=FLAT)`, `(STOCK L=... W=... H=...)`, `G0 Z<safeZ>`, `M3 S<rpm>`) and
  footer (`G0 Z<safeZ>`, `M5`, `M30`). Default mm outputs match [B6], [B7], [B8], and [B9].
- [R72] When the active milling op is valid, {machineState} is `Idle`, and no upload is in flight,
  tapping [U49] `Program` uploads `/_conv.nc` to SD root ([C1]), switches to [U25] (`Program`), and
  loads the generated G-code for inspection; tapping [U49] `Run` confirms first, then uploads
  `/_conv.nc`, switches to [U25], loads it, and starts `$sd/run=/_conv.nc` ([R41]).
  Timing: SD upload completes before switching tabs or starting execution.
  Order: confirmation (for `Run`) → upload `/_conv.nc` → switch to `Program` → load (→ run).
  Overlap: buttons disable while an upload is in progress or while not `Idle`.
  Failure: upload error logs to {messagesLog} and does not start `$sd/run=`.
  - [E25] ([R72]): valid `Face` op (`60 × 40`), user taps `Run` and confirms → uploads `/_conv.nc`,
    switches to `Program`, and sends `$sd/run=/_conv.nc`.
- [R73] Otherwise: tapping [U50] (`Save…`) while the op is valid and not uploading opens an input
  dialog prefilled with the op's default filename (`face_<W>x<L>.nc`, `pocket_d<D>.nc`,
  `pocket_<W>x<L>.nc`, or `slot_<L>x<W>.nc`), sanitizes invalid characters to `_`, appends `.nc`
  unless the extension is `.nc`/`.gcode`/`.gc`/`.ngc`/`.tap`/`.txt`, and uploads to SD root ([C1]).
  When parameters are invalid, [U49] and [U50] stay disabled.
  Timing: single HTTP multipart upload to `/upload`.
  Order: input dialog → sanitize → upload.
  Overlap: disabled while an upload is in progress; does not require `Idle`.
  Failure: cancelling input sends nothing; upload errors log to {messagesLog}.
