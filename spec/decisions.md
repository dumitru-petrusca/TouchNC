# Decisions

## Decisions
- [D1] Single gzipped HTML bundle (`index.html.gz`) via Rollup + Gulp with `manifold-3d` WASM
  inlined as base64 (`virtual:manifold-wasm`).
  Why: ESP32 SPIFFS serves a single self-contained file without external CDN access or `file://`
  CORS issues in Electron ([N1]).
- [D2] Optional Electron desktop wrapper (`main.js`, `preload.js`) with `contextIsolation: true` and
  `nodeIntegration: false`, loading `dist/index.html` and injecting `window.serverUrl` via
  `SERVER_URL`.
  Why: lets machinists run TouchNC as a kiosk/desktop app on a shop computer or against a remote
  FluidNC IP during development.
- [D3] Zero frontend framework (vanilla TypeScript DOM helpers and CSS custom properties).
  Why: keeps the gzipped bundle compact for ESP32 flash storage and gives direct, low-overhead
  control over touch events, capture-phase program locks and 20 Hz DRO updates ([N1], [N2]).
- [D4] Dual stock-simulation engines: 2.5D exact `manifold-3d` WASM layers for flat-endmill 2.5D
  cuts, and a 3D height-grid Z-buffer in an inline Blob Web Worker for ball/bull/V-bits and complex
  3D surfacing.
  Why: 2.5D Clipper2/Manifold produces crisp vertical walls for prismatic mill parts, while the
  worker height-grid handles 3D tool profiles without freezing the UI ([N3], [N4]).
- [D5] In-place indentation-based YAML AST (`src/config/yaml.ts`) instead of a generic YAML
  serializer.
  Why: preserves user comments, formatting, key order, and controller sections unknown to the
  TouchNC template ([I7], [B3]).
- [D6] Single-file local Python simulator and hardware proxy (`fluidnc-web-sim.py` / `sim/`) with
  `--test-api` for Playwright E2E tests.
  Why: allows full end-to-end UI testing of alarms, jogging, probing, overrides and SD runs without
  risking a real CNC machine ([C4], [N5]).
- [D7] Document capture-phase event blocking (`data-unsafe-while-running` + `body.programRunning`)
  for the running program lock.
  Why: prevents accidental touch or keyboard input from reaching DRO zeroing, spindle, file open,
  tools, or settings controls while a job is running or held ([I1]).
- [D8] Real-time single-byte commands bypass the 20-entry FIFO HTTP command queue.
  Why: Pause (`!`), Resume (`~`), Soft Reset (`0x18`), Jog Cancel (`0x85`), and feed/spindle
  overrides must reach FluidNC immediately even when line commands are queued ([I9]).
- [D9] On-demand client-side OpenCascade (`occt-import-js` WASM) in a Blob Web Worker, loaded via
  Electron IPC, local `/occt/`, or jsDelivr CDN and never inlined into `index.html.gz`.
  Why: keeps the ESP32 bundle compact ([N1]), avoids blocking 20 Hz DRO updates ([N2]), works
  offline in Electron and the local simulator/proxy, and preserves exact B-rep face ranges ([R96]).
- [D10] Direct REST client for Google Gemini Interactions API (`v1/interactions`, `steps` schema,
  `previous_interaction_id`) with a zero-dependency safe Markdown renderer.
  Why: keeps `index.html.gz` compact for ESP32 flash ([N1]), uses the current Interactions API and
  Gemini 4 models instead of legacy `generateContent`, and matches the PortfolioTracker agent
  pattern ([C5], [R100]).
- [D11] (removed 2026-12-20: replaced by [D15])

- [D12] (removed 2026-12-20: replaced by [D16])

- [D13] Dropbox is reached directly from the renderer with OAuth 2 PKCE and a pasted code (no
  redirect URI, no app secret, no server), with uploads rev-checked and auto-renamed on conflict.
  Why: the same code runs from `http://<esp32-ip>` (which cannot be a registered redirect URI) and
  from Electron; each user registers their own Dropbox app, and a file edited elsewhere is never
  overwritten ([C8], [R174], [R176]).
- [D14] Offline-first startup: the UI is built at once from the machine type, axis count,
  preferences and tool table cached in `localStorage`, and a different machine type or axis count
  reported by `[ESP800]` reloads the page instead of rebuilding the tabs in place.
  Why: the CAM tab works without a controller, and a reload is the simplest safe way to swap the
  Mill and Lathe UIs (every widget follows the machine through listeners that cannot be removed)
  ([R2], [R220], [R222], [R223]).
