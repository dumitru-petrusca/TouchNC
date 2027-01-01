# Presentation

## Presentation
- [P1] **Top-level layout:** a fixed `60` px vertical left sidebar (`.mainMenu`) with the
  `"TouchNC"` logo tile (`#14304d` background, white `"Touch"`, `#ffc433` `"NC"`), vertical tab
  icons (`Manual`, `Program`, `CAM`, `Tools`, `FS`, `Settings`, `WiFi`, `Preferences` on Mill;
  `Manual`, `Settings`, `WiFi`, `Preferences` on Lathe; `Manual` is a 5-speed manual gearshift
  pattern, the counterpart of `Program`'s automatic run), and the Mill messages toggle at the
  bottom. Mill `Manual` stacks a seven-column top nav bar without `#btn-start` (active tool,
  `mm`/`in` units, machine state, distance mode, `Spindle`, `Coolant`, `Fullscreen`; Lathe `Manual`
  keeps the eight-column top nav bar with `#btn-start`; no bar has a work offset selector, [D18]),
  the DRO strip (`#axis-position`: horizontal row of XYZ axis cards above an optional horizontal row
  of jog-rate buttons, hidden by default unless `Show Jog Bar` is enabled in {preferences}), and the
  tab body (`minmax(0, 1fr)`). Mill `Tools` stacks a single combined top bar (active tool, `mm`/`in`
  units, inline XYZ readout + optional jog-speed strip `#tools-dro`, `Holders` ([R288]) and
  `Fullscreen`) directly above the full-height three-column body (`minmax(0, 1fr)`): the 15-slot
  tool list (`#tools-list`), a live full-height 3D tool + holder assembly preview
  (`#tools-preview`), and the selected tool's `Measure` / `Geometry` controls (`#tools-side`). The
  logo toggles the navigation menu ([R32]); no top bar reserves space for a menu button. Mill
  `Program` stacks a six-column top nav bar (active tool, `mm`/`in` units, machine state/feed/RPM,
  `Coolant`, `Run`, `Fullscreen`) directly above the full-height body (`minmax(0, 1fr)`), with a
  compact stacked coordinate card (`#compact-dro`, tapping an axis row opens the axis dialog when
  idle) at the top of the `242` px right sidebar above overrides and 3D viewer controls. `CAM` has
  only its file bar above the body ([R96]). Mill `FS` (`Feeds & Speeds`, [U91]) is a full-page tab
  with no nav bar or DRO: a 4-field machine strip and clean toolbar above the full-width borderless
  overrides table ([R270]). `Settings`, `WiFi`, and `Preferences` render borderless three-column
  sections of full-row inline-labelled `--card-bg` pills beneath a top header bar with borderless
  filter/action pills and the `50 × 50` px `Fullscreen` button. Reference screens (`1366×768`, Dark
  theme): [B10] (`Manual`), [B11] (`Program`), [B12] (`Tools`), [B13] (DRO numpad), [B14]
  (`Settings`).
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
  - not connected (`Connecting…`, [R220]): `#6c757d` background, `white` text
- [P4] **3D viewer palette:** cutting feeds `#1f5fd6`, plunges `#00a0a0`, rapids `#e8590c`,
  non-cutting feed links (`G1`/`G2`/`G3` lines carrying an inline `(LINK)` comment, such as native
  adaptive stay-down transits through cleared air) grey `#8b949e`, executed segments `#b0b0b0`, live
  tool marker translucent magenta `#d400d4` (`opacity 0.3`). Simulated stock mesh: uncut maple top
  `[0.87, 0.74, 0.56]`, sides/bottom `[0.74, 0.61, 0.45]`, machined walls slate
  `[0.36, 0.39, 0.44]`, machined floors depth-ramped from light blue `[0.60, 0.84, 0.97]` to deep
  blue `[0.08, 0.24, 0.62]`.
- [P7] (removed 2026-12-16: replaced by [P8])
- [P8] **Cutting load chart** ([R165], [R166]): power bars `#2f74d0`, operation bands shaded
  alternately `rgba(128,128,128,0.10)` and `0.24`, and a `2` px magenta `#d400d4` cursor. [U74] row
  markers ramp green `[0.20, 0.72, 0.29]` at `0 W`, yellow `[0.98, 0.82, 0.15]` at half and red
  `[0.86, 0.15, 0.15]` at the 99th percentile of move power and above.
  - [E101] (removed 2026-12-16: replaced by [P8])
  - [E105] (removed 2026-12-19: [P8] has no spindle limit)
- [P5] **Program lock visual state:** while `body.programRunning` is set, elements with
  `data-unsafe-while-running` dim to `opacity: 0.4` with `pointer-events: none`, except DRO work
  positions (`.btn.wpos`, which stay at full `opacity: 1` as plain readable values inside their axis
  cards) and compact Program DRO axis rows (`.compactDroRow`, which stay at full `opacity: 1`).
  Numeric DRO readouts use `tabular-nums`.
- [P6] **Touch feedback:** controlled by the `Feedback` preference ([R78]): `Visual` shows an
  expanding amber ripple ring (`.tapRipple`, `52` px, `360` ms, `pointer-events: none` above modals)
  at the tap point on every primary screen tap/click and briefly flashes (`.tapFlash`, `220` ms) the
  tapped enabled button for low-sensitivity touchscreens (except controls marked
  `data-no-tap-feedback`, such as the MPG lock icon of [R23]); `Tactile` calls
  `navigator.vibrate(200)` on button presses; `Audio` plays an embedded WAV click on button presses;
  and `None` (default) disables all feedback.
- [P9] **Inspect readability** ([R98], [R178]): in the CAM `Inspect` cards (`#step-details`)
  property values are `2rem` semibold (labels and section titles `1.65rem`, label column `96` px)
  and wrap onto a second line instead of being cut off, so they can be read from a distance in the
  shop.
- [P12] **Resonance test** ([U113]–[U115]): one `DialogShell` dialog showing one view at a time
  (setup, sweep, results) without scrolling at `1024×600` and up. Sweep view: `#res-feed` in bold
  `tabular-nums` at least `6rem`, `#res-hz` at `--text-xl` below it, the rating (`--text-xl`,
  `--warning` once set) beside a small `0 / clear`, the `1`–`10` buttons in two full-width rows of
  five at least `64` px tall on `--warning-soft` (the current rating on `--warning`), then a
  `--ctrl-lg` row `Pause`, `Back`, `Stop` (`btnDanger`). Results: rating bars `--warning` (height
  = rating / 10), band ranges shaded `--danger-soft`, `not reached` levels at `opacity 0.4`.
- [P10] **Touchscreen UI guidelines:**
  - Never use `<input type="number">` with desktop spin buttons; numeric fields must be touch-sized
    buttons that open TouchNC's `Numpad` popup (`FLOAT` or `INTEGER`).
  - Avoid excessive boxing (no nested bordered cards around every group or table cell); rely on
    clean spacing, typography, and subtle horizontal row dividers.
  - Keep the UI simple and never repeat information (e.g. do not repeat the active material name in
    a separate editable row beneath its pill; omit obvious explanatory helper prose and low-value
    clutter).
  - Design for small shop-floor touchscreens (`1024–1366` px): generous tap targets, zero horizontal
    clipping of values or headers, and a full-page top-level tab instead of a cramped modal dialog
    for multi-column tables.
- [P11] **Design token system:** shared CSS custom properties defined in `src/ui/commonStyles.ts` on
  `:root` (Light) and `:root[data-theme="dark"]` (Dark) keep corner radii, control heights,
  typography, and semantic colours uniform across all tabs and dialogs:
  - **Radius scale:** `--radius-sm: 6px` (buttons, inputs, selects, compact rows/chips),
    `--radius-md: 10px` (cards, menus, tiles, segmented tracks, list containers, DRO/sim cards),
    `--radius-lg: 14px` (dialogs, sheets, numpad modal), `--radius-pill: 999px` (pill badges and
    round pills); true circles keep `50%` and edge-to-edge sidebar items keep `0`.
  - **Control heights:** `--ctrl-sm: 36px`, `--ctrl-md: 44px`, `--ctrl-lg: 50px`.
  - **Type scale:** `--text-xs: 1.35rem`, `--text-sm: 1.65rem`, `--text-md: 2.0rem`,
    `--text-lg: 2.4rem`, `--text-xl: 2.72rem` (alongside existing `--text-normal: 2.72rem` and
    `--text-small: 2.08rem`).
  - **Semantic colours (Light / Dark):** `--accent` (`#2f74d0`), `--accent-soft`
    (`rgba(47, 116, 208, 0.14)` / `0.22`), `--accent-text` (`#1d5cb8` / `#6db3ff`), `--danger`
    (`#c93737`), `--danger-soft` (`rgba(201, 55, 55, 0.14)` / `0.22`), `--warning` (`#d97706` /
    `#f59e0b`), `--warning-soft` (`rgba(217, 119, 6, 0.14)` / `rgba(245, 158, 11, 0.18)`),
    `--success` (`#2c6e49` / `#22c55e`), `--success-soft` (`rgba(44, 110, 73, 0.14)` /
    `rgba(34, 197, 94, 0.18)`).
  - Base `.btn` (height `--ctrl-lg`) and `.textInput` inherit `border-radius: var(--radius-sm)`,
    with shared button variant/size classes (`btnPrimary`, `btnDanger`, `btnGhost`, `btnSm`,
    `btnMd`, and `fullscreenBtn` at `50 × 50` px / `--ctrl-lg` via `fullscreenButton()`) in
    `src/ui/commonStyles.ts` and `src/ui/button.ts`.
  - Shared touch-first UI primitives in `src/ui/controls.ts` (`numFieldButton`, `segmentedControl`,
    `popupMenu`, `selectField`, `sectionLabel`, `badge`, `alertBanner`) build on these tokens. All
    `DialogShell` dialogs (`src/dialog/dialogShell.ts`) use the unified borderless, vertically
    centered chrome (1 px `--card-border`, `--radius-lg`, no boxed title bar or footer divider),
    with `variant: 'sheet'` providing a narrower overlay width and lighter scrim over the 3D view.
