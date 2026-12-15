# Conversational

## Surfaces
### Manual sidebar and conversational controls
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U42] | Manual op sidebar | `#manual-ops` | [R66], [R67.1] |
| [U43] | Point op buttons | `#manual-op-circle`, `#manual-op-grid` | [R66], [R67] |
| [U44] | Point op Next button | `#manual-go` | [R67], [R67.1] |
| [U45] | Milling op buttons | `#manual-op-face`, `#manual-op-circ-pocket`, `#manual-op-rect-pocket`, `#manual-op-slot` | [R66], [R68], [R69] |
| [U46] | Geometry / Cutting tabs | `#conv-tab-geom`, `#conv-tab-cut` | [R68] |
| [U47] | Use current XY / active tool | `#conv-here`, `#conv-from-tool` | [R68] |
| [U48] | Conversational 3D preview | `#conv-preview-3d` | [R70] |
| [U49] | Run / Program buttons | `#conv-run`, `#conv-program` | [R72], [R73] |
| [U50] | Save button | `#conv-save` | [R73] |
| [U61] | CAM tab (main menu) | `#CAM` | [R96], [R158] |
| [U62] | STEP file loaders | `#step-open-local`, `#step-open-sd`, `#step-clear`, `#step-download` | [R74], [R96], [R97], [R99], [R144] |
| [U63] | STEP 3D viewport & toolbar | `#step-preview-3d` | [R96], [R97], [R98], [R99], [R101], [R103], [R108], [R111], [R119], [R123], [R158] |
| [U64] | STEP model & face inspector | `#step-setup` | [R96], [R98], [R99], [R101], [R103], [R111] |
| [U65] | CAM Plan / Setup / Inspect sub-tabs | `#cam-tab-plan`, `#cam-tab-setup`, `#cam-tab-inspect` | [R98], [R100], [R108], [R114] |
| [U68] | Machining plan list | `#cam-plan-pane` | [R100], [R106], [R108], [R116], [R119], [R126], [R127], [R130], [R131], [R135], [R146], [R147], [R149], [R151], [R153], [R158] |
| [U69] | CAM setup editor | `#cam-setup-pane` | [R114] |
| [U66] | CAM Assistant dock | `#cam-agent-status`, `#cam-chat-input`, `#cam-chat-send`, `#cam-chat-clear` | [R100], [R101], [R102], [R104], [R105], [R123], [R125] |

## Behavior
### Manual operations and point positioning
- [R66] On the Mill `Manual` tab (locked while {ProgramLocked}, [I1]), [U42] switches between `MDI`
  ([R35]), two positioning ops ([U43]: `Circle`, `Grid`), and four conversational milling ops
  ([U45]: `Face`, `Circ Pocket`, `Rect Pocket`, `Slot`) ([X5]); a saved selection that no longer
  exists (e.g. the former `CAM` sub-tab) falls back to `MDI`. Active selection and per-op parameters
  persist in {manualPrefs} (`localStorage['touchnc.manual']`, [T3]).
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
  `Plunge` (`1`–`10,000`), `Safe Z` (`0.5`–`200`), `Stepdown` (`0.05`–`100`), `Stepover`
  (`5`–`95%`), and `Finish`/`Finish Z` (`0`–`50`). [U47] fills `Work XY` (`Here`) or `Tool Ø`
  (`Use T<n>`).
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
  loads the generated G-code for inspection; tapping [U49] `Run` (or [U15] in `Idle`) confirms
  first, then uploads `/_conv.nc`, switches to [U25], loads it, and starts `$sd/run=/_conv.nc`
  ([R41]).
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

### CAM (STEP 3D model viewer)
- [R96] [U61] is a top-level Mill tab after `Program` (locked while {ProgramLocked}, [I1]). It has
  no nav bar, DRO or jog panel: its top bar holds only [U62], and the rest of the page is the STEP
  viewport ([U63]) beside the inspector ([U64]). [U62] loads `.step`/`.stp` files (case-insensitive)
  via local file picker (`#step-open-local`), drag-and-drop onto [U63], or SD card (`#step-open-sd`,
  opening [R74] filtered to folders and `.step`/`.stp` files and downloading `GET /SD<encodedPath>`,
  [C1]), parsing to {StepModel} in millimetres via on-demand `occt-import-js` ([D9]).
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
- [R97] [U63] renders {StepModel} on demand in an orthographic Z-up Three.js viewport synced to
  `--viewer-bg` ([P2]) with shaded STEP or default colours, toggleable B-rep face boundary edges
  (default on) and origin axes (default on), orbit/pan/zoom controls, and camera preset buttons
  (`Top`, `Front`, `Right`, `Iso`, `Fit`). Selected B-rep faces get a translucent cyan tint (50%
  opacity) and selected B-rep edges a 3 px amber line; [U62] `Clear` unloads the model and restores
  the empty prompt.
- [R98] [U64] splits via [U65] into `Plan`, `Setup` and `Inspect`. `Inspect` shows file name,
  source, overall dimensions and bounds in active units (`G21` mm / `G20` in),
  part/face/edge/triangle counts, per-part visibility toggles, and selected face/edge details.
  Tapping a face on [U63] selects it (`Shift+click` toggles multi-select) and displays `Face #<n>`,
  part, surface (`Planar`/normal, `Cylindrical`/radius, or `Curved`), area, and size; tapping empty
  space clears.
  - [E37] ([R98]): tapping a face on `Cube 10x10.stp` highlights that face and reports
    `Face #<1–6>`, `Planar`, area `100.00 mm²` (`0.155 in²` in `G20`), and an axis-aligned normal
    (`±X`/`±Y`/`±Z`).