- [D15] TouchNC generates and verifies toolpaths only with its native TS/WASM engine ([R159]); the
  FreeCAD reference backend (`freecadcmd` running Python scripts over Electron IPC, its disk
  toolpath cache and hybrid routing) was removed on 2026-12-20.
  Why: every generated op type already ran natively, in the browser as well as in Electron; FreeCAD
  was a large optional install that only the desktop app could use, kept a second implementation of
  every op to maintain, and its paths were no longer exercised. Verdicts are no longer restored from
  a disk cache after a restart ([R135]).
- [D16] The CAM plan lives in a `<stem>.touchnc` plan file next to the STEP file ([R240]), with
  geometric fingerprints of every face and edge it references and a model hash, instead of inside
  the STEP file as a comment.
  Why: re-exporting the model from CAD (e.g. SolidWorks) replaces the STEP file, which lost an
  embedded plan, and renumbers faces, which silently re-pointed references; a sidecar survives the
  re-export, the fingerprints re-attach each reference to the edited model or flag it for review
  ([R245], [R246]), and TouchNC never rewrites the user's CAD file (except its model edit block,
  [D17]). Legacy embedded plans are still read and migrate on the next save ([R244]).
- [D17] Simple model edits (move a planar face, set a full single or split cylinder's diameter,
  [R250]) are stored as a list in a comment block inside the STEP file and applied on load with full
  OpenCascade (`replicad-opencascadejs` 1.2.1, LGPL, ~23 MB WASM, ~9 MB gzipped), loaded on demand
  like `occt-import-js` ([D9]); each edit adds or removes its swept volume (trimmed by half-spaces
  of slanted or curved end faces for cylinders) with a boolean whose history keeps every original
  face's ID, splitting multi-face cylinders back along their original seam angles ([R251]).
  Why: the edits travel with the file and vanish when the model is re-exported from CAD, which is
  when they should be redone there; the original geometry is never rewritten. Per-face offsets
  (`BRepOffset_MakeOffset::SetOffsetOnFace`) would extend non-perpendicular neighbours too, but no
  prebuilt OpenCascade WASM exposes them, so edits whose result would change the faces or edges are
  refused instead of renumbering the model.
- [D18] One work offset, `G54`, for everything: every CAM setup's program selects `G54` ([R110],
  [R116]) and every zero TouchNC sets writes `G54` (`G10 L20 P1`, selecting `G54` first when another
  offset is active, [R272]); no nav bar shows or selects a work offset ([P1], [R20]). Multi-offset
  (gang) machining is not supported ([X9]).
  Why: the shop machines one part in one vise and re-zeroes for each setup. With one offset the DRO,
  the zero and every posted program always agree, so a program can never run against another, stale
  offset (a wrong-offset plunge). Setups used to take `G54`–`G59` by position and the Manual nav bar
  had a WCS button.
- [D19] The tool table and the whole holder library export together as one fixed Dropbox file,
  `/TouchNC/tools.json`, written with `overwrite`; import replaces `T1`–`T15` and merges holders by
  ID ([R304], [R307], [R373], [C8]). The fixture library follows the same rule with
  `/TouchNC/fixtures.json` ([R310], [R311]).
  Why: it is a file only TouchNC writes, so the newest export is the one to keep; unlike plan files
  ([D13]) nobody edits it elsewhere, and a fixed path needs no file picker. Merging never deletes,
  so importing on a second machine cannot lose holders made there. One file keeps each tool's
  `holderId` with the holder it names; a separate `/TouchNC/holders.json` (dropped 2026-12-26) let
  tools and holders be synced out of step.

- [D20] The fixture library lives on the controller in LocalFS `fixtures.json`, beside
  `machine.json` and `tools.json`, with a `localStorage` copy for offline CAM, and follows the
  `machine.json` pattern ([R270]): every edit writes the cache first, then the file. Unlike
  `machine.json`, an edit that could not reach the controller (offline or a failed write) marks the
  cache pending, and the next connect uploads the cached library instead of reading the file
  ([R308]). Plans keep a snapshot of their fixture ([R313]).
  Why: fixtures belong to the machine (like the cutting profile), not to one browser; CAM is used
  offline at a desk, so offline edits must not be lost on reconnect. Last writer wins: the library
  is small and edited by one operator, so no merge is attempted. Snapshots keep `.touchnc` files
  self-contained when a plan moves to another machine or a fixture is deleted.

