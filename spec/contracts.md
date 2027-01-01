# Contracts

## Contracts
- [C1] FluidNC controller HTTP and WebSocket interface ([B2]):
  - HTTP endpoints:
    - `GET /command?commandText=<cmd>&PAGEID=<id>` — line commands and real-time single-byte
      commands (`?`, `!`, `~`, `0x18`, `0x85`, `0x90`–`0x92`, `0x99`–`0x9b`).
    - `GET /command?plain=<cmd>&PAGEID=<id>` — plain ESP/config queries (`[ESP800]`, `[ESP400]`,
      `[ESP401]`, `[ESP420]plain`, `[ESP444]RESTART`, `$/axes/...`).
    - `GET /files` and `POST /files` — LocalFS (SPIFFS) file operations and direct config/preference
      writes (`touchnc.json`, `tools.json`, `machine.json`, `fixtures.json`, `config.yaml`).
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
  - SD job moves ([R267]) check listings and uncached contents before mutations and reread both
    destination files. The SD API offers no atomic no-overwrite or conditional delete; concurrent
    external changes between requests cannot be excluded.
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
  - `config.yaml` key `axes/<axis>/resonance_bands_mm_per_min`: feed bands in mm/min the planner
    avoids, separated by spaces or commas, decimals allowed: canonically `<mean>+-<range>` (e.g.
    `16.85+-1 190+-10`), `<lo>-<hi>` also accepted (`hi > lo`); empty by default ([R378], [R399]).
  - In MPG mode the `FS:` feed is the measured handwheel feed in mm/min with 2 decimals, averaged
    over about 500 ms, and keeps being reported about 700 ms after the wheel stops so it decays to
    `0` (before, `Idle` always reported `0`): `<Idle|MPos:…|FS:16.42,0|MPG:1>`.
  - Tool table commands `$TT`, `$T<n>=<name>,<offset>` (clear with `$T<n>=--,0`; `<name>` max 31
    chars without `,`, `;`, `&`, `#`), and WebSocket responses (`;` separates slots, `,` separates
    `number,name,offsetMm`; real FluidNC `LogStream` appends a second closing `]`, so TouchNC
    accepts one or more trailing `]`):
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
    `navigator.mediaDevices.enumerateDevices` and `devicechange` for audio inputs ([R265]),
    `getUserMedia` with `deviceId.exact` for a selected microphone, `AudioContext`
    (`AudioWorkletNode` with `ScriptProcessorNode` fallback, [R264]), and `beforeunload`.
  - Electron desktop wrapper (`main.js`, `preload.js`): `contextIsolation: true`,
    `nodeIntegration: false`, `webSecurity: true`, default `1366×768` content size
    (`--resolution WxH` / `WINDOW_SIZE`, separator `x`, `X`, `×` or `*`, minimum `320×240`),
    exposing read-only `window.serverUrl` when `SERVER_URL` is set and
    `window.touchncOcct.loadAssets()` via IPC to read bundled `dist/occt/occt-import-js.{js,wasm}`
    without `file://` fetch errors ([D9]), and `window.touchncOcct.loadEditAssets()` (IPC
    `occt:load-edit-assets`) for the edit engine's `dist/occt/replicad_single.{js,wasm}` ([R251],
    [D17]).
  - Electron STEP file bridge (`window.touchncCam`, [R140], [R143]): `grantFile(file)` reads the
    picked or dropped file's path with `webUtils.getPathForFile` in `preload.js` and registers it in
    the main process (IPC `cam:grant-step-file`, returns the path or `""`); `readPlan(stepPath)`
    (IPC `cam:read-plan`) returns `{ok, path, text}` for the registered STEP file's `<stem>.touchnc`
    (`text: null` when it does not exist) or `{ok: false, error}`;
    `writePlan(planPath, text, expected)` (IPC `cam:write-plan`) writes only `<stem>.touchnc` or
    `<stem> (conflicted copy).touchnc` next to a registered STEP path: it re-reads the target and,
    unless it matches `expected` (a content hash, `""` = no file, `"?"` = unknown: no file, `"*"` =
    any), writes the conflicted copy instead ([R243]); it writes a temporary file in the same
    folder, renames it over the target and returns `{ok, path, diverted}` or `{ok: false, error}`.
    `writeStep(stepPath, bytes, expected)` (IPC `cam:write-step`, [R252]) writes only a registered
    STEP path or its `<stem> (conflicted copy).<ext>`, with the same guard and atomic write, and
    only bytes equal to the file as read apart from the edit block. For [R267], `createLocalJob`
    (`cam:create-local-job`) uses a native folder picker, exclusively creates and verifies the STEP
    and plan, then grants the new STEP. `removeLocalJob` (`cam:remove-local-job`) requires native
    confirmation and checks granted source paths and original content before deletion.
    `convertImageToJpeg` (`cam:convert-image-jpeg`, [R269]) converts HEIC/HEIF photo bytes to ≤1536
    px JPEG via macOS `/usr/bin/sips` using temporary files in `os.tmpdir()` cleaned up in `finally`
    (returning `{ok: false}` on non-macOS or error). The phone capture receiver and its
    `window.touchncPhoneCapture` bridge are [C9]. `window.touchncSystem.sleep()` (IPC `system:sleep`,
    TouchNC window only, [R401]) suspends the computer: Windows `SetSuspendState('Suspend')` via
    PowerShell (never hibernate), macOS `pmset sleepnow`, Linux `systemctl suspend`; it returns `{ok}`
    or `{ok: false, error}`. No general file-write or delete IPC is exposed. A
    registered path survives in the session metadata, with the STEP file's last known content hash
    and pending save (`stepKnown`, `stepPending`, [R252]) (`cam:save-session` keeps a local
    `sourcePath` and `planPath` only when registered; `cam:load-session` registers it again). On
    window close the main process sends `cam:flush-before-close` and closes on `cam:close-flushed`
    or after `15 s`. The session metadata also keeps a `dropbox` source's path and `rev` ([R177])
    and an SD source's `sdOrigin` to guard cleanup after restoration ([R267]). `window.open` of the
    Dropbox authorize page opens the system browser instead of an app window ([R174]). A
    `window.open` of exactly `http(s)://<host>[:port]/__sim/` named `touchnc-sim-panel` ([R330])
    opens one separate 420×800 app window (`simPanelWindow.cjs`: no preload, `nodeIntegration` off,
    `contextIsolation` and `sandbox` on) that may navigate only within that origin's `/__sim/` and
    opens no windows; a second request focuses it. Other `window.open` calls are allowed as before.
    The Electron session grants audio-only `media` permissions (calling
    `systemPreferences.askForMediaAccess('microphone')` on macOS) for CAM dictation ([R264]) and
    `fullscreen` and `clipboard-sanitized-write` (clipboard writes, [R301]) requests, denying other
    permission requests (clipboard reads included).
