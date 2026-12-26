# Connection

## Surfaces
### Connection and diagnostics
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U1] | Server URL dialog | `Please enter the server URL` | [R1] |
| [U2] | (removed 2026-12-20: replaced by [U88]) |  |  |
| [U88] | Offline state | `#active-state` (`Connecting…`), disabled `#Manual`, `#Program`, `#Settings`, `#WiFi` | [R2], [R4], [R220] |
| [U3] | TouchNC logo | `.logoTile` | [R13], [R32] |
| [U4] | Status menu item | `#Status` | [R13] |
| [U5] | Pins menu item | `#Pins` | [R14] |
| [U93] | Flight Log dialog | `#Flight Log`, `#flight-log-dialog` | [R301], [R362], [R364] |
| [U6] | `Restart FluidNC` menu item | `#Restart` | [R15], [R370] |
| [U7] | Fullscreen toggle | `#fullscreen`, `#cam-fullscreen`, `#feeds-fullscreen`, `#<settings-id>-fullscreen` | [R16] |

## Behavior
### Startup and handshake
- [R1] On page load, TouchNC initializes module listeners in fixed order (messages, tools, program,
  probe, tab mount, socket), installs `beforeunload` protection ([I2]) and disables the browser
  context menu, applies the saved theme, and resolves the server URL. When `window.serverUrl` is
  empty, [U1] prompts for a URL defaulting to `http://fluidnc.local` before connecting ([C3]).
  Timing: synchronous before the first HTTP request.
  Order: listeners register before any channel emits.
  Overlap: single startup run per page load.
  Failure: dismissing [U1] leaves TouchNC unconnected until reloaded.
- [R2] After [R1], TouchNC builds the `MillUI` or `LatheUI` at once, without a modal and without
  waiting for the controller, from the {MachineType} and `axisCount` cached in
  `localStorage['touchnc.machine']` (`MILL`, 3 axes when absent) and the cached {preferences}
  ([R78]), in the offline state ([R220]). It then sends `GET /command?plain=[ESP800]` ([C1]), parses
  the `#`-delimited `key:value` response into {firmware} (version, target, hardware, WebSocket port,
  `axisCount`, {MachineType} from `meta:machine=...`, default `MILL`, `simulator` from a top-level
  `simulator:yes` key only, [C4]) and caches machine type and
  axis count. When either differs from the values the UI was built with, TouchNC reloads the page
  once (only if the cache now holds the new values). Otherwise it reloads {preferences} from
  `touchnc.json` ([R78], [R222]), applies the theme and starts the watchdog.
  Timing: the UI is built synchronously after [R1]; `[ESP800]` starts immediately after.
  Order: UI build → `[ESP800]` → preferences reload → WebSocket.
  Overlap: one handshake in flight at a time.
  Failure: an HTTP failure or unparseable response logs [M30] once (no alert) and retries `[ESP800]`
  every 2,000 ms, keeping the offline state, until it succeeds.
  - [E2] ([R2]): `[ESP800]` returns
    `FW version:3.9#FW target:FluidNC#webcommunication:Sync: 81#axis:3#meta:machine=LATHE` →
    {firmware} sets `port = 81`, `axisCount = 3`, and {MachineType} = `LATHE`.
  - [E311] ([R2], [C4]): `…#axis:3#simulator:yes` → `simulator` is true; no such key,
    `FW version: FluidNC v3.9.6 (simulator)`, `meta:simulator=yes` or `simulator:no` → false.
  - [E165] ([R2]): no controller at `http://fluidnc.local` → the Mill UI shows `CAM` at once, no
    dialog opens, [M30] is logged once, and `[ESP800]` is retried at 2 s, 4 s, 6 s…; when it
    answers, preferences reload and the WebSocket opens.
  - [E166] ([R2]): cache `MILL`/3 axes, `[ESP800]` reports `meta:machine=LATHE` → the cache becomes
    `LATHE`/3 and the page reloads once, building the Lathe UI; the next `[ESP800]` matches and no
    further reload happens.
