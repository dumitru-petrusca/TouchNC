# Known Bugs

Found by reviewing the whole codebase (2026-12-05). Eight read-only review agents each covered one
area (machine control, comms, config, G-code parsing, toolpath rendering, UI widgets, dialogs/files,
simulator/build), and a second agent independently re-checked every reported bug against the code
and the FluidNC firmware source (`../FluidNC`, branch `my-changes-2`). Corrections from that check
are included below; claims that didn't hold up were removed. Several were reproduced with scratch
jest runs or node.

**Update 2026-12-07:** the unit-test push (line coverage 52% → 97%) found more bugs. Each was first
written as a skipped test describing the correct behavior, then fixed, so every fix below has a
regression test. Bugs that were fixed are moved to [Fixed](#fixed); entries that were only partly fixed
now describe what is left. New open bugs found by the tests are numbered 58 and up.

Line numbers are as of the review that found the bug. Severity reflects the impact on a real machine:
**High** = wrong machine motion, data loss, or a feature that can't be used; **Medium** = wrong behavior
with a realistic trigger; **Low** = cosmetic, rare, or simulator/test-only.

| Severity | Open | Fixed |
| --- | --- | --- |
| High | 3 | — |
| Medium | 11 | 2 (16, 17) |
| Low | 21 | 5 (38, 42, 50, 52, 57) |
| Not in the review | — | 15 (F4, F12–F25) |

---

## High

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

---

## Medium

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

### 18. Reconnecting closes the dialog the user had open
[main.ts](src/main.ts#L19-L24), [connectdlg.ts](src/dialog/connectdlg.ts#L92-L102) · Comms / Dialogs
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

### 22. Comment lines starting with `##` are read as disabled keys and silently reset later settings
[yaml.ts](src/config/yaml.ts#L15-L28) · Config
- **Symptom:** A banner comment such as `####### Motor` (or `## note`) inside the `x:` block attaches the
  following lines to the wrong parent. Those settings fall back to defaults (`max_travel_mm` read back
  as 1000; reproduced), and Save writes the defaults to the controller. FluidNC treats every `#` line
  as a comment.
- **Fix:** Treat `##` as a disabled marker only when the rest is a valid `key:` line; otherwise skip it
  without touching the indent stack.

### 23. Parameters, expressions and O-word lines are parsed as moves to 0 and change the motion mode
[parser.ts](src/toolpath/parser.ts#L43-L74), [parser.ts](src/toolpath/parser.ts#L150-L156) · G-code parsing
- **Symptom:** In the preview, `G1 X#1` and `G1 X[2*3]` draw moves to X0. In `o100 if [#5 GT 0]` the G of
  `GT` is read as G0, so the next feed move is drawn and simulated as a rapid. `AND` becomes an A-axis
  word, `MOD` becomes M0, and `F` in `if` sets the feed to 0. FluidNC runs all of these correctly. A
  letter with no number at all (`G X5`) is also read as 0.
- **Cause:** `readFloat` matches `/[+-]?[\d\.]*/`, which can match an empty string, and `Number('')` is 0.
  `#` words are logged and skipped, and `[` and `O` aren't handled. (The unused `parameters.ts` and
  `expression.ts` interpreters, which had many bugs of their own, were deleted on 2026-12-07.)
- **Fix:** Return NaN for an empty match, and skip O-word, parameter and expression lines (with a
  validation warning) until parameters are supported.

### 29. When the default tab doesn't exist (lathe with default tab "Program"), the main area stays empty
[tabs.ts](src/ui/tabs.ts#L51-L64), [main.ts](src/main.ts#L63) · UI
- **Partly fixed 2026-12-07:** `selectTab` no longer throws for an unknown tab (it keeps the current tab),
  so `requestModes()` and `askMachineBbox()` now run. Regression test:
  [tabs.test.ts](src/ui/tabs.test.ts).
- **Still open:** at startup no tab has been shown yet, so ignoring the missing default tab leaves the
  main area empty.
- **Fix:** In `buildUI`, fall back to the Manual tab when the default tab doesn't exist.

### 31. File names go into `innerHTML`, so a crafted file name can inject HTML or script
[fsdialog.ts](src/fs/fsdialog.ts), [ui.ts](src/ui/ui.ts#L49) · Dialogs/files
- **Symptom:** A LittleFS file named e.g. `<img src=x onerror=alert(1)>` (which the dialog's own "Folder"
  button can create) runs script when the Files dialog lists it, or in the rename and delete dialogs.
  Names containing `<` or `&` also display wrongly. (FAT doesn't allow `< > "`, so the SD card isn't
  affected. Electron's context isolation keeps this inside the page.)
- **Cause:** `label()`, `button()`, `panel()` and `setLabel()` set `innerHTML` for every string, and the
  redesigned Files, Confirm, Alert and Input dialogs still pass names through them. `textInput` also
  passes `value` as the input's inner HTML.
- **Fix:** Render untrusted strings with `textContent` or text nodes, and stop passing `value` as content
  in `textInput`.

### 33. After uploading into a subfolder, the dialog shows the root folder's files under the subfolder's name
[fs.ts](src/fs/fs.ts#L82-L107) · Dialogs/files
- **Symptom:** Upload a file inside `/jobs/`: the file is saved correctly, but the list switches to the
  root folder's files while the breadcrumb still says `/jobs/`. Folder taps, deletes and renames from
  that list then act on the wrong paths.
- **Cause:** `path` is sent only as a multipart form field. FluidNC's `hasParam("path")` only looks at
  query parameters (ESPAsyncWebServer `isPost() == post`), so it returns the root listing. The
  simulator reads query and form values together, which hides this. `uploadTextFile` (used by
  conversational Save…) does the same, but only ever uploads to `/`.
- **Fix:** Add `?path=…` to the POST URL, or reload the listing after the upload.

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

### 37. `Ln` and SD job fields keep their last values after a job
[machine.ts](src/machine/machine.ts#L252-L310) · Machine control
- **Partly fixed:** `Pn` is cleared on every report (2026-12-06), and the spindle/coolant (`A:`) part is
  fixed (F12).
- **Still open:** `lineNumber`, `sdPercent` and `sdName` keep their last values after a job, because each
  new state is a copy of the previous one and these fields are only overwritten when their tag is present.
- **Fix:** Reset `lineNumber`, `sdPercent` and `sdName` before each report is parsed.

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

### 43. Fraction tool sizes after a tool number (`T1 1/4`) are read as mixed numbers
[gcodeModel.ts](src/toolpath/gcodeModel.ts#L236-L250) · G-code parsing
- **Symptom:** `(T1 1/4 end mill)` gives 31.75 mm instead of 6.35, and `(Tool 3 - 1/4 endmill)` gives
  82.55 mm. The wrong size goes into the preview, the stock size and the simulation, with no warning.
  The "Use T<n>" button on the Manual page reads tool names the same way.
- **Fix:** Don't treat a number attached to a letter as the whole-number part (lookbehind
  `(?<![A-Za-z\d.])`), and require `-` or a single space directly before the fraction.

### 44. The "V angle" setting is ignored unless "Tool type" is also overridden
[gcodeModel.ts](src/toolpath/gcodeModel.ts#L171-L181) · Rendering
- **Fix:** Apply `toolAngleOverride` on its own, e.g. whenever it is set and the tool is a V-bit.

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

### 51. File operations ignore the server's `status`, so failures are silent and a missing SD card shows a TypeError
[fs.ts](src/fs/fs.ts#L131-L150) · Dialogs/files
- **Symptom:** A failed rename or delete just redraws the unchanged list. With no SD card the dialog
  shows "Cannot read properties of undefined (reading 'length')" instead of "No SD card". Entering a
  folder that has disappeared leaves `currentPath` pointing at it. (Since 2026-12-07 the Files dialog
  shows an alert for rejected requests instead of an unhandled rejection.)
- **Fix:** Check `status` and the presence of `files`, and change `currentPath` only after the listing
  succeeds.

### 53. Tapping a file during an upload still loads it, although the dialog refuses to close
[fsdialog.ts](src/fs/fsdialog.ts) · Dialogs/files
- **Cause:** `fileSelected` calls `close()`, which shows "Busy..." and stays open, and then calls the
  action anyway.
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

### 58. File names with `&` or `<` show as `&amp;` / `&lt;` in the Messages drawer
[display.ts](src/toolpath/display.ts#L382-L398), [messages.ts](src/messages/messages.ts#L71) · Rendering
- **Cause:** The program check escapes the file name and issue text before calling `messages.info/error`,
  and `messages.ts` escapes again for its HTML copy. The drawer and toasts show `entry.text` with
  `textContent`, so the first escaping shows up literally.
- **Fix:** Pass plain text to `messages`; it already escapes where HTML is built.

### 59. SD file paths may get a double slash
[fs.ts](src/fs/fs.ts#L160-L175) · Dialogs/files
- **Cause:** `parseResponse` builds paths as `response.path + "/" + name`. If the firmware returns the
  folder with a trailing slash (`/` or `/sub/`), paths become `//x.nc` and downloads go to `/SD//x.nc`.
  Not checked against FluidNC's actual response format.
- **Fix:** Join with a single slash whatever the folder ends with.

### 60. The preview ignores machine-coordinate moves, so later moves start from the wrong point
[parser.ts](src/toolpath/parser.ts#L88-L92), [toolpath.ts](src/toolpath/toolpath.ts) · G-code parsing
- **Symptom:** `G53 G0 Z0`, `G28` and `G30` draw nothing and don't change the position, so the moves after
  them are drawn (and checked against the stock) from where the tool was before. G92 with no axes is also
  accepted as a reset, where LinuxCNC and Grbl reject it.
- **Fix:** At least warn in the program check, or approximate G53/G28/G30 from the machine travel and
  WCO that the UI already reads.

### 61. A superseded height-grid simulation never settles its promise
[heightGrid.ts](src/toolpath/heightGrid.ts#L444) · Rendering
- **Cause:** A newer request terminates the running worker, but the older call's promise is never resolved
  or rejected. The display ignores stale results by token, so this only leaks the pending promise.
- **Fix:** Reject the superseded promise when its worker is terminated.

### 62. Menus build element ids from item text and never remove their document listener
[menu.ts](src/ui/menu.ts#L25-L43) · UI
- **Cause:** The content id is `id + 'menu-content'` (no dash), each item's id is its text (spaces, and two
  menus with the same item text get duplicate ids), and every `createMenu()` adds a document
  `pointerdown` listener that is never removed.
- **Fix:** Use generated, prefixed ids and remove the listener when the menu is destroyed.

### 63. The IP keypad accepts invalid addresses
[numpad.ts](src/ui/numpad.ts) · UI
- **Symptom:** `1..2`, `999.1.1.1`, a trailing dot and octets longer than 3 digits are all accepted; the
  only rules are at most 3 dots and the digit limit.
- **Fix:** Validate each octet (0-255, 1-3 digits) and require 4 octets before Set.

### 64. Status polling keeps running while disconnected, and a full command queue throws
[reporting.ts](src/http/reporting.ts), [http.ts](src/http/http.ts#L75-L83) · Comms
- **What's left of bug 16** after F5: polling isn't stopped in `disconnect()`, and when the queue holds 20
  commands `sendCommand` throws synchronously instead of rejecting, which would also drop Feed Hold or
  jog cancel. With the timer pile-up fixed, the queue rarely fills.
- **Fix:** Call `disableReporting()` in `disconnect()`, and return `Promise.reject` when the queue is full
  (but always let realtime characters through).

### 65. Minor code oddities
- `groupName('/general')` returns `" General"` with a leading space, so the reset confirm reads
  "Reset  General settings?" (the browser collapses the double space) ([settings.ts](src/config/settings.ts)).
- `spacer(size)` ignores `size` ([ui.ts](src/ui/ui.ts)) and `last(name, n)` ignores `n`
  ([common.ts](src/common/common.ts)).
- `SettingButtonGroup` registers a tab-select listener that is never removed, and an option icon whose
  enum value is 0 (`Icon.logo`) counts as "no icon" ([toggleButton.ts](src/ui/toggleButton.ts)).
- Round stock without a hole allocates twice the side vertices it uses; the extra zero vertices are
  never indexed ([heightGrid.ts](src/toolpath/heightGrid.ts#L253)).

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
([machine.ts](src/machine/machine.ts)). Regression test: [machine.test.ts](src/machine/machine.test.ts).

### F3. The demo config had stale MPG settings (fixed 2026-12-05)
`max_rpm` and `max_rate_factor` came from the original MPG code (FluidNC `origin/mpg`) and were
replaced by `gain` in `my-changes-2`. They were removed from `test_files/mill/localfs/config.yaml` and,
in the FluidNC repo, from `FluidNC/data-demo/config.yaml` and `FluidNC/data/config.yaml`. (The test
fixtures in `yaml.test.ts` and `machinesettings.test.ts` were updated on 2026-12-07.)

### F4. Unlock didn't work after an E-Stop, hard limit or soft limit alarm (fixed 2026-12-06)
FluidNC enters `State::Critical` for these alarms and ignores `$X` until it has been reset. `unlock()` now
resets first (Ctrl-X), waits for the post-reset `Grbl` banner, then sends `$X` and `$G`, and the red Alarm
button goes through `unlock()` too ([machine.ts](src/machine/machine.ts)). Regression tests:
[machine.test.ts](src/machine/machine.test.ts).

### F5 (bug 16). Status polling stacked another timer on every reconnect and reset (fixed 2026-12-07)
`reporting.start()` runs on every WebSocket open and every controller reset, and created a new polling
interval without clearing the old one, so `?` requests multiplied over a session. `start()` now clears the
previous timer first ([reporting.ts](src/http/reporting.ts)). Regression test:
[reporting.test.ts](src/http/reporting.test.ts). What's left is bug 64.

### F6 (bug 17). HTML injection from controller messages (fixed 2026-12-06)
`messages.ts` escapes all controller text before building HTML, and the Messages drawer and toasts render
entries with `textContent` ([messages.ts](src/messages/messages.ts),
[messagesui.ts](src/messages/messagesui.ts)). Tests: [messagesui.test.ts](src/messages/messagesui.test.ts).

### F7 (bug 38). MPG lock buttons stayed disabled after startup (fixed 2026-12-06)
The MPG buttons are redrawn when `machineSettingsChannel` reports that config.yaml has loaded
([machine.ts](src/machine/machine.ts)).

### F8 (bug 42). `G43.1 Z<offset>` was drawn as a move (fixed 2026-12-07)
`G43.1` is now an axis-word consumer, so its Z is the dynamic tool length offset and nothing is drawn or
checked against the stock ([parser.ts](src/toolpath/parser.ts)). Regression test:
[toolpath.test.ts](src/toolpath/toolpath.test.ts).

### F9 (bug 50). The Status dialog cut the last character of `[MSG:…]` values and could fail to open (fixed 2026-12-07)
The redesigned dialog parses `[ESP420]` with `parseEsp420`, which strips only the brackets, splits on the
first `=`, and handles `[MSG:No Wifi]` and empty lines ([statusdlg.ts](src/dialog/statusdlg.ts)). Tests:
[statusdlg.test.ts](src/dialog/statusdlg.test.ts).

### F10 (bug 52). Closing the Files dialog before the listing arrived showed a bogus error (fixed 2026-12-07)
The redesigned Files dialog tracks a `closed` flag and ignores responses that arrive after it closes, and
looks up its elements through its own references instead of global ids ([fsdialog.ts](src/fs/fsdialog.ts)).
Tests: [fsdialogActions.test.ts](src/fs/fsdialogActions.test.ts).

### F11 (bug 57). `npm test` failed out of the box (fixed 2026-12-07)
Jest now ignores `dist/` ([jest.config.js](jest.config.js)). The 15 failing tests in `settings.test.ts`
and `machinesettings.test.ts` are fixed too: their fixtures still had the removed `machine:` setting and
the old MPG keys, and one exposed F25.

### F12 (part of bug 37). The coolant and spindle display stayed on after they were turned off (fixed 2026-12-07)
The `A:` field lists everything that is on, but only the spindle was reset before reading it, so flood and
mist carried over from the previous report. FluidNC also leaves `A:` out entirely when the spindle and all
coolant are off (checked in `Report.cpp`), which left the old state showing. Both are handled now
([machine.ts](src/machine/machine.ts)). Regression tests:
[machineState.test.ts](src/machine/machineState.test.ts).

### F13. A G92 offset put arcs in the XZ and YZ planes in the wrong place (fixed 2026-12-07)
Arc points are permuted to the plane's axes (G18: z,x,y; G19: y,z,x), but the G92 offset was added
unpermuted, so in G18 the X offset landed on Z. The offset is now permuted the same way
([toolpath.ts](src/toolpath/toolpath.ts)). Regression test: [toolpath.test.ts](src/toolpath/toolpath.test.ts).

### F14. M2 was recorded as M3 (fixed 2026-12-07)
The M2 handler stored the spindle code `M3` as the program state ([toolpath.ts](src/toolpath/toolpath.ts)).

### F15. G-code line checksums ignored spaces (fixed 2026-12-07)
The checksum was computed after comments and all whitespace had been stripped. RepRap XORs every byte of
the raw line before `*`, so correctly checksummed lines with an odd number of spaces were reported as
failed ([parser.ts](src/toolpath/parser.ts)). Regression test: [parser.test.ts](src/toolpath/parser.test.ts).

### F16. The connection heartbeat check could never start (fixed 2026-12-07)
`if (interval_ping != null)` was the wrong way round, so the 10 s check was never started. It now starts
once, on the first PING ([socket.ts](src/http/socket.ts)). `check_ping()` itself is still empty.
Regression test: [socket.test.ts](src/http/socket.test.ts).

### F17. Walls of a cut running right across the stock were coloured as stock sides (fixed 2026-12-07)
`colorize` treated a triangle as a stock side when its three corners were on the stock outline. A slot from
one edge to the other has such walls. It now also requires the triangle's centre to be on the outline
([stockSim.ts](src/toolpath/stockSim.ts)). Regression test: [stockSim.test.ts](src/toolpath/stockSim.test.ts).

### F18. "3D preview unavailable" disappeared on the Manual page (fixed 2026-12-07)
When the 3D viewer can't be created (no WebGL), the reason was replaced by the (empty) program-check result
as soon as a valid program was rendered. It now stays while there is nothing more important to show
([preview3d.ts](src/ui/conversational/preview3d.ts)). Regression test:
[preview3d.test.ts](src/ui/conversational/preview3d.test.ts).

### F19. The jog speed buttons crashed with a stored speed that is no longer an option (fixed 2026-12-07)
`SettingButtonGroup` now falls back to the setting's default and stores it ([toggleButton.ts](src/ui/toggleButton.ts)).
Regression test: [toggleButton.test.ts](src/ui/toggleButton.test.ts).

### F20. The jog speed buttons crashed on a tab switch before they were built (fixed 2026-12-07)
The tab-select listener is registered in the constructor; `update()` now does nothing until `build()` has run.

### F21 (part of bug 29). Selecting a tab that doesn't exist left no tab showing (fixed 2026-12-07)
`selectTab` used `getButton()`, which throws, after it had already removed the current tab's content. It now
checks the new tab first and ignores unknown tabs ([tabs.ts](src/ui/tabs.ts)). See bug 29 for what's left.

### F22. The WiFi tab failed to load when the firmware didn't report a setting (fixed 2026-12-07)
A missing key in the `[ESP400]` response (e.g. an older FluidNC without `MDNS/Enable`) threw while parsing.
Missing settings are now left out, and the fields they control stay enabled ([wifi.ts](src/config/wifi.ts)).
Regression test: [wifi.test.ts](src/config/wifi.test.ts).

### F23. The Status dialog showed "Demo (undefined)" (fixed 2026-12-07)
It read the removed `/machine` setting; it now uses the machine type and axis count the firmware reports
([statusdlg.ts](src/dialog/statusdlg.ts)).

### F24. The Files dialog grew off the screen with many files (fixed 2026-12-07)
The list had no height limit, so the Close button and footer scrolled out of reach. The list now scrolls
inside a fixed-height dialog ([fsdialog.ts](src/fs/fsdialog.ts)).

### F25. Pin fields validated the stored pin instead of the typed one (fixed 2026-12-07)
`PinSetting.pinOk` ignored its argument and checked the current value, so every typed pin passed or failed
together ([settings.ts](src/config/settings.ts)). Regression test: [settings.test.ts](src/config/settings.test.ts).

### Not a bug: `label()` with a class drops the base label style
The tests first flagged this, but the 12 callers that pass a class (dialog titles, the file name over the
preview, the DRO machine positions) rely on not getting the base style's 40 px height. `label()` now says
so explicitly, and [ui.test.ts](src/ui/ui.test.ts) checks it.
