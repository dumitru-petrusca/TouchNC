# Files and Configuration

## Surfaces
### File manager, configuration and messages
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U51] | LocalFS menu item | `#Files` | [R74] |
| [U52] | File dialog search | `#fs-search` | [R75] |
| [U53] | File dialog actions | `Upload`, `New folder`, `Rename`, `Delete`, `#fs-move-here` (folder picker) | [R76], [R77], [R267] |
| [U54] | Preferences tab | `#Preferences` | [R79], [R80] |
| [U67] | AI preferences pane | `#/ai-pane` (`Gemini API Key`, `Gemini Model`, `Gemini Thinking`, `#mic-input`, `#mic-test`, `#mic-level`) | [R78], [R79], [R100], [R265] |
| [U83] | Dropbox preferences pane | `#/dropbox-pane` (`Dropbox App Key`; `Account` row `#dropbox-account`: `#dropbox-connect` when not connected, else `#dropbox-disconnect`, no status text) | [R78], [R79], [R174] |
| [U55] | Settings tab | `#Settings` | [R82], [R83], [R84], [R382] |
| [U56] | Settings Save / Reload | `Save`, `Reload` | [R81], [R84] |
| [U57] | ESP32 Pin picker dialog | `Pin` | [R85], [R86] |
| [U116] | Resonance bands dialog | `#bands-dialog` (`#band-mean-<n>`, `#band-range-<n>`, `#band-remove-<n>`, `#band-add`, `#bands-kept`, `#bands-too-long`, `#bands-cancel`, `#bands-ok`) | [R400] |
| [U58] | WiFi tab | `#WiFi` | [R87], [R88] |
| [U59] | Messages sidebar button | `.messagesSidebarBtn` | [R90] |
| [U60] | Messages drawer / Clear | `Messages`, `Clear` | [R90], [R91] |

## Behavior
### File manager (LocalFS and SD Card)
- [R74] The file manager targets `FluidNC` LocalFS (`/files`, opened from [U51] for management only)
  or `SD Card` (`/upload`, opened from [U26] to select a G-code program or from [U62] filtered to
  folders and `.step`/`.stp` files to open a STEP model) ([C1]). Opening starts at `/` and sends
  `GET <baseUrl>?action=list&filename=all&path=<encodedPath>`, parsing
  `{ files, path, total, used }` (`size == -1` denotes a directory) and excluding dot-files and
  `System Volume Information`.
  Timing: fetches on open, navigation, refresh and after mutating actions.
  Order: responses arriving after the dialog closes are ignored.
  Overlap: [U51] is locked while {ProgramLocked} ([I1]).
  Failure: HTTP errors log to {messagesLog} (see [Q6]).
- [R75] The file list supports clickable path breadcrumbs, `Up`, live substring filtering via [U52],
  and sorting by `name` (natural numeric case-insensitive) or `size` (largest first) with folders
  always listed first. A footer storage bar displays `Free: <free> / <total> (<percent>% used)`
  coloured blue (`< 75%`), amber (`75%`–`89%`), or red (`>= 90%`).
  - [E26] ([R75]): `total = 100 MB`, `used = 92 MB` → storage bar turns red and reads
    `Free: 8.0M / 100.0M (92% used)`.
- [R76] [U53] sends HTTP file operations against `<baseUrl>` ([C1]): `New folder`
  (`action=createdir`), `Rename` (`action=rename&newname=...`), `Delete` after confirmation
  (`action=deletedir|delete`), single-file multipart `Upload` (`POST <baseUrl>` with `path`,
  `<dir><name>S`, `myfile[]`, see [Q6]), and `Download` (`/SD<encodedPath>` or `<encodedPath>`).
  Timing: refreshes the listing from each server response.
  Order: confirmation precedes `Delete`; upload blocks closing the dialog with [M14].
  Overlap: one upload at a time.
  Failure: empty trimmed names are rejected before sending; HTTP errors log to {messagesLog}.
- [R77] Otherwise: attempting to close the file dialog while an upload is active shows [M14] and
  keeps the dialog open; clicking a non-directory file in LocalFS mode does nothing.

