# Known Bugs

Found by reviewing the whole codebase (2026-12-05). Eight read-only review agents each covered one
area (machine control, comms, config, G-code parsing, toolpath rendering, UI widgets, dialogs/files,
simulator/build), and a second agent independently re-checked every reported bug against the code
and the FluidNC firmware source (`../FluidNC`, branch `my-changes-2`). Corrections from that check
are included below; claims that didn't hold up were removed. Several were reproduced with scratch
jest runs or node.

Line numbers are as of this review. Severity reflects the impact on a real machine: **High** = wrong
machine motion, data loss, or a feature that can't be used; **Medium** = wrong behavior with a
realistic trigger; **Low** = cosmetic, rare, or simulator/test-only.

| Severity | Open | Fixed |
| --- | --- | --- |
| High | 8 | — |
| Medium | 28 | — |
| Low | 21 | — |
| Earlier bugs | — | 3 (see the end of the file) |

---

## High

### 1. Tool offsets are sent in mm, but the firmware reads them in the current units (25.4× error in G20)
[tools.ts](src/machine/tools.ts#L43-L76) · Machine control
- **Symptom:** In inch mode (G20), probing a tool offset stores 25.4× the real value (5.2 mm becomes
  132.08 mm). Renaming a tool in G20 multiplies its existing offset by 25.4 again each time. The ATC
  then applies `G43.1 Z<wrong>`; a negative offset makes Z go lower than commanded, which can crash
  the tool.
- **Cause:** `setCurrentToolOffset` (from MPos/PRB, mm) and `btnSetToolName` (resends the mm offset
  from `[TOOL:]`) both send `$T<n>=name,<mm>`. FluidNC `ToolTable_ATC::set_tool`
  (`atc_tool_table.cpp:136-143`) multiplies by 25.4 when `modal.units == Inches`.
- **Fix:** Send `mmToCurrent(offset).toFixed(isInchMode() ? 5 : 3)` in both places, or wrap the write
  in `G21` … `G20`.

### 2. One `error:N` not followed by `[MSG:ERR` makes the WebSocket parser throw on every later message
[socket.ts](src/http/socket.ts#L162-L184) · Comms
- **Symptom:** After a single error the UI stops processing all controller output until the page is
  reloaded: the DRO, state, `ok` handling and the message log freeze, and the console repeats
  `Unexpected message after error: …`. The watchdog doesn't notice because `lastReportTime` is updated
  before parsing.
- **Cause:** `getMessage` holds `error:N` in `prevMsg` and throws if the next line isn't `[MSG:ERR`,
  before `prevMsg` is reset, so every later frame throws too. Triggers: `verbose_errors: false` in
  config.yaml (FluidNC then sends only `error:N`), or a race in verbose mode. `error:N` and its message
  are two separate `sendLine` calls, and the `?` that `sendCommandAndGetStatus` sends right after a
  failing command is answered from the web-server task, so its status line can land between them.
  The simulator always sends the pair together, which hides this.
- **Fix:** Never throw. Process `error:N` right away (attach a `[MSG:ERR` line only if it comes
  immediately after), and always clear `prevMsg`.

### 3. Commands are encoded with `encodeURI`: `+` becomes a space, `&` cuts the command, and only the first `#` is escaped
[http.ts](src/http/http.ts#L113) · Comms
- **Symptom:** MDI `G0 X[1+2]` arrives as `G0 X[1 2]`, which FluidNC collapses to `X[12]`: a silent
  move to X12 instead of X3. Running `bracket+holes.nc` sends `$sd/run=/bracket holes.nc` (not found).
  `a&b.nc` is cut at `&`. A line with two `#` is cut at the second one, which also drops `&PAGEID=`.
- **Cause:** `encodeURI` leaves `+ & = # ?` alone, and `.replace("#","%23")` only replaces the first
  match. ESPAsyncWebServer splits on `&` and decodes `+` as a space. Callers pass user and file data
  (`mdi.ts:27/34`, `program.ts:83`).
- **Fix:** `encodeURIComponent(command.cmd)`, and remove the `#` replace.

### 4. Saving settings deletes every config section the template doesn't know about (TMC drivers, A/B/C axes, 10V spindle)
[machinesettings.ts](src/config/machinesettings.ts#L33-L43), [machinetemplate.ts](src/config/machinetemplate.ts#L27) · Config
- **Symptom:** Load a config.yaml with `motor0: tmc_2209: {…}`, an `a:` axis or a `10V:` spindle, then
  press Save: all three are missing from the new file (reproduced). After the restart the machine has
  no step/dir pins or spindle.
- **Cause:** `parseSettings` keeps only keys that exist in `machineTemplate` and only logs the rest.
  `serializeSettings` rebuilds the file from the template alone. The template has no TMC, rc_servo,
  solenoid or dynamixel drivers (TODO at line 27), axes a/b/c are commented out (256-258), ModbusVFD
  and Plasma spindles are missing, and two spindle keys don't match FluidNC's names: `_10v` vs `10V`
  and `Null` vs `NoSpindle`. Choosing those in the UI writes sections FluidNC doesn't recognise.
- **Fix:** Keep unknown YAML subtrees and merge them back on save (or edit the parsed YAML in place).
  At minimum, warn or refuse to save when unknown keys were found. Rename the template keys to `10V`
  and `NoSpindle`.

### 5. If config.yaml fails to load or parse, Save overwrites it with `" { }"`
[machinesettings.ts](src/config/machinesettings.ts#L19-L27), [esp32.ts](src/config/esp32.ts#L75-L82) · Config
- **Symptom:** After a failed load, the Settings tab is empty but Save still works, and pressing it
  uploads a config.yaml containing just ` { }` (reproduced). The controller loses its whole
  configuration. Easy triggers that FluidNC accepts: `pin: no_pin` (lowercase), `pin: void`, or an empty
  `pin:`. Each makes `parsePinConfig` throw `Cannot read properties of undefined (reading 'trim')`. The
  empty tree is cached until a page reload, and continuous jogging then throws
  (`jogPanel.ts` `floatSetting(...).getValue()`).
- **Cause:** The `.catch` in `loadSettings` also catches errors thrown by `parseSettings` and returns
  an empty `SettingGroup` as if it were valid. `parsePinConfig` handles only the exact string `NO_PIN`.
- **Fix:** Treat a failed load as an error, not an empty config: keep `settings` undefined so it can be
  retried, and disable Save until it loads. Make `parsePinConfig` accept `no_pin`/`void` in any case,
  treat an empty value as NO_PIN, and keep unknown formats as raw text instead of throwing.

### 6. Save throws `__enabled field missing` when a nested group is configured but its parent isn't
[settings.ts](src/config/settings.ts#L417-L427), [yaml.ts](src/config/yaml.ts#L98-L129) · Config
- **Symptom:** Choosing `stepstick` for `/axes/x/motor1`, setting a pin and saving fails, and so does
  pressing the reset (X) button on the "Axes X" pane and then saving (both reproduced). The exception
  is thrown synchronously, so the `.catch` in settingsui never runs: nothing is saved and the user
  gets no message.
- **Cause:** `instantiate()` flattens child groups into the caller's list, so a group's `groups` array
  is empty and `isConfigured` can't see configured descendants. The parent never calls `setGroup`, and
  `YAML.setValue` creates the missing parent as a plain `{}` without `__enabled`, which `toYAML`
  rejects.
- **Fix:** Create missing parent objects with `yamlObject(true)` in `YAML.setValue`, or compute
  `isConfigured` over the real descendants. Call `saveSettings` inside a promise so errors reach
  the `.catch`.

### 7. Files of 1 MB or more can never be started: the Start button stays disabled
[program.ts](src/ui/program.ts#L14-L19) · UI
- **Symptom:** Select a G-code file of 1,000,000 bytes or more: the label says "(too large to show)" and
  Start is disabled in Idle. Large files can't be run from the UI at all.
- **Cause:** For non-displayable files `loadGCodeFile` doesn't fetch the content, but
  `updateRunButtons` (line 46) decides "loaded" from `gCodeFile.content != ''`. `runGCode` only needs
  `gCodeFile.path`.
- **Fix:** Base "loaded" on whether a file is selected, e.g.
  `gCodeFile != null && (!gCodeFile.canDisplay() || gCodeFile.content != '')`.

### 8. The packaged Electron app opens a blank window
[gulpfile.js](gulpfile.js#L142-L159) · Build
- **Symptom:** The installer built by `gulp electron` / `gulp compile` opens an empty window:
  `main.js:25` loads `dist/index.html`, which isn't in the package (ERR_FILE_NOT_FOUND).
- **Cause:** electron-builder's output directory is set to `dist`, the same folder as the web build.
  electron-builder 25 always excludes its own output folder (`app-builder-lib/out/fileMatcher.js`
  adds `!dist{,/**/*}`), so the whole web build is left out of `app.asar`. The installers also end up
  mixed in with the web build.
- **Fix:** Use a different output folder (e.g. `directories: { output: "release" }`), or add an
  explicit `files` list.

---

## Medium

### 9. Tool names can produce malformed `$Tn=` commands that crash the controller
[tools.ts](src/machine/tools.ts#L43-L50) · Machine control
- **Symptom:** An empty name sends `$T3=,1.234`; `1/4, endmill` sends `$T3=1/4, endmill,1.234`; a name
  containing `&` is cut off in the URL. In FluidNC, `set_tool` does
  `strcpy(_name, strtok(value, ",")); _offset = stof(strtok(nullptr, ","))`, so each case either calls
  `stof(nullptr)` or `stof(" endmill")`. Nothing catches the exception, so the controller reboots and
  loses homing and position. A `;` breaks the UI's own `[TOOLS:]` parsing, and a 32-character name
  overruns `char _name[32]`.
- **Fix:** Remove `, ; & #` from names, cap them at 31 characters, send `--` for an empty name, and
  use `encodeURIComponent` (see bug 3).

### 10. Probe mode overwrites the firmware's G38.6 plate-thickness offset with Z0
[probe.ts](src/machine/probe.ts#L63-L87) · Machine control
- **Symptom:** With Offset = 10 mm (touch plate on the stock), jobs cut 10 mm too shallow: Z0 ends up at
  the top of the plate. The Offset preference has no effect in Probe mode, while Manual mode applies
  it correctly.
- **Cause:** `G38.6 … P<offset>` makes FluidNC set work Z = offset at the contact point
  (`MotionControl.cpp:380-397`). `processProbeResult` then always sends `G10 L20 P0 Z0`. That runs after
  the probe, uses the current position (slightly past contact), and replaces the offset the firmware
  just applied.
- **Fix:** Drop `setAxisPosition("Z", 0)` and rely on P, or drop P and set Z from the PRB contact point
  (`G10 L2 P0 Z(contact - offset)`).

### 11. `isProbing` gets stuck when no `[PRB:]` arrives, so a later probe in a program triggers offset, zero and jog
[probe.ts](src/machine/probe.ts#L60-L88) · Machine control
- **Symptom:** If the probe starts while already touching (ALARM:4) or is reset mid-move, no `[PRB:]` is
  sent and `isProbing` stays true. The next G38.x from a file, MDI or an ATC macro is treated as the
  UI's own probe: it writes a tool offset for the current tool and sends `G10 L20 P0 Z0` (the `$J`
  retract is rejected during Run).
- **Cause:** `isProbing` is cleared only in `processProbeResult` or when the HTTP command rejects, which
  never happens. Clearing it in `reset()` is commented out, and ALARM handling in socket.ts is a TODO.
- **Fix:** Clear `isProbing` on ALARM, error and reset, and add a timeout.

### 12. WPos is computed with the previous WCO when WCO arrives in the same report
[machine.ts](src/machine/machine.ts#L184-L191) · Machine control
- **Symptom:** After zeroing an axis, probing with P or changing the WCS, the DRO shows the old work
  position. In Auto mode with an idle machine, FluidNC forces exactly one report containing WCO, so
  the wrong value can stay on screen depending on timing. The first report after connecting shows
  MPos as WPos.
- **Cause:** FluidNC sends MPos before WCO. The loop derives `wpos` from `currentState.wco` (the old
  value) before it reads the new `WCO` field.
- **Fix:** Parse all fields first, then derive `wpos` (or `mpos`) from `state.wco`.

### 13. The jog debouncer never enters STOPPING, so a re-press within 100 ms is ignored and the jog is cancelled
[jogDebouncer.ts](src/machine/jogDebouncer.ts#L38-L49) · Machine control
- **Symptom:** Releasing an arrow key and pressing it again within 100 ms: the press is ignored, then
  the pending cancel (`0x85`) stops the machine while the key is held. Quick taps in step mode lose
  steps. Because jog cancel is global, a pending cancel also stops a jog another key just started.
  After the window loses focus with a key held, the first press of that key afterwards is ignored.
- **Cause:** `handleEnd` schedules the timeout but never sets `state = STOPPING`, so the resume branch in
  `handleStart` can never run. `handleBlur` doesn't reset the debouncers.
- **Fix:** Set `STOPPING` in `handleEnd`. In `handleBlur`, clear the timeouts and reset every debouncer to
  `NONE`.

### 14. Arrow keys jog the machine and rotate the 3D preview at the same time
[display.ts](src/toolpath/display.ts#L311-L323), [jogPanel.ts](src/machine/jogPanel.ts#L41-L48) · Machine control / Rendering
- **Symptom:** On every tab, pressing an arrow to rotate the preview also jogs an idle machine (a
  1000-unit move at the selected rate in continuous mode, until the key is released), and every jog
  rotates the preview by 10°. While a key is held, auto-repeat keeps spinning the view.
- **Cause:** Two separate `window` keydown listeners handle the same four keys. Neither checks the
  active tab or `defaultPrevented`, and the preview handler doesn't check `event.repeat`. (This was
  already the case before the jog-listener fix.)
- **Fix:** Move preview rotation to other keys or a modifier (and have JogController skip modified
  keys), or rotate only when the preview has focus.

### 15. Each command is completed twice: once by the HTTP 200 and again by the WebSocket `ok`/`error`
[http.ts](src/http/http.ts#L26), [http.ts](src/http/http.ts#L113-L139) · Comms
- **Symptom:** `sendCommand` promises resolve or reject for the wrong command. E.g. MDI `G0 X99999` (soft
  limit) resolves as successful, then its `error:N` rejects the `?` queued after it, and that rejection
  is unhandled. Up to two `/command` requests run at once, and promises resolve before the
  controller has run the line.
- **Cause:** `WAIT_FOR_OK_CMD` is empty, so every HTTP 200 calls `processCommandCompletion`. FluidNC
  replies 200 as soon as the line is queued. socket.ts then shifts the queue again for each `ok` and
  each `error:`.
- **Fix:** Use one completion source: complete normal commands on the WebSocket `ok`/`error`, and
  complete only realtime characters (`? ! ~ 0x18 0x85`, overrides) and `$/…`/`[ESP…` on HTTP. Return or
  catch the inner `sendCommand(GET_STATUS_CMD)` promise.

### 16. `reporting.start()` stacks another polling interval on every reconnect and every reset
[reporting.ts](src/http/reporting.ts#L9-L26) · Comms
- **Symptom:** With Report Type = Polling, each reconnect and each soft reset (FluidNC sends the `Grbl`
  banner) adds another `setInterval` sending `?`. The command queue fills up (20), and `sendCommand`
  then throws synchronously, including for Feed Hold and jog cancel, which are never sent. Polling
  also keeps running while disconnected.
- **Cause:** `start()` assigns a new interval without clearing the old one. `disableReporting()` is
  never called.
- **Fix:** Clear the old interval at the start of `start()` and in `disconnect()`. Return
  `Promise.reject` instead of throwing when the queue is full.

### 17. HTML injection from G-code `(MSG,…)` comments and other controller text into the message panel
[socket.ts](src/http/socket.ts#L240-L268), [messagesui.ts](src/messages/messagesui.ts#L10) · Comms
- **Symptom:** A G-code file containing e.g. ``(MSG,<img src=x onerror=fetch`/command?commandText=G0X0`>)``
  runs script in the TouchNC page, which can send commands to the machine. (Payloads can't contain
  `(` or `)`, because FluidNC's comment parsing would end the comment.) Harmless text containing `<`
  or `&` is also mangled.
- **Cause:** Controller text is wrapped in `<span>` without escaping and assigned with `innerHTML`.
  There is no CSP.
- **Fix:** Escape controller text, or build message nodes with `textContent`.

### 18. Reconnecting closes the dialog the user had open
[main.ts](src/main.ts#L27), [connectdlg.ts](src/dialog/connectdlg.ts#L92-L99) · Comms / Dialogs
- **Symptom:** With a dialog open (Files, Status, numpad, confirm), a WebSocket drop and reconnect
  removes that dialog along with the "Connecting…" overlay.
- **Cause:** `disableUI()` pushes one modal, but on reconnect both `initUI()` and `enableUI()` call
  `closeModal()`, which always closes whatever modal is on top.
- **Fix:** Keep a reference to the ConnectDialog and close only that one.

### 19. i2so pins 16-31 and all `uart_channel2` pins are read as NO_PIN and erased on save
[esp32.ts](src/config/esp32.ts#L142-L169) · Config
- **Symptom:** `direction_pin: i2so.20` or `uart_channel2.3` loads as NO_PIN, and Save writes `NO_PIN`
  (reproduced). Boards with 24 I2S outputs (e.g. 6-Pack motor slots 5-6) lose their pins. The pin
  dialog never offers these pins.
- **Cause:** Only i2so.0-15 are registered (FluidNC allows 32), and no UART2 pins are registered at
  all. `getPin()` returns NO_PIN when nothing matches.
- **Fix:** Register i2so.0-31 and the UART2 pins, and keep the original string for unknown pins.

### 20. Pin options in `low:pu` order are misread, and the pin dialog then writes `gpio.33:undefined`
[esp32.ts](src/config/esp32.ts#L85-L95), [pindialog.ts](src/config/pindialog.ts#L66-L91) · Config
- **Symptom:** FluidNC's own example configs use `gpio.32:low:pu`. Opening the pin dialog on such a pin
  and pressing OK gives `gpio.33:undefined` (reproduced, also for `:ds2`), and FluidNC then fails with
  "Bad GPIO option".
- **Cause:** `parsePinConfig` assigns options by position (`s[1]` = bias, `s[2]` = active). In the dialog
  the unknown value leaves nothing selected, and `value()` appends `":" + undefined`.
- **Fix:** Parse options by value in any order and keep unknown ones. Fall back to the stored value when
  nothing is selected.

### 21. WiFi settings are sent without encoding, so SSIDs and passwords with spaces, `#`, `&`, `+` or `%` are stored wrong
[wifi.ts](src/config/wifi.ts#L42) · Config
- **Symptom:** Password `abc#123` is stored as `abc`, `a+b` as `a b`, and the SSID `My Home` as `My`. After
  the restart the controller can't join the network and may become unreachable.
- **Cause:** `[ESP401]P=… V=…` is built by plain string concatenation. FluidNC's `get_param` also stops at
  the first unescaped space.
- **Fix:** Escape spaces and backslashes with `\`, then `encodeURIComponent` the whole command.

### 22. Comment lines starting with `##` are read as disabled keys and silently reset later settings
[yaml.ts](src/config/yaml.ts#L15-L28) · Config
- **Symptom:** A banner comment such as `####### Motor` (or `## note`) inside the `x:` block attaches the
  following lines to the wrong parent. Those settings fall back to defaults (`max_travel_mm` read back
  as 1000; reproduced), and Save writes the defaults to the controller. FluidNC treats every `#` line
  as a comment.
- **Fix:** Treat `##` as a disabled marker only when the rest is a valid `key:` line; otherwise skip it
  without touching the indent stack.

### 23. Parameters, expressions and O-word lines are parsed as moves to 0 and change the motion mode
[parser.ts](src/toolpath/parser.ts#L43-L74), [parser.ts](src/toolpath/parser.ts#L147-L153) · G-code parsing
- **Symptom:** In the preview, `G1 X#1` and `G1 X[2*3]` draw moves to X0. In `o100 if [#5 GT 0]` the G of
  `GT` is read as G0, so the next feed move is drawn and simulated as a rapid. `AND` becomes an A-axis
  word, `MOD` becomes M0, and `F` in `if` sets the feed to 0. FluidNC runs all of these correctly.
- **Cause:** `readFloat` matches `/[+-]?[\d\.]*/`, which can match an empty string, and `Number('')` is 0.
  `#`, `[` and `O` aren't handled. The parameter and expression code in `parameters.ts` and
  `expression.ts` is never called, and it has bugs of its own: `get_numbered_param` and
  `set_numbered_param` are empty stubs, named parameters read `.text` but `.name` is what's filled in,
  `case 'R'` should be `case 'O'` for OR, and `read_atan` uses `atan2(0, …)`.
- **Fix:** Return NaN for an empty match, and skip O-word and parameter lines until that code is
  hooked up and fixed.

### 24. Opening a second file before the first finishes loading can show one file and run another
[program.ts](src/ui/program.ts#L14-L29) · UI
- **Symptom:** Open file A, then file B before A finishes downloading. A's toolpath is shown under B's
  name, and Start runs B. A failed fetch (404, network error, `#` in the name) gives an unhandled
  rejection, or shows the HTTP error body as G-code and enables Start.
- **Cause:** The fetch callback writes into the module-level `gCodeFile` (which is already B). There is
  no `response.ok` check and no `.catch`, and the path isn't encoded.
- **Fix:** Keep a local reference and ignore stale results. Check `response.ok`, add a `.catch`, and
  encode the path segments.

### 25. Conversational hole moves send raw coordinates with no unit handling
[conversational.ts](src/ui/conversational.ts#L374-L435) · UI
- **Symptom:** In G20, tapping a bolt-circle or grid hole sends e.g. `G0 X25.0000`. If the values are
  meant as mm (the defaults clearly are), the machine rapids 25 inches. Either way the crosshair is
  wrong in G20, because it compares the same values against `wpos` (always mm).
- **Cause:** The move uses raw setting values while the crosshair treats them as mm. `G90` and `G0` are
  also sent as two separate requests.
- **Fix:** Settle on mm and send `G21 G90 G0 X… Y…` in one block (or convert with `mmToCurrent`).

### 26. Canvas tap positions ignore `object-fit: contain`, so taps hit the wrong setting or hole
[conversational.ts](src/ui/conversational.ts#L235-L281) · UI
- **Symptom:** When the canvas cell isn't 10:7, taps on labels or holes miss, or open the wrong setting,
  or send the machine to the wrong hole (a `G0`).
- **Cause:** The drawing is scaled uniformly and centered, but the click handler maps x and y with
  separate scales over the whole element and ignores the letterbox offset.
- **Fix:** Use `s = min(rect.w/canvas.w, rect.h/canvas.h)` plus the centering offset, or size the canvas
  bitmap to its CSS box.

### 27. The DRO numpad's Get button shows the mm value in inch mode, so Set applies the wrong position
[dro.ts](src/ui/dro.ts#L35-L38) · UI
- **Symptom:** In G20 with X = 1.000 in: tap the DRO, press Get, then Set. The display shows 25.400 and
  Set sends `G10 L20 P0 x25.4`.
- **Cause:** The getter formats `getAxisPosition()` (mm) without converting; only the number of
  decimals changes in inch mode.
- **Fix:** Use `mmToDisplay(getAxisPosition(axis))`, as `btnHalfAxis` already does with `mmToCurrent`.

### 28. Lathe min/max/pitch are stored in mm but sent unconverted in G-code
[lathe.ts](src/ui/lathe.ts#L42-L56) · UI
- **Symptom:** In G20, Min = -1 in is stored as -25.4 and sent as `G0 X-25.4`; a pitch of 0.05" is sent as
  `F1.27`.
- **Cause:** `CoordinateButton` stores mm (`currentToMm`), but lathe.ts puts `getValue()` straight into
  `G0`/`G32`/`F`.
- **Fix:** Convert with `mmToCurrent`, or prefix the commands with `G21`.

### 29. `selectTab` throws when the default tab doesn't exist (lathe with default tab "Program"), so the main area stays empty
[tabs.ts](src/ui/tabs.ts#L47-L56) · UI
- **Symptom:** Default tab = Program plus a lathe controller: startup throws
  `Cannot find element with id: Program`. Only the side menu is shown, and `requestModes()` and
  `askMachineBbox()` never run.
- **Cause:** `getButton()` throws when the element is missing, so the null check after it never runs.
  The old tab's content has already been removed by then.
- **Fix:** Check `tabs.has(newTab)` first and fall back to the Manual tab.

### 30. The numpad's keyboard handler is never registered, and arrow keys still jog the machine behind it
[numpad.ts](src/ui/numpad.ts#L23-L181) · UI
- **Symptom:** With a numpad open, typing digits, Enter or Escape does nothing, but arrow keys and
  PageUp/PageDown start real jogs behind the dialog.
- **Cause:** `Numpad.keyPress()` is never registered. The numpad's input is disabled, so `isInputFocused`
  stays false and the jog handler stays active.
- **Fix:** Register `keyPress` while the numpad is open and stop propagation, or have JogController
  ignore keys while a modal is open.

### 31. File names go into `innerHTML`, so a crafted file name can inject HTML or script
[fsdialog.ts](src/fs/fsdialog.ts#L60-L123), [ui.ts](src/ui/ui.ts#L49) · Dialogs/files
- **Symptom:** A LittleFS file named e.g. `<img src=x onerror=alert(1)>` (which the dialog's own "New"
  button can create) runs script when the Files dialog lists it, or in the rename and delete dialogs.
  Names containing `<` or `&` also display wrongly. (FAT doesn't allow `< > "`, so the SD card isn't
  affected. Electron's context isolation keeps this inside the page.)
- **Cause:** `label()`, `button()`, `panel()` and `setLabel()` set `innerHTML` for every string.
  `textInput` also passes `value` as the input's inner HTML. `AlertDialog` renders server text the same
  way.
- **Fix:** Render untrusted strings with `textContent` or text nodes, and stop passing `value` as content
  in `textInput`.

### 32. File commands and downloads use `encodeURI`, so names with `&`, `#` or `+` act on the wrong file
[fs.ts](src/fs/fs.ts#L109-L115) · Dialogs/files
- **Symptom:** Deleting `part#2.nc` sends `filename=part` and drops `&path=`, so the server acts in the
  root folder. `A&B.nc` becomes `A`, and `Bracket+Mount.nc` becomes `Bracket Mount.nc`. Downloads
  (`fsdialog.ts:102-109`) and `loadGCodeFile` fetch truncated URLs.
- **Fix:** `encodeURIComponent` every query value, and encode each path segment in URLs.

### 33. After uploading into a subfolder, the dialog shows the root folder's files under the subfolder's name
[fs.ts](src/fs/fs.ts#L82-L107) · Dialogs/files
- **Symptom:** Upload a file inside `/jobs/`: the file is saved correctly, but the list switches to the
  root folder's files while the label still says `/jobs/`. Folder taps, deletes and renames from that
  list then act on the wrong paths.
- **Cause:** `path` is sent only as a multipart form field. FluidNC's `hasParam("path")` only looks at
  query parameters (ESPAsyncWebServer `isPost() == post`), so it returns the root listing. The
  simulator reads query and form values together, which hides this.
- **Fix:** Add `?path=…` to the POST URL, or reload the listing after the upload.

### 34. Electron: entering the server URL fails because `window.serverUrl` is read-only
[preload.js](preload.js#L4), [socket.ts](src/http/socket.ts#L37-L41) · Build
- **Symptom:** Without `SERVER_URL` (packaged app, or `gulp run` without `--url`), entering the URL in the
  prompt does nothing, and the console shows
  `Cannot assign to read only property 'serverUrl'`.
- **Cause:** `contextBridge.exposeInMainWorld('serverUrl', undefined)` defines a read-only global, and the
  strict-mode bundle then fails when it assigns to it. (Based on Electron's documented contextBridge
  behavior; not run.)
- **Fix:** Only expose the key when it's set, or expose an object, and keep the user-entered URL in a
  module variable.

### 35. The simulator handles G38.6 (the UI's only probe command) wrong: it uses modal G90/G20 and ignores P
[fluidnc-web-sim.py](fluidnc-web-sim.py#L658-L769) · Simulator
- **Symptom:** `G38.6 Z-20 F100 P<offset>` is treated as an absolute move to work Z=-20, which can move
  the tool up and raise ALARM:5 when FluidNC would touch off. In G20 it also scales Z and F by 25.4.
  P is ignored, so bug 10 can't be seen in the simulator.
- **Cause:** In FluidNC, G38.6-9 are incremental, always in mm, and apply P to the WCS on contact
  (`GCode.cpp:452-455, 1274`, `MotionControl.cpp:380-397`). The simulator treats every G38.x as a modal
  G38.2. `probe_missed` also leaves out G38.8.
- **Fix:** Map G38.6-9 to G38.2-5 with a "non-modal" flag: no unit conversion, incremental target, and
  set the WCS from P on contact. Add G38.8 to the probe-failure alarm list.

### 36. The simulator stops file jobs on "unsupported command" and sends a stray `error:N`
[fluidnc-web-sim.py](fluidnc-web-sim.py#L829-L849) · Simulator
- **Symptom:** A file line like `G43 H1` stops the simulated job, while FluidNC logs it and keeps going.
  The simulator also sends `error:20` to every client, which the UI treats as the reply to whatever
  command is first in its queue (rejecting e.g. a polled `?`).
- **Cause:** FluidNC's `InputFile::ack` sends only `[MSG:ERR: Error N … at line L]`, with no `error:N`
  line, and doesn't stop the job for error 20.
- **Fix:** Match that behavior.

---

## Low

### 37. Status fields that FluidNC leaves out when inactive are never cleared (A, Pn, Ln, SD)
[machine.ts](src/machine/machine.ts#L167-L274) · Machine control
- **Symptom:** After M5 the Run label still says "CW". The Pins menu shows pins that have since
  released. `Ln` and `sdPercent` keep their last values after a job. (The second checker ruled out a
  suspected `NaN` from the "SD: … Sent" message: that string can't appear in a report.)
- **Cause:** Each new state is a copy of the previous one, and fields are only overwritten when their
  tag is present.
- **Fix:** Reset `pins`, `lineNumber`, `sdPercent` and `sdName` before each report is parsed, and reset
  the spindle direction when `Ov` is present without `A`.

### 38. MPG lock buttons stay disabled after startup until the user switches tabs
[machine.ts](src/machine/machine.ts#L319-L333) · Machine control
- **Cause:** The first forced redraw happens before config.yaml has loaded, so every button is drawn
  disabled. Later reports carry the same `MPG:` value, so the buttons are never redrawn.
- **Fix:** Redraw (`updateState(currentState, true)`) once `machineSettings.load()` finishes.

### 39. The distance, WCS, spindle and coolant toggles never update unless Report Type is Auto
[modal.ts](src/machine/modal.ts#L127-L150) · Machine control
- **Symptom:** With Polling or None, pressing ABS sends G91 but the button keeps showing ABS, so it can
  never switch back. The WCS toggle always sends G55.
- **Fix:** Send `$G` after each toggle, as `toggleUnits` does.

### 40. The "Report" connection monitor ignores the report type and interval, so the UI reconnects over and over
[socket.ts](src/http/socket.ts#L65-L72) · Comms
- **Symptom:** With Report Type = None, or a report interval longer than the 2 s recovery period, the UI
  disconnects and reconnects about every 4 s. Stock FluidNC (without your `motionState()` change) also
  stops auto-reports while idle, which causes the same loop.
- **Fix:** Use report monitoring only when reports are enabled, with
  `max(recovery period, a few × interval)` as the timeout.

### 41. "Settings saved. Restart FluidNC?" appears even when the upload failed
[http.ts](src/http/http.ts#L163-L170) · Config
- **Cause:** `writeFile` never checks `response.ok`, so FluidNC's 500 responses look like success.
  Failed preference saves therefore never trigger the undo either.
- **Fix:** Throw when `!response.ok`, as `sendHttpRequest` already does.

### 42. `G43.1 Z<offset>` is drawn as a move to Z = offset
[parser.ts](src/toolpath/parser.ts#L88-L144) · G-code parsing
- **Symptom:** `G43.1 Z12` draws a rapid to Z12, and every later move that doesn't set Z is drawn at the
  wrong height (bounds, cut detection and stock simulation are all affected).
- **Fix:** Add 43 (and 49) to `AXIS_WORD_CONSUMERS`.

### 43. Fraction tool sizes after a tool number (`T1 1/4`) are read as mixed numbers
[gcodeModel.ts](src/toolpath/gcodeModel.ts#L147-L150) · G-code parsing
- **Symptom:** `(T1 1/4 end mill)` gives 31.75 mm instead of 6.35, and `(Tool 3 - 1/4 endmill)` gives
  82.55 mm. The wrong size goes into the preview, the stock size and the simulation, with no warning.
- **Fix:** Don't treat a number attached to a letter as the whole-number part (lookbehind
  `(?<![A-Za-z\d.])`), and require `-` or a single space directly before the fraction.

### 44. The "V angle" setting is ignored unless "Tool type" is also overridden
[gcodeModel.ts](src/toolpath/gcodeModel.ts#L171-L181) · Rendering
- **Fix:** Apply `toolAngleOverride` on its own, e.g. whenever it is set and the tool is a V-bit.

### 45. `display.clear()` keeps the old file, so changing a preview setting brings back the previous toolpath
[display.ts](src/toolpath/display.ts#L291-L297) · Rendering
- **Symptom:** Load file A, then a file B of 1 MB or more, then change any preview setting: A's toolpath
  is drawn under B's name.
- **Fix:** Also reset `gcodeFile` (and `newFile`) in `clear()`.

### 46. Preview progress shading follows any `SD:` progress, including macros, and stays after the run
[display.ts](src/toolpath/display.ts#L285-L309) · Rendering
- **Symptom:** Running a macro greys out part of the loaded program (FluidNC reports macro progress as
  `SD:`), and the shading stays afterwards (see bug 37).
- **Fix:** Apply progress only when `sdName` matches the loaded file (compare by suffix), and reset it
  when a report has no `SD:` field.

### 47. A CoordinateButton without an icon puts its name into the numpad's Get value, so Set stores NaN
[coordinateButton.ts](src/ui/coordinateButton.ts#L36-L47) · UI
- **Symptom:** Lathe Min → Get → type a digit → Set: the button shows `min NaN`, and Rapid Left sends
  `G0 XNaN`.
- **Fix:** Give CoordinateButton its own numpad getter based on the setting value, and reject NaN.

### 48. A grid pattern with a negative Delta X/Y is drawn off the canvas
[grid.ts](src/ui/conversational/grid.ts#L37-L50) · UI
- **Symptom:** With 3 holes and Delta X = -10, two holes are drawn outside the canvas and can't be
  tapped.
- **Cause:** The centering uses `abs()` while the hole offsets keep their sign. The crosshair code in
  `conversational.ts:423-430` has the same mistake.
- **Fix:** Center on the signed midpoint `(n-1)*d/2`, and use `abs()` only for the scale.

### 49. The bolt circle's "Angle Span" can't be edited, so partial arcs are impossible
[circular.ts](src/ui/conversational/circular.ts#L88-L94) · UI
- **Fix:** Add a `drawSettingLabel` for `angle_span`.

### 50. The Status dialog drops the last character of `[MSG:…]` values and can fail to open
[statusdlg.ts](src/dialog/statusdlg.ts#L45-L55) · Dialogs/files
- **Symptom:** The MAC address shows as `AA-BB-CC-DD-EE-F`. In AP+STA mode an empty `[MSG:]` line makes
  `value.trim()` throw, and the dialog never opens.
- **Cause:** Same off-by-one as the old MPG bug (`length - 2`). Pairs without a value aren't skipped.
- **Fix:** Use `length - 1`, skip entries with no value, split only on the first separator, and add a
  `.catch`.

### 51. File operations ignore the server's `status`, so failures are silent and a missing SD card shows a TypeError
[fs.ts](src/fs/fs.ts#L131-L150) · Dialogs/files
- **Symptom:** A failed rename or delete just redraws the unchanged list. With no SD card the dialog
  shows "Cannot read properties of undefined (reading 'length')" instead of "No SD card". Entering a
  folder that has disappeared gives an unhandled rejection and leaves `currentPath` pointing at it.
- **Fix:** Check `status` and the presence of `files`, show an alert on failure, add `.catch` handlers,
  and change `currentPath` only after the listing succeeds.

### 52. Closing the Files dialog before the listing arrives shows a bogus error and can close another dialog
[fsdialog.ts](src/fs/fsdialog.ts#L26-L32) · Dialogs/files
- **Cause:** When the listing arrives after the dialog has closed, `updateFiles` throws, and the
  `.catch` closes whatever modal is on top, then rethrows.
- **Fix:** Track a `closed` flag and ignore late responses. Look up elements through `this.dialog`
  instead of global ids.

### 53. Tapping a file during an upload still loads it, although the dialog refuses to close
[fsdialog.ts](src/fs/fsdialog.ts#L130-L133) · Dialogs/files
- **Fix:** Have `close()` return whether it actually closed, and call the action only if it did.

### 54. Simulated MPGs start locked and keep their lock state after a restart
[fluidnc-web-sim.py](fluidnc-web-sim.py#L231-L275) · Simulator
- **Symptom:** The simulator reports `MPG:0` at boot, while FluidNC starts every MPG unlocked
  (`MPG.h` `_locked = false`), so it reports `MPG:1` for X.
- **Fix:** In `power_on()`, set `mpg_unlocked` to the mask of axes that have an MPG.

### 55. Simulator homing defaults differ from FluidNC
[fluidnc-web-sim.py](fluidnc-web-sim.py#L549-L558) · Simulator
- **Symptom:** With the bundled mill config, `$H` homes X and Y in the simulator, while FluidNC logs "No
  homing cycles defined" and goes to Alarm. Axes with `cycle: -1` are skipped instead of having their
  position set, and `$HX` on an axis with `cycle: 0` returns error:5.
- **Fix:** Default `cycle` to 0. Let `$Hx` home that axis whatever its cycle is. Handle `-1` by setting
  `mpos` directly, and alarm when there is nothing to home.

### 56. The simulator sends no status reports by default
[fluidnc-web-sim.py](fluidnc-web-sim.py#L229) · Simulator
- **Cause:** FluidNC starts each WebSocket client with a 200 ms report interval (`WSChannel.cpp:19`). The
  simulator starts at 0 and uses one interval for all clients. This only matters with Report Type =
  None (see bug 40).
- **Fix:** Default to 200 ms for each client.

### 57. Jest also runs the compiled `dist/**/*.test.js` files, which fail to parse
[jest.config.js](jest.config.js#L2-L8) · Build
- **Symptom:** After any build, `npm test` reports 12 extra failing suites (`Cannot use import statement
  outside a module`). (Separately, 15 tests in `src/config/settings.test.ts` and
  `machinesettings.test.ts` were already failing before this review.)
- **Fix:** Add `testPathIgnorePatterns: ['/node_modules/', '<rootDir>/dist/']` (or
  `roots: ['<rootDir>/src']`).

---

## Fixed

### F1. Each arrow-key press sent three jogs (fixed 2026-12-05)
`MillUI` built one `JogPanel` per tab, and each one added its own `window` key listeners and had its own
jog-speed setting. Now a single, lazily created `JogController` in
[jogPanel.ts](src/machine/jogPanel.ts) owns the listeners and the setting, and each `JogPanel` only
builds the per-tab buttons. Regression test: [jogPanel.test.ts](src/machine/jogPanel.test.ts).

### F2. The MPG lock state was never read from status reports (fixed 2026-12-05)
`processMachineState` used `substring(1, length - 2)` on an already-trimmed report, which cut the
digit off the final `MPG:<n>` field. `state.mpgs` was always `NaN`, so the lock icons always showed
locked and were redrawn on every report (the `$TLx` toggle itself worked). Now uses `length - 1`
([machine.ts](src/machine/machine.ts#L169-L170)). Regression test:
[machine.test.ts](src/machine/machine.test.ts).

### F3. The demo config had stale MPG settings (fixed 2026-12-05)
`max_rpm` and `max_rate_factor` came from the original MPG code (FluidNC `origin/mpg`) and were
replaced by `gain` in `my-changes-2`. They were removed from `test_files/mill/localfs/config.yaml` and,
in the FluidNC repo, from `FluidNC/data-demo/config.yaml` and `FluidNC/data/config.yaml`.
