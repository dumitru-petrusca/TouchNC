# Simulator

## Surfaces
### Simulator control panel
| ID | Name | Handle | Does |
| --- | --- | --- | --- |
| [U111] | Simulator control panel page | `GET /__sim/` (`#state`, `#estop`, `#limits`, `#jog-limit`, `#mpgs`, `#latency`, `#log`) | [R331], [R332], [R333], [R334], [R335], [R336], [R337], [R338], [R339], [R365], [R366], [R367], [R368] |

## Behavior
### Control panel and virtual machine inputs
These rules describe `fluidnc-web-sim.py` ([C4]), not TouchNC. The panel drives only the simulated
machine; its behaviour follows the FluidNC fork (`my-changes-2`): `Control.cpp`, `Protocol.cpp`,
`Machine/Homing.cpp`, `MotionControl.cpp`, `Probe.cpp`, `Report.cpp` and `Machine/MPG.cpp`.

- [R331] In simulator mode, `fluidnc-web-sim.py` serves [U111] at `GET /__sim/`: a self-contained
  dark, touch-friendly page (`sim/panel/`: `index.html`, `panel.css`, `panel.js`) with its JSON API
  `GET /__sim/api/state` and `POST /__sim/api/<pin|button|limit|jog_limit|mpg|set|connection>`.
  Startup logs [M90]; `--panel` opens the page in a browser; `--no-panel` disables it (404). Proxy
  mode answers 404 to every `/__sim/*` path and never forwards one. The `--test-api` endpoints keep
  their own gate ([C4]). The page polls the state every 250 ms.
  Timing: actions apply at once; the readout follows within one 250 ms poll.
  Order: each action runs under the simulator lock, between simulation ticks and commands.
  Overlap: several open panels see the same machine.
  Failure: a malformed body answers `400 {ok: false, error}`, an unknown action 404; an unreachable
  simulator shows `Offline` in `#state`.
  - [E333] ([R331], [M90]): `fluidnc-web-sim.py --http-port 8090 --ws-port 8091` logs
    `Control panel: http://localhost:8090/__sim/`; `GET /__sim/`, `/__sim/panel.js` and
    `/__sim/panel.css` return the page and its assets.
  - [E334] ([R331], [C4]): proxy mode (`fluidnc-web-sim.py 192.168.1.50`) → `GET /__sim/`,
    `/__sim/api/state`, `/__sim/state` and `/__sim/other`, and `POST /__sim/api/pin`, all return 404
    and nothing reaches the controller.
- [R332] E-Stop and fault: the `E-STOP` latch and `Fault` toggle set pins `E` / `F` (`Pn:`). Turning
  one on in `Run`, `Jog`, `Home`, `Hold`, `Door` or `Idle` stops motion at once, drops the job and
  raises the critical alarm: `[MSG:INFO: ALARM: Hard Stop]`, `ALARM:13`,
  `[MSG:ERR: Reset to continue]`, then `[MSG:INFO: Stopped by estop_pin|fault_pin]` (in `Alarm` only
  the last line). In a critical alarm G-code and jogs fail with `error:9` and `$X` answers `ok`
  without unlocking; reset (`0x18`) gives `Idle`, or with `start/must_home` `ALARM:14` (`Alarm`),
  which `$X` or `$H` clears. `$H` fails with `error:40` while `E` or `F` is on.
  - [E335] ([R332]): E-Stop during `/job.nc` → `ALARM:13`, `Alarm`, job gone, `Pn:E`; `G0 X1` →
    `error:9`; `$X` → `ok`, still critical; reset → `Idle`. With `must_home: true` the reset gives
    `[MSG:INFO: ALARM: Unhomed]`, `ALARM:14`, then `$X` → `[MSG:INFO: Caution: Unlocked]`, `Idle`.
  - [E336] ([R332]): `E` or `F` on → `$H` → `error:40`.
