# Messages

## Messages
- [M1] (removed 2026-12-20: replaced by [M30])
- [M2] (removed 2026-12-20: replaced by [M30])
- [M3] `"Connecting…"` on every `#active-state` copy while not connected;
  `"Not connected to FluidNC"` title of the disabled machine tab buttons and the offline `SD Card`
  menu items. (status text and tooltip; [R220], [R224])
- [M4] `"Welcome to TouchNC!"` logged on startup. (info log; [R3])
- [M5] `"Pass commands starting with [ESP to SendGetHttp()."` (exception; [R8])
- [M6] `"Too many http requests, maximum 20 allowed."` (exception; [R8])
- [M7] `"No reply to <cmd>"` (command timeout error; [R8])
- [M8] `"Restart FluidNC"` confirmation dialog before `[ESP444]RESTART`. (confirm dialog; [R15],
  [R84])
- [M9] Active safety pin unlock warnings:
  - `"E-Stop is still active. Release E-Stop before unlocking."`
  - `"Fault pin is still active. Clear the fault before unlocking."`
  - `"Reset pin is still active. Release Reset before unlocking."` (warning log; [R29], [I3])
- [M10] `"Cannot run"` alert when a program has unmeasured tools (multi-tool programs, or any
  referenced tool — or active loaded tool for tool-less programs — and the reference probe when a
  touch probe is configured). (modal alert; [R42], [I5])
- [M11] Probe error alerts (`"Error"` title, accompanied by audio beep): `"Probe failed"`,
  `"Probe timed out"`, or controller error text. (modal alert; [R63])
- [M12] `"T<ref> measured: reference set"` (`T1` when no probe is configured, else the `PROBE` slot;
  info log; [R63], [R64], [R283])
- [M13] `"T<n> measured: +<offset>"` or `"T<n> measured: -<offset>"` (info log; [R63], [R64])
- [M14] `"Busy..."` alert when attempting to close the file dialog during an active upload. (modal
  alert; [R76], [R77])
- [M15] `"Cannot load preferences; using defaults instead."` (warning log; [R78])
- [M16] `"Set failed"` alert when saving preferences, `config.yaml`, or a Wi-Fi setting fails.
  (modal alert; [R79], [R84], [R88])
- [M17] `"T<n> shank hits the stock above its <FL> mm flute length"` (warning log; [R94])
- [M18] `"3D simulation does not show the undercut cut by T<n>"` (warning log; [R93])
- [M19] `"<file>: CAM plan in the file is unreadable; ignored."` (warning log; [R138])
- [M20] (removed 2026-12-22: replaced by [M62])
- [M21] (removed 2026-12-20: replaced by [M45])
- [M22] `"Cannot save CAM plan to <file>: <reason>"` (error log; [R140], [R141])
- [M24] `"<file> changed in Dropbox; CAM plan saved to <name>"` (warning log; [R176])
- [M27] (removed 2026-12-25)
- [M28] `"Starting from full stock: <setup> could not be simulated"` (`#step-sim-bar` tooltip,
  `#cam-setup-start` in the setup tab's header and `simulate_operations` warning; warning log on
  `Verify` and `Generate G-code`; [R190], [R206])
- [M29] `"Toolpath enters the vise jaws in <setup>"` (operation error of native generation, prefixed
  `<op>: ` in `Generate G-code`, `Verify` and agent results; [R208])
- [M25] Dropbox sign-in: `"Set the Dropbox App Key in Preferences first"` (warning log),
  `"Dropbox connected"` (info log), `"Cannot connect Dropbox: <reason>"` (error log). ([R174])
- [M23] (removed 2026-12-22: replaced by [M63])
- [M30] `"Cannot reach FluidNC at <url>; retrying every 2 s"` (warning log, once until `[ESP800]`
  succeeds; [R2])
- [M31] `"Preferences changed offline were not saved: touchnc.json changed on FluidNC"` (warning
  log; [R222])
- [M32] `"Cannot load preferences from FluidNC; using the cached copy."` (warning log; [R78])
- [M33] (removed 2026-12-22: replaced by [R116])
- [M34] `"<file> is loaded in Program; run it once FluidNC is connected"` (info log and CAM plan
  status; [R225])
