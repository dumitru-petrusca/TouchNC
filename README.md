# TouchNC

## Credits
  This code is based on 
  https://github.com/luc-github/ESP3D-WEBUI and 
  https://github.com/MitchBradley/ESP3D-WEBUI.git for which I am grateful.

## Features
- Supports the FluidNC CNC controller
- DRO-like user experience, optimized for touch screens and tablets
- Support for manual CNC machine operation (requires MPGs on each axis and a modified FluidNC firmware)
- Support for CNC program execution
- 3D G-code preview (toolpaths, projections, live tool position, executed portion) with a simulation of the stock after material removal (flat end mills, 2.5D). Tool and stock sizes are read from `(TOOL T1 D=6.35)` and `(STOCK L=100 W=80 H=25.4)` comments (written by [GRBL-Post](https://github.com/dumitru-petrusca/GRBL-Post)) or from the tool description, and can be overridden in the viewer.
- Build-in tool table editor (requires a modified FluidNC firmware)
- Automatic re-connection if communication with FluidNC is lost
- Full-featured machine configuration editor
- Written in TypeScript using modern technology.
- Very small footprint (~40kB).

## Setup
1. Install NPM (https://nodejs.org)
2. npm install -g gulp-cli (may need sudo)
3. npm install --save-dev gulp

# Running
 * Demo  - gulp run --url http://10.0.0.122
 * Lathe - gulp run --url http://10.0.0.120
 * Mill  - gulp run --url http://192.168.2.2

## Installation
Build as described above and copy index.html.gz to the ESP32 SPIFFS.
If you break the UI you can delete the index.html.gz file in the terminal 
serial monitor using
```
$Localfs/Delete=index.html.gz
```
Refreshing the page will give a default page that allows you to upload a new index.html.gz.

### Dropbox (CAM tab)
The CAM tab can open STEP files from Dropbox (`Open Dropbox…`) and saves the CAM plan back into them.
1. At https://www.dropbox.com/developers/apps create an app: *Scoped access*, *App folder* (or
   *Full Dropbox*).
2. On its *Permissions* tab enable `files.metadata.read`, `files.content.read` and
   `files.content.write`, then *Submit*. No redirect URI is needed. Copy the *App key*.
3. In TouchNC *Preferences → dropbox* enter the App key (`Dropbox App Key`). `Open Dropbox…` browses
   the app folder `Dropbox/Apps/<app>` (or the whole Dropbox for a Full Dropbox app) and its subfolders.
4. On the CAM tab tap `Open Dropbox…` → `Connect Dropbox`, allow access in the page that opens, and
   paste the code Dropbox shows.

## Issues / Questions
You can submit issues [here](https://github.com/dumitru-petrusca/TouchNC/issues)   

## Development
`fluidnc-web-sim.py` lets you develop without hardware. One-time setup:
```
$  python3 -m venv .venv
$  .venv/bin/pip install -r requirements.txt
```

### Simulator (no hardware)
```
$  .venv/bin/python fluidnc-web-sim.py                    # mill
$  .venv/bin/python fluidnc-web-sim.py --machine LATHE    # lathe
```
It simulates a FluidNC controller: position and work offsets, Idle/Run/Jog/Home/Hold/Alarm states,
jogging, MDI G-code (including arcs), homing, unlock, feed hold/resume/reset, overrides, probing
(surface at machine Z=-30, see `--probe-z`), the tool table, MPG locks, and running SD files with progress.
Files come from `test_files/<machine>/localfs` (`config.yaml`, `touchnc.json`) and `test_files/sd` (G-code).

The simulator's control panel ("virtual machine") is at http://localhost:8080/__sim/ (`--panel` opens it;
in TouchNC, menu → `Sim panel`). It drives the simulated machine's inputs as on the real FluidNC fork:
E-Stop and fault (`ALARM:13`), the door, the feed hold / cycle start / reset buttons, a limit switch per
axis and direction (`ALARM:1`, homing), the probe and toolsetter (contact, stuck on: `ALARM:4`),
the MPG handwheels, and connection faults (drop clients, reply latency, reboot, lose position).

Then either run the Electron app against it:
```
$  gulp run --url http://localhost:8080
```
or build the UI and open http://localhost:8080 in a browser:
```
$  gulp package
```

### Proxy (real hardware)
```
$  gulp package; .venv/bin/python fluidnc-web-sim.py 10.0.0.121
```
Serves the local `dist/index.html` on localhost:8080 and forwards HTTP and WebSocket traffic to the
given FluidNC address, so you can test UI builds without uploading `index.html.gz`.

### Tests
```
$  npm test              # unit tests (Jest, jsdom)
$  npm run test:e2e      # builds the UI, then runs the end-to-end tests
$  npm run test:e2e:only # end-to-end tests against the current dist/index.html
$  npm run test:e2e:setup # once: download Playwright's Chromium
$  npm run test:sim      # simulator unit tests (Python unittest, needs the venv above)
```
The end-to-end tests (`e2e/`, [Playwright](https://playwright.dev)) drive the built UI in headless Chromium
against `fluidnc-web-sim.py`. They need the Python venv above and, once, `npx playwright install chromium`
(Playwright's own Chromium; `E2E_CHANNEL=chrome` uses an installed Google Chrome instead). Each test starts
its own simulator on free ports with a private copy of `test_files`, so tests run in parallel and can't
affect each other or your files. The simulator runs with `--test-api` and `--speed 10`: the `/__sim/*`
endpoints let a test read the machine state, see the commands the UI sent, raise alarms and move the
machine. Use `npx playwright test --ui` or `--headed` to watch them, and
`npx playwright show-trace test-results/<test>/trace.zip` to inspect a failure.

The simulator itself is the `sim/` package (`gcode`, `machine`, `inputs`, `server`, `proxy`, `main`, and the
control panel's static files in `sim/panel/`);
`fluidnc-web-sim.py` is only its entry point. Its unit tests (`tests/sim/`, standard library `unittest`)
drive the machine model directly, without a network: `npm run test:sim`, or
`.venv/bin/python -m unittest discover -s tests -t .`.

## Contribution
Just submit PRs!