- [R333] Door and buttons: `Door open` sets pin `D` and logs `[MSG:INFO: Check door]`: `Run`, `Hold`
  and `Idle` hold motion and `Jog` is cancelled, entering `Door` (reported `Door:1`); `Home` fails
  with `ALARM:7`; `Alarm` stays. Closing reports `Door:0`, and cycle start then resumes (`Run`, or
  `Idle` with nothing left); cycle start is ignored while the door is open. `$X` in `Alarm` with the
  door open raises `ALARM:11` and fails with `error:13`; `$H` fails with `error:13`. The
  `Feed hold`, `Cycle start` and `Reset` buttons act exactly like `!`, `~` and `0x18` ([C1]).
  Timing: immediate; the next status report shows the new state.
  Order: the door hold applies before the next simulation tick moves the machine.
  Overlap: toggling an already open door changes nothing.
  Failure: none; the buttons reply as their real-time commands do.
  - [E337] ([R333]): during `G1 X50 F600`, door opened at X 10 → `<Door:1|…|Pn:D…>` and X stays 10;
    `~` is ignored; door closed → `Door:0`; `Cycle start` → `Run`, and the move ends at X 50.
  - [E338] ([R333]): `Alarm` with the door open → `$X` →
    `[MSG:INFO: ALARM: Input Pin Initially On]`, `ALARM:11`, `error:13`, still `Alarm`; `$H` →
    `error:13`.
- [R334] Limit switches: six toggles `−X`…`+Z`, of which only the switches wired in `config.yaml`
  ([R365]) turn on. An active wired switch adds its axis letter to `Pn:`. Tripping one during homing
  follows [R335]; in `Idle` outside MPG mode ([R337]), or in `Run`/`Jog`/`Hold`/`Door` on an axis
  whose `motor0`/`motor1` `hard_limits` is true, it stops at once with the critical `ALARM:1`
  (`Hard Limit`, `Reset to continue`; axes unhomed with `must_home`). Otherwise only `Pn:` changes.
  - [E339] ([R334]): X has `hard_limits: true`; jogging X, `+X` on →
    `[MSG:INFO: ALARM: Hard Limit]`, `ALARM:1`, `[MSG:ERR: Reset to continue]`, `Pn:X`; `−Y` (wired,
    no `hard_limits`) during a `G1` move → `Pn:Y` only, still `Run`.
  - [E340] ([R334]): at rest, `−X` on → `Pn:X` only when an axis has an `mpg` block (the mill
    `config.yaml`); with no MPGs → `ALARM:1`.
- [R335] Homing switches: each `$H` cycle seeks its axes' switches, which trip at their homing
  `mpos_mm`, ending the cycle there. A switch of an approaching axis toggled by hand ends that
  axis's approach at once and sets its MPos to `mpos_mm`. With `Homing switches never trip` on, the
  axes approach `max_travel_mm × 1.1` in their homing direction (`positive_direction`, default true)
  and the cycle fails with `ALARM:9`. A switch of a cycle's axis already on when it starts fails
  with `ALARM:8`. Homing ends in `Alarm` while `must_home` axes stay unhomed, else in `Idle`. A
  reset (`0x18`) during a cycle fails it with `ALARM:6` (`Homing Fail Reset`, `Alarm`), whereas a
  reset during other motion gives `ALARM:3` (`Abort Cycle`).
  - [E341] ([R335]): Z at −50 homing to `mpos_mm: 5`; `+Z` toggled at Z −40 → Z becomes 5,
    `[MSG:INFO: Homed]`, `Idle`.
  - [E342] ([R335]): never-trip on, Z `max_travel_mm: 100` → Z travels to +110, then `ALARM:9`; `+Z`
    already on at `$H` → `ALARM:8`; reset mid-cycle → `ALARM:6`, `Alarm`.
