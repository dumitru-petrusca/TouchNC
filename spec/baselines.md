# Baselines

## Baselines
- [B1] Standard: RS274/NGC and FluidNC / GRBL 1.1 G-code dialect
  Source: FluidNC G-code documentation and GRBL 1.1 interface specification; Version: GRBL 1.1 /
  FluidNC 3.x
  Covers: [R47], [R48], [R49], [R50].
  Deviations: canned drill cycles (`G73`, `G76`, `G81`–`G89`), cutter radius compensation
  (`G41`/`G42`), `G43` table TLO, `G90.1` absolute IJK, `#` parameters and `O`-words are not
  simulated ([X4]).
- [B2] Standard: ESP3D WebUI v2 HTTP and WebSocket protocol
  Source: ESP3D-WEBUI / FluidNC web server interface; Version: ESP3D v2 / FluidNC 3.x
  Covers: [C1], [R2], [R3], [R7], [R8], [R74], [R87], [R88].
  Deviations: extended with custom FluidNC firmware commands in [C2].
- [B3] Golden file: FluidNC `sixpack_tmc` YAML round-trip fixture
  Path: `src/config/testdata/sixpack_tmc.edited.yaml`
  Compare: exact text
  Covers: [T2], [I7], [R83], [E27].
- [B4] Golden file: FluidNC `config.yaml` machine template schema (71 groups, 2723 settings),
  checked by `src/config/machinetemplate.test.ts`
  Path: `spec/ref/machine-template.json`
  Compare: exact text
  Covers: [T2], [R81], [R82], [R380], [R381].
  Updated: 2027-01-01: added axes/<a>/resonance_bands_hz (text, sparse) from the FluidNC fork ([R378], [E422])
  Updated: 2027-01-01: renamed axes/<a>/resonance_bands_hz to resonance_bands_mm_per_min (FluidNC fork now takes feed bands in mm/min) ([R378], [E422])
  Updated: 2027-01-01: w5500/wol_mac is a text setting instead of the IP keypad (a MAC has A-F and : or -) ([R377])
- [B5] Golden file: ESP32, I2SO and UART pin capability table (109 pins)
  Path: `spec/ref/esp32-pins.json`
  Compare: exact text
  Covers: [R85].
- [B6] Golden file: Conversational `Face` default mm G-code (`60 × 40 × 1.0`, `Ø6.35`, `T1`)
  Path: `spec/ref/conv-face.nc`
  Compare: exact text
  Covers: [R69], [R71].
- [B7] Golden file: Conversational `Circ Pocket` default mm G-code (`Ø30 × 5.0`, `Ø6.35`, `T1`)
  Path: `spec/ref/conv-circ-pocket.nc`
  Compare: exact text
  Covers: [R69], [R71].
- [B8] Golden file: Conversational `Rect Pocket` default mm G-code (`50 × 30 × 5.0`, `Ø6.35`, `T1`)
  Path: `spec/ref/conv-rect-pocket.nc`
  Compare: exact text
  Covers: [R69], [R71].
- [B9] Golden file: Conversational `Slot` default mm G-code (`40 × 10 × 5.0`, `Ø6.35`, `T1`)
  Path: `spec/ref/conv-slot.nc`
  Compare: exact text
  Covers: [R69], [R71].
