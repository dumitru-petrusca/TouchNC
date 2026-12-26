# Tools

## Surfaces
### Tool table and probing
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U36] | Tools tab | `#Tools`, `#tools-preview`, `#tools-preview-dimension`, `#tools-preview-length`, `#tools-offset-warning`, `#tools-unmeasured-warning` | [R21], [R58], [R122], [R258], [R259], [R266], [R283], [R297], [R298] |
| [U37] | Tool slot list | `#tools-list` | [R58], [R59], [R60], [R61.1], [R122], [R283], [R297], [R298] |
| [U39] | Clear tool button | `Clear` | [R60], [R61.1] |
| [U40] | (removed 2026-12-22: tool table is global) |  |  |
| [U41] | Measure tool button | `#tools-measure` | [R62], [R63], [R64], [R65], [R283] |
| [U70] | Tool geometry sub-tab | `#tools-tab-geometry` | [R61.1], [R122], [R259], [R283], [R292], [R293], [R297], [R298] |
| [U89] | Tool holder manager dialog | `#tool-holders-dialog`, `#tool-holders-open`, `#tool-holder-from-photo`, `#tool-holder-from-phone`, `#tool-holder-phone-panel`, `#tool-holder-phone-qr`, `#tool-holder-phone-url`, `#tool-holder-phone-ip`, `#tool-holder-phone-status`, `#tool-holder-phone-cancel`, `#tool-holders-export`, `#tool-holders-import`, `#tool-holder-notice` | [R61.1], [R258], [R259], [R269], [R285], [R286], [R287], [R288], [R289], [R290], [R291], [R294], [R295], [R296] |
| [U92] | Tools top-bar Holders button | `#tools-holders-btn` | [R61.1], [R288] |
| [U95] | Tools top-bar Export button (icon only) | `#tools-export-btn` | [R304], [R307], [R316], [M76] |
| [U96] | Tools top-bar Import button (icon only) | `#tools-import-btn` | [R304], [R307], [R315], [M77] |

## Behavior
### Tool table management
- [R58] Opening [U36] while connected (Mill only, locked while {ProgramLocked}, [I1]) sends `$TT` (+
  `?`) ([C2]) and loads LocalFS `tools.json` ([C1], [R122]) to refresh {tools}. [U37] renders 15
  fixed slots (`T1`–`T15`) showing tool number, structured geometry properties when set (type,
  diameter, corner radius, tip/taper angle, flute length, flutes in active units — falling back to
  `$TT` text only for legacy slots without `tools.json` geometry, or muted `empty`), badges
  (`reference` on the dynamic master reference tool (`PROBE` slot else `T1`, [R283]), `probe` on
  `PROBE` slots, `loaded` on `{modal}.tool`, `in program` or warning `in program · not measured`
  when {loadedProgram} requires the slot to be measured ([R42]) and it is unmeasured, `unmeasured`
  on defined unmeasured slots ([R298]), and `check offset` when [R297] detects an offset/geometry
  mismatch), and Z offset
  (`—` if unmeasured, `0.00`/`0.000` on the reference tool, signed `+/-` in active units on other
  slots).
  Timing: fetched on connection and every connected Tools tab selection (re-selecting [U36] also
  re-requests `$G` if fresh modal state has not arrived yet); offline see [R266].
  Order: `[TOOLS:...]` and `[TOOL:...]` WebSocket lines (including FluidNC's double-bracketed
  `[TOOLS:...]]` / `[TOOL:...]]`, [C2]) update {tools} in order and reconcile against `tools.json`
  ([R122]).
  Overlap: disabled while {ProgramLocked}.
  Failure: controller `error:` is logged; missing `tools.json` (404) is silently ignored; existing
  in-memory slots stay visible.
- [R59] Clicking an inactive row in [U37] while connected and {machineState} is `Idle` selects that
  slot and sends `T<n>` (+ `?`), `G43.1 Z<offset>` (+ `?`, in active `G20`/`G21` units — `0` for
  the master reference tool or any unmeasured slot, else slot `n`'s measured offset), and `$G` (+
  `?`) ([C1]); no `M6` is sent.
  Timing: three queued commands (`T<n>`, `G43.1 Z<offset>`, `$G`).
  Order: `T<n>` completes before `G43.1 Z<offset>`, which completes before `$G`.
  Overlap: ignored while not `Idle` or when clicking the already-loaded tool.
  Failure: controller `error:` is logged to {messagesLog}.
- [R60] The side-panel header displays `T<n>`, a read-only summary of the tool's structured
  properties (falling back to `$TT` text for legacy slots, or muted `empty`), and [U39]; tool names
  are not editable in the UI (internal firmware names are auto-generated from geometry, [R122]).
  Tapping [U39] prompts with a confirmation dialog; confirming removes `n` from
  `localStorage['touchnc.tools.measured']`, clears any `tools.json` geometry for slot `n`, and sends
  `$T<n>=--,0` ([C2]). Manual Z-offset editing is not provided; offsets are only set by measuring.
  Timing: queued command (+ `?`).
  Order: confirmation before `$T<n>=--,0`.
  Overlap: disabled while {ProgramLocked}.
  Failure: cancelling [U39] sends nothing; controller `error:` is logged.
- [R61] (removed 2026-12-22: tool table is global)
- [R122] Structured tool parameters for `T1`–`T15` (`type`, `diameterMm`, `fluteLengthMm`,
  `shankDiameterMm`, `cornerRadiusMm`, `flutes`, `tipAngleDeg`, `taperAngleDeg`, `material`,
  `stickoutMm`, `holderId`) are stored in LocalFS `tools.json` ([C1]) alongside each slot's saved
  `$TT` name, while FluidNC `$TT` remains authoritative for slot names and measured Z offsets. On
  load or `[TOOLS:]`/`[TOOL:]` updates, TouchNC attaches `tools.json` parameters to slot `n` only
  when the saved name matches `$TT` (otherwise clearing stale geometry and falling back to name
  parsing). On [U36], `#tools-side` offers `Measure` (default) and `Geometry` ([U70]) sub-tabs:
  editing geometry saves `tools.json`, auto-generates a concise firmware-safe internal `$TT` name
  (sanitizing `[,;&#]` to spaces and truncating to 31 characters), and when that internal name
  changes sends `$T<n>=<autoName>,<offset>` ([C2]) while preserving the slot's measured Z offset
  (and works on empty slots).
  Timing: async HTTP `GET /tools.json` on startup/refresh; `POST /files` and queued `$T<n>=` on
  geometry edit.
  Order: `$TT` name reconciliation prevents stale geometry from pairing with a renamed slot; stale
  `[TOOL:]` echoes from earlier in-flight geometry writes do not overwrite newer edits.
  Overlap: disabled while {ProgramLocked}; lengths display in active units (`mm`/`in`) and store in
  mm.
  Failure: a missing `tools.json` is ignored silently; write failures warn in {messagesLog}.
  - [E60] ([R122]): editing `T2` (`6mm endmill`, offset `-3.10 mm`) in [U70] to `Type=WOODRUFF`,
    `Diameter=12`, `Flute length=4`, `Shank diameter=6` (the Type also fills `4` flutes, [R292])
    writes `tools.json` with `T2`'s geometry, auto-generates internal firmware name
    `12mm woodruff 4mm 4FL`, and sends `$T2=12mm woodruff 4mm 4FL,-3.1` without altering `-3.10 mm`
    (showing `Woodruff · Ø12 · ↕4 · 4FL` in [U37] and the side header); if the controller later reports `[TOOLS:2,3mm drill,0]`, `T2`'s stale
    Woodruff geometry is dropped.