- [R103] With a mouse or pen, the visible B-rep edge nearest the pointer within 8 px (14 px for
  touch taps) on [U63] is hover-highlighted as a 2 px blue line, shows a pointer cursor and an
  `Edge #<n>` label (geometry and length in active units); edges hidden behind faces are skipped.
  Clicking a highlighted edge selects it instead of the face under it (`Shift+click` toggles it in
  the selection) and [U64] shows `Edge #<n>`, part, geometry, length and incident faces.
  Double-clicking an edge (or tapping `Contour`, `#cam-select-contour`, in the selection bar)
  selects the full connected edge contour, preferring a closed loop in the machining plane
  perpendicular to the active setup's `+Z` axis before falling back to a tangent-continuous or
  planar face chain (`Shift+double-click` adds the contour). Hover clears while orbiting or when the
  pointer leaves [U63].
  - [E41] ([R103]): in `Top` view of `Cube 10x10.stp`, moving the pointer onto the right outline of
    the top face highlights `Edge #10` (faces `#3`, `#4`, straight, `10.00 mm`); clicking selects it
    and the selection bar reads `Selected: Edge #10`.
  - [E57] ([R103]): double-clicking `Edge #10` (or clicking `#cam-select-contour` after selecting
    it) on `Cube 10x10.stp` selects all 4 top-face perimeter edges (`Selected: 4 edges`).
- [R99] Otherwise: while no STEP model is loaded, [U63] shows an open/drop prompt, `Inspect` hides
  model details, and `#step-clear` is disabled; switching between `G21` and `G20` reformats
  dimensions, bounds, lengths and face areas in [U63] and [U64] without re-parsing the STEP file.

### CAM AI assistant
- [R100] On [U65] `Plan` (default sub-tab), [U66] docks beneath the machining plan ([U68]). It
  requires `Gemini API Key` in Preferences ([U67], [R78], [R79]); when unset, it hides the composer
  and offers a button to open `Preferences`. Each question is sent with a short model/selection
  summary (never API keys) to Gemini Interactions API ([C5], [D10]) using `Gemini Model` (default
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
- [R101] The CAM agent exposes 27 internal tools capped at `20` calls per question: inspection
  (`get_model_summary`, `list_faces`, `get_face_details`, `list_edges`, `get_edge_details`,
  `measure_distance`, `get_machine_context`, `get_tool_table`), viewport/selection control
  (`select_faces`, `select_edges`, `clear_selection`, `set_view`, `capture_viewport` returning a PNG
  snapshot without changing the on-screen view), tool-table editing (`add_tool`, `update_tool`,
  [R105]), machining planning (`get_plan`, `set_plan`, `update_plan_info`, `add_operation`,
  `update_operation`, `remove_operation`, `move_operation`, [R107]), setup editing (`get_setups`,
  `set_setup`, `set_origin`, `remove_setup`, [R112]) and operation verification
  (`simulate_operations`, [R123]). Selection tools immediately highlight the 1-based B-rep
  faces/edges in [U63] and sync [U64].
  - [E39] ([R101]): asking the agent to select the curved face or circular edges of
    `rounded-cube.step` calls `list_faces`/`list_edges` then `select_faces`/`select_edges` and
    highlights them in [U63].
  - [E40] ([R101]): `measure_distance` between opposite faces of `Cube 10x10.stp` returns `10.00 mm`
    and `180°`; `select_edges` with an out-of-range ID returns `{ error }` without changing
    selection.
- [R104] `get_tool_table` first reads the tool table from the controller (`$TT`, [C2], and LocalFS
  `tools.json`, [R122]; a failed `$TT` read returns `{ error }`, never stale data), then returns
  every slot `T1`–`T15` of {tools} ([R58]): number, name (`null` when empty), effective geometry
  (`type`, `diameterMm`, `fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`, `flutes`,
  `tipAngleDeg`, `taperAngleDeg`, `material` — from `tools.json` when stored, falling back to name
  parsing), length offset relative to `T1` (mm), measured flag, and whether it is the active tool,
  plus the list of empty slots and the display units.
  - [E42] ([R104]): with `T1` named `6mm flat 3FL` and the rest empty, `get_tool_table` reports `T1`
    as diameter `6`, type `FLAT`, and empty slots `2`–`15`.
- [R105] `add_tool` proposes naming an empty slot (`number` optional: the lowest empty slot) with a
  cleaned name ([R58] rules: `,`, `;`, `&`, `#` become spaces, at most 31 characters) and optional
  structured parameters ([R122]); `update_tool` proposes updating an existing slot's structured
  parameters (and optional cleaned name) without disturbing its measured Z offset. The agent never
  sets length offsets (they come from measuring, [R63]) and never clears slots. Invalid proposals
  (used slot for `add_tool`, empty slot for `update_tool`, out-of-range slot, empty name, no empty
  slot) return `{ error }` with no card. A valid proposal shows a confirmation card with `Apply` and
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

### CAM machining plan
- [R106] {camPlan} is an ordered list of operations, each with a unique id, name, type (`face`,
  `adaptive`, `pocket`, `contour`, `slot`, `bore`, `drill`, `spot_drill`, `tap`, `ream`, `chamfer`,
  `fillet`, `thread_mill`, `engrave`, `surface_3d`, `other`), setup (one of the plan's setups,
  [R109]; default the first), tool, target face and edge ids, and optional depth, stepdown, stepover
  (`1`–`100%`), stock to leave, verification tolerance (`toleranceMm`, `0.001`–`5 mm`, default
  `0.02`, [R126]), chamfer width and extra depth (`chamfer`, [R131]), spindle speed and feed (stored
  in mm and mm/min). The tool is either a used slot of {tools} (`T<n>`: name, diameter and type from
  the table) or a tool the table lacks (a description such as `3mm drill`, flagged `missing`). Other
  operations remain stubs ([X8]); `contour`, `pocket`, `slot` and `chamfer` operations can generate
  FluidNC G-code in Electron ([R115]–[R118], [R121], [R131]).
- [R107] The plan tools edit {camPlan} without confirmation (it does not touch the machine):
  `get_plan`; `set_plan` (replaces the whole plan in one call); `update_plan_info` (name, material,
  stock, notes); `add_operation` (at an optional 1-based position, default the end);
  `update_operation`; `remove_operation`; `move_operation` (to a 1-based position). Before an
  operation is stored, `toolNumber` must name a used slot (the table is read first, [R104]), face
  and edge ids must exist in the loaded model, and numbers must be in range; otherwise the call
  returns `{ error }` and the plan is unchanged (`set_plan` is all or nothing). A plan needs a
  loaded model.
  - [E44] ([R107]): on `rounded-cube.step` with `T1` named `Reference endmill`, `set_plan` with a
    facing operation on face `#6` using tool `1` and a fillet operation on face `#3` using
    `6mm ball 2FL` stores two operations, the second flagged `missing`; an operation using tool `9`
    (empty) or face `#99` returns `{ error }` and keeps the previous plan.
- [R108] [U65] `Plan (<n>)` shows [U68]: one card per operation in order (no plan summary or
  tools-required box; the plan name, material and notes stay in the plan for the agent) with its
  number, name, clickable verification status badge ([R127], in place of any per-card remove button)
  and a label/value table: `Type`, `Setup` and `Tool` on full rows, then the applicable parameters
  set (`Side`, `Cut`, `Depth`, `Peck`, `Pitch`, `Major Ø`, `Hand`, `Angle`, `Chamfer`,
  `Extra depth`, `Stepdown`, `Stepover`, `Leave`, `Tol`, `Spindle`, `Feed`, in active units) plus
  `Est. time` (formatted estimated run time such as `~7:05`, cached per operation from
  Verify/Simulate/Generate/cache results and estimated in the background via the native TS/WASM
  engine [R159] when missing) two per row (agent notes are kept in the plan but not shown). Cards
  never list face or edge IDs: tapping a card toggles it in the multi-selection without moving the
  list's scroll position, and either previews the selected operation(s)' simulated stock ([R119]) or
  selects the union of their faces and edges in [U63] and frames them. Without operations the plan
  area is empty.
  - [E45] ([R108]): after [E44], `Plan (2)` lists `1 Facing` with `Type Face`,
    `Tool T1 · Reference endmill` and no `Face #6`, card 2 shows `Tool New · 6mm ball 2FL`; tapping
    card 2 selects face `#3` and the list stays where it was scrolled.
  - [E46] ([R108], [R106]): loading another STEP file or tapping `Clear` empties the in-memory plan
    (`Plan (0)`); re-opening the same STEP file restores its saved plan ([R120]).
- [R102] Otherwise: blank prompts and submissions while a turn is in flight are ignored; calling any
  model or selection tool with no loaded {StepModel} or invalid ID returns `{ error }`; focusing
  `#cam-chat-input` or masked preference inputs never triggers keyboard jogging ([I8]).

### CAM setups and work coordinates
- [R109] {camPlan} holds one or more {CamSetup}s with unique names; when a {StepModel} is loaded,
  `Setup 1` is guessed from the part's shape: `tube` stock if the model has a circular cross-section
  with a coaxial central through-bore around a principal axis, `cylinder` stock if it has a circular
  cross-section without a through-bore (with that axis pointing up), else `box` stock (`+Z` up, or
  `+Y`/`+X` when closed circular holes lie only along that axis); rotation `0°`, tight margins
  (`0 mm` sides, top and bottom), origin at `centre` of the `stock top`, work offset `G54`. Each
  operation's setup ([R106]) names one of them. Work coordinates are model coordinates in the
  setup's oriented frame, shifted so the origin is `X0 Y0 Z0`.
  - [E47] ([R109]): on `rounded-cube.step` (model `X0..10 Y0..10 Z0..10`) `Setup 1` guesses `box`
    stock `10 × 10 × 10 mm`, `+Z` up, `centre` of `stock top`; top face `#6` centroid (`2.5, 5, 10`)
    is at work `X-2.5 Y0 Z0`. On a `Ø40 × 20 mm` cylinder along `Y`, `Setup 1` guesses `cylinder`
    stock, `+Y` up, `centre` of `stock top`; with a coaxial `Ø24 mm` through-bore it guesses `tube`
    stock.
- [R113] Stock is a box, a cylinder, or a hollow tube whose axis points up. Its auto size is the
  model's bounding box in the oriented frame (for a cylinder or tube, the smallest circle about the
  box centre that holds the model; for a tube, an inner bore sized to the model's coaxial central
  through-bore minus side margin when present, else half the outer diameter) plus the margins. A
  fixed size (length × width × height, outer diameter × height, or outer Ø / inner Ø × height) is
  centred on the model in XY with its top `top margin` above the model's top.
  - [E51] ([R113]): [E47] switched to cylinder stock gives `Ø14.14 × 10 mm` (`2 × √50`), origin at
    the centre of the stock top; face `#6`'s centroid is at work `X-2.5 Y0 Z0`. Switched to tube
    stock with fixed `OD Ø40 / ID Ø20 × 15 mm` gives `stockDiameter = 40`,
    `stockInnerDiameter = 20`, and origin at `centre, stock top`.