- [R3] TouchNC opens a WebSocket to `ws://<host>:<firmware.port>` with subprotocol `arduino` and
  `binaryType = "arraybuffer"` ([C1]). On open, it sets {connectionStatus} to `CONNECTED` (leaving
  the offline state, [R220]), starts machine config loading asynchronously, sends `$G` and `?`,
  queries X/Y axis limits once ([R18]), reloads `tools.json` ([R122]) and on a mill reads `$TT`
  ([R266]), starts reporting ([R10]) and emits startup (`Welcome to TouchNC!`, [M4]).
  Timing: WebSocket connects within 5,000 ms ([R5]).
  Order: `CONNECTED` is set before any command is sent ([R221]); `$G` and `?` follow immediately.
  Overlap: every reconnection repeats these steps on the existing UI (it is built once, [R2]).
  Failure: timeout or socket error triggers [R4].
- [R4] When the WebSocket closes, errors, or the watchdog detects silence, TouchNC transitions
  {connectionStatus} to `DISCONNECTED`, records the disconnect time, cancels any active probe, drops
  all pending queued commands with `"Disconnected"`, clears {pageId} so reconnections never route
  commands to a dead socket ID, closes the socket, and enters the offline state ([R220]) instead of
  covering the UI ([I4], [C1]).
  Timing: immediate on close/error, or on the next 100 ms watchdog tick.
  Order: probe cancellation and queue flush happen before the offline state is shown.
  Overlap: stale close/error events from superseded sockets are ignored.
  Failure: reconnect attempts repeat per [R5].
- [R5] A 100 ms watchdog manages connection health ([C1]):
  - While `CONNECTED` with monitoring mode `Report`, if elapsed time since the last WebSocket
    message exceeds `Recover After` (default 2,000 ms; fallback 5,000 ms), it calls [R4].
  - While `DISCONNECTED`, after 2,000 ms it opens a fresh WebSocket (`CONNECTING`).
  - While `CONNECTING`, after 5,000 ms without open it closes the socket and returns to
    `DISCONNECTED`.
    Timing: 100 ms polling interval; 2,000 ms reconnect delay; 5,000 ms connect timeout.
    Order: strictly sequential state transitions `DISCONNECTED` → `CONNECTING` → `CONNECTED`.
    Overlap: at most one active socket at a time.
    Failure: remains in `DISCONNECTED` and retries every 2,000 ms indefinitely ([I4]).
- [R220] Offline state: while {connectionStatus} is not `CONNECTED` (from page load until the first
  open, and after [R4]), the main-menu buttons `Manual`, `Program`, `Settings` and `WiFi` are
  disabled (dimmed, title [M3] `Not connected to FluidNC`) and cannot be selected; `Tools` ([R266]),
  `CAM` and `Preferences` stay usable. A shown disabled tab switches to `CAM` (`Preferences` on a
  lathe, which has no `CAM`) and is remembered as the return tab; at startup the return tab is
  `Default Tab` ([R78]). Every `#active-state` copy shows [M3] `Connecting…` in the disconnected
  colour ([P3]). On `CONNECTED`, the buttons re-enable, `#active-state` shows the live state
  ([R17]), and the return tab is selected only if the operator has tapped no main-menu tab since it
  was set.
  Timing: immediate on every change of {connectionStatus} to or from `CONNECTED`.
  Order: the tab switch happens before the disabled buttons are shown. A disconnect on `Tools`
  leaves it selected in offline mode ([R266]).
  Overlap: a program running on the controller keeps running; TouchNC only stops talking to it.
  Failure: none; the offline state ends only when the WebSocket opens ([R3]).
  - [E167] ([R220]): startup with no controller (`Default Tab = Manual`) → `CAM` is shown, the
    `Manual`/`Program`/`Settings`/`WiFi` buttons are disabled with title `Not connected to FluidNC`,
    `Tools` is available, and every `#active-state` reads `Connecting…`; the controller appears 10 s
    later without the operator tapping a tab → `Manual` is selected and enabled.
  - [E168] ([R220]): the operator watches `Program` when Wi-Fi drops → `CAM` is shown and `Program`
    is disabled; Wi-Fi returns → `Program` is shown again with the live state.
  - [E169] ([R220]): after an automatic switch to `CAM` the operator taps `Preferences` (or `CAM`) →
    on reconnect TouchNC stays on the tab the operator chose.