- [R223] Tool table cache: once the controller's tool table (`[TOOLS:]`) or `tools.json` has been
  read in this page session, every change to {tools} is written to
  `localStorage['touchnc.tools.cache']` (slot names, Z offsets and structured parameters). On page
  load {tools} starts from that cache (empty slots without one), so the CAM tab sees the last known
  table offline ([R224]). While not connected [R266] overlays local edits on this read-only
  snapshot: no `$TT` refresh is attempted and the CAM Assistant's tool-table writes fail with
  `FluidNC is offline: the tool table is read-only.`
  Timing: synchronous cache write on every {tools} change; read once at page load.
  Order: controller reads replace the cached values as they arrive ([R58], [R122]); a draft sync
  requires a verified baseline, matching controller URL and fresh table, parameters and status.
  Overlap: n/a.
  Failure: unreadable or missing cache leaves all slots empty.
  - [E173] ([R223]): `[TOOLS:1,6mm flat,0;2,3mm ball,-2.5]` read, then the page reloads with no
    controller → {tools} shows `T1 6mm flat` and `T2 3mm ball` (`-2.50`) and the CAM Assistant's
    `get_tool_table` returns them without a controller request.
- [R266] Offline on a mill, [U36] stays available alongside CAM and Preferences, including when the
  connection drops on Tools ([R220]). Open `Geometry`; selecting a row only selects it for editing,
  never loads a tool. Hide stale live positions and loaded-tool indicators. Disable probing, manual
  measurement, zeroing, jogging, offset changes and all machine commands, including shortcuts.
  Timing: immediately on disconnect; restore machine actions only after fresh controller state and
  tool data arrive, subject to the normal locks ([I1], [I4]).
  Order: use the last known table ([R223]) or empty slots. Save offline tool and holder edits,
  including confirmed `Clear`, as a separate local draft used by offline CAM. Do not change measured
  offsets, the reference Z or the controller snapshot. On reconnect, read the live table first.
  Automatically sync nonconflicting edits to the same controller only when idle, without a
  confirmation prompt. Never send cached offsets or re-zero the machine. Warn once for affected
  measured tools if the cutter is replaced, cleared or its geometry changes, or if stickout, holder
  assignment or the mounted holder's dimensions change. For reference tool `T1`, include all
  dependent offsets ([R64]). Material, flute count, holder name or finish alone do not trigger a Z
  warning. On sync, mark affected lengths unmeasured and warn once ([M60]); stale nonzero offsets
  cannot restore measured status, including after a refresh or reload. Re-measure an invalidated
  `T1` before measuring dependent tools (`Measure T1 first` on the disabled button). [I5] applies
  until remeasurement succeeds.
  Overlap: no tool refresh or controller write from offline actions; never queue or replay machine
  commands. The CAM assistant retains its read-only offline access ([R223]).
  Failure: warn if local saving fails. Keep conflicts and failed writes pending, including when the
  controller or original table cannot be verified. Never overwrite a conflicting live edit.
  - [E221] ([R266]): offline, select `T3`, set a 6 mm end mill and assign an ER32 holder. After an
    offline reload CAM sees the edit. No `T3`, `$TT`, `$T3=`, probe, zero or file write goes to
    FluidNC. Reconnecting to the unchanged, idle controller syncs the edit without loading `T3`.
    Changing measured `T3`'s stickout warns to recheck its Z; editing only its material does not.
  - [E222] ([R266], [I5]): after an offline `T1` holder change, measured `T1` and `T2` both need
    measurement even if FluidNC still reports a nonzero `T2` offset. Measuring `T1` restores only
    `T1`; a program using both cannot start until `T2` is measured again.
- [R258] Tool holder library: one editable list of revolved holder profiles in LocalFS `tools.json`
  (`holders` array, cached in `touchnc.tools.cache` per [R223]), seeded ([R286]) with default CAT40
  profiles (`ER11`, `ER16`, `ER16-mini`, `ER20`, `ER25`, `ER32`, `TG100`, `Weldon 1/4"`,
  `Weldon 3/8"`, `Weldon 1/2"`, `Weldon 3/4"`, `Drill chuck 10mm`, `Drill chuck 13mm`, each topped
  with the ASME B5.50 CAT40 Ø63.5 mm V-flange, 60° ATC groove down to Ø56.25 mm and Ø44.45 mm gauge
  neck). Every holder, defaults included, can be renamed, edited, duplicated and deleted. Each
  holder is stored as a flat, non-empty stack of axisymmetric segments (`heightMm`,
  `bottomDiameterMm`, `topDiameterMm`, optional visual `finish`: `nut` (shown `Black nut`) | `steel-nut` (`Steel nut`) |
  `steel` | `dark` | `knurled`), ordered bottom-up from the holder nose ([U89] edits them flange-down, [R290]). When a
  holder ends with a standard flange
  ([R287]) after at least one body segment, [U89] splits it out into the `Spindle mount` selector
  (`#tool-holder-flange`: `None`, `CAT40`, `BT40`, `CAT30`, `BT30`) and recombines it on save; new
  holders start with two body segments and `CAT40`.
  - [E210] ([R258]): `ER32` has a `Ø50 × 22.5 mm` `nut` segment at its nose and ends with the Ø63.5
    mm CAT40 V-flange and Ø44.45 mm gauge neck; creating a `TTS 3/8" Weldon` holder saves it to
    `tools.json` alongside tools and survives reload.
