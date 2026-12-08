# Contracts

## Contracts
- [C1] FluidNC controller HTTP and WebSocket interface ([B2]):
  - HTTP endpoints:
    - `GET /command?commandText=<cmd>&PAGEID=<id>` — line commands and real-time single-byte
      commands (`?`, `!`, `~`, `0x18`, `0x85`, `0x90`–`0x92`, `0x99`–`0x9b`).
    - `GET /command?plain=<cmd>&PAGEID=<id>` — plain ESP/config queries (`[ESP800]`, `[ESP400]`,
      `[ESP401]`, `[ESP420]plain`, `[ESP444]RESTART`, `$/axes/...`).
    - `GET /files` and `POST /files` — LocalFS (SPIFFS) file operations and direct config/preference
      writes (`touchnc.json`, `config.yaml`).
    - `GET /upload`, `POST /upload`, `GET /SD/<path>` — SD card file operations and G-code reads.
  - Verbatim HTTP wire formats:
    - `[ESP800]` response (`#`-separated `key:value`; `meta:` contains `,`-separated `k=v` pairs):
      ```text
      FW version: FluidNC v3.9.6 # FW target:grbl-embedded # FW HW:Direct SD # primary sd:/sd # secondary sd:none # authentication:no # webcommunication: Sync: 81 # axis:3 # meta:machine=MILL
      ```
    - `[ESP400]` EEPROM JSON (`T`: `I` int, `R` float, `S` string, `A` IP/alpha, `B` select/bool;
      `P` path, `V` value, `M` min/minLen, `S` max/maxLen, `O` `[{name: id}, ...]` where
      `False,True` maps to boolean):
      ```json
      {"EEPROM":[{"F":"network","P":"WiFi/Mode","T":"B","V":"1","O":[{"OFF":"0"},{"STA":"1"},{"AP":"2"},{"STA>AP":"3"}]},{"F":"network","P":"Sta/SSID","T":"S","V":"ShopWiFi","S":"32","M":"1"},{"F":"network","P":"Sta/IP","T":"A","V":"192.168.1.50"}]}
      ```
    - `[ESP401]` write: `GET /command?plain=[ESP401]P=<path> V=<value>` (backslashes and spaces
      escaped with `\`).
    - `[ESP420]plain` response (`Key: Value` lines plus
      `[MSG:Mode=STA:SSID=...:Status=Connected:IP=...:MAC=...]` or `[MSG:No Wifi]`):
      ```text
      FW version: FluidNC v3.9.6
      SDK: v4.4.7
      CPU Frequency: 240Mhz
      CPU Cores: 2
      CPU Temperature: 45.2 C
      Chip ID: 123456
      Free memory: 142.34 KB
      Flash Size: 4.00 MB
      [MSG:Mode=STA:SSID=ShopWiFi:Status=Connected:IP=192.168.1.50:MAC=AA:BB:CC:DD:EE:FF]
      ok
      ```
    - `/files` and `/upload` JSON response (`size == "-1"` denotes a directory; sizes formatted as
      `<n> GB|MB|KB` or bytes; `POST` multipart fields: `path`, `<dir><name>S` size sentinel,
      `myfile[]`):
      ```json
      {"files":[{"name":"jobs","size":"-1"},{"name":"part.nc","size":"7823"}],"path":"/","total":"3.72 GB","used":"1.10 MB","status":"Ok"}
      ```
  - WebSocket: `ws://<host>:<port>` with subprotocol `arduino`.
    - UTF-8 text frames: `CURRENT_ID:<id>` and `PING:<id>` (refresh watchdog and update {pageId}).
    - Binary `ArrayBuffer` lines (`\n`-delimited):
      ```text
      <Idle|MPos:0.000,0.000,0.000|WCO:0.000,0.000,0.000|FS:0,0|Ov:100,100,100|A:S|Pn:P|SD:42.5,/part.nc>
      [GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]
      [PRB:0.000,0.000,-30.000:1]
      ok
      error:9
      ALARM:1
      Grbl 3.9 ['$' for help]
      ```
  - Limits & timeouts: max 20 queued line commands; 60 s command timeout (330 s for `$H`, `G38*`,
    `G4`); 5 s WebSocket connect timeout; 2 s reconnect backoff; configurable report-silence
    watchdog (default 2 s).
  - Errors: HTTP errors, timeouts, socket close/error and controller `error:`/`ALARM:` messages are
    surfaced in {messagesLog} or modal alerts; disconnects trigger [I4].
- [C2] Modified FluidNC firmware extensions (required for MPG locks, tool table and Z probing):
  - `[ESP800]` `meta:machine=MILL|LATHE` field to select Mill vs Lathe UI.
  - Status report fields `MPG:<bitmask>` (bit `1 << axisIndex` = 1 when unlocked) and `RPM:<value>`
    (lathe spindle RPM):
    ```text
    <Idle|MPos:0.000,0.000,0.000|FS:0,0|MPG:1|RPM:300>
    ```
  - Tool table commands `$TT`, `$T<n>=<name>,<offset>` (clear with `$T<n>=--,0`; `<name>` max 31
    chars without `,`, `;`, `&`, `#`), and WebSocket responses (`;` separates slots, `,` separates
    `number,name,offsetMm`):
    ```text
    [TOOLS:1,6mm flat,0.000;2,3mm ball,4.500;3,--,0.000]
    [TOOL:2,3mm ball,4.500]
    ```
  - MPG axis lock toggle: `$TL<AXIS>` (e.g. `$TLX`).
  - Z tool-length probe command: `G38.6 Z-<travel> F<feed> P<plate>` reporting `[PRB:<x>,<y>,<z>:1]`
    on contact or `[PRB:<x>,<y>,<z>:0]` on miss.
  - Errors: on unmodified FluidNC firmware lacking these commands, the controller replies with
    `error:`, which TouchNC logs without crashing.
- [C3] Browser and Electron platform APIs:
  - Standard Web APIs: `fetch`/`XMLHttpRequest`, `WebSocket`, `WebGL` (Three.js), `Worker` + `Blob`
    URLs (with main-thread fallback), `localStorage`, Fullscreen API, `navigator.vibrate`, `Audio`,
    and `beforeunload`.
  - Electron desktop wrapper (`main.js`, `preload.js`): `contextIsolation: true`,
    `nodeIntegration: false`, `webSecurity: true`, default `1366×768` content size
    (`--resolution WxH` / `WINDOW_SIZE`, minimum `320×240`), exposing read-only `window.serverUrl`
    when `SERVER_URL` is set.
- [C4] Local Python FluidNC simulator and proxy (`fluidnc-web-sim.py`, `sim/` package):
  - Simulator mode emulates [C1] and [C2] backed by `test_files/<machine>/localfs` and
    `test_files/sd` (default ports `8080` HTTP / `8081` WS, optional `--test-api` endpoints
    `GET /__sim/state`, `GET|DELETE /__sim/commands`, `POST /__sim/alarm?code=<n>`,
    `POST /__sim/set?speed=&probe_z=&mpos=` for Playwright E2E tests).
  - Proxy mode serves local `dist/index.html` (injecting `window.serverUrl = location.origin`) and
    forwards HTTP and WebSocket traffic to a real FluidNC host.