- [R110] Orientation and origin: up is `+Z`, `−Z` (turned over about X), `+X`, `−X`, `+Y`, `−Y`, or
  a selected planar face, whose outward normal becomes `+Z` and whose plane becomes `Z0`; then a
  rotation about up of `0°`, `90°`, `180°` or `270°`. The XY origin is a stock corner (`front-left`,
  `front-right`, `back-left`, `back-right`) or `centre` for box stock, and always `centre` for
  cylinder and tube stock. Z0 is the face plane, else `stock top`, `model top` or `stock bottom`.
  The work offset is `G54`–`G59`.
  - [E48] ([R110]): [E47] with face `#4` (bottom, normal `−Z`) up puts face `#4` and the stock top
    at work `Z0`; face `#6`'s centroid is at work `X-2.5 Y0 Z-10`.
- [R114] [U69] the `Setup` sub-tab edits the plan's setups: a setup picker, `Add setup` (copies the
  selected one) and `Remove`; work offset; up (`+Z`…`−Y`, or `Use selected face` with one planar
  face selected); rotation; stock shape; `Auto` or fixed size; margins; origin XY (corners only for
  box stock) and Z (fixed to the face when up is a face). It shows the stock size and
  `Zero at: <origin>`, e.g. `Zero at: centre, stock top`.