- [R259] Each tool slot (`T1`–`T15`, [R122]) may specify `stickoutMm` (distance from tool tip to
  holder nose, `> 0` and `>= fluteLengthMm` when both are set) and `holderId` (any holder of the
  [R258] library; an ID not in the library means no holder). On [U36], `#tools-preview` renders a
  live, full-height interactive 3D preview (orbit/zoom, no segment selection; like [U89]'s preview
  it opens in a 3/4 view from slightly below, so the tool end tilts toward the viewer) of the
  selected tool's cutter geometry and assigned holder (including its flange when present) at exact
  `stickoutMm`, rendering the standalone cutter when no holder is assigned, showing a muted
  `Empty slot` placeholder for empty slots, updating immediately on tool selection, geometry, or
  holder edits, and degrading cleanly without WebGL. Whenever `stickoutMm` is configured on a
  non-empty slot, `#tools-preview` overlays a live SVG CAD dimension callout
  (`#tools-preview-dimension`, `#tools-preview-length`) spanning the spindle nose (gauge line, or
  collet nose without a resolved holder) to the tool tip — total length
  `holderTotalHeight + stickoutMm` (including any spindle flange, [R287]) with a resolved holder, or
  `stickoutMm` without one, formatted in active units (`mm` to 2 decimals in `G21`, `"` to 3
  decimals in `G20`), re-projecting on every camera orbit, zoom, pan and resize, and updating live
  on stickout, holder and `G20`/`G21` unit changes; the overlay stays hidden when `stickoutMm` is
  unset, the slot is empty, or in [U89]. [U70] edits `Stickout` and `Holder` (one flat list of
  library holders) and opens [U89]: one flat holder list (no predefined/custom sections or read-only
  holders; both lists sorted alphabetically by name, natural and case-insensitive; icon-only actions
  in two rows above the holder list: camera `Photo`, phone `Phone` (Electron) and `+` new, then copy
  `Duplicate` and trash `Delete` (red), each with its action as the tooltip; no `Library` label) to
  create, duplicate, rename and delete any holder, choose its spindle flange ([R287]), and edit body
  segments via a side-by-side interactive 3D revolved preview (rendering the selected tool's actual
  cutter shape, dimensions and stickout mounted in the holder, with orbit/zoom, click-to-select
  segments, cyan highlight, preserved camera during edits, and a clickable 2D SVG fallback when
  WebGL is unavailable; full height, no dimensions caption, no border) beside a right column of
  inline-labelled rows like the Settings tab: `Name`, `Spindle mount`, numbered body-segment pills
  synced with preview selection and the segment inspector ([R290], [R291]); no divider line between
  the holder list and the detail area. Holder edits save automatically to `tools.json` (no `Save`
  button), and deleting a holder clears `holderId` on slots using it ([R286]).
  - [E211] ([R259]): setting `T1` (`Ø6.35`, `FL=19`) to `Stickout=25`, `Holder=ER16` saves both to
    `tools.json` without changing the measured Z offset; `Stickout=15` (`< FL`) is rejected.
  - [E282] ([R259]): `T2` with `ER32` (CAT40, `79.6` mm) and `Stickout=33.4` shows `113.00 mm` in
    `#tools-preview-length` in `G21` and `4.449"` in `G20`; clearing its holder shows `33.40 mm`;
    clearing `Stickout` or selecting an empty slot hides `#tools-preview-dimension`.