- [B10] Reference image: Mill `Manual` tab with DRO, Jog panel, and `Facing` 3D preview (`1366×768`,
  Dark)
  Path: `spec/ref/screen-manual.png`
  Compare: at most 1% of pixels differ (threshold 0.1)
  Covers: [P1], [P2], [P3], [R21], [R24], [R68], [R70].
  Updated: 2026-12-11: Added CAM (STEP 3D viewer) sub-tab button to the Mill Manual sidebar
  (#manual-ops)
  Updated: 2026-12-11: CAM moved from the Manual sidebar to a top-level tab; CAM icon added to the
  main menu
  Updated: 2026-12-20: DRO cards with bare MPG lock icons, no plane label, Measure op
  Updated: 2026-12-22: The sidebar logo now toggles the menu; the top bar has no separate menu button.
  Updated: 2026-12-22: Added FS Feeds & Speeds sidebar tab icon
  Updated: 2026-12-22: Remove Run button from Mill Manual tab nav bar
  Updated: 2026-12-22: Uniform design tokens ([P11]): 6px buttons/inputs, 10px cards
  Updated: 2026-12-22: Uniform 50x50px Fullscreen button at 10px top/right inset ([R16], [P11])
  Updated: 2026-12-23: Manual tab icon changed to a manual gearshift pattern ([P1])
  Updated: 2026-12-23: Removed the WCS button from the Manual top bar (7 columns; TouchNC uses only G54, [D18])
  Updated: 2026-12-25: Make #tool a tappable tool picker button ([U94], [R302])
  Updated: 2026-12-25: Measure drops the hint text, empty result box and divider line ([R173])
  Updated: 2026-12-27: Manual setup fields use inline-labelled card buttons ([R375])
- [B11] Reference image: Mill `Program` tab with `Portafilter.txt` 3D stock simulation (`1366×768`,
  Dark)
  Path: `spec/ref/screen-program.png`
  Compare: at most 1% of pixels differ (threshold 0.1)
  Covers: [P1], [P4], [R40], [R44], [R45], [R52], [R53], [R55].
  Updated: 2026-12-11: Added the CAM tab icon to the Mill main menu
  Updated: 2026-12-14: Added live stock-removal simulation playback bar [U71] at bottom of Program
  3D viewport when a cuttable program is loaded ([R156])
  Updated: 2026-12-14: Simplified Program top bar (7 columns) and moved read-only stacked X/Y/Z DRO
  card into right sidebar
  Updated: 2026-12-14: Enlarged compact DRO X/Y/Z coordinate readout in Program right sidebar
  Updated: 2026-12-14: Restored mm/in units toggle to Program top bar (8 columns)
  Updated: 2026-12-14: Removed G54 WCS from Program top bar (7 columns: Menu, tool, units, state,
  Coolant, Run, Fullscreen)
  Updated: 2026-12-20: compact nav bar without plane; load chart in the simulation bar
  Updated: 2026-12-22: The sidebar logo now toggles the menu; the top bar has no separate menu button.
  Updated: 2026-12-22: Added FS Feeds & Speeds sidebar tab icon
  Updated: 2026-12-22: Uniform design tokens ([P11]): 6px buttons, 10px cards/sim bar
  Updated: 2026-12-22: Uniform 50x50px Fullscreen button at 10px top/right inset ([R16], [P11])
  Updated: 2026-12-23: Manual tab icon changed to a manual gearshift pattern ([P1])
  Updated: 2026-12-25: Make #tool a tappable tool picker button ([U94], [R302])
  Updated: 2026-12-25: Program view draws the CAM-style labelled origin triad ([R52], [R111])
  Updated: 2026-12-25: Taller compact DRO rows with larger work coordinates ([R21])
- [B12] Reference image: Mill `Tools` tab with 15-slot tool table and probe panel (`1366×768`, Dark)
  Path: `spec/ref/screen-tools.png`
  Compare: at most 1% of pixels differ (threshold 0.1)
  Covers: [P1], [R58], [R62].
  Updated: 2026-12-11: Added the CAM tab icon to the Mill main menu
  Updated: 2026-12-12: Added Measure/Geometry sub-tab bar to Tools side panel for structured T1-T15
  tool parameters in LocalFS tools.json ([R122])
  Updated: 2026-12-20: Tools tab compact DRO row with Z MPG toggle; in-program badge
  Updated: 2026-12-22: The sidebar logo now toggles the menu; the top bar has no separate menu button.
  Updated: 2026-12-22: Match Tools tab Z MPG lock button to Manual tab borderless red/green icon-only lock button ([R23])
  Updated: 2026-12-22: Removed Use program tools button from Tools page
  Updated: 2026-12-22: Added FS Feeds & Speeds sidebar tab icon
  Updated: 2026-12-22: Uniform design tokens ([P11]): 6px buttons/selects, 10px DRO strip
  Updated: 2026-12-23: Manual tab icon changed to a manual gearshift pattern ([P1])
  Updated: 2026-12-23: 3-column Tools page with live 3D tool and holder preview
  Updated: 2026-12-23: Restyle Tools right panel with inline-labelled card buttons and recessed segmented tabs
  Updated: 2026-12-23: Widen Tools left list column and tighten right controls column
  Updated: 2026-12-23: Tools top bar gains the Holders button (holder icon + text) left of Fullscreen ([R288])
  Updated: 2026-12-23: Tool/holder 3D preview opens from slightly below so the tool end tilts toward the viewer
  Updated: 2026-12-24: Highlight unmeasured defined tools with amber row accent, unmeasured badge, and Measure-tab warning banner
  Updated: 2026-12-25: Make #tool a tappable tool picker button ([U94], [R302])
  Updated: 2026-12-25: Tools top bar gains the Dropbox Export button ([U95], [R304])
  Updated: 2026-12-25: Icon-only Dropbox Import and Export buttons ([U95], [U96], [R304], [R307])
- [B13] Reference image: DRO axis numpad overlay (`1366×768`, Dark)
  Path: `spec/ref/screen-numpad.png`
  Compare: at most 1% of pixels differ (threshold 0.1)
  Covers: [P2], [R37], [R38].
  Updated: 2026-12-11: Added the CAM tab icon to the Mill main menu
  Updated: 2026-12-20: redesigned axis numpad (Zero, 1/2, Go to 0; red Cancel)
  Updated: 2026-12-22: The sidebar logo now toggles the menu; the top bar has no separate menu button.
  Updated: 2026-12-22: Added FS Feeds & Speeds sidebar tab icon
  Updated: 2026-12-22: Uniform design tokens ([P11]): 14px numpad modal, 6px keys, 8-col manual nav
  Updated: 2026-12-22: Numpad now uses unified vertically centered modal backdrop (display: flex) and 0.45 scrim
  Updated: 2026-12-22: Uniform 50x50px Fullscreen button on Manual top bar behind DRO numpad ([R16], [P11])
  Updated: 2026-12-23: Manual tab icon changed to a manual gearshift pattern ([P1])
  Updated: 2026-12-23: Manual top bar behind the DRO numpad without the WCS button (7 columns, [D18])
- [B14] Reference image: FluidNC `Settings` (`config.yaml`) editor tab (`1366×768`, Dark)
  Path: `spec/ref/screen-settings.png`
  Compare: at most 1% of pixels differ (threshold 0.1)
  Covers: [P1], [P2], [R82].
  Updated: 2026-12-11: Added the CAM tab icon to the Mill main menu
  Updated: 2026-12-20: settings screen refresh after layout changes
  Updated: 2026-12-22: Added FS Feeds & Speeds sidebar tab icon
  Updated: 2026-12-22: Uniform design tokens ([P11]): 10px cards, 6px buttons/inputs
  Updated: 2026-12-22: Uniform 50x50px Fullscreen button and 10px top/right inset on Settings ([R16], [P11])
  Updated: 2026-12-23: Manual tab icon changed to a manual gearshift pattern ([P1])
  Updated: 2026-12-23: Restyle Settings, WiFi, and Preferences with borderless sections and inline-labelled card pills
  Updated: 2026-12-23: Split Settings filter pills into finer categories (Board, Buses, Axes, Motors, Drivers, Homing, Spindle, Control, I/O)
  Updated: 2026-12-23: Add dedicated MPG filter pill, remove All filter, and shorten title to Settings
  Updated: 2026-12-23: Settings: X/Y/Z first on Axes, Spindle/ATC first on Spindle (Stepping moved out of the Configured top row)
  Updated: 2026-12-24: Settings: bus/pin acronyms capitalized (VSPI, SD Card, MISO, MOSI, SCK, CS, RXD, TXD, RTS, BCK, WS, IP) and Frequency (Hz)
  Updated: 2026-12-28: Settings: FluidNC my-changes-3 keys (I2SO Min Pulse/OE Pin, UART CTS/Passthrough); enum values matched ignoring case ([R379], [R380])
