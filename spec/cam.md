# CAM

## Surfaces
### CAM workspace controls
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U61] | CAM tab (main menu) | `#CAM` | [R96], [R158] |
| [U62] | CAM Open and Move menus | `#step-open`, `#step-move`, `#step-move-dropbox`, `#step-move-sd`, `#step-move-local`, `#step-open-local`, `#step-open-sd`, `#step-open-dropbox`, `#step-clear`, `#step-download` | [R74], [R96], [R97], [R99], [R144], [R175], [R224], [R255], [R267] |
| [U82] | Dropbox file dialog | `#dropbox-dialog` (`#dropbox-refresh`, `#dropbox-up`, `#dropbox-move-here`) | [R175], [R267] |
| [U63] | STEP 3D viewport & toolbar | `#step-preview-3d` | [R96], [R97], [R98], [R99], [R101], [R103], [R108], [R111], [R119], [R123], [R158], [R185], [R191], [R192], [R193], [R195], [R251], [R254] |
| [U80] | CAM simulation panel | `#step-sim-bar` | [R119], [R158], [R170], [R171] |
| [U64] | STEP model & face inspector | `#step-setup`, `#step-face-edit`, `#step-edits` | [R96], [R98], [R99], [R101], [R103], [R111], [R178], [R250], [R253], [R254], [R257] |
| [U65] | (removed 2026-12-20: replaced by [U86]) |  |  |
| [U68] | Setup tab: header and operation cards | `#cam-plan-pane`, `#cam-missing-tools` | [R100], [R106], [R108], [R116], [R118], [R119], [R126], [R127], [R130], [R131], [R135], [R139], [R146], [R147], [R149], [R151], [R153], [R158], [R172], [R225], [R268] |
| [U69] | CAM setup dialog | `#cam-setup-dialog`, `#cam-setup-pane`, `#cam-setup-dialog-close` | [R114], [R185], [R192] |
| [U66] | CAM Assistant dock | `#cam-agent-status`, `#cam-chat-input`, `#cam-chat-mic`, `#cam-chat-send`, `#cam-chat-clear` | [R100], [R101], [R102], [R104], [R105], [R123], [R125], [R192], [R204], [R256], [R264], [R320], [R321] |
| [U86] | CAM setup tabs | `#cam-tab-setup-<n>`, `#cam-tab-inspect`, `#cam-setup-header`, `#cam-setup-summary`, `#cam-setup-start` | [R98], [R100], [R185], [R191], [R192], [R193], [R194], [R204], [R205], [R206] |
| [U87] | Stock button & dialog | `#step-stock`, `#cam-stock-dialog`, `#cam-stock-material`, `#cam-stock-dialog-close` | [R114], [R188], [R195], [R271] |
| [U90] | Workholding button & dialog | `#cam-setup-workholding`, `#cam-workholding-dialog`, `#cam-workholding-section`, `#cam-holding-kind`, `#cam-holding-fixture`, `#cam-holding-fixtures`, `#cam-holding-jaw-offset`, `#cam-workholding-dialog-close` | [R191], [R192], [R207], [R309], [R313] |
| [U97] | Fixtures dialog | `#fixtures-dialog`, `#fixtures-list`, `#fixture-new-vise`, `#fixture-new-chuck`, `#fixture-duplicate`, `#fixture-delete`, `#fixtures-export`, `#fixtures-import`, `#fixture-preview`, `#fixture-name`, `#fixture-type`, `#fixture-error`, `#fixture-notice` | [R191], [R308], [R309], [R310], [R311], [R312] |
| [U98] | CAM top-bar Fixtures button | `#cam-fixtures-btn` | [R309] |
| [U91] | Feeds & Speeds tab | `#FS`, `#feeds-page`, `#feeds-fullscreen`, `#feeds-machine-strip`, `#cam-machine-materials`, `#cam-machine-cuts-table` | [R270], [R271] |

## Behavior
### CAM (STEP 3D model viewer)
- [R96] [U61] is a top-level Mill tab after `Program` (locked while {ProgramLocked}, [I1]). It has
  no nav bar, DRO or jog panel: its top bar holds [U62] and the simulation/verification buttons, and
  the rest of the page is the STEP viewport ([U63]) beside the inspector ([U64]). [U62] loads
  `.step`/`.stp` files (case-insensitive) via local file picker (`#step-open-local`), drop onto
  [U63], SD card (`#step-open-sd`: [R74] filtered to folders and `.step`/`.stp` files, downloading
  `GET /SD<encodedPath>`, [C1]) or Dropbox ([R175]), parsing to {StepModel} in millimetres via
  on-demand `occt-import-js` ([D9]).
  Timing: `occt-import-js` loads lazily on the first STEP parse (never at startup, [N1]) and parses
  in a Web Worker.
  Order: OpenCascade asset lookup tries Electron IPC ([C3]), same-origin `/occt/`, then jsDelivr
  CDN; newer loads or `Clear` discard stale in-flight fetches and parses.
  Overlap: locked while {ProgramLocked} ([I1]).
  Failure: unsupported file extensions, HTTP errors, OpenCascade load failures, or empty/unparseable
  STEP payloads display an error badge in [U63] and log to {messagesLog}.
  - [E35] ([R96]): loading `Cube 10x10.stp` (mm or inch STEP units) with `linearUnit: 'millimeter'`
    builds a {StepModel} sized `10.00 × 10.00 × 10.00 mm` with `1` part and `6` B-rep faces.
  - [E36] ([R96]): selecting a `.txt` file or corrupt STEP bytes shows an error badge in [U63] and
    renders no model.
- [R267] On the CAM file bar [U62], `Open` and `Move` each offer `Dropbox`, `SD Card`, `Local` in
  that order. `Open` also offers `Close` (`#step-clear`) below a divider. These menus replace the
  three open buttons and standalone Clear. `Move` requires a loaded job and a writable destination.
  Choose a folder in [U82] or [U53] and tap `Move here`, or use the native local folder picker. The
  menus close on a second tap, outside tap, selection, tab change or `Escape`.
  Timing: after choosing a destination folder, transfer the current STEP including model edits
  ([R252]) and its matching plan ([R240]), including unsaved changes.
  Order: verify both destination files before switching the open job, source display, session
  restore and future saves to the target. Keep the active setup and operations. Never overwrite
  existing destinations. Only after verified handoff, delete the unchanged original STEP and its
  matching plan, if present, checking both before removal. Use exact paths, content guards and
  Dropbox revisions. In Electron confirm local removal using the original paths ([C3]).
  Overlap: one transfer at a time; respect {ProgramLocked} and SD write restrictions ([R141]);
  disable SD access offline ([R224]). A browser download alone does not establish a save target.
  Failure: cancellation or failed verification keeps the original job active and its files intact;
  warn on an incomplete transfer. If deletion is unsafe, denied or incomplete, keep the target
  active and warn [M61]. In a plain browser Local files have no write/delete grant: disable Local as
  a destination, leave browser-picked sources untouched and report that the originals remain. Block
  deletion if the plan was unreadable, skipped or diverted to a conflict copy.
  - [E224] ([R267]): move a local `Body.STEP` with `Setup 2` selected to Dropbox `/CAM` → after
    verifying `Body.STEP` and `Body.touchnc` there, the same setup stays active. Editing an
    operation saves to `/CAM/Body.touchnc` and reopening the session uses the Dropbox job.
  - [E225] ([R267]): if either destination file already exists, keep both sources, stay on the
    original job and overwrite nothing. If the original plan changed outside TouchNC after opening,
    keep both originals and show [M61] after switching to the verified destination.
- [R224] While {connectionStatus} is not `CONNECTED` ([R220]) the CAM tab stays fully usable from
  local files, drop and Dropbox, with the cached {preferences} ([R222]) and tool table ([R223]);
  both `SD Card` items are disabled with title [M3] `Not connected to FluidNC`. `Generate G-code`
  follows [R225].
  - [E174] ([R224]): no controller → `#step-open-sd` is disabled with title
    `Not connected to FluidNC` while `#step-open-local` and `#step-open-dropbox` open their pickers;
    after the WebSocket opens, `#step-open-sd` is enabled.
- [R97] [U63] renders {StepModel} on demand in an orthographic Z-up Three.js viewport synced to
  `--viewer-bg` ([P2]) with shaded STEP or default colours, toggleable B-rep face boundary edges
  (default on) and origin axes (default on), orbit/pan/zoom controls, and camera preset buttons
  (`Top`, `Front`, `Right`, `Iso`, `Fit`). Selected B-rep faces get a translucent cyan tint (50%
  opacity) and selected B-rep edges a 3 px amber line; [U62] `Close` (`#step-clear`) unloads the
  model and restores the empty prompt.
- [R98] [U64] splits via [U86] into one tab per setup ([R192]) and `Inspect`. `Inspect` shows, top
  to bottom, the selected face/edge details card, the model card (file name, source, overall
  dimensions and bounds in active units (`G21` mm / `G20` in), part/face/edge/triangle counts), and
  per-part visibility toggles. Tapping a face on [U63] selects it (`Shift+click` toggles
  multi-select) and the details card (`#step-face-info`, title plus `×` `#step-face-clear`) shows
  the measurement panel of [R178]; tapping empty space clears.
  - [E37] ([R98]): tapping a face on `Cube 10x10.stp` highlights that face and reports
    `Face #<1–6>`, `Planar`, area `100.00 mm²` (`0.155 in²` in `G20`), and an axis-aligned normal
    (`±X`/`±Y`/`±Z`).