- [R111] [U63] draws the selected setup: the stock as a translucent outline and a toggleable axis
  triad at the origin (`X` red, `Y` green, `Z` blue, labelled `X`, `Y`, `Z`); the view is unchanged.
  [U64] adds a `Work` row (X, Y, Z in active units) for the selected face centroid, circle centre or
  cylinder axis point, in the selected setup.
  - [E49] ([R111]): with [E47]'s setup, selecting face `#6` shows `Work X-2.500 Y0.000 Z0.000`.
- [R112] The agent edits setups without confirmation: `get_setups`; `set_setup` (create or update by
  name: work offset, up axis or `upFaceId`, rotation, stock shape `box`/`cylinder`/`tube`, size
  including `innerDiameterMm`, margins); `set_origin` (XY corner or `centre`, and Z);
  `remove_setup`. Invalid values, unknown IDs, non-planar up faces, a corner origin on cylinder or
  tube stock, `innerDiameterMm >= diameterMm`, and removing the last setup or one an operation uses
  return `{ error }` and change nothing. The context summary names each setup and its origin.
  - [E50] ([R112]): `set_setup {name: "Setup 2", upFaceId: 4}` adds [E48]'s setup;
    `set_origin {setup: "Setup 1", xy: "front-left"}` puts face `#6`'s centroid at work
    `X2.5 Y5 Z0`; `remove_setup "Setup 1"` while an operation uses it returns `{ error }`.

### CAM toolpath generation (FreeCAD via Electron)
- [R115] `contour` operations in {camPlan} support optional `side` (`outside` or `inside`, default
  `outside`) and `cutDirection` (`climb` or `conventional`, default `climb`). Every contour toolpath
  needs a known tool diameter (`diameterMm > 0`, parsed from the tool name or provided explicitly;
  `New` tools not yet in {tools} are allowed for preview using a placeholder tool number). Other
  operation types remain stubs ([X8]) and are skipped with a status note. Natively ([R159]), a
  contour never cuts part material: within one tool diameter of the outline the loop widens around
  material in the way, otherwise the op fails (`…covered by part material above Z…`); an inside
  contour without targets cuts only through-holes; the tool plunges only in known air (outside the
  stock or inside a tube bore, after a lead-in of at most `2` tool diameters) and otherwise ramps
  down along the path at `5°`; invalid face or edge ids return an error.
  - [E52] ([R115]): a `contour` operation using `New · 6mm flat 3FL` resolves diameter `6 mm` and
    generates; one using `custom endmill` (no diameter) returns an error naming the operation.
