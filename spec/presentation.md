# Presentation

## Presentation
- [P1] **Top-level layout:** a fixed `60` px vertical left sidebar (`.mainMenu`) with the
  `"TouchNC"` logo tile (`#14304d` background, white `"Touch"`, `#ffc433` `"NC"`), vertical tab
  icons (`Manual`, `Program`, `CAM`, `Tools`, `Settings`, `WiFi`, `Preferences` on Mill; `Manual`,
  `Settings`, `WiFi`, `Preferences` on Lathe), and the Mill messages toggle at the bottom. Mill
  `Manual` stacks an 11-column top nav bar, the DRO + jog panel row, and the tab body
  (`minmax(0, 1fr)`). Mill `Tools` stacks a single combined top bar (`Menu`, active tool, `mm`/`in`
  units, inline XYZ readout + jog-speed strip `#tools-dro`, and `Fullscreen`) directly above the
  full-height tool table body (`minmax(0, 1fr)`). Mill `Program` stacks a simplified 7-column top
  nav bar (`Menu`, active tool, `mm`/`in` units, machine state/feed/RPM, `Coolant`, `Run`,
  `Fullscreen`) directly above the full-height body (`minmax(0, 1fr)`), with a compact stacked
  coordinate card (`#compact-dro`, tapping an axis row zeroes it when idle) at the top of the `242`
  px right sidebar above overrides and 3D viewer controls. `CAM` has only its file bar above the
  body ([R96]). Reference screens (`1366×768`, Dark theme): [B10] (`Manual`), [B11] (`Program`),
  [B12] (`Tools`), [B13] (DRO numpad), [B14] (`Settings`).
- [P2] **Themes:** `Light` and `Dark` themes controlled by `document.documentElement.dataset.theme`
  (`light` | `dark`) and CSS custom properties, persisted in `localStorage['touchnc.theme']` and
  `touchnc.json`. The 3D viewer canvas background syncs to `--viewer-bg` (`#ffffff` fallback).
- [P3] **Machine state colours** (shared by `#active-state` and `#btn-start`):
  - `Idle`: `#c4ebc4` background, `black` text
  - `Run`, `Jog`, `Home`: `#2f74d0` background, `white` text
  - `Hold`, `Door0`, `Door1`: `#ffc433` background, `black` text
  - `Alarm`: `#d93636` background, `white` text
  - `Check`: `#b99cf0` background, `black` text
  - `Sleep`: `#c8c8c8` background, `black` text
- [P4] **3D viewer palette:** cutting feeds `#1f5fd6`, plunges `#00a0a0`, rapids `#e8590c`,
  non-cutting feed links (`G1`/`G2`/`G3` lines carrying an inline `(LINK)` comment, such as native
  adaptive stay-down transits through cleared air) grey `#8b949e`, executed segments `#b0b0b0`, live
  tool marker translucent magenta `#d400d4` (`opacity 0.3`). Simulated stock mesh: uncut maple top
  `[0.87, 0.74, 0.56]`, sides/bottom `[0.74, 0.61, 0.45]`, machined walls slate
  `[0.36, 0.39, 0.44]`, machined floors depth-ramped from light blue `[0.60, 0.84, 0.97]` to deep
  blue `[0.08, 0.24, 0.62]`.
- [P7] **Cutting load palette** ([R163], [R164], [R165]): green `[0.20, 0.72, 0.29]` at `0 W`,
  yellow `[0.98, 0.82, 0.15]` at half the scale, red `[0.86, 0.15, 0.15]` at the scale's top and
  above, linear in between. The scale's top is the 99th percentile of `P` over the moves that remove
  material ([R160]), at least `1 W`. The legend `#stock-legend` (top right of [U30]) shows the mode
  (`Load (W)` or `Peak load (W)`), five swatches labelled in whole watts `0`, `25 %`, `50 %`, `75 %`
  and `≥` the top, and `<material> · kc <kc>`.
  - [E101] ([P7]): scale top `280 W` → legend `0`, `70`, `140`, `210`, `≥280`; `140 W` is yellow and
    `400 W` red.
- [P5] **Program lock visual state:** while `body.programRunning` is set, elements with
  `data-unsafe-while-running` dim to `opacity: 0.4` with `pointer-events: none`, except DRO work
  positions (`.btn.wpos`, which stay at full `opacity: 1` and `1.15em` as plain large readouts) and
  compact Program DRO axis rows (`.compactDroRow`, which stay at full `opacity: 1`). Numeric DRO
  readouts use `tabular-nums`.
- [P6] **Touch feedback:** every button press triggers the configured `Feedback` mode: `Tactile`
  calls `navigator.vibrate(200)`, `Audio` plays an embedded WAV click, and `None` is silent.