- [R365] Limit wiring: a switch is wired when its axis's `motor0` or `motor1` has `limit_neg_pin`
  (`−`), `limit_pos_pin` (`+`) or `limit_all_pin` (both) set to a pin other than `NO_PIN`. The panel
  disables an unwired switch's toggle (tooltip `Not wired in config.yaml`) and
  `POST /__sim/api/limit` turning it on answers
  `400 {ok: false, error: "<axis><dir> limit is not wired in config.yaml"}`. A switch left on but no
  longer wired after a reboot is not in `Pn:` and can still be turned off.
  - [E380] ([R365]): no limit pins → `{"axis": "Y", "dir": "+", "on": true}` → 400,
    `Y+ limit is not wired in config.yaml`, no `Pn:`, still `Idle`.
  - [E381] ([R365], [R366]): Y wires only `limit_neg_pin` → `limits_wired` has only `Y-` true; the
    `+Y` toggle is disabled with tooltip `Not wired in config.yaml`.
  - [E387] ([R365], [R334]): bundled mill `config.yaml`, wired like the owner's machine → all six
    switches wired with `hard_limits: true`; jogging Y, `−Y` → `ALARM:1`; a `G1 Z50` move, `+Z` →
    `ALARM:1`, `Alarm`.
- [R366] Per axis, the panel shows `no switches wired`, or `hard limits on|off`, the outcome at rest
  (`at rest: Pn only (MPG mode)` when any axis has an `mpg` block, else `at rest: alarms`) and while
  moving (`moving: alarms` with `hard_limits`, else `moving: Pn only`), as [R334] decides them.
  - [E382] ([R366]): bundled mill config → each axis shows `hard limits on`,
    `at rest: Pn only (MPG mode)`, `moving: alarms`.
- [R367] A switch turned on that only changes `Pn:` (no homing, no alarm) shows a note in `#notice`:
  `Limit <axis><dir> active (<why>)`, with `<why>` `MPG mode: no alarm` (at rest),
  `hard limits off on <axis>: no alarm` (moving) or `already in alarm`. The state carries it as
  `limit_note` with a `limit_note_seq` that increases with each note.
  - [E383] ([R367]): mill config at rest, `−X` on → `Pn:X`, `Idle`, no alarm, note
    `Limit X- active (MPG mode: no alarm)`.
  - [E384] ([R367]): Y without `hard_limits` during a `G1` move, `+Y` → `Run`, note
    `Limit Y+ active (hard limits off on Y: no alarm)`; in `ALARM:13`, `−Z` →
    `Limit Z- active (already in alarm)`.
- [R368] `Jog into limit` (`#jog-limit` picks a wired switch) posts `jog_limit {axis, dir}`: in
  `Idle` with nothing running it jogs that axis 5 mm toward the switch at 300 mm/min, and the switch
  turns on 2 mm from the start, then acts as [R334] says. Otherwise it answers `{ok: false, error}`:
  `<key> limit is not wired in config.yaml`, `<key> limit is already on` or
  `Jog into limit needs Idle with nothing running`. The button is disabled outside `Idle`.
  - [E385] ([R368]): mill config, `−Y` → `Jog`; Y −2 → `−Y` on, `ALARM:1`, `Alarm (critical)`.
  - [E386] ([R368], [R367]): Z without `hard_limits`, `+Z` → switch on at Z 2 with the note, the jog
    ends at Z 5 in `Idle`; `+X` already on, or during a `G1` move, or an unwired switch → refused.
- [R336] Probe: `Surface Z` sets the probe plane (`--probe-z`). `Contact now` activates the probe
  pin (`P`) for 0.5 simulated seconds and `Stuck on` holds it; the toolsetter pin (`T`) has the same
  pair and is ORed with the probe. A probe toward the work (`G38.2`/`G38.3`, so `G38.6`/`G38.7`)
  starting with either pin active fails with `ALARM:4` without moving or `[PRB:]`; a pin activated
  during it reports contact where the probe is (`[PRB:<x>,<y>,<z>:1]`). With
  `probe/probe_hard_limit: true`, a pin activated while moving outside a probe cycle is a critical
  `ALARM:18`.
  - [E343] ([R336]): surface −100, `G38.2 Z-50 F600` from Z 0; `Contact now` at Z −10 →
    `[PRB:0.000,0.000,-10.000:1]` and `Pn:P` for 0.5 s; surface −7.5 → contact at Z −7.500.
  - [E344] ([R336]): probe or toolsetter `Stuck on` (`Pn:P` / `Pn:T`), then `G38.2 Z-10 F100` →
    `ALARM:4`, no `[PRB:]`, Z stays 0.