### Preferences (`touchnc.json`)
- [R78] On startup TouchNC fills {preferences} from the local cache ([R222]; built-in defaults
  without one), and once `[ESP800]` succeeds ([R2]) reads `GET touchnc.json` ([C1], [T1]) into
  {preferences} (the controller copy wins, [R222]):
  Timing: the cached copy loads synchronously at startup; the controller copy once per page load,
  after the handshake.
  Order: cached copy before the UI build; controller copy before the WebSocket opens.
  Overlap: single controller load per page load.
  Failure: missing or invalid JSON logs [M32] and keeps the cached copy, or, without a cache, logs
  [M15] and applies built-in defaults.

  | Key | Values / Range | Default |
  | --- | --- | --- |
  | `Default Tab`, `Feedback`, `Theme`, `Show Jog Bar` | `Manual`\|`Program`; `None`\|`Audio`\|`Tactile`\|`Visual`; `Light`\|`Dark`; `true`\|`false` | `Manual`, `None`, saved/`Light`, `false` |
  | `Report Type`, `Report Interval (ms)` | `None`\|`Auto`\|`Polling`; `1`–`60000` | `Auto`, `50` |
  | `Connection Monitoring`, `Recover After` | `None`\|`Report`; `1`–`60000` | `Report`, `2000` |
  | `type`, `Offset`, `Feed`, `Travel`, `Retract` | hidden probe settings (`manual`\|`probe`, `0`–`10000`) | `probe`, `0`, `100`, `1000`, `10` |
  | `Rate 1 (%)`–`Rate 5 (%)` | `0`–`100` | `10`, `25`, `50`, `75`, `100` |
  | `Gemini API Key` | masked string (`0`–`256` chars, [U67]) | `""` |
  | `Gemini Model` | `gemini-4-hydrogen`\|`gemini-4-neon`\|`gemini-4-carbon`\|`gemini-3.5-flash-lite` | `gemini-4-hydrogen` |
  | `Gemini Thinking` | `minimal`\|`low`\|`medium`\|`high` (shown `Minimal`–`High`) | `medium` |
  | `Dropbox App Key` | string (`0`–`64` chars, [U83]) | `""` |
  | `Dropbox Refresh Token` | hidden secret, written by [R174] (`0`–`1024` chars) | `""` |
- [R265] In [U67], `Microphone` lists `System default` (initial) and available audio inputs ([C3]).
  The selected device ID is local to this device (`localStorage['touchnc.microphone']`, session only
  if storage is unavailable), never written to FluidNC. Both the test and CAM dictation ([R264]) use
  that exact input, or the system input for `System default`.
  Timing: opening Preferences does not request microphone access. Tap `Test` to grant access,
  refresh device names and show the live input level. Testing is local, needs no API key, and
  neither stores nor sends the audio.
  Order: changing input stops the current test before the next capture. Refresh the list on device
  changes.
  Overlap: `Stop`, leaving the pane, a program lock or 15 seconds ends the test and releases the
  mic.
  Failure: show permission, missing input and silent input problems inline. Keep a missing selection
  visible instead of silently using another microphone.
  - [E220] ([R265], [R264]): select a USB microphone and tap `Test`: the level rises with sound,
    with no Gemini connection. Leaving Preferences releases the mic. CAM dictation then captures
    from the USB device; choosing `System default` removes the device constraint.
- [R79] On [U54] (locked while {ProgramLocked}, [I1]), editing a controller preference saves
  immediately in auto-save mode: while connected by writing the serialized JSON to `POST /files`
  (`touchnc.json`) ([C1], [T1]) and refreshing the cache, while not connected into the cache only
  ([R222]). Changing `Theme` immediately updates `document.documentElement.dataset.theme`, persists
  `localStorage['touchnc.theme']`, and notifies themed views (including the 3D viewer background).
  `Jogging` groups `Show Jog Bar` above `Rate 1 (%)`–`Rate 5 (%)`. Toggling `Show Jog Bar`
  immediately shows or hides the jog-rate strip on `Manual` and `Tools` ([R24]).
  Timing: immediate HTTP `POST /files` (or cache write offline) per field change.
  Order: value updates, writes `touchnc.json`, and reverts on failure.
  Overlap: disabled while {ProgramLocked}.
  Failure: write error reverts the setting and widget and displays [M16].
- [R222] Preferences cache: `localStorage['touchnc.preferences']` holds the serialized
  {preferences}, the controller `touchnc.json` text they are based on (none when the file was
  missing) and a pending flag. Every successful controller load or save refreshes it (based on that
  text, not pending); a save while not connected ([R220]) updates it and sets pending. On the next
  controller load with pending edits: when `touchnc.json` still equals the base text, TouchNC writes
  the cached preferences to it (`POST /files`) and clears pending; otherwise the controller copy
  wins, the offline edits are dropped and [M31] is logged.
  Timing: synchronous cache writes; the sync write happens during the controller load of [R78].
  Order: compare → write (or discard) → {preferences} notify.
  Overlap: one controller load at a time.
  Failure: a failed sync write keeps the cached values and the pending flag for the next load;
  unavailable `localStorage` disables the cache (controller-only behaviour).
  - [E171] ([R222]): cache based on text `A` with `Gemini Model = gemini-4-neon` saved offline
    (pending); FluidNC still serves `A` → TouchNC writes `touchnc.json` with `gemini-4-neon`, the
    cache is based on the written text and no longer pending.
  - [E172] ([R222]): same offline edit, but FluidNC now serves text `B` (edited elsewhere) →
    {preferences} come from `B`, nothing is written, and [M31] is logged.