- [M45] `"<file> changed on disk; CAM plan saved to <name>"` (warning log; [R243])
- [M46] `"<file>: CAM plan file is unreadable; ignored."` (warning log; [R242])
- [M47]
  `"[<setup> · ]Op <n> \"<name>\": <face|edge|entry face> #<id> not found in the updated model"` for
  an operation (`<n>` its number within its setup, [R108]; the `<setup> · ` prefix only when the
  plan has more than one setup) and
  `"<setup>: <up face|origin face|origin edge|clamp face> #<id> not found in the updated model"` for
  a setup. (warning log, operation `Review` row and setup editor; [R246])
- [M48] `"Model changed: <n> references re-matched, <k> need review"` (`1 reference`,
  `1 needs review` when singular). (info log, warning log when `<k>` is not `0`; [R247])
- [M49] `"<setup> has references to review: set them again before generating"` (`#step-generate`
  tooltip while disabled; [R246])
- [M50] `"Cannot edit face #<n>: <reason>"` (error log; the agent receives the same text as
  `{ error }`; [R250], [R251])
- [M51] `"<file> changed on disk; model edits saved to <name>"` (`changed in Dropbox` for a Dropbox
  file) (warning log; [R252])
- [M52] `"<file>: <k> model edits not applied: <reason>"` (`1 model edit`; reason of the first; a
  malformed block: `"<file>: model edits not applied: <reason>"`) (warning log; [R253])
- [M53] `"Model edits not applied: remove them before generating"` (`#step-generate` tooltip while
  disabled; [R253])
- [M54] `"Cannot save model edits to <file>: <reason>"` (error log; [R252])
- [M55] `"Tool holder enters the vise jaws in <setup>"` (operation error of native generation,
  prefixed `<op>: ` in `Generate G-code`, `Verify` and agent results; [R262])
- [M56] `"<tool> holder hits the stock above its <stickout> mm stickout"` (stock simulation warning
  with 2-decimal stickout and offending line numbers; [R262])
- [M57] `"Toolpath enters the chuck in <setup>"` (operation error of native generation, prefixed
  `<op>: ` in `Generate G-code`, `Verify` and agent results; [R208])
- [M58] `"Tool holder enters the chuck in <setup>"` (operation error of native generation, prefixed
  `<op>: ` in `Generate G-code`, `Verify` and agent results; [R262], [R208])
- [M59] `"Dictation failed: <reason>"` (error log, not an inline assistant alert; [R264])
- [M60] `"Tool lengths may have changed. Remeasure: <tools>."` (warning log listing affected
  measured slots, the reference tool first when the reference changed; [R266], [R283])
- [M61] `"Now using <destination>. Original cleanup incomplete: <reason>"` (warning log; [R267])
- [M62] `"Tool matching"` dialog (`#cam-tool-match-dialog`, [R139], [R268]): lists any partial-match
  geometry differences (`Model T<m> (<name>) → T<n> (<table name>): <diffs>`) and any unmatched
  model tools (`Model T<m> (<name> — <geometry>): no matching tool in the tool table`) with
  `Replace with T<c> (<table name>)` (when a compatible closest tool exists and not
  {ProgramLocked}), `Create in T<k>` (when a free slot exists and not {ProgramLocked}), `Tools`, and
  `Continue`.
- [M63] `"Create missing tools in the tool table before posting: <tools>"` (`#cam-plan-generate`
  tooltip while disabled due to unmatched tools; [R116], [R268])
- [M64] `"Cannot start spindle while touch probe T<n> is loaded"` (error log and disabled `#spindle`
  tooltip when attempting to start the spindle via `#spindle` or MDI with a probe tool loaded or
  selected; [R284], [I10])
- [M65] `"Cannot run"` alert
  (`"Cannot run: program commands spindle on (M<3|4>, line <line>) while touch probe T<n> is active."`)
  when `$sd/run=` is blocked by a probe spindle conflict. (modal alert and error log; [R42], [I10])
- [M66] Phone capture errors in `#tool-holder-error`:
  `"Add a Gemini API key in Preferences to import a holder from a photo."` (also for `Photo`),
  `"No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone."`, or
  `"Cannot start the phone receiver: <reason>"`. (error banner; [R285], [R269], [C9])
- [M67] Phone capture panel texts: hint
  `"Scan once with your iPhone camera, then bookmark the page or add it to the Home Screen — phone and this computer must be on the same Wi-Fi"`;
  status `"Waiting for photo…"`, then `"Recognizing…"`. (panel text; [R285])