- [R221] While {connectionStatus} is not `CONNECTED`, every line and real-time command ([R8], [I9])
  is refused before any HTTP request: its promise rejects with `"Disconnected"` and nothing is sent.
  Plain controller requests ([R12]: `[ESP800]`, LocalFS reads) are not affected.
  Timing: synchronous refusal.
  Order: checked before the queue-depth and `[ESP` checks of [R8].
  Overlap: applies to every sender: UI controls, probing, reporting, the tool table and the CAM tab.
  Failure: callers handle the rejection as any controller error.
  - [E170] ([R221]): disconnected → `sendCommand('G0 X10')`, `sendCommand('?')` and
    `sendCommand('!')` reject with `Disconnected` and `fetch` is never called; after the socket
    opens, `G0 X10` is sent as `GET /command?commandText=G0%20X10`.
- [R6] Otherwise: WebSocket text frames `CURRENT_ID:<id>`, `currentID:<id>` and `PING:<id>` update
  {pageId} and refresh the watchdog timestamp; `ERROR:` and `MSG:` text frames are logged to the
  console only; unknown text frames are ignored ([C1]).
  Timing: processed synchronously on message arrival.
  Order: FIFO in arrival order.
  Overlap: n/a.
  Failure: malformed text frames are ignored without disconnecting.

### Command queue, WebSocket framing and reporting
- [R7] Binary WebSocket frames are decoded as bytes, split on `\r\n`/`\n`, trimmed, and dispatched
  by line prefix: `<` (status report), `[GC:` (modal state), `[TOOLS:`/`[TOOL:` (tool table), `ok`
  (command success), `[G54:`/`[G92:`/`[TLO:` (`$#` parameters for the flight recorder, [R301]),
  `[PRB:` (probe result), `[MSG:` (controller message), `error:` (command error),
  `ALARM:`/`Hold:`/`Door:` (alarms and holds), `$` (setting read), and `Grbl ` (controller reset,
  logged as [M93]: the protocol word `Grbl` is never shown). Any other non-empty line is appended to
  {messagesLog} ([C1]).
  Timing: synchronous per frame.
  Order: lines execute in exact arrival order.
  Overlap: n/a.
  Failure: `error:`, `ALARM:`, `Hold:`, `Door:` and `Grbl ` cancel any active probe; `Grbl ` also
  drops pending queued commands with `"Reset"` and restarts reporting ([R10]).
  - [E3] ([R7]): WebSocket receives `ALARM:1` → active probe is cancelled, {criticalAlarm} is set,
    and `ALARM:1` is logged as an error.
  - [E376] ([R7], [R364], [M93]): banner `Grbl 3.9 [FluidNC v3.9.6 (simulator) '$' for help]` → the
    messages log shows `FluidNC v3.9.6 (simulator) reset`; the Flight Recorder's reset event and
    trigger read `Controller reset (FluidNC v3.9.6)` and the incident pill `Reset · <time>`; a
    banner without `[FluidNC …]` reads `Controller reset`.
- [R8] Line commands sent through the command queue go via
  `GET /command?commandText=<cmd>&PAGEID=<pageId>` FIFO with at most one command in flight and a
  maximum queue depth of 20 ([C1]). Real-time single-byte commands (`?`, `!`, `~`, `0x18`, `0x85`,
  and `>= 0x80`) bypass the queue and resolve on the HTTP response ([I9]). Sending `0x18`
  immediately drops all queued commands with `"Reset"`.
  Timing: queued commands time out after 330,000 ms for `$H`, `G38*` and `G4`, and 60,000 ms
  otherwise.
  Order: FIFO for line commands; immediate for real-time bytes.
  Overlap: commands starting with `[ESP` are rejected with [M5] (must use plain HTTP).
  Failure: queue depth >= 20 throws [M6]; timeout rejects with [M7] and advances the queue.
  - [E4] ([R8]): `G0 X10` is queued and waiting for `ok`, then the user taps Pause (`!`) → `!` is
    sent immediately over HTTP without waiting for `G0 X10` to finish.