- [R292] Type defaults: picking a `Type` in [U70] fills each field it shows for that type that is
  unset (all of them on an empty slot) from `TOOL_TYPE_DEFAULTS` (benchtop mm values; Ø, flutes and
  material as in [R270]'s default tool set) plus a holder ([R293]), never overwriting set or
  `$TT`-parsed values or touching hidden fields. With Ø set, shank, flute length, corner R and
  stickout scale by Ø / default Ø (not tapered or `PROBE`; shank ≥ 3.175 mm), keeping stickout ≥
  flute + 5 mm and corner R < Ø/2. Clearing the Type fills nothing.
  Timing: one geometry write per Type change; the `$TT` name is regenerated ([R122]).
  Order: defaults are computed from the slot's current fields before the write.
  Overlap: ignored while {ProgramLocked}.
  Failure: n/a; defaults always pass [R122] and [R259] validation.
  - [E269] ([R292], [R293]): picking `Drill` on empty `T8` with the default library sets `Ø6.35`,
    shank `6.35`, flute length `38`, `2` flutes, tip `118°`, stickout `45`, `HSS` and holder
    `Drill chuck 10mm`, named `6.35mm drill 118deg 2FL`; picking `Flat endmill` on a slot with only
    `Ø12` set adds shank `12`, flute length `35.91`, `3` flutes, stickout `47.24`, `Carbide` and
    holder `ER20`; picking `Bullnose` on that flat endmill then adds only corner R `0.94`.
- [R293] Default holder: [R292] fills an unset `Holder` with the [R258] library holder whose
  capacity, read from its name (`ER<n>` / `TG<n>` collet ranges, `Weldon <size>` and shell-mill
  arbor bores, `Drill chuck <size>`), fits the shank. Drill, spot drill and tap try drill chucks
  then collets; face mill only a shell-mill holder; probe none; other types collets then Weldon.
  The smallest fitting capacity wins; a holder of unknown or unfitting capacity is never picked.
- [R290] Holder segment editor: [U89] lists body segments flange-down (pill `1` under the flange,
  or at the holder top with `None`; the last pill is the nose; the preview highlights the selected
  one) with `Bottom (from flange)` (flange face to bottom end, active units; `Bottom (from top)` with flange `None`), `Top Ø` (flange end), `Bottom Ø`,
  `Finish` (no length hint). Changing one `Bottom (from flange)` keeps all
  other distances (only it and the segment below change length); storage stays [R258].
  Overlap: a value that overruns neighbours absorbs them: moved down, every segment below whose
  bottom is not deeper than the new value is removed and the next remaining segment keeps its
  bottom (so it shrinks; with none left the edited segment becomes the nose and the holder gets
  longer); moved up, every segment above whose bottom is not shallower is removed. The edited
  segment stays selected.
  Failure: a value `<= 0` is rejected with [M69] in `#tool-holder-error`, keeping the old value.
  - [E265] ([R290]): `ER32` (CAT40) shows pills `1`–`4` with `Bottom (from flange)` 25, 31, 38, 60.5 mm;
    pill `1` is the Ø54 × 25 mm steel body under the flange, pill `4` the Ø50 × 22.5 mm nut, and
    selecting pill `4` highlights the nose segment in the preview.
  - [E266] ([R290], [M69]): on `ER32`, setting pill `2`'s `Bottom (from flange)` to 35 mm gives lengths 25 /
    10 / 3 / 22.5 mm with the others still at 25, 38, 60.5 mm; `0` shows `Segment 2: Bottom must be
    more than 0 mm.` and nothing changes.
  - [E270] ([R290]): on `ER32`, setting pill `2`'s bottom to 40 mm removes the 38 mm ring (pill `3`)
    and the nut keeps its 60.5 mm bottom, now 20.5 mm long; pills are 25, 40, 60.5 mm.
- [R291] Segment add/remove: two icon buttons flowing right after the last segment pill (larger,
  touch-sized; pills and buttons wrap together): `+ Add` (plus icon) appends a 10 mm `steel` segment below the nose segment (both
  Ø = the nose's bottom Ø) and selects it. `Remove` (trash icon) deletes the selected segment; every other segment
  keeps its `Bottom (from flange)`, so the segment below grows up to the bottom of the one above and the total
  height is unchanged, unless the nose segment is removed. The last segment cannot be removed.
  - [E267] ([R291]): on `ER32`, removing pill `2` leaves `Bottom (from flange)` 25, 38, 60.5 mm (the relief
    groove now 13 mm long); removing the nose then leaves 25, 38 mm; `+ Add` then appends a Ø44 ×
    10 mm segment with `Bottom (from flange)` 48 mm.
- [R286] Holder library seeding: while `tools.json` has never saved a library (no file, or `version`
  < 2, also for older caches and offline drafts), the library is the [R258] defaults (same IDs,
  names and segments) followed by older custom holders (a saved holder replaces a default with its
  ID). Every save writes `version: 2` with the full `holders` array, even when empty, so deleted
  defaults never return. Deleting a holder clears `holderId` on slots using it; an unknown
  `holderId` means no holder in previews, simulation, CAM and G-code fallback.
  - [E255] ([R286]): seeding with saved `TTS` and `My ER16` (ID `er16`) gives the 12 other defaults
    in order, then `TTS`, then `My ER16`.
  - [E256] ([R286]): a `version: 1` `tools.json` with custom `TTS` loads as the 13 defaults then
    `TTS`; after deleting `ER11` and editing `ER16`, reloading from `tools.json` or the cache shows
    no `ER11` and the edited `ER16`; deleting every holder saves `holders: []` and reloads empty.
  - [E257] ([R286], [R259]): deleting `ER32` while `T1` and `T2` use it clears both `holderId`s; a
    pocket whose tool references deleted holder `deleted-holder` at `15 mm` stickout generates as if
    no holder were assigned.
  - [E258] ([R286], [U89]): [U89] lists the 13 defaults then user holders in one list without
    section headers; selecting any holder shows an editable name, `Duplicate`, `Delete`,
    `Spindle mount` and editable segment fields; editing `ER16` saves it under ID `er16`.
- [R294] Holder export: `Export` writes the whole library to Dropbox `/TouchNC/holders.json` from
  the API root ([C8], [D19]), replacing an earlier export, as
  `{version: 1, exportedAt: <ISO time>, holders: [{id, name, style, segments}]}` with stored
  segments as in `tools.json` (flange stacks included), and shows [M70] in `#tool-holder-notice` and
  the log.
  Timing: one upload, no retry; a failure needs another tap.
  Order: a pending rename is saved to the library before it is read.
  Overlap: one Dropbox transfer at a time ([R296]).
  Failure: an upload error shows [M70] `Cannot export holders to Dropbox: <reason>` in
  `#tool-holder-error`.
  - [E271] ([R294], [M70]): with the 13 defaults, `Export` uploads `/TouchNC/holders.json` in
    `overwrite` mode with `version: 1` and 13 holders (`er16` with its stored segments) and shows
    `Exported 13 holders to Dropbox`.
- [R295] Holder import: `Import` downloads `/TouchNC/holders.json`, sanitizes every holder like
  `tools.json` (legacy flange stacks migrate, [R287]) and asks to confirm with the counts; `Import`
  then merges in one `tools.json` write (or offline draft): a holder with an existing ID replaces
  it, others are added, none is deleted, and slots keep their `holderId`. The selection stays when
  it still exists. Shows [M70]; `Cancel` changes nothing.
  Timing: one download, no retry; nothing changes until `Import` is confirmed.
  Order: a pending rename is saved first, so imported holders win over it.
  Overlap: one transfer at a time ([R296]); locking or closing before `Import` drops the import.
  Failure: a missing file, invalid JSON, another `version`, an invalid or repeated holder, or no
  holders shows [M70] in `#tool-holder-error` and changes nothing.
  - [E272] ([R295], [M70]): a file with edited `er16` and new `my-shrink` asks `Import 2 holders from
    Dropbox? 1 will replace existing holders with the same ID.`; `Import` gives 14 holders with the
    edited `er16` (`T1` still uses `er16`) and shows `Imported 2 holders (1 replaced)`.
  - [E273] ([R295], [M70]): no file shows `No holders.json in Dropbox — export first`; text `{` or
    a holder without segments shows `Invalid holders.json: …`; the library stays as it was.
- [R296] Holder sync buttons: `Export` (upload icon) and `Import` (download icon) follow `Duplicate`
  and `Delete` in the second row of [U89]'s list actions. Both are disabled while Dropbox is not
  connected ([R174], tooltip `Connect Dropbox in Preferences`), while tool editing is locked
  ([R61.1]) or while either transfer runs; the running one pulses with tooltip `Exporting…` or
  `Importing…`.
  - [E274] ([R296]): not connected: both disabled with tooltip `Connect Dropbox in Preferences`;
    connected and `Run`: both disabled; during an export both are disabled and `Export` pulses.
- [R304] Tool table export: [U95] (icon-only upload button, tooltip `Export tool table to Dropbox`,
  right of [U96] and just left of `Holders`; both square, as tall as `Holders`) asks to confirm
  `Export <n> tools to Dropbox? This replaces /TouchNC/tools.json.` (`tool` when `<n>` is 1, `<n>` =
  non-empty slots; `Cancel` / `Export`); `Export` then writes the current tool table to Dropbox
  `/TouchNC/tools.json` from the API root ([C8], [D19]), replacing an earlier export, as UTF-8 JSON
  with 2-space indent:
  `{version: 1, exportedAt: <ISO time>, units: "mm", referenceTool: <n>, referenceZ?, tools: [...],`
  `holders: [...]}`. `referenceTool` is the master reference slot ([R283]); `referenceZ` its stored
  machine Z in mm ([R63]), only while it is measured (read only by [R315]); `tools` lists all `T1`–`T15` as
  `{number, name, offsetMm, measured, ...}` (empty slots with `name: "--"`), `offsetMm` the slot's
  stored Z offset in mm even under `G20`, `measured` as in [R298], followed by the slot's stored
  [R122] parameters (only those set); `holders` holds only the library holders ([R258]) referenced
  by a slot's `holderId`, as `{id, name, style, segments}` like [R294]. Offline the export uses the
  table the Tools tab shows: the cached snapshot ([R223]) with offline draft edits ([R266]). It writes
  nothing to the controller or LocalFS and shows [M76] in {messagesLog}.
  Timing: one upload, no retry; a failure needs another tap.
  Order: the table is read when `Export` is confirmed; later edits are not in this upload.
  Overlap: [U95] and [U96] are disabled (tooltip `Connect Dropbox in Preferences`) while Dropbox is
  not connected ([R174]), disabled while tool editing is locked ([R61.1], {ProgramLocked}) and both
  disabled while either transfer runs; the running one pulses with tooltip `Exporting…` or
  `Importing…`.
  Failure: `Cancel` uploads nothing; an upload error logs [M76]
  `Cannot export tools to Dropbox: <reason>` (error).
  - [E292] ([R304], [M76]): in `G20` with `T1` (`6mm flat`, measured reference) and `T2`
    (`3mm ball`, offset `-2.5 mm`, measured, holder `er16`) and the rest empty, a confirmed `Export`
    uploads `/TouchNC/tools.json` in `overwrite` mode with `units: "mm"`, `referenceTool: 1`, 15 slots
    (`T3` as `{number: 3, name: "--", offsetMm: 0, measured: false}`), `T2` `offsetMm: -2.5`,
    `holders` with only `er16`, logs `Exported 2 tools to Dropbox`, and sends no command to
    FluidNC; disconnected from Dropbox both buttons are disabled; in `Run` both are disabled.
  - [E295] ([R304], [U95]): tapping [U95] with 2 tools shows
    `Export 2 tools to Dropbox? This replaces /TouchNC/tools.json.`; `Cancel` uploads nothing;
    `Export` uploads and, while uploading, [U95] pulses and [U96] is disabled too.
- [R307] Tool table import: [U96] (icon-only download button, tooltip
  `Import tool table from Dropbox`, just left of [U95]) first downloads `/TouchNC/tools.json` ([C8])
  and validates it: `version: 1`, a `tools` array of slots `1`–`15` (each once) with names of at most
  31 characters without `,;&#` or control characters and valid [R122] parameters (at most one
  `PROBE`), and an optional `holders` array sanitized like [R295]; `offsetMm`, `measured` and
  `referenceZ` are ignored (unknown keys too), except on the simulator ([R315]). It then asks to confirm (danger style) `Import <n> tools from Dropbox? This replaces T1–T15
  and marks every tool length unmeasured — measure the reference tool, then each tool, before
  running.` (`<n>` = defined slots; `Cancel` / `Import`). `Import` replaces all 15 slots' names and
  [R122] parameters (slots not in the file become empty; a geometry-only slot is named from its
  geometry) and merges the file's holders into the library by [R295] rules (same ID replaces, others
  added, none deleted) in one `tools.json` write. Imported Z offsets are never applied: every slot is
  written `$T<n>=<name>,0` ([C2]), the measured set and the reference Z are cleared and every defined
  slot is marked unmeasured (reference first, [R283]), so [R42]/[R298] block runs until each is
  measured again; connected, `G43.1 Z0` follows the slot writes so no stale active TLO remains
  ([R300]). Offline the import is an offline draft ([R266]): no controller or LocalFS write until
  sync, which writes every replaced slot with offset `0`; lengths are still unmeasured. Shows [M77].
  Timing: one download, no retry; nothing changes until `Import` is confirmed.
  Order: download and validation before the confirmation; slot writes, `tools.json`, then `G43.1 Z0`.
  Overlap: disabled like [U95] ([R304]); locking or starting another transfer before `Import` drops
  the import.
  Failure: a missing file, invalid JSON or invalid content logs [M77] (error) and changes nothing;
  `Cancel` changes nothing; a table that is not ready logs
  `Cannot import tools from Dropbox: Tool table is not ready.`
  - [E296] ([R307], [M77]): with measured `T1` (reference, Z `-50`) and `T2` (`-2.5 mm`), importing a
    file with `T1` (`offsetMm: -3`) and geometry-only `T3` (`DRILL`, holder `my-shrink`, `offsetMm:
    12.5`) plus holder `my-shrink` sends `$T1=6mm flat,0`, `$T2=--,0`, `$T3=<auto name>,0`, the other
    slots `--,0`, then `G43.1 Z0`, writes `tools.json` once with `my-shrink` added and `er16` kept,
    clears the reference Z and marks `T1`, `T3` unmeasured (so `T1` must be measured first) and logs
    `Imported 2 tools from Dropbox — measure all tools before running`; `Cancel` changes nothing; text
    `{` logs `Invalid tools.json: not JSON` and asks nothing; offline the same import sends nothing
    until reconnected and then writes every slot with offset `0`.
- [R315] Simulator import: when [U96]'s import starts while connected and {firmware}`.simulator` is
  set ([C4]), [R307] asks instead (danger) `Import <n> tools from Dropbox into the simulator? This
  replaces T1–T15 including their Z offsets.` and `Import` also restores lengths: each defined
  non-reference slot measured in the file with a usable `offsetMm` (finite, at most 10,000 mm) is
  written `$T<n>=<name>,<offsetMm>` (active units, [C2]) and marked measured; the reference slot
  ([R283]) is written `0` and marked measured only when the file has a finite `referenceZ`, which
  becomes the stored reference Z ([R63]); every other slot is written `0` and stays unmeasured
  (reference first). `G43.1 Z<offset>` for the active tool then follows ([R300]; `0` for the
  reference, an unmeasured or no tool) and [M77] logs the simulator notice. Offline or without the
  marker, [R307] applies unchanged; `replaceTools` re-checks the marker, so imported lengths never
  reach a real controller.
  Timing: as [R307].
  Order: slot writes, `tools.json`, then `G43.1`.
  Overlap: as [R307]; if the target is no longer the simulator when `Import` is tapped, nothing
  changes.
  Failure: as [R307]; a lost simulator logs `Cannot import tools from Dropbox: Not connected to the
  simulator.` (error, [M77]).
  - [E308] ([R315], [M77]): on the simulator with `T2` active, a file with `referenceZ: -50`, `T1`
    (measured reference), `T2` (`-2.5`, measured) and `T3` (`12.5`, `measured: false`) shows the
    simulator dialog and sends `$T1=6mm flat,0`, `$T2=3mm ball,-2.5`, `$T3=drill,0`, `--,0` for the
    rest, then `G43.1 Z-2.5`; reference Z becomes `-50`, `T1`/`T2` are measured and `T3` is not;
    under `G20` `T2` is written `-0.09843`; without `referenceZ`, `T1` stays unmeasured and `T2`
    stays measured.
  - [E309] ([R315], [R307], [C4]): the same file with a real controller (no `simulator:yes`),
    offline, or with `simulator` only in the version string shows the [R307] danger dialog and writes
    every slot `,0` then `G43.1 Z0` (offline: nothing until sync), all lengths unmeasured.
- [R316] Export reminder: while Dropbox is connected and no transfer runs, [U95] shows a dot badge
  (theme `--accent`, the messages-badge look) and its tooltip appends ` — changes not exported yet`
  when the document [R304] would export, without `exportedAt` and with lengths rounded to 0.001 mm,
  hashes differently from the last successful export or import ([R307], [R315]) from this TouchNC,
  kept per controller address in `localStorage['touchnc.tools.exportedHash']`. With no record it
  shows if any slot is defined; it stays hidden while a connected table is still loading.
  Timing: re-evaluated on every tool table, connection or tab change.
  Order: an export records the uploaded document; an import records the table after the slot writes.
  Failure: a failed export or import keeps the badge; unreadable storage counts as no record.
  - [E310] ([R316], [U95]): after an export the badge is hidden; measuring `T2` or changing `T3`'s
    diameter shows it with tooltip `Export tool table to Dropbox — changes not exported yet`; another
    export or a successful import hides it; a different controller address keeps its own record.
- [R287] Spindle flange types: a holder's spindle mount is `CAT40`, `BT40`, `CAT30`, `BT30` or none,
  stored as that standard's trailing segments (tool-side land, 60° flank, groove bottom flat, 60°
  flank, spindle-side land, then the gauge neck up to the gauge line), so stickout, collision,
  simulation and legacy `HOLDER=` comments include it exactly. Dimensions follow ISO 7388-1 form U
  (= ASME B5.50 CAT) and ISO 7388-2 form J (= MAS 403 BT), in mm, CAT40 / CAT30 / BT40 / BT30:
  flange Ø 63.5 / 46.02 / 63 / 46; thickness 15.9 / 15.9 / 25 / 20; gauge line to spindle-side
  face 3.2 / 3.2 / 2 / 2, to tool-side face 19.1 / 19.1 / 27 / 22; groove bottom Ø 56.25 / 39.15 /
  53 / 38 with a 3.75 / 3.75 / 5 / 4 flat, centred 11.1 / 11.1 / 16.6 / 13.6 below the gauge line
  (CAT centred in the flange, BT nearer the tool). Two 16.1 mm drive slots 180° apart: CAT slots run
  through the flange with asymmetric floors 25.0 / 22.7 (CAT40) and 18.8 / 16.3 (CAT30) mm from the
  axis; BT slots are symmetric (floors 22.6 / 16.3 mm) and stop 21 / 17 mm from the spindle-side
  face with a full radius. The CAT orientation notch is a Ø9.52 × 0.4 mm round spot-face in the
  floor of the shallower slot, centred in the flange (not a rim notch); BT has none. Holders saved
  with the earlier approximate flange stacks (same total heights) are still recognized and migrate
  to these stacks on load (`tools.json`, `HOLDER=` comments). 3D previews render the flange
  parametrically with its groove, slots and notch, and `list_tool_holders` reports `flange`.
  - [E259] ([R287]): choosing `BT40` for a holder saves the 6 BT40 segments (Ø63 × 25 mm flange with
    a 60° groove down to Ø53, Ø44.45 × 2 mm neck), adding 27 mm to its height; its 3D preview shows
    slot floors at ±22.6 mm closed toward the tool and no notch, while `CAT40` shows through slots
    with floors at +25 / −22.7 mm and the spot-face in the +25 mm slot floor. A holder saved with the
    old CAT40 stack (lands 3.6 / 3.6 / 2 / 3.6 / 3.1 mm) loads with the standard stack.
  - [E260] ([R287], [R269]): a photo response named `ER16 collet chuck` (no flange given, `none` or
    `cat40: false`) whose top segments are a Ø63 stack 25 mm tall with a Ø56 groove plus a Ø44.45 ×
    2 mm neck yields `flange: BT40` and only the body segments; the same stack 15.9 mm tall yields
    `CAT40`; `flange: "bt-30"` yields `BT30`; name `BT40 ER16` without a flange field yields `BT40`.