- [M68] Phone photo rejections (HTTP `409` text shown on the phone page):
  `"TouchNC is running a program — try again later"`, `"Still recognizing the previous photo"`,
  `"Close the open dialog in TouchNC and try again"`, or
  `"Set the Gemini API key in TouchNC Preferences"`; `"TouchNC did not answer — try again"` (`503`).
  (phone page status; [R289], [C9])
- [M69] `"Segment <n>: Bottom must be more than 0 mm."` when a holder segment's
  `Bottom (from flange)` is set to `0` or less; overrunning neighbours absorbs them instead
  ([R290]). Saved drafts that don't stack report
  `"Segment <n>: Bottom must be more than <min> and less than <max>."` (` and less than <max>`
  omitted for the nose; active units). (error banner `#tool-holder-error`; [R290])
- [M70] (removed 2026-12-26: replaced by [M76])
- [M71] Tool offset vs. geometry consistency warning ([R297]): row badge (`data-tag="offset-warn"`)
  text `"check offset"` with tooltip `"Measured <measured> vs expected <expected> (off by <delta>)"`
  and `#tools-offset-warning` banner
  `"Offset <measured> doesn't match geometry (expected <expected>, off by <delta>). Check tool, holder, stickout, or re-measure."`
  (signed values in active units: `mm` to 2 decimals or `in` to 3 decimals).
- [M72] Unmeasured tool attention ([R298]): row badge (`data-tag="unmeasured"`) text `"unmeasured"`
  with tooltip `"Reference tool length has not been measured"` (reference slot) or
  `"Tool length offset has not been measured"` (non-reference slot), and `#tools-unmeasured-warning`
  Measure-tab banner
  `"Reference tool T<ref> is not measured. Measure T<ref> on the tool setter first."` (when
  `n == ref`), `"T<n> is not measured. Measure reference tool T<ref> first, then measure T<n>."`
  (when `n != ref` and reference is unmeasured or required), or
  `"T<n> is not measured. Measure T<n> on the tool setter before running."` (when `n != ref` and
  reference is measured).
- [M73] `"Cannot run"` alert and error log when a program tool (or active loaded tool for a
  tool-less program) has an offset vs. geometry mismatch ([R42], [R297]): single tool
  `"T<n> offset (<measured>) doesn't match geometry (expected <expected>). Check tool, holder, stickout, or re-measure on the Tools page first."`;
  multiple tools
  `"Tool offsets don't match geometry:\n• T<n>: <measured> (expected <expected>)\n…\nCheck tool, holder, stickout, or re-measure on the Tools page first."`
  (signed values in active units: `mm` to 2 decimals or `in` to 3 decimals).
- [M74] `"Work zero not probed"` danger confirm dialog
  (`"Work zero (<axes>) has not been probed with Measure since the last run.\nForce run anyway?"`,
  where `<axes>` lists the unprobed axes from `X`, `Y`, `Z` joined by `", "`) with `Cancel` /
  `Force run`. (confirm dialog; [R42], [R299])
- [M75] `"Cannot zero Z"` alert and error log when attempting to set work Z while a non-reference
  tool `T<n>` is selected and tools or a probe are measured:
  `"Cannot zero Z with T<n> selected. Load reference tool T<ref> to zero Z."`. (modal alert and
  error log; [R300])
- [M76] Tool table Dropbox export: confirmation `Export tool table`
  `"Export <n> tools and <m> holders to Dropbox? This replaces /TouchNC/tools.json."` (`Cancel` /
  `Export`), notice `"Exported <n> tools and <m> holders to Dropbox"` (`tool`/`holder` when a count
  is 1; `<n>` = non-empty slots, `<m>` = library holders; info log) and error
  `"Cannot export tools to Dropbox: <reason>"` (error log). ([R304])
- [M77] Tool table Dropbox import: confirmation `Import tool table` (danger)
  `"Import <n> tools and <m> holders from Dropbox? This replaces T1–T15, merges the holders into the library and marks every tool length unmeasured — measure the reference tool, then each tool, before running."`
  (`Cancel` / `Import`), notice
  `"Imported <n> tools and <m> holders from Dropbox — measure all tools before running"`
  (`tool`/`holder` when a count is 1; `<m>` = file holders; info log); on the simulator ([R315])
  confirmation
  `"Import <n> tools and <m> holders from Dropbox into the simulator? This replaces T1–T15 including their Z offsets and merges the holders into the library."`
  and notice
  `"Imported <n> tools and <m> holders from Dropbox into the simulator, including Z offsets"`;
  errors `"Cannot import tools from Dropbox: <reason>"` (including
  `Not connected to the simulator.`), `"No tools.json in Dropbox — export first"` and
  `"Invalid tools.json: <not JSON | expected {version: 1 or 2, tools: [...]} | tool <i> is invalid | duplicate tool T<n> | T<n> has an invalid name | T<n> has an invalid <field> | more than one PROBE tool | holder <i> is invalid | duplicate holder ID <id> | T<n> uses unknown holder <id>>"`
  (error log). ([R307], [R315])