- [D50] CAM computes on its own fine tessellation of the STEP geometry ([R352]), not the display
  one: occt-import-js exposes only meshes, so the true curves are only as close as the mesh; an
  absolute `0.004 mm` linear deflection keeps every curved edge within `CHORD_TOL` (`0.005 mm`,
  [R351]). The display keeps the default tessellation and edge IDs are remapped (faces joined plus
  end points), because re-tessellating the display model renumbers mesh-derived edge IDs saved plans
  refer to and costs every view. Verification uses the fine model too, so it checks the toolpaths
  against the surfaces they follow (the display chords lie up to their deflection inside concave
  walls and would read as gouges).
  Why: measured on `Top.STEP` and the test parts, the fine model has `1.3–2.7 ×` the triangles and
  costs `1.2–1.4 ×` generation time (`+70 ms` for verification on `Top.STEP`), within the `2 ×`
  budget; parsing it twice is `< 0.1 s`.

- [D51] The resonance test ([R387]) strokes with `$J=G53 G21` jog lines, not `G91 G1` moves, and
  reads the axis settings live from the controller (`$/axes/...`, [R396]), not from `config.yaml`.
  Why: jog cancel (`0x85`) decelerates to a stop without a reset or alarm and keeps the position, so
  `Pause`, `Back`, `Stop` and aborts need no feed hold + reset ([R31]); jogs leave the modal state
  alone, so `G90`/`G91` and units need no restoring; FluidNC accepts jogs only in `Idle` or `Jog`
  and constrains them to soft limits when enabled; `G53` absolute end points keep every stroke on
  the start position after a cancel. The controller runs the config it booted with, and
  `config.yaml` may be edited but not restarted, or fail to load ([I6]).

- [D52] The resonance test ([R386]) does no travel check of its own: it strokes `+S` from wherever
  the operator left the axis, and FluidNC's soft limits (which constrain jogs) and hard limits guard
  the travel; a limit alarm aborts the test ([R391]).
  Why: FluidNC reports no homed flag, so a check against the machine position means nothing before
  homing; the Owner chose this over requiring or confirming homing (2026-12-31).

## Open questions
- [Q1] (raised 2026-12-08) Unit-handling inconsistencies when the controller is in inch mode
  (`G20`): continuous jog sends `$J=G91 F<feed> <axis><dir>1000` without `G21` (1,000 inches in
  `G20`); `probe.ts` sends `G38.6 Z-<travel> F<feed> P<plate>` with raw mm preference values without
  `G21`; `tools.ts` sends `$T<n>=` offsets in active units while parsing `[TOOL:` responses as mm.
  Current behaviour: works in `G21`, mis-scales in `G20` ([R25], [R63], [R64]). Options: always emit
  explicit `G21` on jog and probe commands and standardize `$T<n>` on mm; convert all jog/probe
  distances to active units. Recommendation: always emit `G21` on jog and probe commands and keep
  `$T<n>` in mm.
- [Q2] (raised 2026-12-08) Case mismatch in continuous jog max-rate lookup: `jogPanel.ts` queries
  `/axes/${jog.axis}/max_rate_mm_per_min` with uppercase `X`/`Y`/`Z`, whereas `config.yaml` and
  `machine.ts` use lowercase `/axes/x/...`, causing it to fall back to `1,000 mm/min` ([R24]).
  Current behaviour: uppercase path lookup. Options: lowercase `jog.axis` in the settings lookup;
  make `machineSettings.getOrTemplateDefault` case-insensitive. Recommendation: lowercase `jog.axis`
  (and verify case-insensitivity).
- [Q3] (raised 2026-12-08) Server URL and WebSocket scheme: `index.html` does not set
  `window.serverUrl` (so raw `index.html.gz` served from ESP32 prompts for a server URL on load
  instead of using `location.origin`), and `socket.ts` hardcodes `ws:` by splitting on `:` (breaking
  `https:`/`wss:` and bare hosts) ([R1], [R3], [X6]). Current behaviour: prompts when
  `window.serverUrl` is unset and hardcodes `ws:`. Options: default to `location.origin` when served
  over `http(s):` and derive `ws:`/`wss:` via `new URL(...)`; keep current prompt. Recommendation:
  default to `location.origin` on `http(s):` and parse with `new URL(...)`.