- [R9] When {pageId} is empty at send time, a queued command resolves on its HTTP response instead
  of waiting for a WebSocket `ok`; once {pageId} is set, queued commands resolve on WebSocket `ok`
  and reject on `error:` ([C1]).
  Timing: per command lifecycle.
  Order: resolves the head of the queue (`commandList[0]`).
  Overlap: n/a.
  Failure: HTTP network error rejects the command and advances the queue.
- [R10] Reporting starts on WebSocket open and after every `Grbl ` reset banner using {preferences}
  (default `Auto` at `50` ms) ([C1]): `Auto` sends `$Report/Interval=<ms>`, `Polling` schedules
  `setInterval` sending `?` every `<ms>`, and `None` sends `$Report/Interval=0` and clears polling.
  Timing: default 50 ms interval ([N2]).
  Order: any previous polling interval is cleared before starting a new one.
  Overlap: switching report type cancels the previous mode.
  Failure: command errors are logged; watchdog handles missing reports ([R5]).
- [R11] `sendCommandAndGetStatus(cmd)` sends `cmd` through [R8] and, upon completion, fires a
  trailing `?` status request without awaiting it ([C1]).
  Timing: `?` is sent immediately after `cmd` resolves.
  Order: `cmd` completes before `?` is dispatched.
  Overlap: multiple calls queue their main commands in FIFO order.
  Failure: errors from the trailing `?` are suppressed; errors from `cmd` propagate to the caller.
- [R12] Otherwise: plain controller requests (`[ESP800]`, `[ESP400]`, `[ESP401]`, `[ESP420]plain`,
  `[ESP444]RESTART`, and `$/axes/...`) use `GET /command?plain=<cmd>&PAGEID=<pageId>` directly,
  bypassing the line queue ([C1]).
  Timing: immediate HTTP request.
  Order: independent of the line queue.
  Overlap: concurrent plain requests are allowed.
  Failure: HTTP errors reject the caller's promise.

### System diagnostics and global controls
- [R13] On any tab, tapping [U3] toggles the menu ([R32]); selecting [U4] there opens the
  `System Properties` dialog, which fetches `[ESP420]plain` ([C1]) and displays four cards:
  `Machine & Firmware` (TouchNC `0.1`, firmware version, machine type and axis count),
  `Hardware & Memory` (CPU, free memory, temperature with amber `>= 65°C` and red `>= 80°C`),
  `Network` (mode, SSID, status, IP, MAC), and `Storage` (LocalFS and SD usage). A `Refresh` button
  re-fetches and stamps `Updated HH:MM:SS`.
  Timing: fetches immediately on open and on `Refresh`.
  Order: shows `Loading system information…` until the response arrives.
  Overlap: closing the dialog ignores late responses.
  Failure: unavailable storage shows `Unavailable`; HTTP errors display in the dialog.
- [R14] Tapping [U5] opens the `Input Pins` dialog, which maps all 19 standard FluidNC `Pn:` flags
  (limits `X`–`C`, probe `P`, toolsetter `T`, control `E`/`F`/`R`/`D`/`H`/`S`/`O`, macros `0`–`3`)
  to their configured GPIOs from {machineConfig}, plus any unknown flags under `Other` ([C1]). While
  open, active pins highlight `ACTIVE` and previously triggered pins keep an amber `seen` badge
  until `Clear` is tapped.
  Timing: updates live on every status report.
  Order: live status reports update badges in arrival order.
  Overlap: n/a.
  Failure: missing `config.yaml` shows `—` for GPIO labels while still displaying live pin activity.
  - [E5] ([R14]): status report includes `Pn:ZP` while `Input Pins` is open, then `Pn:` clears → `Z`
    and `P` show `ACTIVE` during the first report and keep amber `seen` badges afterwards.