- [R116] In the Electron desktop app, the CAM top bar (`#cam-file-bar`, right-aligned) shows a
  `Generate G-code` button (`#cam-plan-generate`, disabled with no `face`, `adaptive`, `contour`,
  `pocket`, `slot`, `chamfer`, `drill`, `spot_drill` or `bore` operations, hidden outside Electron).
  Tapping it generates the supported operations with the native TS/WASM engine ([R159]); the FreeCAD
  reference backend (`engine: 'freecad'`) instead sends the loaded STEP bytes, active {CamSetup}
  transform/stock/origin/WCS, and supported operations over Electron IPC (`cam:generate-gcode`) to
  `scripts/touchnc_cam.py` run by `freecadcmd` (only operations missing from the [R133] toolpath
  cache are generated; a fully cached plan needs no FreeCAD run, [R134]). Both emit the same FluidNC
  program layout (`assembleNativeProgram`, or FreeCAD's `grbl` post-processor with FluidNC fixups):
  safety reset block `G0 <WCS> G17 G21 G40 G90 G94` after `(STOCK …)`, no `G43 Hn`, no canned drill
  cycles `G81`–`G83`/`G98`/`G99` ([R149]), safe tool-change sequence `G90 G0 Z<stockTop+25>` / `M9`
  / `M5` / `T<n> M6` / `G90 <WCS>` on each tool change for FluidNC `atc_tool_table` / `M6_macro`,
  `G4 P3` spindle spin-up dwell when starting a stopped spindle, sub-surface rapids converted to
  `G1`, diagonal retracts split, TouchNC `(STOCK …)`, `(tool name)` and `(TOOL …)` comments, safe
  end `G90 G0 Z<stockTop+25>` / `M9` / `M5` / `M30`. Before generating, TouchNC ensures the tool
  table has been read and compares every tool the program uses with its slot in {tools}: when every
  program tool matches the tool in its slot (same geometry and material; cosmetic names ignored),
  the tool table and all measured length offsets are left untouched (unused slots are kept too);
  when at least one program tool is missing from the table or differs and any tool currently has a
  measured length or non-zero offset, TouchNC warns ([M23]) before generating (`Cancel` /
  `Replace & Generate`), and on confirmation (or when no tool lengths are measured) replaces the
  tool table ({tools}) on success with the generated program's tools and structured parameters
  (emptying unused slots, saving `tools.json` per [R122], and clearing all length measurements). On
  success, TouchNC loads the generated program in memory into the `Program` tab ([R40]) for 3D
  preview, stock simulation and program check — never saving to SD or running automatically ([I1]);
  pressing `Run` uploads it to the SD card first before sending `$sd/run=`.
  Timing: native generation runs in the renderer (milliseconds to a few hundred ms per operation);
  the FreeCAD backend uses asynchronous Electron IPC with a `300 s` timeout; the button shows
  `Generating…` while in flight.
  Order: operations emit in plan order, using each operation's setup coordinates and work offset.
  Overlap: one generation in flight at a time; disabled while {ProgramLocked} ([I1]).
  Failure: a missing tool diameter, a refused target, an empty toolpath, or (FreeCAD backend) a
  missing `freecadcmd` or timeout displays an inline error on [U68] without leaving the CAM tab.
  - [E53] ([R116]): generating a `contour` plan on `rounded-cube.step` with a `3mm flat` tool
    produces valid FluidNC G-code (0 validator errors, `(STOCK …)` and `(TOOL …)` comments, no
    `G43 H`), switches to `Program`, and displays the toolpath and simulated stock.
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
  bridging short shank-clear corner gaps along the offset cavity loop into continuous curves,
  ordering remaining chains by nearest neighbour, linking directly through the open cavity (or via
  minimal pull-in waypoints with extra wall and shank clearance, falling back to the entry point
  when not provably clear), and stepping down axially only at a verified vertical-clear point—and
  return to the entry point once at the end before lifting `Z` (any collision or blocked entry
  returns an error).
  - [E55] ([R118]): a `16mm woodruff 4mm` (`SD=6 mm`) slot in a `5.2 mm` tall, `3.5 mm` deep
    internal undercut off an open bore plunges in the bore, cuts 2 Z levels in radial arc passes,
    and returns to the bore before lifting `Z`; a `6 mm` thick cutter, colliding shank, or blocked
    entry returns an error.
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
  edge); leftover ([R126]) is measured on targeted chamfer faces, so sharp-edge chamfers are
  `unchecked`. [U68] cards show `Chamfer` and `Extra depth` in active units.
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
  `Path.Op.Drilling`, [R116]), targeting vertical cylindrical hole faces in `faceIds` and/or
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
  - [E80] ([R149], [R124], [R126]): on a `60 × 30 × 15 mm` block with two `Ø6 mm` through holes at
    `X-15 Y0` and `X15 Y0`, a `6mm drill` (`peckDepthMm = 4`) emits pure `G0`/`G1` peck plunges at
    both centres down to `Z-16.803` with zero `G81`/`G82`/`G83`/`G98`/`G99` words, `0` validator
    errors, `gouge.ok = true` (`volumeMm3 = 0`), and `100%` hole-wall leftover in tolerance; an
    oversized `8mm drill` on the `Ø6` holes reports `gouge.ok = false` (`maxDepthMm ≈ 1.0 mm`); a
    `10mm 90deg spot drill` spots both centres to `Z-1.500` with `gouge.ok = true`.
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
- [R153] `adaptive` operations generate constant-engagement climb-milling G-code natively ([R159];
  FreeCAD reference `Path.Op.Adaptive`, [R116]) using a `FLAT`, `BULL`, or untyped endmill
  (`diameterMm > 0`; `DRILL`, `WOODRUFF`, `V`, `CHAMFER`, `SPOT_DRILL`, `COUNTER`, `TAP`, `BALL` and
  other types are refused before FreeCAD runs). `side` defaults to `inside` (floors, walls, or edge
  loops with helical ramp entry `5°`, `10`–`100%` helix diameter, reusing [R121] open-sky/overhang
  helpers; on `tube` stock the open center bore is passed via `Adaptive2d`'s `clearedArea` rather
  than punching a fake inner island so the tool plunges in open air and spirals smoothly outward
  when the bore exceeds the tool diameter); `outside` clears around a boss or perimeter
  (`UseOutline = true`), with `OperationType = "Clearing"`, `FinishingProfile = true`,
  `Tolerance = 0.12`, `LiftDistance = 0.25 mm`, `StepOverPercent` (`1`–`100%`, default `20%`),
  `StockToLeave`, and `KeepToolDownRatio` (`3.0` when `keepToolDown` is not `false`, else `0.0`).
  Gouge checks ([R124]) retain bands `20 mm` beyond part bounds so outside leftover ([R126])
  verifies outer walls.
  - [E84] ([R153]): on an `80 × 40 × 20 mm` block with a `Ø16 × 6 mm` circular pocket and a
    `30 × 20 × 8 mm` rectangular pocket, an `adaptive` op (`6mm flat 3FL`, `stepoverPercent = 20`,
    `stepdownMm = 3`, `stockToLeaveMm = 0.2`) clears the circular pocket with helical `G3` ramp
    entry, `0` validator errors, gouge `0`, and wall leftover `≈ 0.20 mm` (`Pass`); outside clearing
    (`side: "outside"`) on a `40 × 30 × 15 mm` block in `60 × 50 × 15 mm` stock (`depthMm = 10`,
    `stockToLeaveMm = 0.2`) clears outside the perimeter with gouge `0` and all four outer walls at
    `0.20 mm` (`100%` in tolerance); on a `Ø80 OD / Ø50 ID` `tube` stock with an annular
    `Ø64 × 6 mm` counterbore, inside `adaptive` clearing plunges in the open bore and spirals
    outward with gouge `0`, `0` rapid-cut warnings, and wall leftover `≈ 0.20 mm` (`Pass`); a
    `DRILL` or `WOODRUFF` tool is refused before FreeCAD runs.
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
  - [E93] ([R159]): on `Body.STEP` (`-Y` up, `Ø84.8 / Ø59.1` tube stock), an all-native plan
    combining `adaptive`, an inside finish `contour`, Woodruff `slot`, and `chamfer` generates
    FluidPost G-code with one `T1` tool change shared by the first two ops, `T2`/`T3` tool changes,
    `0` validator errors, 4 parsed `(OP ...)` operations, and completes full 3D gouge + leftover +
    plan-level verification without any FreeCAD bridge; an open slot cut with a flat endmill is
    generated like a pocket; hybrid routing delegates only a FreeCAD-only op type to the bridge
    while sharing tool changes.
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
- [R119] Tapping operation cards in [U68] toggles them in a multi-selection (`1+` operations). While
  in Electron, selecting one or more supported operations (`face`, `adaptive`, `contour`, `pocket`,
  `slot`, `chamfer`, `drill`, `spot_drill` or `bore`, all from the same setup) generates G-code for
  the selected operations in plan order ([R116], [R118], [R121]), simulates their combined material
  removal on the setup's raw stock (`box`, `cylinder`, or `tube`, including `WOODRUFF` undercuts via
  2.5D layers or 3D height-grid for non-flat tools), and switches [U63] in place to show only the
  simulated stock and the setup's XYZ axes (hiding the STEP model and raw stock outline). An overlay
  bar (`#step-sim-bar`, no text label; its tooltip reads `Stock after: <op name>` or
  `<N> operations` plus any warnings) shows a `Stock` toggle (`#step-sim-stock`, on by default; off
  shows only the toolpath), a `Toolpath` toggle (`#step-sim-paths`, off by default), and
  `Back to model` (`#step-sim-back`). Deselecting all cards, tapping `Back to model`, switching to
  `Setup`/`Inspect`, or modifying the plan returns to the STEP model. Tapping op cards does not run
  the gouge check or deviation analysis (`gougeCheck: false`, `deviationCheck: false`); any
  verification rows already cached for the setup ([R127], [R135], [R146]) remain shown on the cards.
  Results are cached per selection by content ([R135]; shared with `simulate_operations`, [R123])
  and generated through the [R133] toolpath cache; superseded requests are not shown.
  `Generate G-code` ([R116]) always generates the full plan regardless of card selection.
  - [E56] ([R119]): tapping card 1 (`contour`) in Electron generates its G-code, hides the STEP
    model, and displays its simulated stock with toolpath lines hidden by default; tapping card 2
    adds it to the selection and simulates both operations together; toggling `Toolpath` shows/hides
    the lines, and tapping `Back to model` or deselecting both cards restores the STEP model.