- [M78] Fixture library storage warnings (warning log):
  `"Ignored invalid fixture <i> in fixtures.json"` (`<i>` 1-based; also for the cache,
  `in the fixture cache`) and `"Cannot save fixtures.json: <reason>"` and
  `"Cannot read fixtures.json: <reason>"` (not JSON or no `fixtures` list; the library is kept).
  ([R308])
- [M79] Fixture editor errors (`#fixture-error`; [R309]): `"Enter a fixture name."`,
  `"<Label> must be more than <min>."` and `"<Label> must be less than <max>."` (`<min>`/`<max>` in
  active units, e.g. `0 mm`): any size not a number or `<= 0` (min `0`; `Jaw height`/`Jaw depth` of
  a chuck accept empty or `0` as `Auto`); vise `Body height` not more than `Jaw height`,
  `Body length` not more than `Max opening + 2 × Jaw thickness + 30 mm`, `Flange width` not more
  than `Body width`, `Flange height` not less than `max(20 mm, Body height − Jaw height)`; chuck
  `Jaw width` not less than `Body Ø`, `Jaw depth` not less than `Body Ø / 2`.
- [M80] Fixture Dropbox sync ([R310], [R311]): confirmations `Export fixtures`
  `"Export <n> fixtures to Dropbox? This replaces /TouchNC/fixtures.json."` (`Cancel` / `Export`)
  and `Import fixtures`
  `"Import <n> fixtures from Dropbox? <k> will replace existing fixtures with the same ID."` (second
  sentence only when `<k>` > 0; `Cancel` / `Import`); notices `"Exported <n> fixtures to Dropbox"`
  and `"Imported <n> fixtures (<k> replaced)"` (`fixture` when `<n>` is 1; `#fixture-notice` and
  info log); errors `"Cannot export fixtures to Dropbox: <reason>"`,
  `"Cannot import fixtures from Dropbox: <reason>"`, `"No fixtures.json in Dropbox — export first"`
  and
  `"Invalid fixtures.json: <not JSON | expected {version: 1, fixtures: [...]} | fixture <i> is invalid | duplicate fixture ID <id> | no fixtures>"`
  (`#fixture-error`).
- [M90] `"Control panel: http://<host>:<port>/__sim/"` (simulator console line at startup in
  simulator mode; [R331])
- [M91] Motion safety block reasons (error log, `Machine not ready` alert and disabled-button
  tooltip; [R360]):
  - `"E-Stop is active. Release E-Stop, then reset and unlock."`
  - `"Fault input is active. Clear the fault, then reset and unlock."`
  - `"Machine is in alarm. Unlock first."`
- [M92]
  `"T<n> is at the same height as T<m> (Z <z>). Did you move Z to touch off this tool? Its offset would be <offset>."`
  (`Same height` confirmation, `Cancel` / `Measure anyway`, values in active units with 3 decimals
  mm / 4 in; [R361])
- [M93] Controller reset: `"<firmware> reset"` (e.g. `FluidNC v3.9.6 (simulator) reset`, else
  `"Controller reset"`; messages log, [R7]) and `"Controller reset (<firmware> <version>)"` (Flight
  Recorder reset event and trigger, pill `Reset`; [R364])
- [M94] Resonance test start reasons (`#res-reason`; the first one also as the [U112] tooltip;
  [R383], [R386], [R396]): `"Machine must be Idle"`, `"Reading <AXIS> settings…"`,
  `"Cannot read <AXIS> settings from FluidNC"`, besides [M3] and [M91].
- [M95] `"Resonance test stopped: <reason>"` with `<reason>` one of `connection lost`, `alarm`,
  `door open`, `feed hold`, `E-Stop or fault input`, `machine state <state>`, `FluidNC error <text>`
  (warning log and results header; [R391])
- [M96] Sleep computer ([R401]): confirmation `"Put the computer to sleep? Touch the screen or press a
  key to wake it."` (title `Sleep computer`); disabled reason `"Machine is moving"`; error log
  `"Cannot put the computer to sleep: <error>"`.