- [R288] Top-bar holder access: the Mill `Tools` top bar shows [U92] `Holders` (holder icon and
  text, `50` px tall like the other top-bar buttons) just left of the `50 × 50` px `Fullscreen`
  button. Tapping it opens [U89] on the holder of the tool selected in the tool list (else the
  spindle tool), with that tool in the preview, like the `Holders…` button of the `Geometry`
  sub-tab, which stays. [U92] is disabled while tool editing is locked ([R61.1]).
  - [E261] ([R288]): with `T3` (`FLAT Ø6`, stickout `30`, holder `ER32`) selected, tapping `Holders`
    opens [U89] with `ER32` selected; in `Run` the button is disabled and tapping it opens nothing;
    back in `Idle` it is enabled again.
- [R269] Import holder from photo: `#tool-holder-from-photo` (`Photo`) in [U89] accepts a side photo
  (`.jpg`/`.jpeg`/`.png`/`.webp`/`.heic`/`.heif`), prepares it (macOS Electron `sips` HEIC-to-JPEG
  ≤1536 px via [C3] or browser ≤1536 px JPEG downscale, falling back to raw bytes), calls Gemini
  `v1/interactions` ([C5]) with `Gemini API Key` and `Gemini Model`, asks for the `flange` type
  ([R287]: markings, CAT slot-floor orientation notch and asymmetric slots vs symmetric thicker BT
  flange) and the body segments below it only, listed from the flange face down with each
  segment's `bottomFromFlangeMm` (`segmentOrder: "flange-down"`; older bottom-up `heightMm` answers
  are still accepted), converts them to stored order, calibrates against the flange, strips any
  returned flange segments (exact, or a stack near the flange Ø) into `flange` + body-only
  segments, and opens and auto-saves the new holder.
  Disabled while {ProgramLocked} ([R61.1]) or in flight (`Analyzing…`); closing [U89] aborts the
  request; missing API key or errors (key redacted per [R100]) show in `#tool-holder-error`.
  - [E229] ([R269]): in [U89], tapping `Photo` with no Gemini API key shows the preferences error
    without opening the file picker; with a key set, picking a side photo of a CAT40 ER16A holder
    sends the photo to `v1/interactions`, opens the new holder with `Spindle mount` `CAT40` and its
    body segments loaded in the preview and inspector, and automatically persists it to
    `tools.json`.
  - [E268] ([R269], [R290]): a flange-down answer with `bottomFromFlangeMm` 24 (Ø44.45→32), 29 (Ø24)
    and 47 mm (Ø28 nut) stores the same body as the bottom-up `heightMm` answer 18 / 5 / 24 mm; the
    [E260] BT40 stack listed top-down from the gauge line before those rows still yields `BT40`.