- [R158] In Electron, CAM stock simulation ([R119]) supports live animated Dexel material removal
  ([R155], [R156]) in the active setup's coordinate frame on [U63]: when the previewed G-code has
  cuts, `#step-sim-bar` adds Play/Pause (`#step-sim-play`), Prev/Next Op (`#step-sim-prev-op`,
  `#step-sim-next-op`), Speed (`#step-sim-speed`: `1×`–`50×`, default `10×`), scrub slider
  (`#step-sim-scrub`), and op/time readout (`#step-sim-info`), swapping static stock for live Dexel
  tiles, animating the 3D cutter with profile swaps, greying executed toolpaths, and respecting the
  `Stock` and `Toolpath` toggles. `#cam-file-bar` (beside `Verify` and `Generate G-code`) also shows
  `Simulate` (`#cam-plan-simulate`, hidden outside Electron, disabled without a model or supported
  op or while generating/verifying), which selects all supported ops of the active setup in [U68],
  simulates them via the [R133] cache, and starts live playback immediately; switching away from
  [U61] pauses playback, and exiting simulation disposes live tiles.
  - [E92] ([R158]): tapping `#cam-plan-simulate` on a two-op setup selects both cards, shows
    `#step-sim-bar` with live playback active, cycles `#step-sim-speed` (`10×` → `25×`), skips to Op
    2 via `#step-sim-next-op`, and returns to the STEP model with live tiles disposed on
    `#step-sim-back`.
- [R123] In Electron, the agent tool `simulate_operations` verifies `face`, `adaptive`, `contour`,
  `pocket`, `slot`, `chamfer`, `drill`, `spot_drill` and `bore` operations without confirmation and
  without touching the machine, the SD card, the tool table, the plan or the live [U63] view
  (camera, selection, [R119] preview and `#step-sim-bar` stay as they were). For `operationIds`
  (default: the supported operations of the active setup; operations of several setups are simulated
  per setup, at most `3` setups per call; stub types are listed as `skipped`) it generates G-code
  over [C6] ([R116]), validates it against the setup stock ([R49], [R50]), simulates stock removal
  ([R119]) and, unless `gougeCheck` is `false`, runs the CAD gouge check and deviation analysis
  ([R124], [R126]). It returns compact JSON: per operation `status` (`ok`, `empty`, `error` or
  `skipped`) and message, `cached: true` when its toolpath came from the [R133] cache, moves,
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
  Timing: asynchronous (FreeCAD generation, gouge check and stock simulation); it counts toward the
  `20`-call cap ([R101]).
  Order: setups in order of their first operation, operations in plan order; per setup: generate
  (with gouge check), validate, simulate, then render the image.
  Overlap: `Stop` or `Clear` cancels the turn and discards a late result (FreeCAD may finish in the
  background; nothing is cached or shown).
  Failure: outside Electron it returns `{ error }` saying G-code generation needs the desktop app;
  unknown ids, more than `3` setups or only stub operations return `{ error }`; a failed generation
  returns `ok: false` with each operation's status and message; without WebGL capture the data is
  returned without an image.
  - [E61] ([R123]): in Electron, after `set_plan` with `Outer contour` and `Inner pocket` on
    `rounded-cube.step`, `simulate_operations {}` shows `Simulating operations…`, returns both
    operations with status `ok`, their Z levels, `0` validator errors, removed volume `> 0` and a
    PNG, leaves [U63] on the STEP model; tapping card 1 (a new selection, one FreeCAD call) then
    card 2 shows the stock for both operations (tooltip `Stock after: 2 operations`) from the
    agent's result without another FreeCAD call. Without the Electron bridge it returns `{ error }`
    naming the desktop app.
- [R124] With `gougeCheck: true`, TouchNC's native TS/WASM verifier (`src/cam/native/nativeGouge.ts`
  and `nativeSweep.ts`, [R159]; or `scripts/touchnc_cam.py` for the FreeCAD reference backend [C6])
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
  Timing: natively about `1.3 s` for the full 4-op `Body.STEP` plan (vs `~4 s` in FreeCAD); stopped
  after `90 s` with `checked: false`.
  Order: after all operations are generated and before the response is written.
  Overlap: one check per FreeCAD run; operations are checked in plan order; cached per-operation
  results are reused.
  Failure: errors return `{ checked: false, error }` without failing generation.
  - [E62] ([R124]): on an `80 × 40 × 20 mm` block with a blind `30 × 20 × 8 mm` and a `Ø16 × 6 mm`
    pocket, both pockets cut with a `6mm flat 3FL` report gouge volume `0`; an `inside` contour on
    the block's top face, or an `inside` contour on the `Ø16` pocket wall `3 mm` below its floor,
    reports gouge volume `> 0` at that operation.
- [R125] The CAM agent's system prompt requires it, after creating or editing `face`, `adaptive`,
  `contour`, `pocket`, `slot`, `chamfer`, `drill`, `spot_drill` or `bore` operations, to call
  `simulate_operations` before answering; compare statuses, Z levels, cut bounds, gouges, validator
  errors, removed volume and the image with the request; fix problems with `update_operation` (or
  other plan and setup tools) and simulate again until correct within the `20`-call cap ([R101]);
  treat any deviation verdict other than `pass` ([R126]) as something to fix, or, for rest material
  the tool cannot reach (corners, undercuts, slopes), to explain with a follow-up proposal; material
  left for a later operation ([R129]) is not a fault; the plan-level `afterAllOperations` result
  ([R130]) is the final acceptance check; then report briefly what it verified, saying that stub
  operation types and results outside the desktop app could not be verified.