- [R301] TouchNC runs a persistent Crash Flight Recorder stored in `localStorage['touchnc.flightlog']`
  (capped in size and safe on quota/parse failures) and viewed through [U93] (`#Flight Log` in the
  sidebar menu, always enabled even offline or while {ProgramLocked}). It observes outbound commands
  (ignoring `?` polls and `$Report/Interval=` spam; classifying `G10 L20`/`G10 L2`/`G92` as `zero`
  and recording the last Z and XY zeroing commands with active tool, `MPos`/`WPos`, `TLO`, and `G54`;
  `T<n>`/`M6`/`G43.1`/`G49`/`$T<n>=` as `tool`; `G38.*`/`[PRB:` as `probe`; `$sd/run=` as `run`;
  `[G54:`/`[G92:`/`[TLO:` as `params`), keeps ring buffers of the last `100` events and `120`
  telemetry samples (~6 s at 20 Hz, deduplicating consecutive static samples whose `state`, `MPos`
  and `WPos` within `0.005` mm, `pins`, and `sdPercent` match while keeping both the first and last
  sample of each static stretch), and estimates the read G-code line number and text from the
  loaded program when `sdPercent > 0` and from it the executing line ([R362]). On `ALARM:`, newly active `Pn:E`/`Pn:F`, `Run`/`Jog`/`Home`
  → `Alarm`, `File job error` / `reset to continue` messages, `error:` during `Run`, or a reset
  (`Grbl ` or `0x18`) while active or alarmed, it freezes an immutable incident snapshot (keeping up
  to `5` newest-first, deduplicating triggers within `1,000` ms) with the tool table, `$#` offsets,
  last zeroing events, events, and motion trail, and persists immediately on significant events,
  freezes, and disconnect. [U93] shows a `Live` + frozen-incident pill switcher, summary cards
  (highlighting `Last Z Zero` when zeroed with a non-zero offset/TLO or unmeasured tool), tool
  offsets, scrollable events and motion trail, `Copy report` (plain-text report via the clipboard
  API, falling back to a hidden textarea and `execCommand('copy')` when the API is missing, as over
  `http://`, or refused; shows `Copied` or `Copy failed`),
  `Clear`, and `Close`.
  Timing: records synchronously on command, WebSocket line, status report, and modal update.
  Order: telemetry is appended before edge-triggered incident freezes so the stop sample is included.
  Overlap: freeze triggers within `1,000` ms coalesce into a single snapshot.
  Failure: observer or `localStorage` errors are caught and never disrupt machine commands.
  - [E286] ([R301]): operator zeroes Z with `G10 L20 P1 Z0` while `T2` is loaded, runs `/part.nc`
    (capturing `$#` `[G54:...]` and `[TLO:...]`), and E-Stop (`ALARM:13` + `Pn:E` within 100 ms)
    stops the cut mid-program → one deduplicated frozen incident snapshot persists in
    `localStorage['touchnc.flightlog']` with last Z zero, `G54`/`TLO`, tool offsets, events, and the
    pre-stop motion trail with estimated G-code line, remaining readable in [U93] after disconnect or
    reload.
  - [E287] ([R301]): repeated identical `Idle` status reports (`MPos`/`WPos` within `0.005` mm)
    after a cutting move keep only the first and last sample of the static stretch, preserving the
    preceding motion trail; `#Flight Log` stays clickable while offline, [U93] highlights a `Last Z
    Zero` taken with a non-zero offset or unmeasured tool, and `Copy report` copies the plain-text
    diagnostic report.
- [R362] Executing line: SD progress gives the line FluidNC has *read*, several blocks ahead of the
  motion (planner buffer). For each sample, the Flight Recorder looks back up to `16` motion blocks
  of the loaded program, ending at the read line (tracking modal `G90`/`G91`, `G20`/`G21`, motion
  mode and `G17` arcs), and takes the block whose line or arc passes closest to the sample's `WPos`,
  ties (within `0.001` mm) going to the earliest. [U93] shows it as `L<n> <text>`; the report adds
  `(read L<read>)`. Without a motion block, the read line shows as `≈L<read> <text>`.
  - [E374] ([R362]): the machine at `WPos` `0.5, -18.484, -1` on L61 `G1 X0.889 Y-18.484` while the
    SD read position is at L66 `G1 Z-2` → the motion trail shows `L61 G1 X0.889 Y-18.484`, the
    report `L61 G1 X0.889 Y-18.484 (read L66)`; a sample with no executing estimate shows
    `≈L66 G1 Z-2`.