- [R285] Holder photo from a phone: in the Electron app only (absent in a browser),
  `#tool-holder-from-phone` (`Phone`, next to `Photo`) in [U89] starts the persistent LAN receiver
  [C9] and toggles `#tool-holder-phone-panel`, a borderless overlay over the dialog body ([P10])
  with the primary receiver URL (`http://<Bonjour name>.local:<port>/c/<token>`, or the LAN IP URL
  when macOS doesn't advertise the name, i.e. mDNSResponder `NoMulticastAdvertisements = 1` on
  managed Macs) as a QR code (byte
  mode, EC level `M`, versions 1–10, black on white with a 4-module quiet zone), that URL and the LAN
  IP fallback URL (`#tool-holder-phone-ip`, hidden when none) in small text, the hint and status of
  [M67], and one plain `Cancel` button (`#tool-holder-phone-cancel`) that hides the panel (the
  receiver keeps running) and is disabled once recognition of a received photo has started. Tapping
  `Phone` again, `Cancel`, closing [U89] or a received photo's import ending hides the panel. Each accepted photo becomes a `File` imported exactly as [R269];
  the panel, if shown, reads `Recognizing…`. `Phone` requires a Gemini API key
  like `Photo` ([M66]) and is disabled while {ProgramLocked} ([R61.1]) or a photo import is in
  flight.
  Timing: closing [U89] or {ProgramLocked} hides the panel but keeps the receiver ([R289]).
  Order: accepted photos are imported in arrival order through [R269].
  Overlap: `Phone` while the receiver runs shows the same QR code; overlapping photos are rejected
  as in [R289].
  Failure: no LAN IPv4 address or a failed start shows [M66] in `#tool-holder-error` and no panel;
  import errors behave as [R269].
  - [E252] ([R285]): on a Mac named `Petrus-Mac` at `192.168.1.23`, tapping `Phone` shows a version
    5 QR code for `http://Petrus-Mac.local:8765/c/<32 hex>`, the line
    `http://192.168.1.23:8765/c/<32 hex>`, `Waiting for photo…` and `Cancel`;
    the iPhone camera opens the page, `Take photo` uploads a JPEG, and TouchNC shows
    `Recognizing…`, hides the panel and opens the recognized custom holder as in
    [E229]. Tapping `Phone` twice shows and hides the panel.
  - [E253] ([R285]): in a browser (no Electron bridge) [U89] shows `Photo` and `+ New` only; in
    Electron, `Phone` is disabled while the machine is in `Run`, and entering `Run` with the panel
    open hides it while the receiver keeps running.
  - [E254] ([R285], [C9]): `GET /c/<other token>` → `404`; posting `text/plain` → `415`; a `25 MB`
    JPEG → `413` and nothing reaches TouchNC.