- [R126] Deviation analysis ("stock vs model" compare): with `deviationCheck: true` (sent by
  `Verify` [R146] and by `simulate_operations` [R123]), TouchNC runs the gouge check ([R124],
  measured against the whole part) and a leftover check (`src/cam/native/nativeLeftover.ts` natively
  [R159], or `scripts/touchnc_cam.py` in FreeCAD [C6]) on each operation's target faces: its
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
  raw stock, or re-enters the finished part (exact intersection with a `0.01 mm` tessellation of the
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
  check, or outside Electron).
  Timing: runs after the gouge check; the leftover check stops after `60 s` (remaining operations
  `checked: false`). On the user's `Body.STEP` 4-op plan, native generation + gouge + leftover +
  plan check takes about `2.2 s` total (generation `~0.35 s`, gouge `~1.3 s`, leftover `~0.55 s`);
  the FreeCAD reference backend takes about `13 s` uncached and `~40 ms` from the [R133] cache.
  Order: operations in plan order, each measured after its own and all earlier bands.
  Overlap: one analysis per FreeCAD run.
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
  from `Verify` [R146], `simulate_operations` [R123], or the cache [R135]). Tapping the badge
  (without toggling the card) opens a details dialog (`#cam-verify-dialog`) showing the verdict,
  reason, gouge max depth and locations, robust and raw leftover max (with face and X/Y/Z),
  tolerance `%`, any "left for later" notes ([R129]), and out-of-tolerance faces in active units
  (or, when `Unverified`, an explanation and a `Verify` button in Electron). Verdicts stay while the
  setup's operations, tools and stock are unchanged and return from the [R133] cache after a restart
  ([R135]); a model or setup change resets badges to `Unverified`.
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
  faces is removed by a LATER operation of the same setup (its swept bands are added one at a time
  in plan order), it is reported as `leftForLater` (operation id, name, share of samples, robust and
  raw max) and the note `<mm> mm left for op <N> (<name>)` (N = plan position), and does not count
  against this operation: its statistics and verdict use only the samples it owns.
  - [E66] ([R129], [R130]): a flat end mill pocket that cannot reach an undercut followed by a
    Woodruff slot that clears it gives the pocket `pass` with `left for op 2`, and the plan-level
    result `pass`.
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
- [R146] In the Electron desktop app, the CAM top bar (`#cam-file-bar`, right-aligned beside
  `Generate G-code`, [R116]) shows a secondary `Verify` button (`#cam-plan-verify`, hidden outside
  Electron, disabled without a loaded model or any `face`, `adaptive`, `contour`, `pocket`, `slot`,
  `chamfer`, `drill`, `spot_drill` or `bore` operation, or while generating or verifying). Tapping
  it runs the deviation analysis (`deviationCheck: true`, `gougeCheck: true`, `planCheck: true`,
  [R126], [R130]) for every setup of {camPlan} that has supported operations and updates the op
  cards' verification badges ([R127]) without switching tabs, touching the machine or showing a
  toast on success.
  Timing: asynchronous (runs natively in TS/WASM [R159] by default; the FreeCAD reference backend
  uses Electron IPC [C6] and the [R133] toolpath cache); the button reads `Verifying…` while in
  flight.
  Order: setups with supported operations are verified in plan order; results for a model or setup
  whose payload changed meanwhile are dropped.
  Overlap: one verification in flight at a time (also prevented while generating); locked while
  {ProgramLocked} ([I1]).
  Failure: errors display inline in `#cam-plan-status` and log to {messagesLog}.
  - [E77] ([R146], [R119]): with a two-pocket plan in Electron, tapping op card 2 generates and
    simulates only op 2 without requesting `gougeCheck` or `deviationCheck` (badges stay
    `Unverified`); tapping `#cam-plan-verify` sends `deviationCheck: true`, `gougeCheck: true` and
    `planCheck: true` for the setup and updates the header badges to `Pass`/`Leftover`/`Gouge`.
- [R120] CAM persistence across restarts:
  - Per-file plans: every edit to {camPlan} (setups, active setup, stock, or operations) is embedded
    directly in the STEP file itself ([R136]–[R144]) — no separate `localStorage` plan map is kept.
    Re-opening a STEP file validates and restores its embedded plan (sanitizing any invalid IDs); a
    file without a CAM block opens with the guessed `Setup 1` and `Plan (0)`; removing every
    operation saves the empty plan into the file.
  - Last session auto-restore: loading a STEP file caches its bytes and metadata (in Electron
    `userData/cam-session/` via IPC `cam:save-session`/`cam:load-session`/`cam:clear-session`, else
    browser `IndexedDB` `touchnc-cam`), refreshed immediately with the latest plan embedded on every
    plan save, with the original source, path and whether a controller-file save is still pending
    ([R143]). On the first visit to the `CAM` tab after a restart (keeping OpenCascade lazy on
    startup per [N1]), TouchNC automatically reloads the last STEP file and its embedded plan,
    saving later edits to the original file. Tapping `Clear` (`#step-clear`) clears the cached last
    session so a subsequent restart starts empty.
  - [E58] ([R120]): loading `rounded-cube.step`, switching Setup 1 to `tube` stock and adding a
    contour operation, then restarting/reloading and opening the `CAM` tab restores
    `rounded-cube.step`, `tube` stock, and `Plan (1)`. Removing the operation with `×` updates the
    embedded plan so restarting restores `Plan (0)`; tapping `Clear` empties the session so a
    subsequent restart starts empty, and opening an un-embedded plain `rounded-cube.step` starts
    fresh at `Plan (0)`.