- [Q4] (raised 2026-12-08) Browser-local tool reference Z and `T0` guard: `T1`'s absolute reference
  Z and the measured-tool set live only in `localStorage` (not synced across browsers/devices), and
  `setCurrentToolOffset` does not guard against `modal.tool == 0` (which would send `$T0=...`)
  ([R58], [R64]). Current behaviour: `localStorage` only, no `T0` guard. Options: guard `tool >= 1`
  and keep browser-local tracking; persist measured state on the controller or LocalFS.
  Recommendation: guard `tool >= 1` immediately and decide whether multi-device sync is needed.
- [Q5] (raised 2026-12-08) Positioning ops (`Circle`, `Grid`) store coordinates and `Clearance Z` in
  whatever units were active when entered (not rescaled on `G20`/`G21` switch), unlike
  conversational milling ops which store canonical mm ([R67], [R68]). Current behaviour: raw active
  units for point ops, canonical mm for mill ops. Options: store point ops in canonical mm like mill
  ops; keep current behaviour. Recommendation: store point ops in canonical mm.
- [Q6] (raised 2026-12-08) File manager subfolder uploads and error handling (`BUG.md` #33, #51,
  #53, #59): subfolder uploads send `path` only in the multipart body rather than the query string
  (causing FluidNC to return the root listing), `fs.ts` ignores the server's `status` field, and
  `parseResponse` can produce `//` paths ([R74], [R76]). Current behaviour: open bugs in `BUG.md`.
  Options: pass `path` in query string, check `status` and normalize paths; leave as-is.
  Recommendation: fix per `BUG.md` #33/#51/#53/#59.
- [Q7] (raised 2026-12-08) IP numpad validation (`BUG.md` #63) and modal reconnect interruption
  (`BUG.md` #18): IP numpad currently accepts malformed addresses such as `999.1.1.1` or `1..2`, and
  reconnecting calls `closeModal()` closing whichever user dialog was open ([R3], [R38]). Current
  behaviour: open bugs in `BUG.md`. Options: validate 4 octets `0`–`255` on IP commit and track the
  connect modal handle separately; leave as-is. Recommendation: fix both.
- [Q8] (raised 2026-12-08) ESP32 pin metadata defects: `esp32.ts` lists nonexistent `gpio.29` and
  `machinetemplate.ts` declares several output pins (stepper disable/reset, spindle enable/dir,
  `spi.miso_pin`/`mosi_pin`) with inverted `PinCap.Input`/`Output` ([R85]). (The swapped DOM IDs
  `pin_name`/`pin_bias` in `pindialog.ts` have been fixed.) Current behaviour: pin table and
  template defects remain in source. Options: fix pin capability table and template caps; leave
  as-is. Recommendation: fix both with unit tests.
- [Q9] (raised 2026-12-08) Lathe with `Default Tab = Program` (`BUG.md` #29): `LatheUI` has no
  `Program` tab, so a Lathe configured with `Default Tab: Program` starts with an empty main area
  ([R3], [R33]). Current behaviour: open bug in `BUG.md`. Options: fall back to `Manual` when the
  requested default tab does not exist; hide `Program` from Preferences on Lathe. Recommendation: do
  both.
- [Q10] (raised 2026-12-08) `G-code` parser handling of `#` parameters, `[...]` expressions and
  `O`-words (`BUG.md` #23) plus `G53`/`G28`/`G30` preview (`BUG.md` #60): skipped lines can leave
  wrong motion state or zero moves in the 3D preview ([R47], [R50]). Current behaviour: warns in
  validator; parser still partially misinterprets skipped lines. Options: skip lines containing
  `#`/`[`/`O`-words cleanly in `parser.ts` before interpreting motion; keep current behaviour.
  Recommendation: skip cleanly in `parser.ts`.
- [Q11] (removed 2026-12-11: replaced by [R110])
- [Q12] (removed 2026-12-11: replaced by [R114])
- [Q13] (removed 2026-12-11: replaced by [R110])
- [Q14] (removed 2026-12-22: replaced by [R266])
- [Q15] (removed 2026-12-22: replaced by [R267])
- [Q16] (removed 2026-12-26: replaced by [D50])
- [Q17] (removed 2026-12-31: replaced by [D52])