- [R178] The selection details card is a measurement panel in active units (`G21` mm / `G20` in;
  lengths via 2/3 decimals, coordinates 3/4 decimals) with positions and directions in the work
  coordinates of the active setup. Rows are grouped under small subheaders; single items list their
  main dimension first and their part last, without id lists or start/end coordinates.
  - One face: for `Planar`: in-plane size (axis-labelled when aligned), area, `Level` (`Z = …` along
    an aligned normal, else offset along the normal), perimeter, surface and normal, centroid, and
    circles bounded by the face grouped from its circular edges (`Holes`/`Bosses` from the
    neighbouring cylinder's convexity, `Circles`, `Arcs`; `Ø… ×n`); for `Cylindrical`: diameter and
    radius, height/length along the axis, arc angle (`360° (full)` or degrees), axis range, axis
    direction and location (`+Z at X… Y…`), `Hole`/`Boss` (full) or `Concave arc`/`Convex arc`, and
    area; for `Curved`: area, bounding size, surface and centroid; then the part.
  - One edge: length then geometry (straight); diameter, arc length/circumference, geometry, centre
    and axis (circular); or length, chord and geometry (other); then the part.
  - Two items: `Relationship` first, then a subheader and key row per item; the relationship:
    parallel planes → opposed or same facing and distance (`along X` when aligned); otherwise the
    angle between normals and its supplement (`perpendicular` flagged); plane–cylinder/circle with
    axis ∥ plane → distance to the axis and to the near/far surface, axis ⟂ plane → distance to the
    centre and the cylinder ends' range, else the axis angle; parallel cylinders/circles → axis
    distance, `ΔX ΔY` ⟂ the axis, wall gap (distance − r1 − r2) and outer span (distance + r1 + r2),
    coaxial → radial difference and axial offset, skew → angle and minimum axis distance; edges ∥
    each other/a plane/an axis → distance (and to the cylinder surface), else angle and minimum line
    distance or the endpoints' distance range from the plane. Every pair ends with the minimum
    distance, the centre distance (cylinder/circle centres, else centroids or edge midpoints) and
    its `ΔX ΔY ΔZ`.
  - Three or more items: the selection's extent, total area/length and counts by type; when all
    items are cylinders/circles: unique diameters with feature counts (coaxial duplicates merged),
    and with a common axis direction the centre count, min/max centre pitch and a `Bolt circle`
    (diameter and centre) when ≥ 3 distinct centres lie on a circle; when all are parallel planar
    faces: the span between the outermost planes.
  - [E118] ([R178]): on `Cube 10x10.stp`, selecting faces `#1` and `#3` shows `Parallel, opposed`
    and `Distance 10.00 mm along X` (`0.394 in` in `G20`); on `rounded-cube.step`, face `#3` reads
    `Convex arc`, `Ø10.00 mm (R5.00)`, arc `90.00°`, and with wall `#7` the relationship reads
    `Axis ∥ plane`, `To axis 5.00 mm along X`, far side `10.00 mm`.
- [R103] With a mouse or pen, the visible B-rep edge nearest the pointer within 8 px (14 px for
  touch taps) on [U63] is hover-highlighted as a 2 px blue line, shows a pointer cursor and an
  `Edge #<n>` label (geometry and length in active units); edges hidden behind faces are skipped.
  Clicking a highlighted edge selects it instead of the face under it (`Shift+click` toggles it in
  the selection) and [U64] shows `Edge #<n>` with the edge measurements of [R178]. Double-clicking
  an edge selects the full connected edge contour, preferring a closed loop in the machining plane
  perpendicular to the active setup's `+Z` axis before falling back to a tangent-continuous or
  planar face chain (`Shift+double-click` adds the contour). Hover clears while orbiting or when the
  pointer leaves [U63].
  - [E41] ([R103]): in `Top` view of `Cube 10x10.stp`, moving the pointer onto the right outline of
    the top face highlights `Edge #10` (faces `#3`, `#4`, straight, `10.00 mm`); clicking selects it
    and [U64] (`#step-face-info`) shows `Edge #10` (`10.00 mm`).
  - [E57] ([R103]): double-clicking `Edge #10` on `Cube 10x10.stp` selects all 4 top-face perimeter
    edges (`4 Edges` in [U64] `#step-face-info`).
- [R99] Otherwise: while no STEP model is loaded, [U63] shows an open/drop prompt, `Inspect` hides
  model details, and `#step-clear` is disabled; switching between `G21` and `G20` reformats
  dimensions, bounds, lengths and face areas in [U63] and [U64] without re-parsing the STEP file.

### CAM AI assistant
- [R100] [U66] docks under the tab content on every sub-tab of [U86] ([R192]). It requires
  `Gemini API Key` in Preferences ([U67], [R78], [R79]); when unset, it hides the composer and
  offers a button to open `Preferences`. Each question is sent with a short model/selection summary
  (never API keys) to Gemini Interactions API ([C5], [D10]) using `Gemini Model` (default
  `gemini-4-hydrogen`) and `Gemini Thinking` level (default `medium`), keeping session context via
  `previous_interaction_id`. Instead of a chat transcript, `#cam-agent-status` shows a single live
  line of what the agent is doing (current tool or latest reply, expandable to read the latest safe
  escaped Markdown answer with `http(s)` links only).
  Timing: asynchronous HTTPS requests; `Stop`/`Clear` aborts any in-flight request via
  `AbortController`.
  Order: tool calls execute sequentially, returning matching `call_id` and `name` `function_result`
  steps.
  Overlap: one turn in flight at a time; locked while {ProgramLocked} ([I1]).
  Failure: HTTP/API/network errors display an inline alert with a `Retry` button without losing the
  prompt.
  - [E38] ([R100]): with `Gemini API Key` empty, [U66] shows the Preferences prompt; with a key set,
    sending a question calls `POST /v1/interactions` with `x-goog-api-key` and escapes `<script>` in
    rendered Markdown.
- [R101] The CAM agent exposes 34 internal tools capped at `20` calls per question: inspection
  (`get_model_summary`, `list_faces`, `get_face_details`, `list_edges`, `get_edge_details`,
  `measure_distance`, `get_machine_context`, `get_tool_table`, `list_tool_holders`,
  `list_fixtures` ([R314]), `suggest_feeds_speeds`), viewport/selection control (`select_faces`,
  `select_edges`, `clear_selection`, `set_view`, `capture_viewport` returning a PNG snapshot without
  changing the on-screen view), tool-table editing (`add_tool`, `update_tool`, [R105]), machining
  planning (`get_plan`, `set_plan`, `update_plan_info`, `add_operation`, `update_operation`,
  `remove_operation`, `move_operation`, [R107]), stock and setup editing (`set_stock`, [R196];
  `get_setups`, `set_setup`, `set_origin`, `remove_setup`, [R112]), operation verification
  (`simulate_operations`, [R123]), program inspection (`get_gcode`, [R320]) and model edits
  (`get_model_edits`, `edit_model`, [R256]).
  Selection tools immediately highlight the 1-based B-rep faces/edges in [U63] and sync [U64].
  - [E39] ([R101]): asking the agent to select the curved face or circular edges of
    `rounded-cube.step` calls `list_faces`/`list_edges` then `select_faces`/`select_edges` and
    highlights them in [U63].
  - [E40] ([R101]): `measure_distance` between opposite faces of `Cube 10x10.stp` returns `10.00 mm`
    and `180°`; `select_edges` with an out-of-range ID returns `{ error }` without changing
    selection.
- [R104] `get_tool_table` first reads the tool table from the controller (`$TT`, [C2], and LocalFS
  `tools.json`, [R122]; a failed `$TT` read returns `{ error }`, never stale data), then returns
  every non-probe slot `T1`–`T15` of {tools} ([R58], excluding `PROBE` slots per [R283] from both
  `slots` and `emptySlots`): number, name (`null` when empty), effective geometry (`type`,
  `diameterMm`, `fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`, `flutes`, `tipAngleDeg`,
  `taperAngleDeg`, `material` — from `tools.json` when stored, falling back to name parsing), length
  offset relative to the master reference tool (mm), measured flag, and whether it is the active
  tool, plus the list of empty slots and the display units.
  - [E42] ([R104]): with `T1` named `6mm flat 3FL` and the rest empty, `get_tool_table` reports `T1`
    as diameter `6`, type `FLAT`, and empty slots `2`–`15`.
- [R105] `add_tool` proposes naming an empty slot (`number` optional: the lowest empty slot) with a
  cleaned name ([R58] rules: `,`, `;`, `&`, `#` become spaces, at most 31 characters) and optional
  cutting-tool structured parameters ([R122], refusing `type: PROBE`); `update_tool` proposes
  updating an existing non-probe slot's structured parameters (and optional cleaned name) without
  disturbing its measured Z offset (refusing `PROBE` slots). The agent never sets length offsets
  (they come from measuring, [R63]) and never clears slots. Invalid proposals (used slot for
  `add_tool`, empty or probe slot for `update_tool`, out-of-range slot, empty name, no empty slot)
  return `{ error }` with no card. A valid proposal shows a confirmation card with `Apply` and
  `Cancel` in the turn; the turn waits until one is tapped.
  Timing: `Apply` writes `$T<n>=` ([C2]) and/or `tools.json` ([R122]) and refreshes the tool table.
  Order: the table is read (`$TT`) before proposing and again on `Apply`, which fails if the slot
  state changed meanwhile.
  Overlap: blocked while {ProgramLocked} ([I1]); `Stop`, `Clear` or a new model cancel the card.
  Failure: the card shows `Failed: <reason>`; the agent receives `{ status: "error", error }`.
  - [E43] ([R105]): asking for a 6 mm ball end mill in an empty table proposes
    `Add T1: 6mm ball 2FL`; tapping `Apply` sends `$T1=6mm ball 2FL,0` (and saves any structured
    parameters to `tools.json`) and the agent receives `{ status: "applied", number: 1 }`; tapping
    `Cancel` sends nothing and returns `{ status: "cancelled" }`.
- [R263] The CAM assistant's tool tools ([R104], [R105]) include `stickoutMm` and `holderId` on
  `get_tool_table`, `add_tool` and `update_tool`, and expose `list_tool_holders` (returning every
  holder of the editable [R258] library with its [R287] `flange`) so the assistant can inspect
  holder clearances and resolve holder collisions ([R262]).
  - [E214] ([R263]): `list_tool_holders` returns the seeded defaults (`ER16`, `ER32`, `TG100`,
    Weldon, drill chucks) and any user holders, without a `predefined` flag; `update_tool` accepts
    `stickoutMm: 28` and `holderId: "er16"`.
- [R320] The agent tool `get_gcode {setup?, operation?, fromLine?, maxLines?}` returns the program
  `Post` would generate ([R116]) for `setup` (default the selected setup), or one `operation`
  (per-setup op number, [R303]) of it, in the format of [R321], through the same path: the same
  blocking checks (no supported operation, references to review, unapplied model edits, missing
  tools [M63]), in-process start ([R190]) and `generateContourGCode` call. Successful programs (from
  `Post` or `get_gcode`) are cached, the last `4` per model, keyed by the setup's request identity
  ([R133]); `get_gcode` reuses a cached program while the key is unchanged, while `Post` always
  regenerates and refreshes the cache. It never loads the program into `Program`, saves, uploads,
  or changes the plan, selected setup, selection or view, and touches no machine; being CPU-only it
  is allowed while {ProgramLocked}. Unknown setup, out-of-range numbers, a stub operation,
  `fromLine` past the end or a generation failure return `{ error }` (the blocking or generator
  message). The prompt tells the agent to use it for questions about the program (arcs vs chords,
  plunges, feeds, tool changes) instead of guessing.
  - [E317] ([R320]): calling `get_gcode` loads nothing into `Program`, writes no SD file, sends no
    command and leaves the plan, selected setup, selection and view unchanged; a second call for
    the same unchanged setup returns the cached program without generating again.
- [R321] `get_gcode` ([R320]) returns `fileName`, `totalLines`, a `summary` of its scope (line count;
  `G0`/`G1`/`G2`/`G3`/`G38` move counts with modal motion; `M6` count and tool changes with line and
  tool number; Z min/max of move end points in work mm; feed range of `G1`–`G3` moves; spindle
  RPMs; estimated cycle time at `5000 mm/min` rapids; arc count and min/max radius; `chordRuns`:
  up to `20` runs of ≥ `5` consecutive same-Z `G1` XY moves shorter than `3 mm` whose vertices lie
  within `0.05 mm` of one circle, turning one way by ≤ 90° per chord, each with line range, chord
  count, fitted radius, centre and Z), `lines` numbered with program line numbers (`<n>: <text>`)
  from `fromLine` (default the scope's first line) for `maxLines` (default `200`, max `400`, `0` for
  the summary only) with a `note` naming the next `fromLine` when truncated, and for a whole setup
  `operationLines` (op number, id, name, range from its `(OP …)` marker to its last line before
  the next tool-change/spindle preamble or the end block). An operation's scope is its range of the
  whole setup's program, with modal state carried from line 1.
  - [E315] ([R321]): a two-tool program with `G0`, `G1`, one `G2 … I0 J10`, a `G38.2 Z-8` and
    `T1`/`T2 M6` reports `G0 7`, `G1 3`, `G2 1`, `G38 1`, tool changes `T1` (line 6) and `T2`
    (line 21), Z `-8`…`35`, feeds `150`–`1200`, RPMs `8000`, `12000` and one arc of `R10`; 20
    chords of 4° on a circle `R39` centred (10, 20) give one chord run of `20` chords, radius `39`,
    centre (10, 20); a straight zig-zag of 20 short moves, 8 mm chords and true `G2`/`G3` arcs give
    none.
  - [E316] ([R320], [R321], [R303], [M63]): with `Setup 1` ops `Face`, `Tap` (stub), `Drill`,
    `get_gcode {maxLines: 10}` returns lines `1:`–`10:` with a note naming `fromLine 11` and
    `operationLines` op 1 `Face` and op 3 `Drill`; `{operation: 3}` returns only the `Drill` range
    starting at its `(OP Drill)` line; `{operation: 2}` returns `{ error }` (stub); with a missing
    tool it returns `{ error: "Create missing tools in the tool table before posting: 6mm flat" }`.
- [R264] [U66] provides live streaming voice dictation via `#cam-chat-mic` using Gemini Transcribe
  Live 1 (`models/gemini-transcribe-live-1`, `SMART` mode, CNC `customVocabulary` biasing, [C5]).
  Tapping `#cam-chat-mic` captures mono audio from the input chosen in Preferences ([R265], [C3]),
  shows its live level on the mic button, converts native-rate samples to 16 kHz 16-bit
  little-endian PCM, and streams ~100 ms chunks over WebSockets after `setupComplete`. Speculative
  interim hypotheses (`interimInputTranscription`) update `#cam-chat-input` live as the operator
  speaks, and cumulative finalized transcripts (`inputTranscription`) replace (never append to) the
  dictated span while preserving any text already in `#cam-chat-input` as a prefix.
  Timing: keep the opening audio while connecting. Tapping `#cam-chat-mic` again stops the
  microphone, sends `audioStreamEnd: true` once connected, flushes the final transcript into
  `#cam-chat-input`, and focuses it for review (never auto-sending); tapping `#cam-chat-send` or
  pressing `Enter` while dictating stops and flushes before sending.
  Overlap: `#cam-chat-mic` is disabled while a turn is in flight and hidden when `Gemini API Key` is
  unset; `Clear`, unloading the model, leaving the CAM tab, or removing the key aborts an active
  dictation session and releases the microphone.
  Failure: distinguish no microphone signal from audio with no recognized speech on stop; leave the
  draft for review without sending on failure. Missing microphone, denied permission, no audio
  frames, no signal or speech, connection timeout, or WebSocket/API errors release the microphone
  and log [M59] to {messagesLog} without exposing the API key. No dictation alert appears in the
  assistant dock; the previous reply stays visible.
  - [E217] ([R264]): with `"Op 2:"` in `#cam-chat-input`, tapping `#cam-chat-mic` opens
    `BidiGenerateContent` with `models/gemini-transcribe-live-1`, `mode: "SMART"`, and CNC
    `customVocabulary`; interim `"change stepdown"` shows `"Op 2: change stepdown"`, cumulative
    final `"Change stepdown to 2 mm."` replaces it cleanly with `"Op 2: Change stepdown to 2 mm."`,
    and tapping `#cam-chat-mic` again sends `audioStreamEnd: true`, releases the mic, and leaves the
    text in `#cam-chat-input`.

### CAM machining plan
- [R106] {camPlan} is an ordered list of operations, each with a unique id, name, type (`face`,
  `adaptive`, `pocket`, `contour`, `slot`, `bore`, `drill`, `spot_drill`, `tap`, `ream`, `chamfer`,
  `fillet`, `thread_mill`, `engrave`, `surface_3d`, `other`), setup (one of the plan's setups,
  [R109]; a new operation must name it when the plan has more than one, else it defaults to the only
  one, [R196]), tool, target face and edge ids, and optional depth, stepdown, stepover (`1`–`100%`),
  stock to leave, verification tolerance (`toleranceMm`, `0.001`–`5 mm`, default `0.02`, [R126]),
  chamfer width and extra depth (`chamfer`, [R131]), drill / spot drill start height (`startZ`, work
  Z, [R230]), spindle speed and feed (stored in mm and mm/min). Each operation's tool is a
  model-local cutter defined by cutting geometry only (name, `type`, `diameterMm`, optional
  `fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`, `flutes`, `tipAngleDeg`, `taperAngleDeg`,
  `material`; no holder, stickout, or zeroing), dynamically bound to a matching slot of {tools}
  (`T<n>`) or flagged `missing` when no global slot matches ([R139], [R268]). Other operations
  remain stubs ([X8]); the supported operation types generate FluidNC G-code ([R115]–[R118], [R121],
  [R131], [R159]).
- [R107] The plan tools edit {camPlan} without confirmation (it does not touch the machine):
  `get_plan`; `set_plan` (replaces the whole plan's operations in one call, keeping the stock and
  setups); `update_plan_info` (name, material, free-text stock note, notes; a `stock` argument is
  refused, pointing to `set_stock`); `add_operation` (at an optional 1-based position within the
  operation's setup, default the end of that setup); `update_operation`; `remove_operation`;
  `move_operation` (by id, to a 1-based position within its own setup, [R303]). Before an operation
  is stored, `toolNumber` must name a used non-probe slot (the table is read first, [R104]; `PROBE`
  slots and `toolType: PROBE` are refused), face and edge ids must exist in the loaded model, and
  numbers must be in range; otherwise the call returns `{ error }` and the plan is unchanged
  (`set_plan` is all or nothing). A plan needs a loaded model.
  - [E44] ([R107]): on `rounded-cube.step` with `T1` named `Reference endmill`, `set_plan` with a
    facing operation on face `#6` using tool `1` and a fillet operation on face `#3` using
    `6mm ball 2FL` stores two operations, the second flagged `missing`; an operation using tool `9`
    (empty) or face `#99` returns `{ error }` and keeps the previous plan.
- [R303] Plan positions the agent sees and uses are the per-setup op numbers of [R108]; the plan
  keeps one global operation order internally (plan file, generation), mapped to and from them.
  `move_operation` never moves an operation to another setup (a `setup` argument naming a different
  setup is refused). `get_plan` and every edit result report the selected setup (`activeSetup`) and
  the operations grouped by setup in plan order, each with its id and per-setup `position`; the
  prompt and tool descriptions say "op 2" means op 2 of the selected setup unless another setup is
  named, and with several setups the context summary gives the selected setup's operation count.
  - [E290] ([R303], [R107], [R108]): with `Setup 1` ops `Face` (id 1), `Pocket` (id 2) and `Setup 2`
    ops `Drill` (id 3), `Chamfer` (id 4) in that plan order and `Setup 2` selected, `get_plan` gives
    `activeSetup: "Setup 2"` and positions `1, 2, 1, 2`; `move_operation {id: 4, position: 1}` gives
    plan order `Face, Pocket, Chamfer, Drill` (Setup 1 untouched); then
    `add_operation {setup: "Setup 2", position: 1, …}` inserts between `Pocket` and `Chamfer`;
    `move_operation {id: 4, position: 3}` and
    `move_operation {id: 4, position: 1, setup: "Setup 1"}` return `{ error }` and keep the plan.
- [R108] Each setup tab ([R192]) shows in [U68] one card per operation of that setup, in plan order
  and numbered 1, 2, 3… within that setup (restarting on every setup tab; every other place that
  shows an op number to the user or the agent uses the same per-setup number; no plan summary or
  tools-required box; the plan name, material and notes stay in the plan for the agent) with its
  number, name, clickable verification status badge ([R127], in place of any per-card remove button)
  and a predictable two-column label/value table (without a `Setup` row): `Type` | `Est. time`
  (formatted estimated run time such as `~7:05`, cached per operation — keyed with preceding
  same-setup operations when rest machining is on so editing an earlier op invalidates later cards —
  from Verify/Simulate/Generate/cache results and estimated sequentially per setup in the background
  via the native TS/WASM engine [R159] when missing) on row 1, `Tool` full width on row 2
  (`T<n> · <table name>` on exact match, `T<n> · <table name> (partial)` in warning style with a
  diff tooltip on partial match, or `Missing · <description>` when unmatched; when any tool is
  missing, [U68] shows a compact `#cam-missing-tools` banner with a `Create…` button opening [M62]),
  then fixed semantic pairs in order — `Spindle` | `Feed`, `Depth` | `Stepdown` (or `Depth` | `Peck`
  for drill, `Chamfer` | `Extra depth` for chamfer), `Start` full width (drill / spot drill `startZ`
  as `Z<z>`, e.g. `Z-5.70 mm`, only when set, [R230]), op-specific geometry (`Pitch` | `Major Ø`,
  `Angle` | `Hand`), `Stepover` | `Leave`, `Cut` | `Side`, and optional `Tol` / `Retract` / `Rest` /
  `Feed opt` (`Rest: Off` shown only when `restMachining === false`; default-ON cards omit it;
  `Feed opt` shows the [R172] target and feed range, e.g. `P75 50–100%`, only when on; rows with
  neither field are omitted, and agent notes are kept in the plan but not shown, in active units).
  Cards never list face or edge IDs: tapping a card toggles it in the multi-selection without moving
  the list's scroll position, and either previews the selected operation(s)' simulated stock
  ([R119]) or selects the union of their faces and edges in [U63] and frames them. Without
  operations the list is empty.
  - [E45] ([R108]): after [E44], the `Setup 1` tab lists `1 Facing` with `Type Face`,
    `Tool T1 · Reference endmill` and no `Face #6`, card 2 shows `Tool Missing · 6mm ball 2FL`;
    tapping card 2 selects face `#3` and the list stays where it was scrolled.
  - [E289] ([R108]): in a plan whose `Setup 1` has two operations and `Setup 2` one (`Drill`, third
    in plan order), the `Setup 2` tab shows `1 Drill`, not `3`.
  - [E46] ([R108], [R106]): loading another STEP file or tapping `Clear` empties the in-memory plan
    (no operation cards); re-opening the same STEP file restores its saved plan ([R120]).
- [R102] Otherwise: blank prompts and submissions while a turn is in flight are ignored; calling any
  model or selection tool with no loaded {StepModel} or invalid ID returns `{ error }`; focusing
  `#cam-chat-input` or masked preference inputs never triggers keyboard jogging ([I8]).

### CAM setups and work coordinates
- [R109] {camPlan} holds the shared stock ([R188]) and one or more {CamSetup}s with unique names;
  when a {StepModel} is loaded, the stock and `Setup 1` are guessed from the part's shape: `tube`
  stock if the model has a circular cross-section with a coaxial central through-bore around a
  principal axis, `cylinder` stock if it has a circular cross-section without a through-bore (stock
  axis and Setup 1's up along that axis), else `box` stock (axis and up `+Z`, or `+Y`/`+X` when
  closed circular holes lie only along that axis); auto size with tight margins (`0 mm` sides, top
  and bottom); Setup 1 rotation `0°`, origin at `centre` of the `stock top`. Each operation's setup
  ([R106]) names one of them. Work coordinates are model coordinates in the setup's oriented frame,
  shifted so the origin is `X0 Y0 Z0`.
  - [E47] ([R109]): on `rounded-cube.step` (model `X0..10 Y0..10 Z0..10`) the guess is `box` stock
    along `+Z`, `10 × 10 × 10 mm`, and `Setup 1` `+Z` up, `centre` of `stock top`; top face `#6`
    centroid (`2.5, 5, 10`) is at work `X-2.5 Y0 Z0`. On a `Ø40 × 20 mm` cylinder along `Y` it
    guesses `cylinder` stock along `+Y` and `Setup 1` `+Y` up, `centre` of `stock top`; with a
    coaxial `Ø24 mm` through-bore it guesses `tube` stock.
- [R113] The stock ([R188]) is a box, a cylinder, or a hollow tube in its own frame: height along
  its axis (a signed model axis; the stock top faces that way), length and width along the other two
  model axes (for axis `Z`: `X` and `Y`). Its auto size is the model's bounding box in that frame
  (for a cylinder or tube, the smallest circle about the box centre that holds the model; for a
  tube, an inner bore sized to the model's coaxial central through-bore minus side margin when
  present, else half the outer diameter) plus the margins. A fixed size (length × width × height,
  outer diameter × height, or outer Ø / inner Ø × height) is centred on the model across the axis
  with its top `top margin` above the model's top.
  - [E51] ([R113]): [E47] switched to cylinder stock gives `Ø14.14 × 10 mm` (`2 × √50`), origin at
    the centre of the stock top; face `#6`'s centroid is at work `X-2.5 Y0 Z0`. Switched to tube
    stock with fixed `OD Ø40 / ID Ø20 × 15 mm` gives `stockDiameter = 40`,
    `stockInnerDiameter = 20`, and origin at `centre, stock top`.
- [R110] Orientation and origin: up is `+Z`, `−Z` (turned over about X), `+X`, `−X`, `+Y`, `−Y`, or
  a selected planar face, whose outward normal becomes `+Z` and whose plane becomes `Z0`; then a
  rotation about up of `0°`, `90°`, `180°` or `270°`; then an optional free tilt ([R179]). The XY
  origin is a corner (`front-left`, `front-right`, `back-left`, `back-right`) of the placed stock's
  bounding box ([R189]), an edge centre (`back`, `front`, `left`, `right`: the middle of that stock
  side; the agent also accepts aliases such as `back-centre`, `centre-back`, `back-middle`,
  `back-edge`) or `centre` for box stock, and always `centre` for cylinder and tube stock. Z0 is the
  face plane, else `stock top`, `model top` or `stock bottom`. A setup has no work offset of its
  own: every setup's program runs in `G54`, which the operator zeroes again for each setup ([D18]);
  a stored or agent-supplied `wcs` is ignored. A plan has at most 6 setups; a 7th is refused.
  - [E48] ([R110]): [E47] with face `#4` (bottom, normal `−Z`) up puts face `#4` and the stock top
    at work `Z0`; face `#6`'s centroid is at work `X-2.5 Y0 Z-10`.
  - [E119] ([R110]): [E47] with origin `back` (or `back-centre`) puts face `#6`'s centroid at work
    `X-2.5 Y-5 Z0`; `front` at `X-2.5 Y5 Z0`; `left` at `X2.5 Y0 Z0`; `right` at `X-7.5 Y0 Z0`. The
    origin is described as e.g. `back edge centre`; `back` on cylinder stock returns `{ error }`.
  - [E121] ([R110]): `set_setup {name: "Setup 2", wcs: "G59"}` adds `Setup 2` with no work offset
    (`get_setups`, `get_plan`, `get_machine_context` and the context summary name none); with six
    setups, a 7th via `set_setup` (or copying) is refused with `A plan has at most 6 setups.` and
    changes nothing; a stored plan whose setups carry `wcs` `G56` and `G55` loads, and both setups'
    programs start `G0 G54 …` ([R116]).
- [R179] Free tilt: after up and rotation ([R110]) a setup may turn the part by `tilt.deg` (any
  decimal, `−45°`–`45°`, `0` = none) about its X or Y axis (right-hand rule), as on a sine plate: a
  direction `(x, y, z)` of the untilted frame becomes `(x·cos + z·sin, y, −x·sin + z·cos)` for `Y`
  and `(x, y·cos − z·sin, y·sin + z·cos)` for `X`. The shared stock turns with the part ([R189];
  roughing may cut air), origins, the 3D view ([R111]), work coordinates, both engines' toolpaths,
  vertical checks (a hole is drillable when its axis is vertical after tilt, [R149]), simulation and
  gouge/leftover checks all use the tilted frame.
  - [E122] ([R179], [R189]): with tilt `Y 10°` the model direction `(−sin 10°, 0, cos 10°)` (a hole
    axis 10° off `+Z`) becomes work `+Z` and a face with normal `(cos 10°, 0, sin 10°)` (an end face
    slanted 10°) becomes vertical (work `+X`); with tilt `X 10°`, `(0, sin 10°, cos 10°)` becomes
    `+Z`. A `40 × 20 × 10 mm` block turned `−10°` about model Y gets tight auto box stock
    `41.13 × 20 × 16.79 mm` in model axes; with tilt `Y 10°` that stock, turned, has the bounding
    box `43.42 × 20 × 23.68 mm`, and the end face centroid is at work `X20 Y0 Z-11.84` (`centre`,
    `stock top`) or `X41.71 Y10 Z-11.84` (`front-left`).
- [R180] A tilted program has no `G68`: the tilt is in the toolpath and the operator clamps the part
  at that angle. Orientation reads e.g. `+Z · 90° · tilt Y 10°` (zero rotation and tilt omitted).
  Stored plans without a valid tilt (older plans, out of range) load untilted.
- [R114] [U69] (`#cam-setup-dialog`, borderless tactile sheet with a single-line `<Setup name>`
  header and live `<orientation>` pill, [R192], [P10]) edits that setup: segmented pill switches for
  `Z up` (`+Z`…`−Y`), `Rotate Z` (`0°`/`90°`/`180°`/`270°`), and `Tilt` (`X`/`Y` segmented switch
  plus a tactile `Numpad` `°` tile; `0` = none, values outside `±45°` are refused); a visual
  top-down XY origin pad (`#cam-setup-origin-pad`) with 9 clickable corner, edge-midpoint and centre
  target nodes (`Back-left` `Back` `Back-right` / `Left` `Centre` `Right` / `Front-left` `Front`
  `Front-right`) for box stock or a single centered node for round stock, with the active origin
  name shown beside the `XY origin` label; a 3-way segmented pill switch for `Z origin`
  (`Stock top`, `Model top`, `Stock bottom`, or fixed to the face with a hint when up is a face);
  clicking any XY or Z stock-box option clears any origin references ([R185]). It has no workholding
  controls ([R191]), no `Add setup` / `Remove` buttons (setups are added and removed via the CAM
  agent, [R112], [R194]), and no button to set a face up; only the agent sets face-up ([R112]). The
  stock dialog ([R195]) edits the plan's shared stock ([R188]; the same for every setup): shape,
  `Auto` or fixed size, margins; its first row, `Size`, shows the stock as placed in the selected
  setup ([R189]: `Ø` × height while round stock stands upright in it, else its bounding box); there
  is no separate `Zero at` readout.
- [R111] [U63] draws the selected setup, in the frame of [R193]: its stock as a translucent outline
  and a toggleable axis triad at the origin (`X` red, `Y` green, `Z` blue, labelled `X`, `Y`, `Z`);
  the view is unchanged. [U64]'s details card ([R178]) gives the selected face centroid, circle
  centre or cylinder axis point (X, Y, Z in active units) in the selected setup's work coordinates.
  - [E49] ([R111]): with [E47]'s setup, selecting face `#6` shows `Centroid X-2.500 Y0.000 Z0.000`.
- [R112] The agent edits setups without confirmation: `get_setups` (the shared stock, then each
  setup with the stock as placed in it, [R189]); `set_setup` (create or update by name: up axis or
  `upFaceId`, rotation, `tiltAxis` (`X`/`Y`) and `tiltDeg` (`−45`–`45`, the tool description says
  when to use it and that the program has no `G68`), optional origin XY/Z, `holding` ([R207]); no
  stock parameters, [R196]); `set_origin` (XY corner, edge centre or `centre`, and Z, plus origin
  references, [R184]); `remove_setup`. Invalid values, unknown IDs, non-planar up faces, a corner or
  edge-centre origin on cylinder or tube stock, a tilt outside `±45°` or a non-zero `tiltDeg` with
  no tilt axis, and removing the last setup or one an operation uses return `{ error }` and change
  nothing. The context summary names the stock, then each setup, its orientation, its origin and its
  holding when set.
  - [E50] ([R112]): `set_setup {name: "Setup 2", upFaceId: 4}` adds [E48]'s setup;
    `set_origin {setup: "Setup 1", xy: "front-left"}` puts face `#6`'s centroid at work
    `X2.5 Y5 Z0`; `remove_setup "Setup 1"` while an operation uses it returns `{ error }`.
  - [E123] ([R112], [R180], [R120], [R114]):
    `set_setup {name: "Setup 2", tiltAxis: "Y", tiltDeg: 10}` gives `get_setups` `tiltAxis: "Y"`,
    `tiltDeg: 10` and the summary `Setup 2 (up +Z · tilt Y 10°, zero at …)`; `tiltDeg: 50` or `-46`
    returns `{ error }`; `tiltDeg: -12.5` alone keeps axis `Y`; copying a setup copies the tilt; a
    stored tilt `{axis: "Y", deg: 46}` or a plan without `tilt` loads untilted. In the setup editor
    ([R114]), tapping `Y` then the tilt value and typing `10` shows `10°` (toggled), changes the
    stock size and redraws the overlay tilted; `50` is refused; `12.5 +/-` gives `-12.5°`; `0`
    restores `10.00 × 10.00 × 10.00 mm`.

### Setup origin references
- [R182] A {CamSetup} may carry `originRefs` (absent = the stock-box origin of [R110]): references
  to model features, each naming the work axes it fixes, plus an optional `offsetMm` (work X/Y/Z)
  and a short `reason`. A planar face (any orientation) fixes 1 axis by a constraint along its
  normal; a cylindrical face (hole/boss axis), a circular edge (its axis) or a straight edge (its
  line) fix up to 2; a vertex (an edge's `start` or `end`) up to 3. Each axis is fixed at most once;
  axes no reference fixes keep the stock-box choice (`X0 Y0` from XY, `Z0` from Z or the up face).
  The origin is the point where all constraints meet in the setup's frame (after rotation and tilt,
  [R179]), plus the offset; the work axes stay the setup's axes. A combination is rejected, naming
  the axis, when a reference fixes more axes than it can, an axis is fixed twice, a reference is
  within `20°` of parallel to an axis it fixes
  (`Y0 is not fixed: face #1 is within 20° of parallel to the Y axis`), or a constraint is within
  `20°` of the directions fixed before it (checked `X`, `Y`, `Z` in order:
  `Z0 is not fixed: face #1 is within 20° of parallel to face #7 (X0)`); unknown IDs and other
  surfaces or edges are rejected too.
  - [E125] ([R182], [R179]): on `rounded-cube.step` with [E47]'s setup, `X0` = face `#7`, `Y0` =
    face `#2`, `Z0` = face `#6` puts face `#6`'s centroid at work `X2.5 Y5 Z0` (offset `Z-1`: `Z1`);
    `X0 Z0` = face `#3` (the `R5` arc, axis along `Y`) with `Y0` = face `#2` puts it at
    `X-2.5 Y5 Z5`, and with `Y` left to the stock (`centre`) at `X-2.5 Y0 Z5`. With tilt `Y 10°` and
    the three faces, the origin stays at model `(0, 0, 10)` and the centroid is at work
    `X2.462 Y5 Z-0.434`.
  - [E126] ([R182]): `Y0` = face `#1` (normal `+X`) is rejected with
    `Y0 is not fixed: face #1 is within 20° of parallel to the Y axis`; with tilt `Y 40°`, `X0` =
    face `#7` and `Z0` = face `#1` with
    `Z0 is not fixed: face #1 is within 20° of parallel to face #7 (X0)`; `X0 Y0` = face `#6` (one
    plane), `X0` twice, face `#99` and a curved face are rejected; nothing changes.
- [R183] References are saved with the plan ([R240]) and preserved when a setup is copied; a stored
  set with unknown IDs or that does not solve is dropped on load ([R138]), and plans without
  `originRefs` load unchanged. `set_setup` refuses changes that would make the setup's references
  unsolvable; a setup editor edit that does so keeps them, falls back to the stock-box origin, hides
  the 3D reference overlay ([R185]), and reports the error in `get_setups` ([R184]). The solved
  origin drives work coordinates, toolpaths and checks like any origin.
- [R184] The agent sets references with `set_origin`: `refs` (each
  `{axes: "X"…"XYZ", faceId | edgeId, vertex: "start" | "end"}`; replaces the previous set),
  `offsetMm` `{x, y, z}`, `reason`, or `clearRefs: true`; validated against the model and [R182]
  (`{ error }`, nothing changes). `get_setups` returns the references, their one-line description,
  the probing steps and any error. The tool description and prompt tell the agent to use references
  for second and later setups (faces and holes an earlier setup cut), to prefer large flat faces and
  accurate holes, to avoid probing sharp edges and vertices, and to explain its choice in `reason`
  and its reply.
  - [E127] ([R184]):
    `set_origin {setup: "Setup 1", refs: [{axes: "XZ", faceId: 3}, {axes: "Y", faceId: 2}], reason: "arc and front face"}`
    stores both and `get_setups` reads `X0 Z0: Ø10.00 arc (face #3) · Y0: face #2`;
    `refs: [{axes: "Y", faceId: 1}]` returns `{ error }` and keeps them; `clearRefs: true` restores
    `centre, stock top`.
- [R185] With references, [U63] marks the suggested touch points as dots (the reference faces and
  edges are not tinted) and draws the triad ([R111]) at the solved origin; the agent reads the
  probing steps with `get_setups` ([R184]). The setup dialog's Work origin section ([U69], [R192])
  has no origin-references block or per-axis reference editors; its XY and Z stock-box controls
  remain enabled, and choosing any XY or Z stock-box option clears `originRefs` and restores the
  stock-box origin.
  - [E128] ([R185]): after [E127] (references on faces `#3` and `#2`), [U63] shows `5` suggested
    touch points, no tinted faces, and draws the triad at model `(5, 0, 5)`, while `#cam-setup-dialog` shows no
    `#cam-origin-refs` block and keeps all XY/Z stock-box buttons enabled; clicking a stock-box XY
    or Z option clears `originRefs`, removes the 3D overlay and restores the stock-box origin.

### CAM job: shared stock, setups and operations
- [R188] A {camPlan} has one stock, in model coordinates, shared by all setups: a box aligned with
  the model axes, or a cylinder or tube along a model axis (`axis`, a signed model axis the stock
  top faces; the [R109] guess). Its size follows [R113]. Setups carry no stock. Every generation
  request carries the stock solid (its frame, bounds and diameters in model coordinates), so
  changing the stock changes every setup's cache keys and invalidates their toolpaths, verdicts,
  previews and times ([R133]).
  - [E135] ([R188], [R189], [R133]): on [E47] with a face op in Setup 1 (`+Z`) and one in Setup 2
    (`+X` up), the requests' `workStockBounds` are the placed stock's bounding boxes and each
    carries the same `stock` solid; a top margin of `1` changes both setups' keys, and so does a
    tube bore change while the tube lies on its side in Setup 2 (its bounds unchanged).
- [R189] A setup is a rigid transform from model to work coordinates whose axes are the machine's
  (`+X` right, `+Y` away from the operator, `+Z` up): the orientation of [R110] and [R179] (or the
  agent's), and the origin of [R110] or [R182]. It places the shared stock: the same solid turned,
  not a new box around the turned model. Stock-box origins (corners, edge centres, `centre`,
  `stock top`, `stock bottom`) and the `Size` row use the bounding box of the whole placed stock in
  work coordinates, whatever earlier setups removed; its corners stay available. Everything else
  that uses the stock (generation request bounds and both engines, simulation start, verification
  and leftover checks) uses the setup's starting stock ([R190], [R200]), which is that same box when
  a setup starts from the plain placed stock. Round stock acts as round in a setup only while its
  axis is vertical there; otherwise its bounding box is used (its XY origin stays `centre`).
  - [E131] ([R189], [R188]): a `40 × 20 × 10 mm` block with stock `40 × 20 × 10 mm`; Setup 2 `−Z` up
    has the same stock size `40 × 20 × 10 mm` and its `stock top` is the block's bottom face; with
    tilt `Y 10°` the placed stock is the same block turned `10°` (bounding box
    `41.13 × 20 × 16.79 mm`), not a new box around the tilted model. A `Ø14.14 × 10 mm` cylinder
    along `+Z` placed with `+X` up acts as a `10 × 14.14 × 14.14 mm` box.
- [R190] In-process stock: Setup 1 starts from the shared stock solid as placed ([R189]; a tilted
  setup's turned block or a lying cylinder, not their bounding box); setup `n` starts from the solid
  (a closed mesh in model coordinates) that setups `1`…`n−1` leave ([R198]). Setup `n`'s simulation
  and preview ([R119], [R158], [R171]), verification and leftover checks ([R126]), rest machining
  and air-cut avoidance ([R200]) use it; a setup starting from the plain placed stock box (no
  earlier setup with operations, stock axis-aligned in it) behaves as with a single setup.
  Timing: an earlier setup's result is computed on demand when a later setup is previewed,
  simulated, verified or generated: its operations are generated ([R116]) from its own starting
  solid and simulated, with progress `Simulating <setup> for the starting stock of <setup n>…` in
  the preview's loading line. Results are cached by content (the stock and every earlier setup's
  operation requests) until their operations, the stock or an earlier setup change ([R201]).
  Order: setups are computed in tab order; concurrent requests share one computation.
  Overlap: an edit recomputes from the first changed setup (earlier results stay cached; a
  superseded computation finishes and stays cached).
  Failure: when an earlier setup cannot be generated or simulated, setup `n` and every later setup
  start from the full stock with [M28].
  - [E132] ([R190], [R198]): Setup 1 faces `1 mm` off a `40 × 20 × 11 mm` stock (top margin `1`);
    Setup 2 (`−Z` up) then starts from a `10 mm` thick block (`8000 mm³`, stock box `10 mm` high,
    its top the part's bottom), and its facing at `stock top` cuts the bottom only (nothing deeper;
    `8000 mm³` remain, against `8800 mm³` from the full stock).
  - [E137] ([R190], [R198]): on a `40 × 20 × 10 mm` block with three `+Z` setups, Setup 1 cuts a
    `Ø3 × 2 mm` slot (`134 mm³`) and Setup 2 the same slot plus a second one: Setup 2 starts from
    `8000 − 134 mm³` and removes only the second slot; Setup 3 starts from `8000 − 268 mm³` with
    both slots `2 mm` deep in its top surface. With a `Ø6` ball slot (height grid) Setup 2 starts
    without it and the same slot again removes less than a tenth of it.
  - [E138] ([R190], [R201]): asking for Setup 3's starting solid twice at once simulates Setup 1
    then Setup 2 once each, with progress `Simulating Setup 1 for the starting stock of Setup 3…`
    then `Simulating Setup 2 …`; asking again (or for Setup 2) simulates nothing; editing Setup 2's
    operation re-keys Setup 3 and re-simulates only Setup 2; a stock margin change re-simulates
    both.
  - [E139] ([R190], [M28]): when Setup 1's program cannot be generated, Setups 2 and 3 start from
    the full `8000 mm³` stock and Setup 2's preview tooltip starts with
    `Starting from full stock: Setup 1 could not be simulated`.
- [R198] A setup's simulation starts from its starting solid placed in its frame: stock box = the
  solid's bounding box within the placed stock's (round stock keeps its outline), carrying the
  starting solid mesh (`startMesh`) along with its top/bottom surface grids (`startTop`,
  `startBottom`); the height grid ([R56]) and loads ([R160]) start from its single-interval columns
  ([R209]), Dexel playback ([R155], [R156], [R158]) slices `startMesh` vertically per column into
  disjoint solid Z intervals (preserving side holes, horizontal bores and overhangs), and the layers
  ([R55]) intersect their material with it. Its result, intersected with it, is the next setup's
  starting solid: the layers' material, or the material below the grid's final surface (coarsened to
  at most `512` points per side, keeping each block's highest point).
  - [E136] ([R198], [R189]): on a `40 × 20 × 10 mm` block with a tight box stock, Setup 1 tilted
    `Y 10°` starts from the turned `8000 mm³` block: stock box `41.13 × 20 × 16.79 mm`, its top
    surface `6 mm` or more lower at both ends than at its highest edge; a raster `1 mm` below the
    stock top removes only the block's highest edge (under `165 mm³`, not a `1 mm` layer of the
    box).
- [R209] Starting-solid height-grid columns ([R198]): per grid point, from the solid's lowest to its
  highest point on that vertical line (a tilted bottom or overhang underside bounds it; gaps
  between, e.g. a sideways hole, count as present in the single-surface height grid, whereas Dexel
  playback slices `startMesh` into multi-interval columns per [R155]; points just outside the
  outline take their neighbours' highest top and lowest bottom). Cuts below a bottom remove nothing
  and count no load; the grid's mesh draws the bottoms as its underside (sides reach down to them; a
  point without material beside one with material closes the mesh at that neighbour's bottom).
  - [E148] ([R209], [R198], [R158]): on the tilted block of [E136], the bottoms rise with the turned
    block (one end at the stock box bottom, over `6 mm` higher at the other); the Dexel playback
    starts with `8000 mm³` (not columns down to the box bottom); a raster `1 mm` above the box
    bottom leaves under `100 mm³` in the height grid, which counts `8000 mm³` start material; uncut,
    its mesh within `5 mm` of the block's higher end stays over `5 mm` above the box bottom.
- [R200] A setup that does not start from the plain placed stock sends its generation requests with
  `startKey` (the earlier setups' key, [R201]) and the starting solid in work coordinates, and
  `workStockBounds` is the solid's bounding box: generation starts cutting at its top (air-cut
  avoidance). The native engine ([R159]) records the space outside the solid as cleared before the
  first operation, so rest machining skips it (per Z interval between the solid's vertex heights, at
  most `160`, the region outside its cross-sections at both ends, kept `0.03 mm` inside the interval
  so a height on a level boundary counts as material), and its leftover check ([R126]) ends each ray
  where it leaves the solid.
  Failure: a starting solid that is not a valid closed solid seeds nothing (rest machining then sees
  only the bounds).
  - [E140] ([R200]): Setup 1 faces `1 mm` off a `40 × 20 × 11 mm` stock in two `0.5 mm` passes; a
    second `+Z` setup facing the same top starts at its faced top (stock top `−1` in its frame) and
    makes no pass above it, where from the full stock it would repeat both passes in the air.
- [R210] With a starting solid ([R200]), a native contour ([R159]) with a depth reference (its
  edges' or faces' top, with `depthMm`) steps its passes from that reference, `stepdown` apart down
  to the depth (smaller last step), not from the solid's bounding-box top; levels at or above the
  solid's highest point within the tool radius of its passes are dropped (sampled `0.25 mm`).
  - [E149] ([R210]): a `40 × 20 × 10 mm` block whose end slants `10°`, tilted so it is vertical (its
    top edge over `5 mm` below the turned stock top): a contour on that edge, depth `9`, stepdown
    `4.5` cuts `4.5` and `9 mm` below the edge (2 passes, not 3); depth = stepdown = the face's
    height makes 1 pass. (Setup 2 of the user's session: 3 rough passes and 2 finish passes.)
- [R211] With a starting solid ([R200]), a native contour's plunge rapids to `2 mm` above the higher
  of the plunge depth and the solid's highest point within the tool radius `+ 3 mm` of the entry
  (the real blank may be bigger; at most the usual clearance, stock top `+ 1`) and feeds from there;
  the post keeps a straight-down rapid below the stock top only when it stops `2 mm` or more above
  that material. A rapid below the stock top warns as a cut ([R119]) only where it meets the solid
  (layers) or removes material (height grid). A plain start keeps the usual clearance and warnings.
  - [E150] ([R211]): on the block of [E149] each of the 3 plunges starts below the stock top and
    `2 mm` or more above the block within `4.5 mm` of its entry, with no rapid warning in the layers
    or the height grid; on an untilted block a contour still feeds from `1 mm` above the stock top.
    (Session: fed from `Z7.30`; now from `Z2.73`, `2 mm` above the stock edge near the entry.)
- [R201] A setup's request keys ([R119], [R133]) include the key of the earlier setups it starts
  from (none for the first setup or when no earlier setup has operations), so its cached previews,
  verdicts and cycle times are invalidated when an earlier setup's operations or the stock change.
- [R191] Workholding: each setup may record how the part is held (absent = `Holding: not set`),
  configured per setup in [U90] (`#cam-workholding-dialog`, borderless sheet with a single-line
  `Workholding` header and live `<Setup name> · <fixture>` pill, opened by `Workholding`
  `#cam-setup-workholding` next to `Post` in `#cam-setup-header`):
  - `vise` with a library vise ([R308], [R313]: `fixtureId` and the `fixture` snapshot; its jaw
    width, jaw thickness and max opening) or, without one, `Custom` jaw blocks (optional per-setup
    `jawWidthMm`, absent = the stock's extent along the faces plus `5 mm` each side, and
    `jawDepthMm`, default `10`), two clamped faces (planar model face ids, or sides of the placed
    stock in the setup's work frame `stock:+X`, `stock:-X`, `stock:+Y`, `stock:-Y`), the jaw height
    `jawHeightMm`, and `jawOffsetMm` (lateral shift of the part along the canonical jaw-tangent axis
    — `+X` for `±Y` jaws, `+Y` for `±X` jaws — relative to the vise center, default `0` = centered;
    positive shifts the part toward `+X`/`+Y` so the jaws sit `−jawOffsetMm` toward `−X`/`−Y` and
    the `+X`/`+Y` end can overhang the jaws; requires a known jaw width); a clamped span above a
    library vise's max opening does not fit;
  - `chuck` (3-jaw for round/tube stock, or 4-jaw for round or square/rectangular stock) with a
    library chuck ([R308], [R313]: its jaw count, body Ø, jaw width, jaw depth, body height, jaw
    height and steps), `jawHeightMm`, and optional `gripDiameterMm` (defaults to the upright round
    stock's diameter, or the placed stock's XY span) and `angleOffsetDeg` (default `0`);
  - or `other` with a note. The jaw top is `jawHeightMm` above the bottom of the setup's starting
    stock ([R190]): its bounding box in work coordinates as sent with the request (the placed
    stock's in [U63] until the starting solid is drawn). Below the jaw top, for a vise the
    half-space outside each clamped face (within `jawWidthMm`/2 either side of the vise center
    `stockCenterT − jawOffsetMm` along the jaw tangent when a jaw width is known, so an overhanging
    end clears the keep-out while the clamped portion stays protected) is keep-out; for a chuck, the
    3 (0°/120°/240°) or 4 (0°/90°/180°/270°) radial jaw blocks from `gripDiameterMm`/2 out by the
    jaw depth (Auto: to the body OD; below the jaw top) plus the cylindrical chuck body of the body
    Ø below the chuck face (the stock bottom, or `jawHeight` below the jaw top when a set chuck jaw
    height reaches lower) are keep-out. [U90] provides 4 visual SVG fixture-type tiles in
    `#cam-holding-kind` (`None`, `Vise`, `Chuck`, `Other`); for a vise or chuck a fixture select
    `#cam-holding-fixture` listing the library's vises (plus `Custom`) or chucks by name, with
    `<name> (not in library)` for a snapshot whose entry is gone ([R313]), and a `Fixtures` button
    `#cam-holding-fixtures` opening [U97] on that fixture ([R309]); vise clamp sides (`±Y`/`±X`,
    preserving agent-chosen model-face clamps as an active option), lateral `Position in jaws`
    (`Left`/`Center`/`Right` for `±Y` jaws or `Front`/`Center`/`Back` for `±X` jaws aligning the
    part flush with either jaw edge `±(jawW − stockSpan)/2` or centered `0`), tactile `Numpad`
    dimension tiles ([P10]) for grip height, `Custom` jaw width and jaw thickness and unit-aware
    `Part offset` (`#cam-holding-jaw-offset`, allowing overhang past the jaw edge), an editable note
    input for `Other`, and inline validation (`#cam-holding-error`). Choosing `Vise` picks the
    library vise with the smallest max opening that fits the stock's Y span (else `Custom`); `Chuck`
    picks the smallest library chuck (3-jaw first) whose body Ø is at least the grip Ø plus `10 mm`
    (else the largest; with no library chuck a `3-jaw Ø<d> mm` snapshot as [R313] migrates). The
    setup header shows the holding ([R192]); [U63] keeps the active setup's work frame while [U90]
    is open (not model coordinates) and draws the fixture live in the setup view and while [U90] is
    open (not under `Inspect` or the Stock dialog) inside `cam-setup-jaws` without expanding camera
    framing: `Custom` vises as two translucent grey jaw blocks, `kurt`-style library vises in Kurt
    D688 style — bright ground-steel jaw plates (exactly the jaw boxes, clamping faces on the
    clamped faces, the fixture's jaw height tall) each with 2 recessed socket-head cap screws, dark
    jaw bodies behind them (`(bodyLength − maxOpening − 2 × jawThickness)/2 − 15 mm` deep), a dark
    cast-iron body (`bodyWidth` wide, from the table up to the plate bottom:
    `bodyHeight − jawHeight`, at least `20 mm`) with a flat top under the plates running on past the
    jaw body at its longer free end (the screw end) before swooping down toward the base, and a
    recessed stadium window low on each long side, standing on a wider base flange (`baseWidth` ×
    `baseHeight`) with rounded ends and a hold-down slot in each side ear (no back plate or way
    cover), `plain`-style vises as the same plates, jaw bodies, body and flange as plain boxes, and
    parallel bars when `jawHeightMm` is below the plate height (all shifted by `−jawOffsetMm` along
    the jaw tangent to match the keep-out; the drawing alone, not the keep-out), and chucks as a
    metallic-grey hollow chuck body (body height) below the chuck face with 3 or 4 radial jaws of
    1–3 steps, in theme-aware colours shared with the Program tab ([R281]). The plan stores the
    holding with its setup ([R120]).
  - [E145] ([R191], [R192], [U63], [U90]): on `rounded-cube.step` the agent's
    `set_setup {name: "Setup 1", holding: {kind: "vise", clampFaces: ["<−X face>", "<+X face>"], jawHeightMm: 4}}`
    updates the `Setup` button's tooltip (`+Z · centre, stock top · Vise on faces #a/#b, jaws 4 mm`)
    (no holding row inside [U69]; workholding is edited via [U90]); [U63] draws two jaw blocks from
    `Z-10` to `Z-6`; `Inspect` draws none; tapping `+X` up in the orientation editor clears the
    holding (the faces are no longer vertical).
  - [E215] ([R191], [R192], [R207], [R208], [U90], [M57], [M58]): clicking `#cam-setup-workholding`
    (next to `#cam-plan-generate`) opens `#cam-workholding-dialog` (borderless `Workholding` header
    with `Setup 1` live badge and 4 SVG fixture tiles) while keeping [U63] in the active setup's
    work frame; selecting `Vise` (`#cam-holding-fixture`: `Kurt 4"` `101.6 × 15.88 mm`, `Kurt 6"`
    `152.4 × 18.4 mm`, `Custom`), `Chuck` (`3-jaw 100mm` → `3-jaw Ø100 mm chuck, jaws …`, or
    `4-jaw 100mm`), or `Other` updates the active setup's holding, saves and round-trips through
    storage, draws the Kurt vise (jaw plates, housings, bed, parallels) or hollow chuck body with
    3/4 radial jaws live in [U63], and rejects toolpaths or tool holders entering the chuck jaws or
    chuck body with [M57] / [M58].
  - [E294] ([R191], [R281]): a Kurt 6" vise gripping the `±Y` sides of a `50 mm` wide stock (bottom
    `Z-20`, jaws `10 mm`) draws 2 `cam-setup-vise-jaw-plate` meshes with clamping faces at `Y∓25`,
    each with 2 `cam-setup-vise-screw` heads recessed inside it, 2 `cam-setup-vise-jaw` bodies, a
    `cam-setup-vise-body` from `Z-98` (with its `cam-setup-vise-base` flange, wider than the body)
    up to the plate bottom `Z-54.45` whose `−Y` end swoops down, 2 `cam-setup-vise-window` recesses
    and 2 parallels; plate fill `#a3afbb` and body `#33383e` turn `#e2e8f0` / `#5f6873` in the dark
    theme.
  - [E216] ([R191], [R207], [R208], [U90], [M29]): an `80 × 30 × 20 mm` block centered in a Kurt 4"
    vise (`±Y` jaws, width `101.6 mm`, grip `10 mm`) refuses a full-depth contour along its `+X` end
    with [M29]; shifting the part laterally with `jawOffsetMm: 35` (so the `+X` end overhangs past
    the right jaw edge at `X = +15.8 mm`, header reads
    `Kurt 4" vise on stock −Y/+Y, jaws 10 mm, offset +35 mm`) lets the `+X` end contour clear with 0
    collision while a contour on the still- clamped `−X` end continues to refuse with [M29]; an
    offset exceeding `(jawW + stockSpan)/2 − min(5, stockSpan/2)` or without a jaw width is
    rejected.
- [R207] `set_setup` takes `holding` (`{kind: "none"}` or `null` clears it) and validates it against
  the setup as changed: for a vise, clamp faces exist and are planar, their normals are horizontal
  in the setup's frame and anti-parallel within `1°`, they face away from each other, a library
  vise's max opening is not exceeded, `0 < jawHeightMm <` the part's height in the setup, and any
  non-zero `jawOffsetMm` is finite, requires a jaw width or library vise, and keeps at least
  `min(5, stockSpan / 2)` mm of the placed stock overlapped by the jaws along the jaw tangent
  (`|jawOffsetMm| <= (effWidth + stockSpan) / 2 − minOverlap`); for a chuck, `jawCount` is `3` or
  `4`, the body Ø `> 0`, `0 < gripDiameterMm <` the body Ø, and `0 < jawHeightMm <` the part's
  height in the setup; otherwise `{ error }` and nothing changes. A `set_setup` orientation change
  that the stored holding no longer fits is refused unless a new `holding` comes with it; the same
  change in the orientation editor ([R114]) clears the holding. The fixture comes from the library
  ([R314]). `get_setups` reports the holding (including `jawOffsetMm` when non-zero, `summary`, the
  jaw top's work Z and the keep-out rule), `get_plan` and the context summary its header text.
  Loading drops a malformed holding or one the setup no longer fits.
  - [E146] ([R207], [R191]): on `cube-10x10.stp`, `clampFaces` `[−X face, +X face]` with jaws `5`
    gives `get_setups` `jawTopWorkZ: -5`; `[+X, +Z]` (not vertical), `[+X, +Y]` or
    `["stock:+X", "stock:+Y"]` (not opposite), an unknown face, jaws `10` (the part is `10 mm` high)
    or `0` return `{ error }`; `upAxis: "+X"` alone then returns `The holding no longer fits…`.
- [R208] Generation ([R159]) refuses an operation whose toolpath or tool holder ([R262]) enters the
  keep-out of [R191]: a move whose tool (a cylinder of the tool radius from the tip up) or tool
  holder reaches below the jaw top while overlapping a vise jaw half-space (shifted by
  `−jawOffsetMm` when set) or radial chuck jaw block by more than `0.01 mm`, or reaches below the
  chuck top (`stockBottomZ`) while overlapping the cylindrical chuck body (arcs, helices and
  `G81`–`G83` included). The operation gets status `error` with [M29] / [M55] for a vise or [M57] /
  [M58] for a chuck, reported like other generation errors (op result, `Generate G-code`, `Verify`
  and `simulate_operations`; an earlier setup refused this way makes later setups start from the
  full stock, [M28]). The engine does not plan around the fixture: the keep-out only refuses (the
  agent then lowers the jaw height, shifts the part laterally with `jawOffsetMm` so the feature
  overhangs the jaws, clamps other faces, increases stickout or limits the depth). The holding's
  keep-out is part of every request's key ([R133]).
  - [E147] ([R208], [M29]): `cube-10x10.stp` clamped on its `±X` faces with jaws `5` (jaw top
    `Z-5`): an outside contour of the four walls with a `6 mm` flat endmill to the bottom is refused
    with `Outline: Toolpath enters the vise jaws in Setup 1`; the same contour with `depthMm: 4`
    generates, and so does the full-depth one without a holding.
- [R282] A setup's posted program ([R116]) gives the stock's lowest corner in work coordinates in
  `(STOCK … X=<x> Y=<y> Z=<z>)` and, with a vise or chuck that fits, its fixture as drawn ([R191])
  right after:
  `(FIXTURE VISE Z=<z> H=<h> [PRESET=KURT-4|KURT-6 | STYLE=KURT|PLAIN JH=<jh> BH=<bh> HD=<hd> BW=<bw> FW=<fw> FH=<fh>])`
  (`PRESET` when the library vise resolves exactly to that default's body, else `STYLE` and the
  body: jaw plate height, body height, jaw body depth, body width, flange width and height; neither
  for `Custom` jaw blocks) or
  `(FIXTURE CHUCK X=<x> Y=<y> D=<Ø> Z=<z> H=<h> [BH=<bh>] [JZ=<jz>] [STEPS=<n>])` (body height when
  not `max(15, 0.45 × D)`, the chuck face's work Z when below `Z`, jaw steps when not `2`; `Z` the
  starting stock's bottom, [R190]; `H` the jaw height), then per jaw
  `(FIXTURE JAW X=<x> Y=<y> A=<deg> W=<w> T=<t>)`: gripping-face centre, direction into the jaw from
  `+X`, width, thickness (radial depth). Other holdings post none.
  - [E240] ([R282], [R191]): `cube-10x10.stp` in a Kurt 4" vise on `stock:-Y`/`stock:+Y`, jaws `5` →
    the program starts `(STOCK L=10.000 W=10.000 H=10.000 X=-5.000 Y=-5.000 Z=-10.000)`,
    `(FIXTURE VISE Z=-10.000 H=5.000 PRESET=KURT-4)`,
    `(FIXTURE JAW X=0.000 Y=-5.000 A=270.000 W=101.600 T=15.880)`,
    `(FIXTURE JAW X=0.000 Y=5.000 A=90.000 W=101.600 T=15.880)`, then `G0 …`; a custom vise on the
    `±X` faces posts jaws `X=∓5.000 Y=0.000` with `W=20.000 T=10.000`; `Other` posts no
    `(FIXTURE …)`.
  - [E241] ([R282]): the same cube in a 3-jaw `Ø100` chuck, jaws `5` →
    `(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000)`, then jaws at `A=0.000`,
    `A=120.000` and `A=240.000` on the `Ø14.142` grip circle (`X=7.071 Y=0.000`, `X=-3.536 Y=6.124`,
    `X=-3.536 Y=-6.124`), each `W=16.000 T=42.929`.
  - [E303] ([R282], [R313]): the cube of [E240] in a `plain` copy of `Kurt 4"` →
    `(FIXTURE VISE Z=-10.000 H=5.000 STYLE=PLAIN JH=31.750 BH=73.000 HD=38.000 BW=109.600 FW=135.904 FH=8.250)`
    with the same `JAW` lines; a 3-jaw `Ø100` chuck with `Jaw height` `8` and `1` step, jaws `5`,
    posts `(FIXTURE CHUCK X=0.000 Y=0.000 D=100.000 Z=-10.000 H=5.000 JZ=-13.000 STEPS=1)` (its face
    `8 mm` below the jaw top); with `Jaw height` `3` the face stays at `Z` and no `JZ` is posted.
- [R192] [U86] shows one tab per setup in plan order, labelled with its name only (`Setup 2`; from
  four setups `S2`, named in its tooltip; no tab names a work offset, [D18]; tabs that do not fit
  scroll sideways), then `Inspect`, always in view; the active setup's tab is selected by default. A
  setup tab lists that setup's operation cards ([R108]) under a borderless header
  `#cam-setup-header` showing only its three-button action row (no box, no badge, no inline summary
  text, and no always-visible reference block): `Setup` (`#cam-setup-summary`, whose tooltip carries
  the full summary — name, orientation, origin, holding, [R191]), `Workholding`
  (`#cam-setup-workholding`, [U90]), and `Post` (`#cam-plan-generate`, [R116]). Tapping `Setup`
  opens [U69] (`#cam-setup-dialog`, keeping [U63] in the active setup's work frame) with only the
  orientation and origin editor of [R114] (`#cam-setup-pane`, no stock, workholding,
  origin-references block, or add/remove controls).
- [R204] The agent dock ([U66]) is shown under the tab content on every sub-tab of [U86], including
  `Inspect`. Tabs follow the plan: a setup the agent adds or removes adds or removes its tab, and a
  setup the agent creates or edits becomes the active one (the shown sub-tab stays).
  - [E142] ([R192], [R204], [R193], [R194]): on [E47] the tabs are `Setup 1` and `Inspect`, the
    borderless header shows only the `Setup`, `Workholding`, and `Post` buttons (`Setup`'s tooltip
    reads `Setup 1 · +Z · centre, stock top · Holding: not set`, tapping `Setup` opens
    `#cam-setup-dialog` with orientation and origin only, no holding or add/remove controls);
    `set_setup {name: "Setup 2", upAxis: "+X"}` adds `Setup 2` (selected; the view stays in model
    coordinates under `Inspect`); tapping its tab draws the model with model `+X` up;
    `remove_setup "Setup 2"` removes the tab; with six setups the tabs read `S1` … `S6`.
- [R193] Selecting a setup tab makes it the active setup and draws, in [U63], the model and that
  setup's starting stock ([R206]) moved into the setup's work frame, viewed as on the machine (`+X`
  right, `+Y` away, `+Z` up), with the triad at the work origin; the camera keeps its
  machine-relative direction and refits, so switching tabs turns the part, and that setup's
  toolpaths, simulation and origin references are drawn in the same frame. Picking, highlights and
  measurements keep the model's face and edge ids. `Inspect` draws the model and shared stock in
  model coordinates; its `Work` row ([R111]) uses the last selected setup.
  - [E141] ([R193]): `Cube 10x10.stp` in a `−Z` setup (`centre`, `stock top`) puts the model's
    bottom face at work `Z0` and its top face at `Z-10`, the triad at the view origin along the
    machine axes; in `Top` view a tap in the middle selects the bottom face's model id; in model
    coordinates the same tap selects the top face.
- [R206] A setup tab draws the shared stock as placed at once; when earlier setups have operations
  ([R190]) its starting solid is computed in the background, `#cam-setup-start` reads
  `Computing the stock the earlier setups leave…` meanwhile, and the solid replaces the placed stock
  when ready. A fallback keeps the placed stock and shows [M28] there. Results are kept per setup
  and content key; one that arrives after the tab, plan or model changed is not drawn.
  Timing: asynchronous, from the [R201] cache when known.
  Order: earlier setups are computed in tab order ([R190]).
  Overlap: switching tabs leaves a computation running; its result is cached, not drawn.
  Failure: an error keeps the placed stock.
  - [E144] ([R206], [M28]): with an operation in Setup 1, tapping `Setup 2` draws the placed stock
    and `Computing…`, then the computed solid; tapping `Setup 1` and back computes nothing new; a
    stock change re-keys it, and a fallback shows
    `Starting from full stock: Setup 1 could not be simulated`.
- [R205] `Simulate`, `Verify` and `Generate G-code` act on the selected setup only ([R116], [R146],
  [R158]); switching to another setup tab or `Inspect` ends a stock preview ([R119]).
- [R194] Setups are created and removed by the CAM agent (`set_setup` / `remove_setup`, [R112],
  [R196]); the setup dialog ([R114]) has no `Add setup` or `Remove` controls.
- [R195] [U87] `Stock` (`#step-stock`) on the [U63] toolbar (disabled without a model) opens
  `#cam-stock-dialog` with the workpiece `Material` selector (`#cam-stock-material`, bound to
  `plan.material`, [R271]) and the shared stock controls of [R114] (`Size`, shape, `Auto` or fixed
  size, margins; no workholding controls, which are configured per setup in [R191]). Edits apply at
  once to the shared stock of every setup ([R188]); [U63] draws the model and shared stock in model
  coordinates until `Close` (`#cam-stock-dialog-close`), a backdrop tap or Escape.
  - [E143] ([R195]): on [E47], `Stock` shows `Size 10.00 × 10.00 × 10.00 mm`; a top margin of `1`
    gives `10.00 × 10.00 × 11.00 mm`; after `Close`, a second setup with `+X` up shows
    `11.00 × 10.00 × 10.00 mm`.
- [R196] The agent plans a job in three stages and reports each in its reply (the prompt says so):
  (1) the stock (`set_stock`: `shape`, `mode`, `axis` (`X`/`Y`/`Z` or signed), margins, fixed
  `lengthMm`/`widthMm`/`diameterMm`/`innerDiameterMm`/`heightMm`; a size implies `fixed`; fields
  left out keep their values); (2) the setups needed to reach every feature, each with orientation,
  origin (references for second and later setups, [R184]), holding ([R191], [R207]: every setup,
  with how to clamp it in the reply: which faces go against the jaws, the jaw height and the
  parallels needed) and the reason; (3) the operations of each setup. `set_setup` refuses stock
  parameters naming `set_stock`; `add_operation` and `set_plan` refuse a new operation without
  `setup` when the plan has more than one setup. `get_plan` and the context summary report the
  stock; round stock puts every setup's XY origin at `centre`. Any stage can be redone by asking,
  and later stages are then re-checked.
  - [E134] ([R196], [R188]): `set_stock {shape: "box", marginTopMm: 1}` on [E47] gives `get_plan`
    stock `box`, axis `+Z`, `10 × 10 × 11 mm` and the context line
    `Stock (shared by all setups): box along +Z, auto (…), 10 × 10 × 11 mm`; `{lengthMm: 30}`
    switches to `fixed`; `{shape: "cone"}`, `{axis: "W"}` and
    `{shape: "tube", diameterMm: 20, innerDiameterMm: 20}` return `{ error }`;
    `set_setup {name: "Setup 2", stockShape: "box"}` returns an error naming `set_stock`; with two
    setups `add_operation` without `setup` returns `setup is required`.
- [R197] Plans saved with per-setup stock load with Setup 1's stock converted to the shared stock:
  shape, mode, margins and sizes kept with its up axis as the stock axis (length and width swap at
  `90°`/`270°`), or, when Setup 1 is tilted or face-up, auto stock with its margins along the model
  axis nearest its up direction. Other setups' stock settings are dropped; operations, origins and
  references are kept (a stored work offset is ignored, [R110]); an old free-text plan `stock`
  becomes the stock note.
  - [E133] ([R197]): an old plan with Setup 1 (`+Z`, `90°`, fixed box `30 × 20 × 15`, margins side
    `1`, top `2`) and Setup 2 (`−Z`, cylinder) loads with stock fixed box along `+Z`, length `20`,
    width `30`, height `15`, margins kept; Setup 1 still sees `30 × 20 × 15`, Setup 2 the same stock
    turned over (`20 × 30 × 15`); both operations and Setup 2's `back-right` origin are kept. A
    face-`#4`-up Setup 1 gives auto box stock along `−Z` with its margins; a tilted one auto stock
    with its shape.
- [R199] Otherwise: invalid `set_stock` values, `innerDiameterMm >= diameterMm`, and a stock that
  leaves a setup's origin references unsolvable return `{ error }` and change nothing ([E134]); a
  stock dialog edit that would do so is not applied.

### Workholding fixture library
- [R308] Fixture library: one editable list of workholding fixtures shared by every CAM job, each
  `{id, name, kind, …}`:
  - `kind: "vise"`: `style` (`kurt`: the Kurt look of [R191]; `plain`: plain boxes), `jawWidthMm`,
    `jawHeightMm` (jaw plate height above the vise body), `jawThicknessMm`, `maxOpeningMm`,
    `bodyLengthMm` (body length at the maximum opening), `bodyWidthMm`, `bodyHeightMm` (table to jaw
    top), `baseWidthMm` and `baseHeightMm` (base flange);
  - `kind: "chuck"`: `jawCount` (`3` | `4`), `bodyDiameterMm`, `bodyHeightMm`, `jawWidthMm`,
    optional `jawHeightMm` (absent = Auto: the setup's grip height), optional `jawDepthMm` (radial;
    absent = Auto: from the grip circle to the body OD) and `jawSteps` (`1`–`3`).

    It is seeded ([R286] style) with `Kurt 4"` (ID `kurt-4`: jaws `101.6` wide, `31.75` high,
    `15.88` thick, max opening `115`, body `252.76 × 109.6 × 73`, flange `135.904 × 8.25`),
    `Kurt 6"` (`kurt-6`: `152.4`, `44.45`, `18.4`, `228`, body `394.8 × 160.4 × 88`, flange
    `198.896 × 8.71`), `3-jaw 100mm` (`3-jaw-100mm`) and `4-jaw 100mm` (`4-jaw-100mm`): body `Ø100`
    × `45`, jaws `16` wide, Auto height and depth, `2` steps — exactly the geometry of the former
    built-in presets. Every fixture, defaults included, can be renamed, edited, duplicated and
    deleted; lists show them sorted by name (natural, case-insensitive). The library is LocalFS
    `fixtures.json` ([C1]) `{version: 1, fixtures: [...]}`, always the full list (even empty, so
    deleted defaults never return), cached in `localStorage['touchnc.fixtures']` for offline CAM
    ([D20]).
Timing: loaded on every connect; edits save at once (cache, then `fixtures.json`).
Order: like `machine.json` ([R270]) the cache is written first; an edit made offline (or whose write
failed) also marks the cache pending, and the next connect writes the cached library to
`fixtures.json` instead of reading it; otherwise the file replaces the cache. No file and no cache
means the defaults.
Failure: every field is sanitized on read (cache, file and plan snapshots); an invalid entry or a
repeated ID is dropped with [M78] and never blocks the rest; an unreadable file keeps the cache (or
defaults); a failed write warns with [M78] and stays pending.
  - [E297] ([R308], [M78]): with no `fixtures.json` and no cache the library is `3-jaw 100mm`,
    `4-jaw 100mm`, `Kurt 4"`, `Kurt 6"` in that order; deleting `Kurt 4"` writes `fixtures.json`
    with 3 fixtures and reloading keeps it gone; a file whose 2nd fixture has `jawWidthMm: -1` loads
    the other fixtures and warns `Ignored invalid fixture 2 in fixtures.json`.
  - [E298] ([R308]): offline, renaming `Kurt 6"` to `Shop vise` updates the cache only and survives
    a reload; on the next connect `fixtures.json` is written with `Shop vise` (not read).
- [R309] [U97] (`#fixtures-dialog`, `Fixtures`) edits the library in the tool holder dialog's layout
  and style: left the sorted list `#fixtures-list` under icon-only actions in two rows — `New vise`
  (`#fixture-new-vise`) and `New chuck` (`#fixture-new-chuck`); `Duplicate` (`#fixture-duplicate`),
  `Delete` (`#fixture-delete`, red), `Export` and `Import` ([R312]) — and right an interactive 3D
  preview (`#fixture-preview`, orbit/zoom; the fixture as [R191] draws it around a translucent
  sample stock for scale) beside Settings-style inline rows: `Name` (`#fixture-name`), `Type`
  (`#fixture-type`: `Kurt vise` / `Plain vise`, or `3-jaw chuck` / `4-jaw chuck`, within the kind)
  and the kind's sizes in active units entered with the numpad — vise `Jaw width`, `Jaw height`,
  `Jaw thickness`, `Max opening`, `Body length`, `Body width`, `Body height`, `Flange width`,
  `Flange height`; chuck `Body Ø`, `Body height`, `Jaw width`, `Jaw height` and `Jaw depth` (empty
  or `0` = `Auto`), `Jaw steps` (`1`–`3`). Every valid edit saves at once ([R308]); there is no
  `Save` button. `New vise` adds `Custom vise` (`Custom vise 2`, …) with `Kurt 4"`'s sizes,
  `New chuck` adds `Custom chuck` with `3-jaw 100mm`'s, `Duplicate` adds `<name> copy`, `Delete`
  removes the selected fixture (setups keep their snapshot, [R313]); the new or next fixture is
  selected. [U97] opens from [U90]'s `Fixtures` button on the setup's fixture and from [U98]
  (`Fixtures`, labelled icon button in the CAM top bar before `Simulate`) on the first fixture.
  While {ProgramLocked} every edit, add, delete and transfer in [U97] and [U98] is disabled.
  Failure: an empty name shows [M79] `Enter a fixture name.` and is not saved; a size that is not a
  number, `<= 0` or inconsistent shows [M79] in `#fixture-error` and keeps the old value.
  - [E299] ([R309], [U97]): opening [U97] from a setup holding `Kurt 6"` selects it with `Type`
    `Kurt vise`, `Jaw width` `152.4 mm` … `Flange height` `8.71 mm` and the Kurt vise clamping a
    translucent stock in the preview; `New chuck` adds and selects `Custom chuck` with `Body Ø`
    `100 mm` and `Jaw height` `Auto`, saved to `fixtures.json` without a `Save` tap; in `Run` every
    action is disabled.
  - [E300] ([R309], [M79]): on `Kurt 6"`, `Jaw height` `0` shows
    `Jaw height must be more than 0 mm.` and `Body height` `40` shows
    `Body height must be more than 44.45 mm.`, both keeping the old values; an empty name shows
    `Enter a fixture name.`.
- [R310] Fixture export: `Export` (`#fixtures-export`) asks [M80]
  `Export <n> fixtures to Dropbox? This replaces /TouchNC/fixtures.json.` and on `Export` writes the
  whole library to Dropbox `/TouchNC/fixtures.json` ([C8], [D19]) as
  `{version: 1, exportedAt: <ISO time>, fixtures: [...]}` (stored fields as in `fixtures.json`),
  then shows [M80] in `#fixture-notice` and the log.
  Timing: one upload, no retry; a failure needs another tap.
  Order: a pending name edit is saved before the library is read.
  Failure: an upload error shows [M80] `Cannot export fixtures to Dropbox: <reason>` in
  `#fixture-error`; `Cancel` uploads nothing.
  - [E301] ([R310], [M80]): with the 4 defaults, `Export` asks
    `Export 4 fixtures to Dropbox? This replaces /TouchNC/fixtures.json.`; `Export` uploads it in
    `overwrite` mode with `version: 1` and 4 fixtures and shows `Exported 4 fixtures to Dropbox`.
- [R311] Fixture import: `Import` (`#fixtures-import`) downloads `/TouchNC/fixtures.json`, sanitizes
  every fixture like `fixtures.json` and asks [M80] to confirm with the counts; `Import` then merges
  in one library save: a fixture with an existing ID replaces it, others are added, none is deleted
  (like holders in [R307]); setups using a replaced fixture take its sizes ([R313]). The selection stays when
  it still exists. Shows [M80]; `Cancel` changes nothing.
  Timing: one download, no retry; nothing changes until `Import` is confirmed.
  Order: a pending name edit is saved first, so imported fixtures win over it.
  Failure: a missing file, invalid JSON, another `version`, an invalid or repeated fixture, or no
  fixtures shows [M80] in `#fixture-error` and changes nothing.
  - [E302] ([R311], [M80]): a file with an edited `kurt-6` and a new `soft-jaws` asks
    `Import 2 fixtures from Dropbox? 1 will replace existing fixtures with the same ID.`; `Import`
    gives 5 fixtures and shows `Imported 2 fixtures (1 replaced)`; no file shows
    `No fixtures.json in Dropbox — export first`, text `{` shows `Invalid fixtures.json: not JSON`.
- [R312] Fixture sync buttons: `Export` (upload icon) and `Import` (download icon) follow
  `Duplicate` and `Delete` in [U97]'s second action row. Both are disabled while Dropbox is not
  connected ([R174], tooltip `Connect Dropbox in Preferences`), while {ProgramLocked} or while
  either transfer runs (one at a time); the running one pulses with tooltip `Exporting…` or
  `Importing…`.
  - [E304] ([R312]): not connected: both disabled with tooltip `Connect Dropbox in Preferences`;
    connected and `Run`: both disabled; during an import both are disabled and `Import` pulses.
- [R313] Setups use the library: a vise or chuck holding stores the library entry's `fixtureId` and
  a `fixture` snapshot of its name and sizes, so plan files stay self-contained ([R120], [R240]).
  When a plan loads and whenever the library changes, a setup whose `fixtureId` names a library
  entry of the same kind takes that entry's name and sizes (the library wins; the plan is saved);
  otherwise it keeps its snapshot and [U90] lists it as `<name> (not in library)`. Keep-out ([R191],
  [R208]), drawing ([R281]) and posted comments ([R282]) come only from these resolved sizes. Legacy
  holdings migrate on read with identical geometry: `preset: kurt-4|kurt-6` becomes that `fixtureId`
  with the default sizes (jaw width or thickness different from the preset's: a snapshot without ID
  named after the preset, with those jaws, a body `8 mm` wider than the jaws, a flange
  `max(6, min(0.12 × body width, 22))` wider each side and a body length keeping the jaw bodies
  `38`/`50 mm` deep); `preset: custom` or none stays `Custom` jaw blocks; a chuck becomes
  `3-jaw-100mm`/`4-jaw-100mm` when it matches (`Ø100`, jaw width absent or `16`, no jaw depth), else
  a snapshot `<n>-jaw Ø<d> mm` without ID with its diameter, jaw width (default
  `round(clamp(0.16 × Ø, 8, 28), 1)`), jaw depth, body height `max(15, 0.45 × Ø)` and `2` steps.
  - [E305] ([R313], [R282]): the [E240] plan saved with `preset: "kurt-4"` loads as `fixtureId`
    `kurt-4` and posts exactly the [E240] lines; setting `Kurt 4"`'s `Jaw width` to `120` in [U97]
    updates the setup (header unchanged, keep-out `60 mm` either side) and posts `W=120.000` with a
    `STYLE=KURT …` line; deleting `Kurt 4"` keeps the `120 mm` jaws and [U90] shows
    `Kurt 4" (not in library)`.
  - [E306] ([R313], [R282]): a legacy chuck `{jawCount: 3, chuckDiameterMm: 100, jawWidthMm: 16}`
    loads as `3-jaw-100mm` and posts exactly the [E241] lines; `{jawCount: 3, chuckDiameterMm: 125}`
    loads as the snapshot `3-jaw Ø125 mm` (not in library) with `20 mm` jaws.
- [R314] CAM agent fixtures: `list_fixtures` returns the library sorted by name as
  `[{id, name, kind, …sizes in mm}]`. `set_setup` `holding.fixture` names a library fixture by ID or
  name (case-insensitive) for `kind` `vise` or `chuck`; the old `preset` `kurt-4` / `kurt-6` picks
  the library entry with that ID (else its default sizes, not in library), `custom` (or a vise
  without `fixture`/`preset`) means `Custom` jaw blocks, and a chuck without `fixture` resolves
  `jawCount`, `chuckDiameterMm`, `jawWidthMm`, `jawDepthMm` like a legacy plan ([R313]).
  `get_setups` adds `fixtureId`, `fixture` (name) and `inLibrary` to the holding.
  Failure: an unknown fixture returns
  `{error: "Unknown fixture \"<x>\". Call list_fixtures for the library."}`, a fixture of the other
  kind `{error: "Fixture \"<name>\" is a <kind>, not a <kind>."}`; nothing changes.
  - [E307] ([R314]): `list_fixtures` lists the 4 defaults; `set_setup` with
    `holding: {kind: "vise", fixture: "kurt 6\"", clampFaces: ["stock:-Y", "stock:+Y"], jawHeightMm: 4}`
    stores `fixtureId: "kurt-6"`; `fixture: "3-jaw-100mm"` on a vise returns
    `Fixture "3-jaw 100mm" is a chuck, not a vise.`; `fixture: "nope"` returns the unknown error.

### CAM persistence
- [R120] CAM persistence across restarts:
  - Per-file plans: every edit to {camPlan} (setups, active setup, stock, or operations) is saved to
    the STEP file's plan file ([R240]) — no separate `localStorage` plan map is kept. Re-opening a
    STEP file validates and restores its plan (re-matched when the model changed, [R245]); a file
    without a plan opens with the guessed `Setup 1` and no operations; removing every operation
    saves the empty plan.
  - Last session auto-restore: loading a STEP file caches its bytes (as read, never modified), the
    plan file content and metadata (in Electron `userData/cam-session/` `last.step`, `last.touchnc`
    and `last.json` via IPC `cam:save-session`/`cam:load-session`/`cam:clear-session`, else browser
    `IndexedDB` `touchnc-cam`), the plan refreshed immediately on every plan save, with the original
    source (`local`, `sd` or `dropbox`), STEP path, plan file path, Dropbox revs, the hash of the
    plan file content last read or written ([R243]) and whether a controller-file or Dropbox save is
    still pending ([R143], [R177]). On the first visit to the `CAM` tab after a restart (keeping
    OpenCascade lazy on startup per [N1]), TouchNC automatically reloads the last STEP file and its
    plan, saving later edits to the original plan file. The `CAM` tab shown at startup in place of
    the locked machine tabs until the controller connects ([R220]) is not a visit: it restores only
    if it is still shown 10 s later (no controller answering). Tapping `Close` (`#step-clear`) clears the
    cached last session so a subsequent restart starts empty.
  - [E58] ([R120]): loading `rounded-cube.step`, switching Setup 1 to `tube` stock and adding a
    contour operation, then restarting/reloading and opening the `CAM` tab restores
    `rounded-cube.step`, `tube` stock, and its one operation card. Removing the operation with `×`
    updates the plan so restarting restores no operations; tapping `Clear` empties the session so a
    subsequent restart starts empty, and opening a plain `rounded-cube.step` without a plan file
    starts fresh with no operations.


### CAM plan file
- [R240] Every plan save writes {camPlan} to its plan file ([C7]): `<stem>.touchnc` (the STEP file's
  name without its extension) in the STEP file's folder of the same source (this computer, SD card
  or Dropbox), holding the format version, the STEP file name, the model hash and the fingerprints
  of [R241], the plan with its active setup (setups, stock, origins, holding, operations) and, per
  distinct model tool the operations use, its model-local number (`1`, `2`, …), name and cutting
  geometry only (`type`, `diameterMm`, `fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`,
  `flutes`, `tipAngleDeg`, `taperAngleDeg`, `material`; never global slot assignments, `holderId`,
  `stickoutMm`, or Z offsets). The STEP file itself is written only for its model edit block
  ([R252]).
  Timing: when each source saves ([R140], [R141], [R176]).
  Order: the [R120] session copy is refreshed first.
  Overlap: changes during a write schedule one more; identical content is not written again.
  Failure: [M22] ([R140], [R141], [R177]); a file changed elsewhere is never replaced ([R243],
  [R176]).
  - [E190] ([R240], [C7]): a plan on `/CAM/Body.STEP` whose Op 1 targets faces `#6`, `#5` and edge
    `#2` saves `/CAM/Body.touchnc` with `"format": "touchnc-plan"`, `"version": 1`,
    `"stepFile": "Body.STEP"`, `refs.faces` keys `"5"` and `"6"` and `refs.edges` key `"2"`;
    `Body.STEP` stays unchanged byte for byte.
- [R241] Every face and edge ID the plan holds is fingerprinted: operation faces, edges and entry
  face, face-up setups' face, origin-reference faces and edges ([R182]), and vise clamp faces
  ([R191]). A face's fingerprint is its surface type, normal (planar) or axis (cylindrical),
  centroid, area, radius and bounds; an edge's is its kind, closed flag, direction or axis, midpoint
  (bounds centre), length, radius and bounds. The model hash is `m1:` with the face and edge counts,
  the bounds (`0.01` mm) and a hash of every face's surface type and area (`0.01` mm²), sorted.
- [R242] Opening a STEP file reads `<stem>.touchnc` from the same place (Electron: next to the
  opened local file; the SD card; Dropbox) before the plan is shown; when it exists it is the plan,
  even when the STEP file also has a legacy CAM block ([R138]). In a plain browser, a `.touchnc`
  file picked or dropped together with the STEP file is its plan file.
  Timing: the plan file is read for at most `5 s`.
  Order: the plan file is read after the STEP file and before the tools are matched ([R139]).
  Overlap: a newer load or `Clear` discards a plan file still being read.
  Failure: an unreadable plan file (bad JSON, wrong format or version, no setup) logs [M46] and the
  model opens like a file without one; a read error or timeout opens it without a plan, and later
  saves never replace the file that could not be read ([R243], [R176]).
  - [E197] ([R242]): `Body.STEP` with an embedded 2-operation plan next to a `Body.touchnc` with 1
    operation opens with the plan file's 1 operation.
- [R243] Before writing a local or SD plan file, TouchNC compares the file's current content with
  the content it last read or wrote there (none when the file did not exist): when it differs
  (changed by another computer, or not readable at open), the file is left alone, the plan is
  written to `<stem> (conflicted copy).touchnc` in the same folder instead, later saves go there,
  and [M45] is logged once.
  - [E198] ([R243], [M45]): `Body.touchnc` is changed by another computer after `Body.STEP` was
    opened; the next save writes `Body (conflicted copy).touchnc`, leaves `Body.touchnc` unchanged
    and logs `Body.touchnc changed on disk; CAM plan saved to Body (conflicted copy).touchnc`.
- [R244] A STEP file with a valid legacy CAM block ([R138]) and no plan file loads the embedded plan
  and writes `<stem>.touchnc` at the next save it allows ([R140], [R141], [R176]), as if the plan
  had changed; the STEP file keeps its block.
  - [E196] ([R244], [R141]): opening SD `/jobs/part.step` with an embedded 2-operation plan and no
    `/jobs/part.touchnc` shows both operations; `Clear` while `Idle` uploads `/jobs/part.touchnc`
    with both and never uploads `part.step`.
- [R245] When the plan file's model hash equals the loaded model's, the plan loads as saved.
  Otherwise every referenced ID is re-matched to a face (edge) of the loaded model with the same
  surface type (edge kind), normal or axis within `5°` (axes either way round), centroid (midpoint)
  within `max(1.5, min(5, 3 % of the model's diagonal))` mm, area (length) within `35 %` and radius
  within `max(0.5 mm, 15 %)`; the score sums each difference squared over its limit. The lowest
  score wins when the next is at least `0.25` higher and no reference with a lower score won it.
  - [E191] ([R245]): re-opening an unchanged `rounded-cube.step` loads its plan as saved, without
    re-matching or a message.
  - [E192] ([R245], [M48]): after the top face (`+Z`, `20 × 20 mm`) of a `10 mm` block moves up
    `0.5 mm` in a re-ordered export, Op 1's top face and top edge follow to their new IDs and the
    log reads `Model changed: 2 references re-matched, 0 need review`.
  - [E193] ([R245]): a `Ø6.35` hole (cylindrical face and its two circular edges) widened to `Ø6.6`
    keeps the bore on the widened hole's face and edges, and the setup's origin references on their
    faces.
  - [E194] ([R245]): `rounded-cube.step` exported with its faces and edges in reverse order
    re-matches every reference to its renumbered ID, with none to review.
- [R246] A reference without a confident match is removed from the plan and listed, never dropped
  silently: [M47] is logged for it; its operation shows a `Review` badge and a `Review` row naming
  it; its setup lists it in the setup editor, reports lost origin references as the origin error
  ([R183]), drops a vise holding with a lost clamp face and turns a lost up face into the nearest
  model axis. `Generate G-code` is disabled ([M49]) while the active setup or one of its operations
  has references to review; setting them again (targets, origin, holding, up face) clears them.
  - [E195] ([R246], [M47], [M48]): when the hole of Op 2 `Bore 6.35` (face `#7`, circles `#3`, `#4`)
    is removed, the log reads `Op 2 "Bore 6.35": face #7 not found in the updated model` (and the
    same for edges `#3`, `#4`) and `Model changed: 4 references re-matched, 3 need review`; Op 2
    shows `Review` and Generate is disabled until `update_operation` sets its faces. A hole split
    into two holes `0.5 mm` either side is ambiguous and reviewed the same way.
  - [E291] ([M47], [R246], [R108]): in a 2-setup plan, a lost face `#9` of `Pocket`, the first
    operation of `Setup 2` (third in plan order), is logged as
    `Setup 2 · Op 1 "Pocket": face #9 not found in the updated model`.
- [R247] After a re-match, [M48] is logged, every result computed for the previous model (simulated
  stock, verification, cycle times, toolpath keys) is dropped, and the re-matched plan is saved back
  ([R240]) with the loaded model's hash and fingerprints; references to review stay listed in the
  saved plan.
- [R248] While the plan has references to review, the CAM assistant's context summary ([R112])
  carries `References to review (not found in the updated model): …` naming each operation or setup
  and reference, and `get_plan` returns each operation's and setup's `unresolvedRefs`.
  - [E199] ([R248]): after [E195] the summary contains
    `References to review (not found in the updated model): Op 2 "Bore 6.35": face #7; Op 2 "Bore 6.35": edge #3; …`.
- [R136] (removed 2026-12-20: replaced by [R240])
- [E72] (removed 2026-12-20: replaced by [E190])
- [R137] The model identity ignores the CAM block: the [R120] fingerprint and the model that
  toolpaths are generated from use the STEP bytes with every CAM block and the model edit block
  ([R252]) stripped (edits are applied from the block, [R253]), so saving a plan never changes the
  model's identity, its generated programs or the [R133] request keys.
  - [E73] ([R137]): `occt-import-js` loads a STEP file with a 100 KB CAM block exactly like the file
    without it (same meshes, face count and size), with the same fingerprint, and a contour plan
    generated from either file gives the same program byte for byte.
- [R138] A STEP file saved by older TouchNC versions may carry its plan as a legacy CAM block
  ([C7]). Without a plan file ([R242]), a valid block restores that plan, validated against the
  model like [R120] (invalid setups, faces, edges and IDs dropped), then [R244]. A file without a
  plan or with a malformed block (bad JSON, wrong format or version, no setup) opens with the
  guessed `Setup 1` and no operations (logging [M19] for a malformed block).
  - [E74] ([R138], [M19]): a block whose JSON is cut short logs
    `Body.STEP: CAM plan in the file is unreadable; ignored.` and the model loads with the guessed
    `Setup 1` and no operations.
- [R139] Loading a plan (plan file or legacy block) never modifies, overwrites, or clears the global
  tool table {tools}. Instead, each model tool is matched geometrically against all non-empty,
  non-probe (`type !== PROBE`, [R283]) slots `T1`–`T15` of {tools} (refreshed with `$TT` and
  `tools.json` when connected and not locked, else the cached/offline table): `type` (normalized
  shape family), `diameterMm` (`±0.001 mm`), `taperAngleDeg` (`±0.01°`) and `tipAngleDeg` (`±0.1°`
  when both specify it) must match exactly. `PROBE` slots are excluded from matching, closest-tool
  replacement ([M62]), and free-slot creation. `FLAT` and `BULL` with
  `cornerRadiusMm < diameterMm / 2 − 0.001 mm` share the flat-bottom family (a corner-radius
  difference is a partial match), whereas any tool with `cornerRadiusMm ≥ diameterMm / 2 − 0.001 mm`
  is treated as `BALL` (and `TAPER_FLAT`/`TAPER_BULL` vs `TAPER_BALL` analogously) and never matches
  a flat or partial-radius bullnose cutter. Differences in `fluteLengthMm`, `shankDiameterMm`,
  `cornerRadiusMm`, or `flutes` (when specified by the model) produce a partial match. Among
  matching slots, ranking prefers exact over partial, fewer differences, global `fluteLengthMm ≥`
  model flute length over shorter, measured over unmeasured, and the lowest slot number. When any
  model tool is partially matched or unmatched (`missing`), TouchNC shows [M62] listing partial
  differences and unmatched tools (offering both `Replace with T<c> (<table name>)` when a
  compatible tool exists in the table — same effective shape family or compatible pointed
  `CHAMFER`/`V`/`SPOT_DRILL`/`COUNTER` family, ranked by family match, closest angle, closest
  diameter preferring smaller on tie, adequate flute length, measured, and lowest slot — which
  updates those plan operations' model cutting geometry to `T<c>`, re-binds and persists the plan
  without modifying {tools}, and `Create in T<k>` into free slots, adding the tool unmeasured with
  cutting geometry only via [R105] without touching any other slot, plus `Tools` and `Continue`).
  Timing: when connected, the table is read for at most `4 s`; [M62] appears only when at least one
  tool is partial or missing.
  Order: the plan file is read and matched before showing the plan; clicking
  `Replace with T<c> (<table name>)` updates and persists the plan immediately; clicking
  `Create in T<k>` adds to the free slot and re-binds immediately.
  Overlap: a newer load or `Clear` discards pending reads/dialogs;
  `Replace with T<c> (<table name>)` and `Create in T<k>` are disabled while {ProgramLocked}.
  Failure: an unreadable controller table falls back to the cached/offline table; a plan with
  missing tools still loads and can be simulated using its model geometry.
  - [E75] ([R139], [M62]): a plan's model `T1` (`FLAT Ø6 FL15 3FL`) and model `T2` (`DRILL Ø3`)
    against a global table holding `T3` (`FLAT Ø6 FL20 4FL`, holder `ER16`) and empty `T1`, `T2`,
    `T4`: model `T1` partially matches `T3` (diff `flute length 15 vs 20 mm`, `flutes 3 vs 4`) and
    model `T2` is missing; [M62] opens without writing any `$T` command; clicking `Create in T1`
    sends `$T1=3mm drill,0` (leaving `T3` and all measured offsets untouched) and re-binds model
    `T2 → T1`.
  - [E226] ([R139]): a model `FLAT Ø6` (`R0`) partially matches a global `BULL Ø6 R0.5` (warning on
    corner radius `0 vs 0.5 mm`), and `BULL Ø6 R0.5` partially matches `BULL Ø6 R1.0`, whereas
    neither `FLAT Ø6` nor `BULL Ø6 R0.5` matches `BALL Ø6` or `BULL Ø6 R3.0` (`R = D/2` is treated
    as `BALL`, leaving the model tool `missing`); a `TAPER_FLAT Ø6 5°` does not match
    `TAPER_FLAT Ø6 3°`.
  - [E250] ([R139], [R104], [R107], [R283]): with `T15` (`PROBE`, `Ø2 mm`) and `T1` (`FLAT Ø6`) in
    {tools}, a model `BALL Ø2` does not match `T15` and closest-tool lookup never suggests `T15`;
    `get_tool_table` omits `T15` from both `slots` and `emptySlots`, and `add_operation` with
    `toolNumber: 15` returns `{ error }`.
- [R268] Model tool bindings stay live: whenever {tools} changes (editing or creating tools on
  `Tools` online or offline, `Create in T<k>` in [M62], or reconnecting to FluidNC), TouchNC
  immediately re-matches the loaded plan's immutable model cutting geometry against {tools} without
  rewriting `<stem>.touchnc`. Bound operations pull their matched global slot's `T<n>`, physical
  cutting geometry (falling back to the model's unset fields), `holderId` and `stickoutMm` into
  simulation, verification, holder collision checks ([R262]) and `Post` ([R116]), and update the op
  cards and `#cam-missing-tools` banner.
  - [E227] ([R268], [R139]): after loading a plan whose `DRILL Ø3` is `missing` and dismissing
    [M62], `#cam-missing-tools` appears and `Post` is disabled; adding `T5` (`DRILL Ø3`, holder
    `ER16`, stickout `30 mm`) on `Tools` immediately re-binds the op card to `T5 · 3mm drill`,
    clears `#cam-missing-tools`, pulls `ER16` + `30 mm` into simulation/collision checks, and
    enables `Post` without modifying `<stem>.touchnc`.

### Machine cutting data & automatic feeds and speeds
- [R270] Machine cutting profile ([U91]): `FS` (`#FS`, `Feeds & Speeds`) is a top-level Mill sidebar
  tab right after `Tools` (stays usable offline alongside `CAM`, `Tools` and `Preferences`, [R220];
  locked while {ProgramLocked} when connected, [I1]). Its full-page body (`#feeds-page`) stacks a
  Settings-style top title bar (`Feeds & Speeds` on the left and fullscreen toggle
  `#feeds-fullscreen` on the right), a compact single-row machine strip (`#feeds-machine-strip`) of
  four inline-labelled `Numpad` fields (`Rigidity` `#cam-machine-rigidity` on `1`–`10`, default `5`;
  `Spindle` `#cam-machine-spindle-power` in `W`, default `1500 W`; `Max RPM` `#cam-machine-max-rpm`,
  default `6000`; `Max Feed` `#cam-machine-max-feed` in active feed units, default `2000 mm/min`), a
  toolbar row with workpiece material pills (`#cam-machine-materials`) on the left and `+ Material`
  (`#cam-machine-add-material`, opening a dropdown menu of unadded built-in material templates plus
  `Custom…` via `InputDialog`), `- Material` (`#cam-machine-delete-material`, disabled when `<= 1`
  material remains), and `+ Override` (`#cam-machine-add-cut`) on the right, above a borderless
  full-width per-material tool table (`#cam-machine-cuts-table`: `Tool` category
  `Endmill`/`Face mill`/`Drill`/`Chamfer / V`/`Woodruff`/`Thread mill`, `Ø`, `FL`, `Cutter`
  `Carbide`/`HSS`/`Cobalt`, `Feed`, `Plunge %` (the plunge feed as an integer `1`–`100` % of `Feed`,
  tooltip `Plunge (% of feed)`), `Stepdown`, `Stepover %`, `RPM`, and a fixed-width per-row action
  column). Every material always displays the same ordered 10-row machine-wide tool set, by default
  `Endmill` `3.175`/`6.35`/`9.525`/`12.7 mm` 3FL Carbide, `Face mill` `50 mm` 4FL Carbide, `Drill`
  `3.175`/`6.35 mm` 2FL HSS, `Chamfer / V` `6.35 mm` 2FL Carbide, `Woodruff` `12.7 mm` 4FL Carbide,
  `Thread mill` `6 mm` 3FL Carbide. On un-overridden (Auto) rows the tool definition cells (`Tool`,
  `Ø`, `FL`, `Cutter`) are editable touch controls styled like override cells (`Ø`/`FL` open
  `Numpad` with the override rows' validation, `Ø` `0.01`–`500` in active length units, `FL`
  `1`–`32`): an edit changes that row's tool for every material, keeps the row Auto, saves
  immediately as `toolSet` in `machine.json` (only rows differing from the built-in default are
  stored), and recomputes that row's values live. Switching an Auto row's `Tool` keeps its
  `Ø`/`FL`/`Cutter` when they suit the new category (`Ø`/`FL`: `Endmill` `0.2`–`40 mm` `1`–`8`,
  `Face mill` `16`–`315 mm` `2`–`20`, `Drill` `0.2`–`40 mm` `1`–`4`, `Chamfer / V` `1`–`50 mm`
  `1`–`8`, `Woodruff` `6`–`100 mm` `2`–`16`, `Thread mill` `1`–`40 mm` `1`–`8`) and otherwise
  applies that category's default `Ø`/`FL`/`Cutter` (as for an override row). The computed cells
  (`Feed`, `Plunge %`, `Stepdown`, `Stepover %`, `RPM`) of Auto rows compute live from the physics
  engine ([R271]) for the row's tool, render flat muted read-only/disabled, update live whenever
  `Rigidity`, `Spindle`, `Max RPM`, `Max Feed` or the row's tool changes, are never written to
  `machine.json`, and the row shows an `Override` action button. Clicking `Override` snapshots that
  row's current tool definition and auto-computed values into `mat.cuts` with its `presetId`, saves
  immediately, unlocks its computed controls for editing (freezing it against subsequent machine
  parameter and tool set changes; editing its `Tool`/`Ø`/`FL`/`Cutter` changes only that override),
  and switches its action button to `Auto` (tooltip `Revert to auto-calculated values`); clicking
  `Auto` removes that override from `mat.cuts`, saves immediately, and snaps the row back to the
  machine-wide tool with live physics. Below the 10 default preset rows, any custom overrides in
  `mat.cuts` (added via `+ Override` without a `presetId`, or legacy saved cuts) render fully
  editable with a `×` remove button. Starter materials (`Aluminum (6061)`, `Mild Steel (1018)`) and
  newly added materials start with `cuts: []` (all 10 default rows auto-computed). Tapping
  `+ Override` appends a custom row pre-filled from the physics engine ([R271]) for the active
  material; switching an editable row's `Tool` category refreshes its default diameter, flutes,
  cutter material and physics-computed cutting parameters for that category. Every editable numeric
  control is a touch-sized button opening `Numpad` ([P10]). A drill feeds only in Z: on `Drill` rows
  `Feed` is the Z feed (tooltip `Z feed (mm/min)`), `Plunge %` and `Stepover %` show a disabled
  muted `—` (tooltip `Not used by drills`) the size of a value cell, and `Stepdown` shows the peck
  depth as `Peck <n>` (tooltip `Peck depth (mm)`; `in`/`ipm` in inch mode). Loading an existing
  `machine.json` preserves all saved overrides (including `presetId`) and the saved `toolSet`
  (dropping unknown or duplicate rows; an invalid category, `Ø` or `FL` falls back to that row's
  built-in default, `Ø` above `500 mm` clamps to `500`, `FL` rounds and clamps to `1`–`32`; a
  missing `toolSet` means the built-in defaults) and fills missing `rigidity`, `spindlePowerW`,
  `maxRpm`, and `maxFeedMmPerMin` with `5`, `1500`, `6000`, and `2000` (keeping any saved `minRpm`);
  legacy cuts with an absolute `plungeFeedMmPerMin` load as `round(plunge / feed × 100)` % (clamped
  to `1`–`100`), with legacy drill cuts taking that plunge as `Feed`. Changes auto-save immediately
  to LocalFS `machine.json` ([C1]) and `localStorage['touchnc.machine.profile']` for offline use.
  Timing: loads on startup/reconnect and tab selection; edits auto-save without a `Save` button.
  Order: built-in starter materials (`Aluminum (6061)`, `Mild Steel (1018)`) with empty overrides
  load when `machine.json` and cache are absent.
  Overlap: editing is disabled while {ProgramLocked} when connected.
  Failure: unreadable `machine.json` falls back to cache or defaults without blocking CAM.
  - [E230] ([R270]): opening [U91] shows the `Feeds & Speeds` header with `#feeds-fullscreen`, the
    four machine fields (`5 / 10`, `1500 W`, `6000`, `2000 mm/min`), `Aluminum (6061)` and
    `Mild Steel (1018)`, and all 10 default tool rows Auto with editable `Tool`/`Ø`/`FL`/`Cutter`,
    read-only computed cells and `Override` buttons (drills showing `—` for `Plunge %`/`Stepover %`
    and `Peck <n>` for `Stepdown`); setting the `6.35 mm` endmill row's `Ø` to `8`, `FL` to `2` and
    `Cutter` to `HSS` keeps it Auto, saves `toolSet` to `machine.json` with `mat.cuts` still empty,
    recomputes its values, and shows the `8 mm` tool on `Mild Steel (1018)` too; switching that row
    to `Chamfer / V` keeps `8 mm` 2FL HSS while switching the `3.175 mm` row to `Face mill` gives
    `50 mm` 4FL Carbide; `Override` then snapshots the edited tool, editing the override's `Ø`
    leaves `toolSet` unchanged, and `Auto` shows the `8 mm` tool again; editing `Rigidity`,
    `Spindle`, `Max RPM`, or `Max Feed` via `Numpad` saves to `machine.json` and updates all
    read-only auto rows live; clicking `Override` on a default row snapshots its auto values into
    `mat.cuts` (with `presetId`), unlocks its controls, switches its button to `Auto`, and freezes
    it against subsequent machine parameter edits; clicking `Auto` removes the override and reverts
    the row to read-only live physics; clicking `+ Material` and picking `Brass (360)` adds it with
    `cuts: []` showing its 10 live auto rows; tapping `+ Override` appends an editable custom row
    below the default rows with a `×` remove button, and switching its `Tool` to `Woodruff` or
    `Drill` refreshes its defaults and physics-computed values. Legacy `machine.json` cuts with
    `plungeFeedMmPerMin` migrate to `Plunge %` (and drill `Feed`) while preserving all saved
    overrides and `presetId`.
- [R271] Automatic physics feeds & speeds and override precedence: for any tool (`type`,
  `diameterMm`, `flutes`, `material`, `fluteLengthMm`), workpiece material (`plan.material`,
  selected via `#cam-stock-material` in [U87] or `set_plan`/`update_plan_info`) and operation type,
  TouchNC first maps the tool (`WOODRUFF`/`KEYSEAT`/`T_SLOT` and `opType === 'woodruff'` map to
  `woodruff`) and checks whether the matched configured material has override cuts ([R270]) in that
  tool category. When at least one override exists in that category, TouchNC builds the effective
  reference table for WYSIWYG consistency by combining each row of the machine-wide tool set
  ([R270], the default rows with the user's `toolSet` edits, as displayed) of that category (using
  the user's override when matched by `presetId` or by a legacy cut in the same category within
  `0.05 mm` of the row's displayed diameter, or its live auto-computed physics cut otherwise) with
  any additional custom overrides in that category, interpolates in log-diameter space (blending
  `Vc`, `fz`, plunge ratio, `stepdown/D` and stepover %; exact reference matches return their exact
  values with plunge `Feed × Plunge % / 100`), scales linearly by flute count and cutter material
  (`Carbide`/`Cobalt`/`HSS`), applies op-type refinements (`adaptive`, `slot`, `contour`, `finish`,
  `drill`, `surface_3d`), and clamps to machine RPM (`minRpm`, default `500`, to `maxRpm`) and
  `maxFeedMmPerMin`. When no overrides match that material and category, TouchNC computes parameters
  automatically (`interpolated: false`, `sourceRefDiametersMm: []`) from built-in material constants
  (`Vc`, reference `fz` at `Ø6.35 mm` scaled by `(D / 6.35)^0.65` and kept above rubbing threshold,
  specific cutting energy `Kc`, and category engagement factors), scaled smoothly by machine
  `rigidity` (`1`–`10`, anchored at `5`), cutter material, and operation type, and capped to `75 %`
  of `spindlePowerW` (`P_cut [W] = ap × ae × F × Kc / 60000`, reducing `stepdownMm` first down to a
  safe minimum then `feedMmPerMin`) as well as machine RPM and feed limits. A drill feeds only in Z:
  drill-category tools (with or without an operation type) and `drill`/`spot_drill`/`ream`
  operations return feed = plunge = the Z feed and stepover `100` %; drill tools and
  `drill`/`spot_drill` operations also return the stepdown as peck depth. New operations omitting
  cutting parameters auto-fill from this engine; changing `#cam-stock-material` in [U87] updates
  `plan.material` and automatically recalculates existing operations' feeds & speeds; the CAM agent
  exposes `suggest_feeds_speeds` ([R101]).
  - [E231] ([R271]): with default profile (`rigidity 5`, `1500 W`, `6000 RPM`, `2000 mm/min`,
    `cuts: []`), an `Ø6.35 mm` 3FL Carbide endmill in `Aluminum (6061)` computes automatically
    (`interpolated: false`, `sourceRefDiametersMm: []`) with higher RPM/feed/stepdown than
    `Mild Steel (1018)` (`2500 RPM`) or `Stainless Steel (304)`; raising `rigidity` from `1` to `5`
    to `10` increases `stepdownMm`, `stepoverPct` and `feedMmPerMin`; a `Ø50 mm` Carbide face mill
    caps `stepdownMm` on a `1000 W` spindle compared to a `5000 W` spindle. Overriding only the
    `12.7 mm` `Aluminum (6061)` endmill preset (`endmill-1-2`) applies the override to `12.7 mm` and
    nearby diameters while `3.175 mm` and `6.35 mm` still match their exact displayed Auto physics
    rows; overriding the single `Woodruff` preset applies to woodruff operations; adding
    `Aluminum (6061)` endmill overrides at `Ø6.35 mm` (`5000 RPM`, `900 mm/min`, `Plunge %` `28`)
    and `Ø12.7 mm` (`3000 RPM`, `800 mm/min`) takes precedence at those diameters (exact `Ø6.35 mm`
    returns `5000 RPM`, `900 mm/min`, plunge `252 mm/min`; `Ø8 mm` 2FL interpolates between the
    `Ø6.35 mm` override and the live `Ø9.525 mm` preset and scales feed by `2/3`) while
    non-overridden categories (such as drills or Woodruff cutters) continue using pure physics.
    After editing the `9.525 mm` endmill row to `10 mm` 2FL HSS in the tool set and overriding
    `endmill-1-2`, an `Ø10 mm` 2FL HSS endmill returns exactly that row's displayed Auto values and
    `Ø11 mm` interpolates between `10` and `12.7 mm`; a row switched to `Drill` joins the drill
    table.
- [R140] In Electron, the plan file of a STEP file opened from this computer (picker or drop; its
  path read in `preload.js` with `webUtils.getPathForFile`) is saved `2 s` after the last plan
  change and when the window closes, through the main process ([C3]): written to a temporary file in
  the same folder and renamed over the plan file, only next to a STEP path the user opened.
  Timing: no message while saving or after a successful save.
  Order: the save follows the [R120] session refresh.
  Overlap: changes during a write schedule one more save; identical content is not written again.
  Failure: a write error logs [M22]; the plan file stays intact and the plan remains in the [R120]
  session copy.
- [R141] The plan file of a STEP file opened from the SD card is saved by the [R76] upload only when
  the file is closed (`Clear`, opening another file, quitting Electron) and on `Generate G-code`,
  and only while {machineState} is `Idle`, `Alarm` or `Sleep` (an SD job streams while
  `Run`/`Hold`): it uploads `<stem>.touchnc.tmp` next to it, then deletes the plan file and renames
  the upload over it.
  Timing: no message while saving or after a successful save; at Electron quit the upload has at
  most `10 s` before it is abandoned (the plan file stays).
  Order: `Generate G-code` starts generating without waiting for the upload.
  Overlap: in any other state the save waits until the state allows it; a save is never started
  while a job runs or is held.
  Failure: an HTTP error logs [M22] and leaves the save pending for the next close or generate.
- [R142] (removed 2026-12-20: replaced by [R243])
- [E76] (removed 2026-12-20: replaced by [E198])
- [R143] Closing the Electron window first asks the CAM tab to save ([C3]): a pending local or
  Dropbox save is written at once (a Dropbox upload has at most `10 s`) and a pending SD save starts
  when the machine state allows it ([R141]); the window closes when the renderer answers, or after
  `15 s`. The session copy ([R120]) always holds the latest plan, the original source and paths, and
  whether an SD or Dropbox save is still pending; a restored session saves to the original plan
  file, and a pending SD save is written at the next close or generate.
- [R144] When the plan file cannot be written (a file opened from this device in a plain browser),
  the `Open` menu shows `Download` (`#step-download`), which downloads the current plan as
  `<stem>.touchnc`; the button is hidden for every other source.
- [R174] Dropbox access uses the user's own Dropbox app (Scoped access, App folder or Full Dropbox,
  [C8] permissions; its App key in `Dropbox App Key`, [U83]) with OAuth 2 PKCE and no redirect URI
  ([D13]): `Connect Dropbox` in the `Account` row of [U83] opens the authorize page in a new window
  (Electron: the system browser) and asks for the code Dropbox shows; the code is exchanged for a
  refresh token stored in `Dropbox Refresh Token` ([R78]). `Disconnect` clears it.
  Timing: access tokens are refreshed in memory a minute before they expire, never stored.
  Order: the refresh token is stored only after the code exchange succeeds.
  Overlap: concurrent calls share one token refresh; a `401` refreshes once and retries.
  Failure: no app key or a rejected code logs [M25] and stays disconnected.
  - [E113] ([R174], [C8]): verifier `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` gives challenge
    `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM` (S256, also without `crypto.subtle`).
- [R175] `Open` → `Dropbox` opens [U82] at the API root (the app folder `Dropbox/Apps/<app>` of an
  App folder app, else the whole Dropbox), listing its subfolders and `.step`/`.stp` files (folders
  first, natural name order); `Up` and the breadcrumbs never go above that folder. Tapping a file
  downloads it with its rev and loads it like [R96]; the inspector's `Source` reads
  `Dropbox: <path>`. Not connected: [U82] reads
  `Dropbox is not connected. Connect it in Preferences → Dropbox.` (no app key: how to create one)
  and has no sign-in.
  Timing: lists on open, navigation and `Refresh`.
  Order: a pending save of the current file is written before the download starts.
  Overlap: listings arriving after the dialog closed or navigated away are ignored.
  Failure: a listing error shows `Folder <path> not found in Dropbox`; download errors as [R96].
- [R176] The plan file of a STEP file opened from Dropbox is uploaded `2 s` after the last plan
  change, on close and on `Generate G-code`, in any {machineState}, as a rev-checked update of the
  plan file's rev last downloaded or saved (added, never overwriting, when it did not exist). When
  the plan file changed in Dropbox meanwhile, it is never overwritten: Dropbox saves the upload as a
  renamed copy, [M24] is logged once, and later saves update that copy.
  Timing: no message while uploading or after a successful upload.
  Order: the upload follows the [R120] session refresh; `Generate G-code` does not wait for it.
  Overlap: changes during an upload schedule one more; identical content is not uploaded again.
  Failure: see [R177].
  - [E114] ([R176], [M24]): `/CAM/Body.touchnc` is edited on another computer after `Body.STEP` was
    opened; the next save leaves it unchanged, Dropbox stores `Body (conflicted copy).touchnc`,
    TouchNC logs `Body.touchnc changed in Dropbox; CAM plan saved to Body (conflicted copy).touchnc`
    and later saves update the copy; `Body.STEP` is never uploaded.
- [R177] A failed Dropbox upload (offline, auth, HTTP error) logs [M22] once, keeps the save pending
  and tries again on the next change and every `30 s` while the file is open. A restored session
  ([R120]) with a pending save uploads it `2 s` after loading; without one, a newer rev of the STEP
  file or of the plan file in Dropbox (checked for at most `5 s`) replaces the cached copy, else the
  cached copy is used.
- [R145] Otherwise: a STEP file without a plan file or legacy block opens with the guessed `Setup 1`
  and no operations until its plan changes; a comment that does not end right before the final
  `END-ISO-10303-21;` is not a CAM block; loading a file writes its plan file only when [R244]
  migrates a legacy plan or [R247] re-matched it; plan files of other STEP files in the folder are
  never read or written.

### CAM model edits
- [R250] In `Inspect`, when one planar face is selected, or when one or more selected faces all
  belong to the same full cylinder (`Hole`/`Boss`, [R178] — either a single 360° face or 2+ coaxial
  faces of the same radius, convexity and overlapping axial span whose union covers 360°, as
  SolidWorks STEP exports produce), the details card shows `Edit` (`#step-face-edit`). It opens the
  numpad ([R38]) prefilled with the face's current offset along its outward normal (planar, `0` when
  not edited; `+` adds material, `−` removes) or its current diameter (cylinder), in active units.
  `Set` stores the edit ([R251]) under the canonical (lowest) face ID of the group; the original
  value (offset `0`, the original diameter) removes it. One edit per face or split cylinder; a new
  value replaces it regardless of which face of the group is selected. Offsets are limited to
  `±100 mm` and diameters to more than `0` and at most `10000 mm`; other values are refused with
  [M50].
  Overlap: `Edit` is disabled while {ProgramLocked}, while edits are being applied or a model loads.
  - [E200] ([R250], [R254]): on `plate-hole-boss.step` selecting top face `#3`, tapping `Edit` and
    typing `0.5` makes the model `30.00 × 20.00 × 15.00 mm` with face `#3` at `Z = 10.50`, the badge
    `1 edit` and the row `Face #3 · Move +0.50 mm`; hole `#8` set to `6.6` adds
    `Face #8 · Ø6.60 mm (was Ø6.00)` and `2 edits`; an edge, a curved face or two unrelated faces
    show no `Edit`.
- [R251] Edits are applied to the original geometry in list order with full OpenCascade ([D17]): a
  planar face moves by adding (outward) or removing (inward) the volume it sweeps along its normal;
  a full cylinder (single or split) takes its new diameter by adding or removing the tube between
  the old and new radius over its axial extent, trimmed by half-spaces of any non-perpendicular
  (slanted planar or curved) end faces so holes and bosses entering slanted planes or curved walls
  stay flush and match the exact trimmed volume. For a split cylinder, the new cylindrical surface
  is split back along the original faces' seam angles so every sibling face ID and axial seam edge
  stays intact. Every face and edge keeps its ID (a face an edit splits stays one face), and the
  model is re-tessellated for [U63] and every CAM computation. An edit is refused with [M50] when
  its result would add, remove or merge a face or edge (e.g. a neighbour not perpendicular to the
  moved face, a fillet tangent to it), changes the volume by other than the swept volume, splits the
  solid or is not a valid solid.
  Timing: the edit engine (`replicad-opencascadejs`, ~23 MB WASM) loads only when an opened STEP
  file has edits or the first edit is made, never at startup ([N1]); it runs in a Web Worker
  (main-thread fallback) and stays loaded.
  Order: engine asset lookup tries Electron IPC ([C3]), same-origin `/occt/`, then jsDelivr CDN.
  Overlap: one apply at a time; a newer load or `Clear` discards a result still being computed.
  Failure: an engine that cannot load leaves stored edits not applied ([R253]) and refuses a new
  edit with [M50].
  - [E201] ([R251]): `plate-hole-boss.step` is a `30 × 20 × 10 mm` block with a `Ø6` through hole
    (face `#8`) and a `Ø8 × 5 mm` boss (face `#7`) on top face `#3`; moving `#3` `+0.5 mm` adds
    `0.5 ×` its area to the volume and keeps its 9 faces and 18 edges under their IDs, the walls
    `10.5 mm` high and the boss `0.5 mm` shorter.
  - [E202] ([R251]): hole `#8` set to `Ø6.6` and boss `#7` to `Ø7` change the volume by the two
    tubes; after a `+0.5 mm` move of `#3`, the widened hole reaches `Z10.5`.
  - [E203] ([R251]): hole `#8` set to `Ø5` and `+X` face `#6` moved `−2 mm` add the `Ø5`–`Ø6` tube
    and remove `400 mm³`.
  - [E204] ([R251], [M50]): on `rounded-cube.step` moving top face `#6` (tangent to the `R5` arc) is
    refused (`the edit would add a face …`); moving the plate's face `#1` `−31 mm` (through the
    part) is refused; on `Cube 10x10.stp` face `#4` `+0.5 mm` gives `10.00 × 10.00 × 10.50 mm`, 6
    faces.
  - [E209] ([R250], [R251], [R256]): on `split-cylinders.step` (a block with a curved `R35` side
    wall, a 2-half `Ø6` through hole `#9/#10`, a 2-half `Ø8` boss `#7/#8` and a 3-piece `Ø4` blind
    hole `#11/#12/#13` entering the curved `R35` wall), selecting `#10` alone or `[#9, #10]` shows
    `Edit`; widening `#9/#10` to `Ø7`, shrinking `#7/#8` to `Ø7`, and growing `#11/#12/#13` to `Ø6`
    or shrinking it to `Ø3` keep all 15 face IDs and 33 edge IDs with exact volume; growing
    `#11/#12/#13` past the top/bottom faces (`Ø14`) is refused.
- [R252] The edit list is stored in the STEP file as one comment block right after its last
  `ENDSEC;` ([C7]); no other byte changes and removing the last edit removes the block, so the
  original geometry stays as exported. Re-exporting the model from CAD replaces the file and its
  edits vanish ([D17]). The STEP file is written only for this block, by the plan file's rules: from
  this computer (Electron) `2 s` after the last edit change and on close ([R140]); on the SD card on
  close and on `Generate G-code`, only while `Idle`, `Alarm` or `Sleep` ([R141]); on Dropbox `2 s`
  after the change, rev-checked ([R176], [R177]). A STEP file changed elsewhere since TouchNC read
  or wrote it is never replaced ([R243]): the edited copy goes to `<stem> (conflicted copy).<ext>`
  (Dropbox: its renamed copy) and [M51] is logged once.
  Timing: no message while saving or after a successful save.
  Order: the session copy ([R120]) holds the STEP bytes with the block before the save starts.
  Overlap: changes during a write schedule one more; identical content is not written again.
  Failure: [M54]; the save stays pending (SD: next close or generate; Dropbox: retried, [R177]).
  - [E205] ([R252], [C7]): `/CAM/Body.STEP` with edits on faces `#3` and `#8` is written with
    `/* TOUCHNC-EDITS v1` after its last `ENDSEC;` and is otherwise byte for byte the original;
    removing both edits writes the original bytes again.
  - [E206] ([R252], [M51]): `Body.STEP` is re-exported from CAD after it was opened; the next edit
    save leaves it alone, writes `Body (conflicted copy).STEP` and logs
    `Body.STEP changed on disk; model edits saved to Body (conflicted copy).STEP`.
- [R253] Opening a STEP file with an edit block applies its edits before its plan file is read
  ([R242]), so the plan's model hash and references match the edited model ([R245]); the model
  identity ignores the block ([R137]). Edits that cannot be applied (the engine does not load, the
  face under the ID is not the face the edit was made on, or [R251] refuses it) are listed as
  `not applied` with the reason, [M52] is logged, the model shows without them, and
  `Generate G-code` is disabled with [M53] until they are removed. A malformed block logs [M52] and
  is ignored (no edits; the next edit replaces it).
  - [E207] ([R253], [M52], [M53]): `plate-hole-boss.step` with a stored move of face `#3` whose
    stored area is `999 mm²` opens unedited, lists `Face #3 · Move +0.50 mm · not applied`, logs
    `plate-hole-boss.step: 1 model edit not applied: face #3 is not the face the edit was made on`
    and keeps Generate disabled until the edit is removed.
- [R376] The viewport title (`#step-title`) shows the STEP file name without its `.step`/`.stp`
  extension (case-insensitive): `Body.STEP` → `Body`.
- [R254] With edits, the viewport title shows a badge `<n> edits` (`#step-edits-badge`, `1 edit`)
  after the file name, and the `Inspect` model card lists them under `Edits` (`#step-edits`), one
  row per edit in list order: `Face #<n> · Move +0.50 mm`, `Face #<n> · Ø6.60 mm (was Ø6.00)` or
  `Faces #<a>, #<b> · Ø6.60 mm (was Ø6.00)` (for a split cylinder) in active units, plus
  `· not applied` ([R253]). Tapping a row selects its face(s); its `×` (`#step-edit-remove-<n>`)
  removes the edit and applies the rest.
- [R255] Every change of the edit list replaces the model in place (same IDs: selection, plan,
  setups and references stay), drops every result computed for the previous model as [R247], saves
  the plan file with the edited model's hash and fingerprints ([R240]), schedules the STEP save
  ([R252]) and refreshes the session copy ([R120]). When the STEP file cannot be written (a file of
  this device in a plain browser), `Download` ([R144]) also downloads it with its edit block.
- [R256] The CAM agent reads edits with `get_model_edits` (each edit's canonical face, sibling
  `faceIds` when split, kind, value, original value and whether it is applied) and sets them with
  `edit_model` (`faceId` — any face of a split cylinder edits or clears the whole group — and
  `offsetMm`, `diameterMm` or `clear: true`) like `Edit`, without confirmation; the tool description
  says split cylinders are directly editable, the edit is kept in the STEP file and how to undo it.
  Invalid calls (unknown face, wrong kind, out of range, refused by [R251]) return `{ error }` and
  change nothing. The context summary lists `Model edits: Face #8 Ø6.60 mm; …` (or `Faces #2, #24`
  for a split cylinder).
  - [E208] ([R256]): on `plate-hole-boss.step`, `edit_model {faceId: 8, diameterMm: 6.6}` returns
    `status: "applied"` with the edit list and `get_model_edits` lists it;
    `{faceId: 8, offsetMm: 1}` and `{faceId: 99, diameterMm: 5}` return `{ error }`;
    `{faceId: 8, clear: true}` removes it.
- [R257] Otherwise: edges, curved faces, partial cylinders (arcs, fillets) and multiple faces not
  forming one split cylinder show no `Edit`; edits need a loaded model; a STEP file without edits is
  never written and never loads the edit engine.

## Flows
### [F6] Move the active CAM job
Goal: continue working at the destination without leaving an outdated original.
Start: an open STEP job and a writable destination folder.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Chooses `Move` and a destination | Offers Dropbox, SD Card and Local with unavailable destinations disabled | [R267], [R224] |
| 2 | Chooses the destination folder | Writes and verifies the current STEP and matching CAM plan, then switches the active source and save targets | [R267], [R240], [R252] |
| 3 | Confirms local cleanup when prompted | Deletes only unchanged originals; otherwise warns and keeps the target active | [R267], [M61] |

End: future edits and session restore use the destination.