- [R289] Permanent phone link: the [R285] link stays valid across launches, so the user scans the
  QR code once, then uses a Safari bookmark or Home Screen icon ([C9]).
  Timing: the first `Phone` tap starts the receiver and turns on its auto-start; from then on it
  starts with TouchNC and runs until quit (no idle stop). Before the first use nothing listens.
  Order: photos may arrive at any time. With [U89] closed and no other dialog open, [U89] opens
  (modal over the current tab, which is not switched) and imports the photo through [R269]; the
  phone talks only to TouchNC, never to FluidNC.
  Overlap: a photo arriving while {ProgramLocked}, while a photo import is in flight, or while
  another dialog is open is rejected with `409` and the [M68] reason, which the phone page shows;
  nothing is imported.
  Failure: a photo arriving without a Gemini API key is rejected with `409` ([M68]) and opens [U89]
  showing [M66].
  - [E262] ([R289], [C9]): after using `Phone` once and restarting TouchNC, the bookmarked
    `http://Petrus-Mac.local:8765/c/<same token>` opens the page without tapping `Phone`; a fresh
    install listens on nothing until the first `Phone` tap; when port `8765` is taken, another free
    port is used and kept.
  - [E263] ([R289], [M68]): with [U89] closed on the `Manual` tab, a phone photo opens [U89] and
    the recognized holder appears; in `Run` the phone shows
    `TouchNC is running a program — try again later` and no dialog opens; a second photo during
    recognition shows `Still recognizing the previous photo`.
  - [E264] ([R285], [R289]): `Cancel` hides the panel while the bookmark keeps working; after a
    photo arrives, `Cancel` is disabled until recognition ends and the panel hides itself.
- [R283] Master 3D Touch Probe tool type (`PROBE`) and dynamic master reference tool: any single
  slot `T1`–`T15` may be configured as `type: PROBE` (`Probe` in [U70]); setting `PROBE` on another
  slot clears `PROBE` from the previous slot, and changing the reference tool invalidates previously
  measured lengths ([M60]). When a `PROBE` slot exists, it becomes the dynamic master reference tool
  (falling back to `T1` when none is configured), shows `reference` and `probe` badges in [U37],
  summarizes as `Ø<d>mm probe` / `Ø<d>" probe` (or `Probe`) without flutes, simplifies [U70] to
  `Type`, `Tip Ø`, `Shank Ø`, `Stickout` and `Holder` (hiding `Flutes`, `Flute len`, `Material`,
  `Corner R`, `Tip °`, `Taper °`), renders as a 3D touch probe (dark-anodized and silver body,
  tapered stainless stylus, ruby ball tip) in [U36] and [R261], and must be measured before any
  non-reference tool (`Measure T<ref> first` on [U41]).
  - [E246] ([R283], [R64]): configuring `T15` as `PROBE` (`Tip Ø = 2` mm) moves the `reference`
    badge from `T1` to `T15` alongside `probe`, summarizes `T15` as `Ø2mm probe`, hides `Flutes`,
    `Flute len` and `Material` in [U70], disables measuring `T2` (`Measure T15 first`) until `T15`
    is measured, and after measuring `T15` at `-40` mm sets `T15` offset `0`
    (`T15 measured: reference set`) and `T2` at `-35` mm to `+5.00` mm.
- [R297] Offset vs. geometry check: for measured non-reference `T<n>`, compare Z offset to
  `L(n) - L(ref)` (positive when longer, [R64]), where `L = holderTotalHeight + stickoutMm` (flange
  included, [R258]/[R287]) when both have resolved holders or `stickoutMm` when neither does; skip
  empty/invalidated `T<ref>`, missing stickout, mixed holder presence, or unresolved `holderId`. For
  `|measured - expected| > 3` mm, [U37] flags the row (amber tint/accent/offset, `check offset`
  `data-tag="offset-warn"`, [M71]) and [U36] shows `#tools-offset-warning` ([M71]) on `Measure`/`Geometry`, live online/offline and on `G20`/`G21`.
  - [E275] ([R297], [M71]): `T1` (`ER16` `70.1` mm + `25` mm stickout = `95.1` mm) is the reference
    and `T2` (`ER16` + `50` mm stickout = `120.1` mm, expected `+25.00 mm`) has measured offset
    `+28.00` mm (`+3.00` mm delta) → no warning; offset `+28.10` mm (`+3.10` mm delta) → [U37] flags
    `T2` with `check offset` and tooltip
    `Measured +28.10 mm vs expected +25.00 mm (off by +3.10 mm)`, and selecting `T2` shows
    `#tools-offset-warning`
    (`Offset +28.10 mm doesn't match geometry (expected +25.00 mm, off by +3.10 mm). Check tool, holder, stickout, or re-measure.`)
    on both `Measure` and `Geometry` sub-tabs; switching to `G20` reformats the values in `in` (3
    decimals); changing `T2` stickout to `53` mm clears the warning automatically.
  - [E276] ([R297]): with `T1` (`ER16` + `25` mm) and `T2` (`50` mm stickout, no holder, measured
    `-12.50` mm), no warning appears because only one tool has a holder; with `T15` as `PROBE` (bare
    `80` mm stickout) and `T2` (bare `55` mm stickout, expected `-25.00 mm`) measured at `-12.50`
    mm, `T2` is flagged (`off by +12.50 mm`).
- [R298] Unmeasured tool attention: for every defined (`!isEmpty`) unmeasured (`!isMeasured`) slot
  `T1`–`T15` (reference, `PROBE`, and cutters, online/offline), [U37] flags the row (amber tint,
  4 px left accent, amber `—`, `unmeasured` badge `data-tag="unmeasured"`, [M72]; tool names
  ellipsize before badges so tags never clip), skipping empty and measured slots. For a defined
  unmeasured selection, [U36]'s `Measure` tab shows `#tools-unmeasured-warning` ([M72]; hidden on
  [U70] `Geometry` and offline); both update live on measurement, invalidation, or reference change.
  - [E277] ([R298], [M72]): `T1` (`Reference endmill`, unmeasured reference), `T2` (`3mm drill`,
    `-12.50`), `T3` (empty), and `T4` (`ball <3>`, unmeasured) → [U37] flags `T1` and `T4` with
    `unmeasured` (tooltips `Reference tool length has not been measured` and `Tool length offset has
    not been measured`) while leaving `T2` and `T3` clean; on `Measure`, `T1` shows
    `Reference tool T1 is not measured. Measure T1 on the tool setter first.`, `T4` shows
    `T4 is not measured. Measure reference tool T1 first, then measure T4.`, and once `T1` is
    measured `T1` clears and `T4` shows
    `T4 is not measured. Measure T4 on the tool setter before running.`; switching to [U70]
    `Geometry` hides `#tools-unmeasured-warning` while keeping row highlights (online and offline).