- [R363] Flight Recorder noise: a `$sd/run=<path>` matching the run recorded by [R41] within
  `2,000` ms (with `$#` in between) adds no second `run` event, and a `tool` command identical to the
  previous event within `50` ms (e.g. the second `G43.1 Z<v>` of a measurement) adds none.
  - [E375] ([R363]): tapping `Run` records one `run` event for `$sd/run=/part.nc`; a measurement
    sending `G43.1 Z4.5` twice within `50` ms records one `G43.1 Z4.5` event.
- [R364] A controller reset banner is recorded as `Controller reset (<firmware> <version>)` (or
  `Controller reset`), the incident pill of such a reset reads `Reset`, and raw `Grbl …` texts in
  logs stored by older versions are shown the same way ([M93]).
- [R15] Tapping [U6] prompts with a confirmation dialog (`Restart FluidNC`, [M8]); confirming emits
  `restartChannel` (disconnecting the socket) and sends `[ESP444]RESTART` via plain HTTP ([C1]).
  Timing: immediate after confirmation.
  Order: confirmation → disconnect → restart command.
  Overlap: disabled while {ProgramLocked} ([I1]).
  Failure: cancelling the confirmation or confirming while offline sends nothing.
- [R16] Every top-level tab shows [U7] at a uniform `50 × 50` px (`--ctrl-lg`) size, `10` px from
  the top and right edges: the nav bar (`#fullscreen`) on `Manual`, `Program` and `Tools`, the CAM
  top bar (`#cam-fullscreen`, right end) on `CAM`, the Feeds & Speeds header (`#feeds-fullscreen`)
  on `FS`, and the settings header (`#<settings-id>-fullscreen`) on `Settings`, `WiFi` and
  `Preferences`. Tapping it toggles browser fullscreen mode
  (`document.documentElement.requestFullscreen` / `document.exitFullscreen`) ([C3]).
  Timing: immediate on tap.
  Order: n/a.
  Overlap: available even while {ProgramLocked}.
  Failure: browser fullscreen errors are ignored without affecting machine control.
- [R16.1] Otherwise: tapping outside a modal dialog does not dismiss critical confirmations;
  pressing `Escape` closes standard dialogs when permitted.

## Flows
### [F1] Connect to FluidNC and recover from a connection drop
Goal: the operator opens TouchNC, connects to a controller, loses Wi-Fi briefly, and resumes safely.
Start: TouchNC loads in a browser with `window.serverUrl` set to a reachable FluidNC controller.

| # | Actor does | TouchNC shows / does | Rules |
| --- | --- | --- | --- |
| 1 | Opens TouchNC | Builds the UI from the cached machine type at once on `CAM`, `Connecting…`, machine-only tabs disabled, Tools editable locally; runs `[ESP800]`, reloads `touchnc.json`, opens WebSocket | [R1], [R2], [R220] |
| 2 | Controller streams status | Enables the machine tabs, selects `Default Tab`, shows the live state, starts 50 ms auto-reports | [R3], [R10], [R220] |
| 3 | Wi-Fi drops for 3 s | Watchdog times out after `Recover After`, cancels probe, drops queue, switches from a machine-only tab to `CAM` or stays on `Tools` with machine actions disabled; sends nothing | [R4], [R5], [R220], [R221], [I4] |
| 4 | Wi-Fi returns | Watchdog reconnects after 2,000 ms, re-queries `$G`/`?`, restarts reporting, returns to the tab shown before the drop | [R3], [R5], [R10], [R220] |

End: UI reflects live controller state again without stale queued commands.