- [R80] Otherwise: hidden `/tool_length_offset` preferences are omitted from [U54] (edited on the
  Tools tab, [R62]) while remaining preserved in every `touchnc.json` save; out-of-range numeric
  values are refused by field validation.

### FluidNC machine configuration (`config.yaml`) and pin picker
- [R81] On WebSocket open ([R3]), TouchNC loads `GET config.yaml` from LocalFS ([C1], [T2]) into an
  indentation-based YAML AST that handles case-insensitive keys, quoted values, and empty `{ }`
  groups while attaching comments and blank lines as trivia. Failed loads leave {machineConfig}
  undefined and disable saving ([I6]).
  Timing: loaded asynchronously on connect without blocking DRO or machine control.
  Order: the AST binds to the FluidNC machine template ([B4], [R380]): `general`, `various`, buses,
  `w5500`, `ethernet`, `start`, `parking`, `stepping`, `kinematics`, `axes`, `coolant`, `probe`,
  `macros`, `control`, `status_outputs`, `user_outputs`, `user_inputs`, `synchro`, `spindle`, `atc`.
  Overlap: reload via [U56] prompts if dirty.
  Failure: read or parse failure logs an error and leaves `Save` disabled ([I6]).
- [R377] The `w5500` group (the user's FluidNC fork, W5500 Ethernet) has `CS Pin`, `Interrupt Pin`,
  `IP`, `Gateway`, `Netmask` and `Wake-on-LAN MAC` (`wol_mac`, empty by default): the PC's Ethernet
  MAC that FluidNC wakes once its link first comes up after boot (`$WOL` sends it on demand). It is a
  text field (the device's keyboard, not the IP keypad), taking the MAC as `getmac` or `ip link` show
  it: six hex pairs separated by `-` or `:` (`00-1B-21-AA-BB-CC`).
- [R382] The upstream `ethernet` group exists only in ESP32-S3 firmware (an unknown key raises
  ConfigAlarm on a classic ESP32), so [U55] shows it only when `[ESP800]` reports `# chip:esp32s3`
  (the user's fork reports the chip; [R2]) or the loaded `config.yaml` already has the section.
  - [E405] ([R382]): `# chip:esp32` (the simulator) and no `ethernet:` in the file → no Ethernet
    pane; `# chip:esp32s3` → the pane is shown next to W5500.
- [R380] The template ([B4]) has the keys of the user's FluidNC branch `my-changes-3` and none it
  rejects: all its motor drivers (`standard_stepper`, `stepstick`, `tmc_2130`, `tmc_2160`,
  `tmc_2160Pro`, `tmc_5160`, `tmc_5160Pro`, `tmc_2208`, `tmc_2209`, `rc_servo`, `solenoid`,
  `dynamixel2`, `unipolar`, `null_motor`) and spindles (with `PlasmaSpindle` and the Modbus VFDs),
  and `ethernet` (ESP32-S3 builds) next to `w5500`; no `oled`, `uart3`, Laser delays, `extenders` or
  `rgbled` (not built for ESP32). Labels spell out acronyms (`TMC`, `RPM`, `PHY`, `CTS`, `VFD`).
  - [E403] ([R380]): the template has `/probe/probe_hard_limit`, `/control/single_block_pin` and
    `/axes/x/motor0/tmc_2209/shared_address_write_only`, and no `/oled` or `/uart3` group.
- [R381] Defaults, ranges and pin capabilities follow FluidNC: spindle `tool_num` `0` and
  `s0_with_disable` off, `parallel_delta/use_servos` off, MPG `pulses_per_rev` a number defaulting
  to `500`, VFD and TMC `uart_num` `-1` (not set) to `2`, `parking/axis` `X`–`C`. Driver, spindle
  and shared stepper pins are outputs, SPI `miso_pin` an input and `mosi_pin` an output, and a `DAC`
  spindle's `output_pin` a DAC pin.
  - [E404] ([R381]): the pin picker for `/spi/miso_pin` offers `gpio.34`–`gpio.39`; the one for
    `/spi/mosi_pin` does not.
- [R378] Saving a group new to `config.yaml` writes all its keys but those whose FluidNC default
  depends on the board or type or means "not set": `stepping/engine`, every spindle's `speed_map`, a
  TMC SPI driver's `stallguard_seek`, the Modbus VFD overrides (`safety_polling`, `model`,
  `min_RPM`, `max_RPM`, `*_cmd`) and an axis's `resonance_bands_mm_per_min` ([C2]). These are
  written only once set by the user or in the file.
  - [E401] ([R378]): switch a `PWM` spindle to `Huanyang` and save → `Huanyang:` has `poll_ms: 250`
    but no `speed_map`, `min_RPM` or `cw_cmd`; setting `cw_cmd` then writes it.
  - [E422] ([R378], [R380]): each axis group lists `Resonance Bands (mm/min)`
    (`resonance_bands_mm_per_min`, text edited with [U116] per [R400], empty by default) after
    `Idle Disable`; a new axis group is saved without it, and setting `15.85-17.85 180-200` writes
    `resonance_bands_mm_per_min: 15.85-17.85 180-200`.
- [R400] An axis's `Resonance Bands (mm/min)` row shows the value with `±` for `+-` (`16.85±1`) and
  opens [U116], titled with the
  axis (`X Resonance Bands (mm/min)`). It lists one row per band of the value ([C2]; `±` and `+-`
  both read as mean and range): `Band <n>`, a
  mean field and a `±` range field (numpad, mm/min, rounded to `0.01`) and a remove button;
  `<lo>-<hi>` bands show as their mean and half width. The footer holds `Add band`, `Cancel` and
  `Ok`, in that order. `Add band` adds one at twice the highest mean (`100` with none), ± `5 %` of
  its mean; with no bands it reads `No bands`. `Ok` writes
  `<mean>+-<range>` bands lowest mean first, separated by spaces (empty with none), and saves as any
  setting; `Cancel`, `Escape` or a tap outside change nothing.
  Timing: n/a.
  Order: n/a.
  Overlap: bands may overlap; FluidNC merges them.
  Failure: a mean or range that would put the band at or below `0` mm/min (or above `250000`) is
  refused and the field keeps its value; words that are not bands are shown (`Kept as written: …`)
  and written back after the bands; a value longer than `256` characters disables `Ok` with
  `Too long for FluidNC (at most 256 characters)`.
  - [E423] ([R400]): `180-200 16.85+-1` → two rows, `190` ± `10` (`180–200 mm/min`) and `16.85` ±
    `1`; setting band 2 to `16.5` ± `0.754` and `Ok` writes
    `resonance_bands_mm_per_min: 16.5+-0.75 190+-10`.
- [R379] Choice settings match `config.yaml` values ignoring case, as FluidNC does;
  `stepping/engine` (`Timed`, `RMT`, `I2S_STATIC`, `I2S_STREAM`) also matches a value starting with
  an option (`RMT_ENGINE` reads as `RMT`). A value matching no option is kept, and an unchanged
  value keeps its text. `uartN` `mode` and `passthrough_mode` offer every `[5-8][N|E|O][1|1.5|2]`.
  - [E402] ([R379]): `engine: RMT_ENGINE` and `mode: 8n1` load as `RMT` and `8N1`; saving without
    edits writes the file back unchanged.
- [R82] [U55] (locked while {ProgramLocked}, [I1]) renders {machineConfig} with filter pills
  (`Configured`, `Board`, `Buses`, `Axes`, `Motors`, `Drivers`, `Homing`, `MPG`, `Spindle`,
  `Control`, `I/O`), `ONE_OF` group selectors (kinematics, motor drivers, spindle type) that
  preserve shared setting names across alternatives, and per-group `Reset` buttons.
- [R83] Serializing edits works on a clone of the loaded YAML AST ([T2], [I7], [B3]): unchanged
  lines keep their exact original text, comments, blank lines and EOL (`\r\n`/`\n`); unrecognized
  root sections and keys stay untouched; deleting a node transfers its comments to the next sibling
  or trailing trivia; `ONE_OF` switches remove deselected alternatives.
  - [E27] ([R83]): editing `/axes/x/steps_per_mm` in `sixpack_tmc.yaml` and saving → only the edited
    line changes; all comments and unrecognized TMC sections stay intact ([B3]).
- [R84] Tapping [U56] `Save` writes `config.yaml` via `POST /files` ([C1]), clears dirty state,
  emits `machineSettingsChannel`, and prompts `Settings saved. Restart FluidNC?` (confirming sends
  `[ESP444]RESTART`, [R15]). Tapping `Reload` confirms when dirty and re-fetches `config.yaml`.
  Timing: `POST /files` completes before the restart prompt appears.
  Order: save → clear dirty → restart prompt.
  Overlap: disabled when clean, unloaded ([I6]), or {ProgramLocked}.
  Failure: write failure keeps dirty state and displays [M16].
- [R85] Tapping any pin field opens [U57] with three selectors (`Pin`, `Bias`, `Active High/Low`)
  enforcing ESP32 pin capabilities ([B5], see [Q8]). Available pins exclude pins already used
  elsewhere in {machineConfig}, always retaining `NO_PIN`, the field's current pin, and any
  unrecognized raw pin string verbatim; `Pull Up`/`Pull Down` options enable only when the selected
  pin supports them.
  - [E28] ([R85]): opening [U57] for a motor step output pin → `gpio.34`–`gpio.39` (input-only) and
    pins already assigned to limit switches are omitted from the selectable list.
- [R86] Otherwise: cancelling [U57] leaves the {PinConfig} unchanged; unrecognized options on an
  existing pin string (such as `ds2`) are preserved when saved.

### Wi-Fi settings
- [R87] Opening [U58] (locked while {ProgramLocked}, [I1]) fetches `GET /command?plain=[ESP400]`
  ([C1]) and renders `WiFi` (`WiFi/Mode`, `MDNS`, `Hostname`), `Network` (`Sta/*`), and
  `Access Point` (`AP/*`) groups, omitting keys absent from the controller's EEPROM JSON. Field
  enablement follows dependencies: `Hostname` disables when `MDNS/Enable == "OFF"`; `Sta/*` enables
  only in `STA` or `STA>AP`; `Sta/IP`, `Sta/Gateway` and `Sta/Netmask` disable in `DHCP`; `AP/*`
  enables only in `AP` or `STA>AP`.
  Timing: fetched when the Wi-Fi tab loads.
  Order: dependency enable rules apply immediately on load and on every mode change.
  Overlap: disabled while {ProgramLocked}.
  Failure: HTTP or JSON errors log to {messagesLog}.
- [R88] Editing any Wi-Fi field immediately sends `GET /command?plain=[ESP401]P=<path> V=<escaped>`
  (escaping `\` and spaces with `\`) ([C1]). [U58] provides a `Restart FluidNC` button ([R15]).
  Timing: immediate plain HTTP request per edit.
  Order: reverts widget and setting on failure.
  Overlap: disabled while {ProgramLocked}.
  Failure: HTTP error reverts the value and shows [M16].
- [R89] Otherwise: Wi-Fi keys that are disabled by the current `WiFi/Mode`, `MDNS/Enable`, or
  `Sta/IPMode` cannot be edited until the controlling mode enables them.

### Messages log and overlay
- [R90] {messagesLog} stores up to 100 entries (`INFO`, `WARN`, `ERR`), dropping empty lines and
  noisy prefixes (`ok`, `[GC`, `[G54:`, `[TOOL`, `websocket auto report interval set to`). On Mill,
  tapping [U59] toggles the slide-over [U60] drawer anchored below the DRO, showing an unread badge
  capped at `9+` coloured by highest unread severity; up to 3 toasts appear when closed and
  auto-dismiss with a countdown bar (`INFO` after 4,200 ms, `WARN` after 8,000 ms, `ERR` after
  12,000 ms), and tapping a toast opens [U60] and clears pending toasts. On Lathe, messages render
  in an inline panel below MDI.
  - [E29] ([R90]): controller sends `error:9` while Mill drawer is closed → red unread badge and an
    `ERR` toast appear (auto-dismissing after 12,000 ms) while logging the entry in [U60]; tapping
    the toast opens [U60] and clears pending toasts.
- [R91] Otherwise: tapping `Clear` in [U60] empties {messagesLog} and resets the unread badge; when
  {messagesLog} exceeds 100 entries, the oldest entry is dropped.

## Flows
### [F5] Check the microphone and dictate a CAM prompt
Goal: confirm the selected audio input works before dictating a prompt.
Start: a mill with microphone access and a configured Gemini API key.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Selects a microphone in Preferences → AI and taps Test | Displays the local level without contacting Gemini | [R265] |
| 2 | Switches to CAM and taps the microphone | Stops the test and streams the chosen input for transcription | [R264], [R265] |
| 3 | Speaks and taps the microphone again | Shows live words, stops capture and leaves the draft editable | [R264] |

End: the microphone is off and the operator can review the draft before sending.