- [R337] MPG handwheels: each axis has `−`/`+` buttons and the panel a shared `×1`/`×10`/`×100`
  multiplier (0.001/0.01/0.1 mm per click; it stands in for the fork's speed-dependent gain). A
  click moves the axis's MPos at once only if the axis has an `mpg` block, its MPG is unlocked
  (`MPG:` bit, `$TL<axis>`, [C2]) and the machine is in MPG mode (`Idle`, `Hold` or a critical
  alarm, with no planned motion); `reverse: true` flips the direction, and a click toward an active
  limit switch is refused. A refused click answers `{ok: false, error}`, shown in `#notice`. While
  clicks moved an axis in the last 500 ms, `FS:` reports the handwheel feed with 2 decimals: the
  distance moved in those 500 ms, per minute ([C2]).
  Timing: the MPos change is immediate (no acceleration); the feed falls to 0 500 ms after the last
  click.
  Order: clicks apply in the order they arrive.
  Overlap: clicks never queue behind planned motion; they are refused instead.
  Failure: a multiplier other than 1, 10 or 100 answers 400.
  - [E345] ([R337]): X unlocked and `Idle`: `+` at `×10` three times → X +0.030; after `$TLX` →
    refused `X MPG is locked`; during a `G1` move → refused; `+X` switch on → `+` refused, `−`
    moves; Y without `mpg` → `Y has no MPG`.
  - [E420] ([R337], [C2]): `+X` at `×100` four times within 500 ms (0.4 mm) → `FS:48.00,0`; 500 ms
    after the last click → `FS:0,0`.
- [R338] Connection and faults: `Drop clients` closes every WebSocket. `Reply latency` (0–2000 ms,
  step 50) delays every `/command` reply, HTTP and WebSocket, after the simulator has acted.
  `Reboot` sends the banner, the startup log and `[MSG:WARN: Input pin(s) active on startup:<pins>]`
  (when any), reloads `config.yaml`, powers on (MPos 0; `Alarm` with `must_home`) and drops the
  clients. `Lose position` stops motion and sets MPos to 0; with `must_home` it unhomes the axes and
  raises `ALARM:14`. Switches (E-Stop, fault, door, limits, stuck probe) survive reboots.
  Timing: the latency applies to replies after the change; status reports are not delayed.
  Order: reboot lines are queued before the clients are dropped.
  Overlap: TouchNC reconnects on its own after a drop or reboot ([R4]).
  Failure: latencies outside 0–2000 ms are clamped.
  - [E346] ([R338]): latency 300 ms → `GET /command?commandText=?` and `[ESP800]` each answer after
    ≥ 300 ms; 5000 is stored as 2000; `Drop clients` closes the TouchNC socket, which reconnects.
  - [E347] ([R338]): MPos X 5 and `+Z` on → `Reboot` → `Grbl 3.9 [FluidNC v3.9.6 (simulator) …]`,
    the startup log and `[MSG:WARN: Input pin(s) active on startup:Z]`; MPos 0; `+Z` still on.
  - [E348] ([R338]): `must_home` with X homing, X at 10 → `Lose position` → MPos 0,
    `[MSG:INFO: ALARM: Unhomed]`, `ALARM:14`, `Alarm`.
- [R339] Otherwise: no panel control changes anything but the simulated machine; [U111] shows the
  state (`Door:1`, `Alarm (critical)`…), last alarm, MPos, WPos, WCO, TLO, active tool, `Pn:` pins,
  `MPG:` bits and MPG mode, job file, line and percent, connected clients, each axis's homed and
  hard-limit flags, and the last 20 controller output lines (status reports excluded). Proxy mode
  has no panel ([R331]), and a real FluidNC never receives anything new because of it.
  - [E349] ([R339], [R332]): E-Stop latched → `Alarm (critical)`, `ALARM:13`, pins `E`, and the
    output ends with `[MSG:INFO: Stopped by estop_pin]`; `−Y` on → pins `YE`.