- [R61.1] Otherwise: while {ProgramLocked}, [U37], [U39], [U70], [U89] and [U92] edits are disabled;
  clicking the already-loaded tool row or an inactive row while not `Idle` sends no `T<n>` command.

### Z tool-length measurement
- [R62] The side panel selects the measurement method (`Probe` or `Manual`, stored in {preferences}
  `type`) and edits mm-backed probe settings via the float numpad (requiring finite values `>= 0`):
  `Plate thickness` (`Offset`), and in `Probe` mode also `Probe feed` (`Feed`), `Max travel`
  (`Travel`) and `Retract` (`Retract`). [U41] (`Measure T<n>`) is enabled only when slot `n` is the
  currently loaded tool, connected and ready, with a valid reference when required by [R266], and
  {machineState} is `Idle` ([X1]).
- [R63] Measure is refused per [R360] (E-Stop/Fault active or `Alarm`; [U41] disabled with [M91] as
  tooltip). In `Probe` mode, tapping [U41] sends `G38.6 Z-<travel> F<feed> P<plate>` ([C2], see [Q1])
  with a client timeout of `clamp((|travel| / feed) * 60,000 + 15,000, 30,000, 300,000)` ms. On
  `[PRB:x,y,z:1]`, TouchNC records `z` via [R64] (sending `$T<n>=...` and `G43.1 Z<offset>`), for
  any non-reference tool also rewrites `G54` Z to `<plate>` (`G10 L20 P1 Z<plate>` via [R272] with
  the new `G43.1` active, permitted for tool measurement per [R300] and correcting FluidNC's
  `G38.6 ... P<plate>` omission of TLO), retracts with
  `$J=G91 G21 F1000 Z<retract>`, and logs [M12] or [M13]. On `[PRB:...:0]`, error, timeout, reset
  or disconnect, it cancels the probe, beeps, and opens an error alert ([M11]).
  Timing: dynamic timeout between 30,000 ms and 300,000 ms.
  Order: `G38.6` → `[PRB:]` → `$T<n>=...` → `G43.1 Z<offset>` → (non-reference tools: `G10 L20 P1 Z<plate>`) → retract `$J=G91 G21 F1000 Z<retract>`.
  Overlap: at most one active probe; reset/alarm/disconnect cancels it ([I4], [R7]).
  Failure: `[PRB:...:0]` shows `Probe failed`; timeout shows `Probe timed out` ([M11]).
  - [E21] ([R63]): `T1` loaded, `Probe` mode (`Travel=50`, `Feed=100`, `Plate=15`, `Retract=10`),
    controller returns `[PRB:0,0,-30.000:1]` → saves `T1` reference Z `-30.000` in `localStorage`,
    sends `$T1=<name>,0` and `G43.1 Z0`, retracts `Z10`, and logs `T1 measured: reference set`.
- [R64] In `Manual` mode, tapping [U41] (after [R361]) records current machine Z (`mpos[2]`) via
  this rule and,
  once recorded, sends `G10 L20 P1 Z<plate>` in active units ([C1], [R272], [R300]). For the master
  reference tool (`PROBE` slot when configured, else `T1`, [R283]), TouchNC saves `z` to
  `localStorage['touchnc.tools.referenceZ']`, updates slot `n`'s offset to `0`, marks it measured,
  sends `$T<n>=<name>,0` and `G43.1 Z0`, and logs [M12]; for any other slot `n`, it computes
  `offset = z - referenceZ`, updates slot `n`'s offset, marks `n` measured, sends
  `$T<n>=<name>,<offset>` followed by `G43.1 Z<offset>` in active units (3 decimals mm / 5 decimals
  in) ([C2], see [Q1], [Q4]), and logs [M13]. When slot `n` is invalidated (`unmeasured`, [R266]),
  recording, `G43.1` sync, and manual `G10 L20` wait for `$T<n>=...` to succeed.
  Timing: queued commands (+ `?`).
  Order: `$T<n>=...` → `G43.1 Z<offset>` (and `G10 L20 P1 Z<plate>` in manual mode, after recording).
  Overlap: disabled unless loaded and `Idle`.
  Failure: controller `error:` is logged to {messagesLog}; a failed `$T<n>=...` on an invalidated
  slot leaves it unmeasured and skips `G43.1` and `G10 L20`.
  - [E22] ([R64]): `T1` reference Z is `-30.000` mm, `T2` touches at `-25.500` mm → `T2` offset is
    `+4.500` mm; sends `$T2=<name>,4.5` and `G43.1 Z4.5`, and logs `T2 measured: +4.50`.
- [R361] Suspicious manual measurement: in `Manual` mode, when a non-reference tool `T<n>` would be
  recorded ([R64]) at a machine Z within `0.01` mm of the reference measurement (`referenceZ`) or of
  the previous tool measurement this session (another tool `T<m>`), TouchNC asks [M92] first:
  `Cancel` records and sends nothing; `Measure anyway` proceeds per [R64]. `Probe` mode never asks
  (the probe finds the surface).
  - [E373] ([R361], [M92]): `T1` (reference) measured at machine Z `-30.000`; `T2` loaded, Z not
    moved → tapping `Measure T2` asks `T2 is at the same height as T1 (Z -30.000). Did you move Z to
    touch off this tool? Its offset would be 0.000.`; `Cancel` sends nothing, `Measure anyway`
    sends `$T2=<name>,0` and `G43.1 Z0`. Measuring `T3` at the Z where `T2` was measured asks the
    same about `T2`; touching off at `-25.500` does not ask.
- [R65] Otherwise: negative or non-finite values entered for probe settings are rejected; clicking
  [U41] when the selected tool is not loaded or the machine is not `Idle` does nothing.

## Flows
### [F4] Measure two tools before running a multi-tool program
Goal: the operator measures `T1` (reference) and `T2` in the global tool table so a two-tool program
can run.
Start: TouchNC is in `Idle` with a two-tool program (`T1`, `T2`) loaded, `T1` and `T2` defined in
{tools}, and `Probe` mode selected.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Opens `Tools` tab | Refreshes {tools}; flags `T1`, `T2` as `in program · not measured` | [R58] |
| 2 | Loads `T1` and taps `Measure T1` | Runs `G38.6`, stores `T1` reference Z, retracts, marks `T1` measured | [R59], [R63], [R64] |
| 3 | Loads `T2` and taps `Measure T2` | Runs `G38.6`, computes `T2` offset relative to `T1`, sends `$T2=`, retracts | [R59], [R63], [R64] |
| 4 | Switches to `Program` and taps `Run` | Multi-tool guard passes; sends `$sd/run=` | [R41], [R42], [I5] |

End: both tools are measured and the multi-tool program runs safely.
