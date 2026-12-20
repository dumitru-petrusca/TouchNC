# Messages

## Messages
- [M1] `"Firmware Identification Error"` alert with the HTTP error reason. (modal alert; [R2])
- [M2] `"Firmware parsing error: "` alert with the raw `[ESP800]` response. (modal alert; [R2])
- [M3] `"Connecting to FluidNC…"` on the blocking connection card; `"Connection successful"` close
  reason. (modal overlay; [R2], [R3], [R4])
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
- [M10] `"Cannot run"` alert when a multi-tool program has unmeasured tools. (modal alert; [R42],
  [I5])
- [M11] Probe error alerts (`"Error"` title, accompanied by audio beep): `"Probe failed"`,
  `"Probe timed out"`, or controller error text. (modal alert; [R63])
- [M12] `"T1 measured: reference set"` (info log; [R63], [R64])
- [M13] `"T<n> measured: +<offset>"` or `"T<n> measured: -<offset>"` (info log; [R63], [R64])
- [M14] `"Busy..."` alert when attempting to close the file dialog during an active upload. (modal
  alert; [R76], [R77])
- [M15] `"Cannot load preferences; using defaults instead."` (warning log; [R78])
- [M16] `"Set failed"` alert when saving preferences, `config.yaml`, or a Wi-Fi setting fails.
  (modal alert; [R79], [R84], [R88])
- [M17] `"T<n> shank hits the stock above its <FL> mm flute length"` (warning log; [R94])
- [M18] `"3D simulation does not show the undercut cut by T<n>"` (warning log; [R93])
- [M19] `"<file>: CAM plan in the file is unreadable; ignored."` (warning log; [R138])
- [M20] `"Tool conflict"` dialog:
  `"<file> uses T<n> <name> (<geometry>), but T<n> in the tool table is <name> (<geometry>)."` with
  `Skip plan`, `Use T<k>` (only when a slot is free) and `Overwrite T<n>`. (confirm dialog; [R139])
- [M21] `"<file> changed on disk; CAM plan saved to <name>.cam.step"` (warning log; [R142])
- [M22] `"Cannot save CAM plan to <file>: <reason>"` (error log; [R140], [R141])
- [M24] `"<file> changed in Dropbox; CAM plan saved to <name>"` (warning log; [R176])
- [M27] `"Set <G5x> origin for <setup> to machine X<x> Y<y> Z<z>? This overwrites the <G5x> work
  offset."` with `No` / `Yes`. (confirm dialog; [R187])
- [M28] `"Starting from full stock: <setup> could not be simulated"` (`#step-sim-bar` tooltip,
  `#cam-setup-start` in the setup tab's header and `simulate_operations` warning; warning log on
  `Verify` and `Generate G-code`; [R190], [R206])
- [M29] `"Toolpath enters the vise jaws in <setup>"` (operation error of native generation, prefixed
  `<op>: ` in `Generate G-code`, `Verify` and agent results; [R208])
- [M25] Dropbox sign-in: `"Set the Dropbox App Key in Preferences first"` (warning log),
  `"Dropbox connected"` (info log), `"Cannot connect Dropbox: <reason>"` (error log). ([R174])
- [M23] Tool table mismatch before `Generate G-code` (`#cam-tool-replace`, [R116]): title
  `"Replace tool table?"`, message listing each empty or differing slot and warning that continuing
  replaces the tool table and clears all measured tool length offsets; buttons `"Cancel"` and
  `"Replace & Generate"`.