### CAM plan embedded in the STEP file
- [R136] Every plan save writes {camPlan} into the STEP file as one ISO 10303-21 comment block
  ([C7]) just before the final `END-ISO-10303-21;`: the format version, the plan with its active
  setup (including setups, stock, origin, operations) and, per tool-table slot the operations use,
  the slot number, name and every [R122] parameter. The block is pure ASCII and never contains `*/`;
  replacing it leaves every other byte of the file unchanged, and stripping it restores the original
  bytes.
  - [E72] ([R136], [C7]): embedding a plan named `Tête *Body*/1` with `T1` `6mm flat 3FL` (`FLAT`,
    `Ø6`, `FL15`) into a CR CR LF STEP file inserts
    `/* TOUCHNC-CAM v1<CR><CR><LF>{"format":"touchnc-cam",…<CR><CR><LF>…}<CR><CR><LF>*/<CR><CR><LF>`
    (JSON lines of at most 100 characters) before `END-ISO-10303-21;` with
    `T\u00eate \u002aBody\u002a/1` escaped; embedding another plan replaces only the block, and
    stripping it gives the original file byte for byte.
- [R137] The model identity ignores the CAM block: the [R120] fingerprint, the [R133] toolpath cache
  keys and the STEP file FreeCAD reads ([C6]) all use the STEP bytes with every CAM block stripped,
  so saving a plan never changes the model's identity nor invalidates cached toolpaths.
  - [E73] ([R137], [R133]): `freecadcmd` and `occt-import-js` load a STEP file with a 100 KB CAM
    block exactly like the file without it (same face count and volume), and both produce the same
    fingerprint and toolpath cache keys.
- [R138] Loading a STEP file with a valid CAM block restores the embedded plan, validated against
  the model like [R120] (invalid setups, faces, edges and IDs dropped). A file without a block or
  with a malformed block (bad JSON, wrong format or version, no setup) opens with the guessed
  `Setup 1` and `Plan (0)` (logging [M19] for a malformed block).
  - [E74] ([R138], [M19]): a block whose JSON is cut short logs
    `Body.STEP: CAM plan in the file is unreadable; ignored.` and the model loads with the guessed
    `Setup 1` and `Plan (0)`.
- [R139] Before an embedded plan is shown, each embedded tool is matched with the tool table (read
  again with `$TT` and `tools.json`): the same geometry in its slot (type, diameter, flute length,
  shank, corner radius, flutes, tip and taper angles; names and material ignored) is used as is; an
  empty slot gets the tool ([R105] `add_tool`); a different tool in the slot opens [M20] with
  `Overwrite T<n>`, `Use T<k>` (the lowest slot that is empty and not used by the plan; its
  operations are renumbered) and `Skip plan` (the plan is not loaded; the model opens with the
  guessed `Setup 1` and `Plan (0)`).
  Timing: table writes happen only after every conflict is answered; the table is read for at most
  `4 s`.
  Order: tool-table writes ([R122], [C2]) precede showing the plan; a renumbered plan is saved back.
  Overlap: a newer load or `Clear` discards the pending answers; nothing is written while
  {ProgramLocked}.
  Failure: an unreadable tool table (no controller) skips matching and writes nothing; the plan
  still loads.
  - [E75] ([R139], [M20]): an embedded `T3` `6mm ball 2FL` (`BALL`, `Ø6`) against a table holding
    `T3` `3mm drill` and empty `T4` asks `Tool conflict`; `Use T4` sends `$T4=6mm ball 2FL,0`,
    leaves `T3` unchanged and renumbers the plan's `T3` operations to `T4`; `Overwrite T3` sends
    `$T3=6mm ball 2FL,0`; `Skip plan` writes nothing and shows `Plan (0)`.
- [R140] In Electron, a STEP file opened from this computer (picker or drop; its path read in
  `preload.js` with `webUtils.getPathForFile`) is saved `2 s` after the last plan change and when
  the window closes, through the main process ([C3]): written to a temporary file in the same folder
  and renamed over the original, only to a path the user opened (or its `.cam.step` sibling).
  Timing: no message while saving or after a successful save.
  Order: the save follows the [R120] session refresh.
  Overlap: changes during a write schedule one more save; identical content is not written again.
  Failure: a write error logs [M22]; the original file stays intact and the plan remains in the
  [R120] session copy.
- [R141] A STEP file opened from the SD card is saved back by the [R76] upload only when the file is
  closed (`Clear`, opening another file, quitting Electron) and on `Generate G-code`, and only while
  {machineState} is `Idle`, `Alarm` or `Sleep` (an SD job streams while `Run`/`Hold`): it uploads
  `<name>.touchnc.tmp` next to it, then deletes the original and renames the upload over it.
  Timing: no message while saving or after a successful save; at Electron quit the upload has at
  most `10 s` before it is abandoned (the original stays).
  Order: `Generate G-code` starts generating without waiting for the upload.
  Overlap: in any other state the save waits until the state allows it; a save is never started
  while a job runs or is held.
  Failure: an HTTP error logs [M22] and leaves the save pending for the next close or generate.
- [R142] Before writing, TouchNC re-reads the target and compares its geometry (CAM block stripped)
  with the loaded model's: when it differs (e.g. re-exported from CAD) the original is left alone,
  the model and plan are written to `<name>.cam.step` in the same folder instead, later saves go
  there, and [M21] is logged once. A missing target is written anew.
  - [E76] ([R142], [M21]): after `Body.STEP` is re-exported with another geometry, the next save
    writes `Body.cam.step` (loaded geometry + plan), leaves `Body.STEP` unchanged and logs
    `Body.STEP changed on disk; CAM plan saved to Body.cam.step`.
- [R143] Closing the Electron window first asks the CAM tab to save ([C3]): a pending local save is
  written at once and a pending SD save starts when the machine state allows it ([R141]); the window
  closes when the renderer answers, or after `15 s`. The session copy ([R120]) always holds the
  latest plan, the original source and path, and whether an SD save is still pending; a restored
  session saves to the original file, and a pending SD save is written at the next close or
  generate.
- [R144] When the STEP file cannot be written back (opened from this device in a plain browser), the
  CAM top bar shows `Download` (`#step-download`), which downloads the STEP file with the current
  plan embedded under its original name; the button is hidden for every other source.
- [R145] Otherwise: a STEP file without a CAM block opens with the guessed `Setup 1` and `Plan (0)`
  until its plan changes; a block that does not end right before the final `END-ISO-10303-21;` is
  not a CAM block and is never changed; loading a file writes it only when [R139] renumbered its
  plan.