- [C4] Local Python FluidNC simulator and proxy (`fluidnc-web-sim.py`, `sim/` package):
  - Simulator mode emulates [C1] and [C2] (including `atc_tool_table` on `M6`: after earlier
    buffered motion finishes, like FluidNC's `protocol_buffer_synchronize()`, applying the
    tool-table Z offset and, during a job, stopping the spindle, emitting an install prompt, and
    pausing in `Hold`, while `$G` reports the block's `T` as soon as it is read; and enforcing FluidNC's 256-byte line buffer / `Channel::maxLine = 255`,
    failing lines ≥ 255 bytes with `error:14` `Startup line too long` in both SD jobs and MDI)
    backed by `test_files/<machine>/localfs` and `test_files/sd` (default ports `8080` HTTP / `8081`
    WS, optional `--test-api` endpoints `GET /__sim/state`, `GET|DELETE /__sim/commands`,
    `POST /__sim/alarm?code=<n>`, `POST /__sim/set?speed=&probe_z=&mpos=` for Playwright E2E tests).
  - Simulator mode also serves the control panel ([R331]–[R339]) by default: `GET /__sim/` (page),
    `GET /__sim/panel.js|panel.css`, `GET /__sim/api/state` and
    `POST /__sim/api/<pin|button|limit|jog_limit|mpg|set|connection>` (JSON bodies, e.g.
    `{"pin": "E", "on": true}`; only limit switches wired in `config.yaml` turn on, [R365]), logs
    [M90] at startup, opens it with `--panel` and drops it with `--no-panel`. It changes only the
    simulated machine. Proxy mode never serves or forwards any `/__sim/*` path (404).
  - Simulator mode reports `# chip:esp32` in `[ESP800]` (as the user's fork does, [R382]) and ends
    the reply with `# simulator:yes` (real FluidNC never sends this
    key); TouchNC sets {firmware}`.simulator` from that top-level key only, never from the version
    string, and only then allows [R315]. Proxy mode removes any `simulator` key from forwarded
    `[ESP800]` replies.
  - Proxy mode serves local `dist/index.html` (injecting `window.serverUrl = location.origin`) and
    forwards HTTP and WebSocket traffic to a real FluidNC host. Both simulator and proxy modes serve
    local `dist/occt/*` assets at `GET /occt/<filename>` for offline STEP parsing and model edits
    ([D9], [D17]).
- [C5] Google Gemini Interactions API (`v1`, [D10]):
  - Endpoint: `POST https://generativelanguage.googleapis.com/v1/interactions` with headers
    `Content-Type: application/json` and `x-goog-api-key: <Gemini API Key>`.
  - Request fields: `model`, `system_instruction`, `tools` (`type: "function"` declarations),
    `generation_config` (`thinking_level` from `Gemini Thinking`, default `"medium"`), optional
    `previous_interaction_id`, and `input` (user text, `[text, image]` content blocks for holder
    photo import [R269], or array of `function_result` steps matching `call_id` and `name`,
    supporting `text` and PNG `image` content blocks).
  - Response fields: `id`, `status`, and `steps` (`function_call`, `model_output`, `thought`).
  - Errors: non-2xx JSON `{ error: { message } }` or network/abort errors are surfaced in [U66] with
    `Retry`; API keys are never sent in prompts or logged ([R100]).
  - Live API WebSocket (`v1beta`, for CAM voice dictation, [R264]):
    `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=<Gemini API Key>`.
    Setup sends
    `{ setup: { model: "models/gemini-transcribe-live-1", generationConfig: { responseModalities: ["TEXT"] }, inputAudioTranscription: { mode: "SMART", customVocabulary: [...] } } }`.
    After `setupComplete`, streams
    `{ realtimeInput: { audio: { data: "<base64>", mimeType: "audio/pcm;rate=16000" } } }` (16 kHz
    mono 16-bit LE PCM) and flushes with `{ realtimeInput: { audioStreamEnd: true } }`. Reads
    `serverContent.interimInputTranscription.text` (live partial) and cumulative
    `serverContent.inputTranscription.text` (replaces finalized text); API key is redacted from any
    error or log.
- [C6] (removed 2026-12-20: replaced by [D15])
- [C7] TouchNC CAM plan file, model edit block and legacy CAM block ([R240], [R252], [D16], [D17]):
  - Model edit block (read and written, [R252]): one ISO 10303-21 comment right after the last
    `ENDSEC;`: `/* TOUCHNC-EDITS v1`, the file's line ending, the JSON edit list in lines of at most
    100 characters (ASCII; `*` and non-ASCII as `\uXXXX` escapes), then `*/` and a line ending. Each
    edit: `faceId` (1-based), `kind` (`move` with `offsetMm`, or `diameter` with `diameterMm`) and
    `face` (`type` `planar`/`cylindrical`, `areaMm2`, `diameterMm` of a cylinder: the original face,
    [R253]); at most one edit per face.
  - Plan file `<stem>.touchnc`: UTF-8 JSON (2-space indented) with `format: "touchnc-plan"`,
    `version: 1`, `stepFile`, `model` (`hash`, `faces`, `edges`, `bounds` as [R241]),
    `activeSetupName`, `plan` (`name`, optional `material`, `stockNote`, `notes`, `stock`, `setups`,
    `operations`, `nextId`, as [R120]; operations and setups may carry `unresolvedRefs`, [R246]),
    `tools` (model-local tools: sequential `number` `1`, `2`, …, `name`, and cutting geometry only:
    optional `type`, `diameterMm`, `fluteLengthMm`, `shankDiameterMm`, `cornerRadiusMm`, `flutes`,
    `tipAngleDeg`, `taperAngleDeg`, `material`; never `holderId`, `stickoutMm`, or zeroing — legacy
    files carrying global slot numbers or holder/stickout are migrated on read by stripping holder
    and stickout and matching geometrically, [R139]) and `refs` (`faces` and `edges`: objects keyed
    by ID holding the [R241] fingerprints). Readers ignore unknown keys.
  - Legacy CAM block (read only, [R138]): one ISO 10303-21 comment placed immediately before the
    final `END-ISO-10303-21;`: `/* TOUCHNC-CAM v1` EOL JSON EOL `*/` EOL, the JSON split into lines
    of at most 100 characters (readers remove the line breaks before parsing), ASCII only with every
    character above `0x7E` and every `*` written as `\uXXXX`; the JSON has `format: "touchnc-cam"`,
    `version: 1`, `fileName`, `activeSetupName`, `plan` and `tools` as above, without `model` and
    `refs`.
  - Stripping: removes from `/* TOUCHNC-CAM v` through `*/` and the line ending after it, when that
    is directly followed by the final `END-ISO-10303-21;`; nothing else in the file changes.
- [C8] Dropbox API v2 ([R174]–[R177], [D13]), called from the renderer with `fetch`:
  - OAuth: `https://www.dropbox.com/oauth2/authorize?client_id=<Dropbox App Key>&response_type=code`
    `&code_challenge=<S256>&code_challenge_method=S256&token_access_type=offline` (no
    `redirect_uri`: Dropbox shows the code); `POST https://api.dropboxapi.com/oauth2/token`
    (form-encoded) with `grant_type=authorization_code`, `code`, `code_verifier`, `client_id`, and
    later `grant_type=refresh_token`, `refresh_token`, `client_id`. Access tokens stay in memory and
    are refreshed a minute before `expires_in`; a `401` refreshes once and retries the call.
  - RPC (`POST https://api.dropboxapi.com/2/…`, JSON body): `files/list_folder` (`path`, root `""`)
    and `files/list_folder/continue` (`cursor`) while `has_more`; `files/get_metadata` (`path`;
    `409 path/not_found` means missing).
  - Content (`POST https://content.dropboxapi.com/2/…`, `Dropbox-API-Arg` header JSON with every
    non-ASCII character as `\uXXXX`): `files/download` (metadata with `rev` in
    `Dropbox-API-Result`); `files/upload` (`application/octet-stream`, single request up to
    `150 MB`) with `mode: {".tag": "update", "update": <rev>}` (`{".tag": "add"}` without a rev),
    `autorename: true`, `mute: true`, `strict_conflict: true`; a returned `path_display` other than
    the target means a rev conflict.
  - Job moves ([R267]) use `add` with `autorename: false` and `strict_conflict: true`, verify
    downloaded bytes and revisions, and remove unchanged originals via `files/delete_v2` with `path`
    and `parent_rev`.
  - Tool table and holder library export ([R304], [D19]): `files/upload` of `/TouchNC/tools.json`
    with `mode: {".tag": "overwrite"}`, `autorename: false`, `mute: true`; import ([R307]) downloads
    the same path (`409 path/not_found` means no export yet).
  - Fixture library export ([R310], [R311], [D19]): `files/upload` of `/TouchNC/fixtures.json` with
    the same `overwrite` mode and flags; import downloads the same path (`409 path/not_found` means
    no export yet).
  - Every call sends `Authorization: Bearer <access token>`. The app needs scopes
    `files.metadata.read`, `files.content.read`, `files.content.write`.
- [C9] Phone capture receiver (`phoneCapture.cjs` in the Electron main process, [R285]): an HTTP
  server TouchNC itself exposes to a phone on the same network:
  - State: `phone-capture.json` in Electron `userData`, `{token, port, enabled}`, written atomically
    (temp file + rename, mode `0600`): a persistent 128-bit token (32 hex, `crypto.randomBytes`),
    the port (default `8765`; if busy, a free one, then kept) and the auto-start flag.
  - Lifetime: IPC `phone-capture:start` (bundled UI main frame only) listens on `0.0.0.0` at the
    saved port, sets `enabled` and returns `{ok, url, addresses}` or `{ok: false, error}` ([M66]; no
    LAN IPv4 address fails before listening). `url` uses the Bonjour name
    (`scutil --get LocalHostName` on macOS, else `os.hostname()` first label) + `.local`, so it
    survives DHCP changes; `addresses` are the same URL on each LAN IPv4, best first (private
    `10/8`, `172.16/12`, `192.168/16` first, then `en0`/Wi-Fi/Ethernet before VPN or virtual
    adapters; internal and `169.254/16` skipped); without a name `url` is the first of them. `start`
    while running returns the same URLs. At launch the receiver listens if `enabled` (without the
    LAN check). `phone-capture:rotate` (no UI control) saves a new token and returns the new URLs
    (the old token → `404`). `phone-capture:stop` closes the server and clears `enabled` (no UI
    control; the dialog only hides its panel). Window close and app quit close it and keep
    `enabled`. No idle timeout.
  - `GET /c/<token>`: a self-contained mobile page (inline CSS/JS, dark theme, `viewport`,
    `apple-mobile-web-app-capable` and `apple-mobile-web-app-title` `TouchNC Holders` meta,
    `apple-touch-icon` `/c/<token>/icon.png`, CSP `default-src 'none'`), title
    `TouchNC · Holder photo`, hint
    `Shoot the holder from the side, filling the frame, on a plain background`, a `Take photo` file
    input (`accept="image/*" capture="environment"`), a thumbnail, the tip
    `Tip: Share → Add to Home Screen`, and status `Sent ✓ — check TouchNC` after each upload
    (another photo may follow) or the server's rejection text. `GET /c/<token>/icon.png`: a 180×180
    PNG generated in memory.
  - `POST /c/<token>/photo`: raw image body with `Content-Type` `image/jpeg`, `image/png`,
    `image/webp`, `image/heic` or `image/heif`, at most `20 MB`; sends
    `{id, photo: {name: "phone-<yyyymmdd-hhmmss>.<ext>", mime, bytes}}` to the renderer as
    `phone-capture:photo` and waits up to 10 s for `phone-capture:photo-result` `{id, ok, reason}`
    from the main frame: accepted → `200 {"ok":true}`; rejected → `409` with the reason as
    `text/plain` ([M68]); no answer → `503` `TouchNC did not answer — try again`. Wrong token, other
    paths or methods → `404`; other types → `415`; larger bodies → `413`; empty → `400`. Responses
    carry `Cache-Control: no-store`; photos are never written to disk.
  - Preload bridge `window.touchncPhoneCapture`: `start()`, `rotate()`, `stop()`,
    `onPhoto(callback)` returning an unsubscribe function; `callback(photo)` returns (or resolves
    to) `{ok: true}` or `{ok: false, reason}`, which the bridge sends back as the verdict.
