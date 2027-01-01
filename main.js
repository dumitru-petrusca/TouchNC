import {app, BrowserWindow, dialog, ipcMain, shell, systemPreferences} from 'electron';
import {execFile} from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';
import stepFile from './stepFile.cjs';
import planFile from './planFile.cjs';
import moveFile from './moveFile.cjs';
import phoneCaptureServer from './phoneCapture.cjs';
import simPanelWindow from './simPanelWindow.cjs';
import systemSleep from './systemSleep.cjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 768;

function parseResolution(argv, env) {
  let raw = env.WINDOW_SIZE;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg == '--resolution' || arg == '--size') {
      raw = argv[++i];
    } else if (arg.startsWith('--resolution=')) {
      raw = arg.slice('--resolution='.length);
    } else if (arg.startsWith('--size=')) {
      raw = arg.slice('--size='.length);
    }
  }
  if (!raw) {
    return {width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT};
  }
  // accept the multiplication sign too (1366×768), as written in docs and chat
  const match = /^(\d+)\s*[xX×*]\s*(\d+)$/.exec(raw.trim());
  if (!match) {
    console.warn(`Invalid --resolution "${raw}" (expected WxH, e.g. 1366x768); using ${DEFAULT_WIDTH}x${DEFAULT_HEIGHT}`);
    return {width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT};
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 320 || height < 240) {
    console.warn(`Resolution ${width}x${height} is too small; using ${DEFAULT_WIDTH}x${DEFAULT_HEIGHT}`);
    return {width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT};
  }
  return {width, height};
}

app.whenReady().then(() => {
  // Serve bundled OpenCascade assets via IPC so file:// renderer keeps webSecurity enabled ([D9]).
  ipcMain.handle('occt:load-assets', async () => {
    const dir = path.join(__dirname, 'dist', 'occt');
    const [jsText, wasmBuf] = await Promise.all([
      fs.readFile(path.join(dir, 'occt-import-js.js'), 'utf8'),
      fs.readFile(path.join(dir, 'occt-import-js.wasm')),
    ]);
    return {
      jsText,
      wasmBinary: new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength),
    };
  });

  // The model edit engine (full OpenCascade, replicad-opencascadejs) for STEP model edits ([R251], [D17]).
  ipcMain.handle('occt:load-edit-assets', async () => {
    const dir = path.join(__dirname, 'dist', 'occt');
    const [jsText, wasmBuf] = await Promise.all([
      fs.readFile(path.join(dir, 'replicad_single.js'), 'utf8'),
      fs.readFile(path.join(dir, 'replicad_single.wasm')),
    ]);
    return {
      jsText,
      wasmBinary: new Uint8Array(wasmBuf.buffer, wasmBuf.byteOffset, wasmBuf.byteLength),
    };
  });

  // STEP files the user opened ([R140], [C3]): only paths read from picked/dropped files in
  // preload.js (webUtils.getPathForFile) or a restored session are registered. Their plan files
  // <stem>.touchnc (or the conflicted copy) are read and written ([R240], [R243]), and the STEP file
  // (or its conflicted copy) only for its model edit block ([R252]); writes are atomic.
  const stepFiles = stepFile.createStepFileService();
  const planFiles = planFile.createPlanFileService({isGranted: stepFiles.isGranted, granted: stepFiles.granted});
  const uiPath = path.join(__dirname, 'dist', 'index.html');
  const isCamFrame = event => !mainWindow.isDestroyed() && event.sender === mainWindow.webContents
      && event.senderFrame === mainWindow.webContents.mainFrame
      && event.senderFrame?.url.split('#')[0] === pathToFileURL(uiPath).href;
  ipcMain.handle('cam:grant-step-file', (event, p) => isCamFrame(event) ? stepFiles.grant(p) : '');
  const handleFile = (channel, run) => ipcMain.handle(channel, (event, req) =>
    isCamFrame(event) ? run(req) : {ok: false, error: 'Not the TouchNC application'});
  handleFile('cam:read-plan', stepPath => planFiles.read(stepPath));
  // Sleep computer ([R401], [C3]): only the TouchNC window may put the computer to sleep
  handleFile('system:sleep', () => systemSleep.sleepComputer());
  handleFile('cam:write-plan', req => planFiles.write(req?.path, req?.text, req?.expected));
  handleFile('cam:write-step', req => stepFiles.write(req?.path, req?.bytes, req?.expected));

  // [R267] [C3] Only the bundled UI can move files. The destination comes from the OS, not IPC.
  // Confirm even restored source paths in the main process; a save grant alone never permits deletion.
  const moves = moveFile.createMoveFileService({
    stepFiles,
    async pickFolder(name) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: `Move ${name} and its plan to…`, buttonLabel: 'Move Here',
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    async confirmRemoval(paths) {
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: 'Remove the original local files after moving this job?',
        detail: paths.join('\n'), buttons: ['Keep Originals', 'Remove Originals'], defaultId: 0, cancelId: 0,
      });
      return result.response === 1;
    },
  });
  handleFile('cam:create-local-job', moves.createLocalJob);
  handleFile('cam:remove-local-job', moves.removeLocalJob);

  // Convert HEIC/HEIF photos to JPEG on macOS using /usr/bin/sips for tool holder photo import ([R269], [C3]).
  const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
  ipcMain.handle('cam:convert-image-jpeg', async (event, req) => {
    if (!isCamFrame(event) || process.platform !== 'darwin' || !req || !req.bytes) {
      return {ok: false};
    }
    const buf = Buffer.from(req.bytes);
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) {
      return {ok: false};
    }
    const extMatch = typeof req.ext === 'string' ? /^\.?([a-z0-9]{1,8})$/i.exec(req.ext.trim()) : null;
    const ext = extMatch ? extMatch[1].toLowerCase() : 'heic';
    const token = crypto.randomBytes(12).toString('hex');
    const inPath = path.join(os.tmpdir(), `touchnc-photo-${token}.${ext}`);
    const outPath = path.join(os.tmpdir(), `touchnc-photo-${token}.jpg`);
    try {
      await fs.writeFile(inPath, buf);
      await new Promise((resolve, reject) => {
        execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', '1536', inPath, '--out', outPath], {timeout: 15_000},
            err => (err ? reject(err) : resolve(undefined)));
      });
      const outBuf = await fs.readFile(outPath);
      if (outBuf.byteLength === 0) return {ok: false};
      return {ok: true, base64: outBuf.toString('base64'), mimeType: 'image/jpeg'};
    } catch {
      return {ok: false};
    } finally {
      await Promise.all([
        fs.rm(inPath, {force: true}).catch(() => {}),
        fs.rm(outPath, {force: true}).catch(() => {}),
      ]);
    }
  });

  // Persist last CAM STEP session (last.step, last.touchnc, last.json) in Electron userData so restarts
  // restore model + plan ([R120], [R143]).
  const camSessionDir = () => path.join(app.getPath('userData'), 'cam-session');
  const sessionSource = s => (s == 'sd' || s == 'dropbox' ? s : 'local');
  const MAX_SESSION_BYTES = 50 * 1024 * 1024;
  ipcMain.handle('cam:save-session', async (event, session) => {
    if (!isCamFrame(event) || !session || typeof session.fileName != 'string' || !session.bytes) return false;
    const buf = Buffer.from(session.bytes);
    if (buf.byteLength == 0 || buf.byteLength > MAX_SESSION_BYTES) return false;
    const dir = camSessionDir();
    await fs.mkdir(dir, {recursive: true});
    const source = sessionSource(session.source);
    // a local path is kept only when it was granted, so a session cannot unlock other files
    const keepPath = typeof session.sourcePath == 'string'
        && (source != 'local' || stepFiles.isGranted(session.sourcePath));
    const meta = {
      fileName: session.fileName,
      source,
      ...(keepPath ? {sourcePath: session.sourcePath} : {}),
      // [R267] An SD path alone cannot authorize cleanup after switching controllers.
      ...(source == 'sd' && typeof session.sdOrigin == 'string' ? {sdOrigin: session.sdOrigin} : {}),
      ...(source == 'dropbox' && typeof session.rev == 'string' && session.rev ? {rev: session.rev} : {}),
      ...(session.pendingSave === true ? {pendingSave: true} : {}),
      // the plan file's target, Dropbox rev and last known content hash ([R120], [R243])
      ...(typeof session.planPath == 'string' && (source != 'local' || planFiles.isAllowedPlan(session.planPath))
          ? {planPath: session.planPath} : {}),
      ...(typeof session.planRev == 'string' && session.planRev ? {planRev: session.planRev} : {}),
      ...(typeof session.planKnown == 'string' ? {planKnown: session.planKnown} : {}),
      // the STEP file's last known content and a pending model edit save ([R252])
      ...(typeof session.stepKnown == 'string' ? {stepKnown: session.stepKnown} : {}),
      ...(session.stepPending === true ? {stepPending: true} : {}),
    };
    const tmp = path.join(dir, 'last.step.tmp');
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, path.join(dir, 'last.step'));
    if (typeof session.planText == 'string') {
      await fs.writeFile(path.join(dir, 'last.touchnc'), session.planText, 'utf8');
    } else {
      await fs.rm(path.join(dir, 'last.touchnc'), {force: true}).catch(() => {});
    }
    await fs.writeFile(path.join(dir, 'last.json'), JSON.stringify(meta), 'utf8');
    return true;
  });

  ipcMain.handle('cam:load-session', async event => {
    if (!isCamFrame(event)) return null;
    try {
      const dir = camSessionDir();
      const [metaText, stepBuf] = await Promise.all([
        fs.readFile(path.join(dir, 'last.json'), 'utf8'),
        fs.readFile(path.join(dir, 'last.step')),
      ]);
      const meta = JSON.parse(metaText);
      if (!meta || typeof meta.fileName != 'string' || stepBuf.byteLength == 0) return null;
      const source = sessionSource(meta.source);
      if (source == 'local' && typeof meta.sourcePath == 'string') {
        stepFiles.grant(meta.sourcePath);  // the restored session saves to the original plan file ([R143])
      }
      const planText = await fs.readFile(path.join(dir, 'last.touchnc'), 'utf8').catch(() => undefined);
      return {
        fileName: meta.fileName,
        source,
        sourcePath: typeof meta.sourcePath == 'string' ? meta.sourcePath : undefined,
        ...(source == 'sd' && typeof meta.sdOrigin == 'string' ? {sdOrigin: meta.sdOrigin} : {}),
        ...(typeof meta.rev == 'string' && meta.rev ? {rev: meta.rev} : {}),
        pendingSave: meta.pendingSave === true,
        bytes: new Uint8Array(stepBuf.buffer, stepBuf.byteOffset, stepBuf.byteLength),
        ...(typeof planText == 'string' ? {planText} : {}),
        ...(typeof meta.planPath == 'string' ? {planPath: meta.planPath} : {}),
        ...(typeof meta.planRev == 'string' && meta.planRev ? {planRev: meta.planRev} : {}),
        ...(typeof meta.planKnown == 'string' ? {planKnown: meta.planKnown} : {}),
        ...(typeof meta.stepKnown == 'string' ? {stepKnown: meta.stepKnown} : {}),
        ...(meta.stepPending === true ? {stepPending: true} : {}),
      };
    } catch {
      return null;
    }
  });

  ipcMain.handle('cam:clear-session', async event => {
    if (!isCamFrame(event)) return false;
    const dir = camSessionDir();
    await Promise.all([
      fs.rm(path.join(dir, 'last.json'), {force: true}).catch(() => {}),
      fs.rm(path.join(dir, 'last.step'), {force: true}).catch(() => {}),
      fs.rm(path.join(dir, 'last.touchnc'), {force: true}).catch(() => {}),
    ]);
    return true;
  });

  const icon = path.join(__dirname, 'build', 'icon.png');
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(icon);  // when run with "electron ." (the packaged app takes its icon from build/)
  }
  const {width, height} = parseResolution(process.argv, process.env);
  let mainWindow = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    icon,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: path.join(__dirname, 'preload.js') // Path to your preload script
    },
  });

  // Dropbox sign-in ([R174], [C3]): the authorize page opens in the system browser, never in an
  // app window (which would get the preload bridges). The simulator's control panel
  // (`<server>/__sim/`, [R330]) opens in its own bridge-less app window; other window.open calls are
  // unchanged.
  const simPanel = simPanelWindow.createSimPanelOpener({BrowserWindow, icon});
  mainWindow.webContents.setWindowOpenHandler(({url, frameName}) => {
    if (url.startsWith('https://www.dropbox.com/oauth2/authorize?')) {
      void shell.openExternal(url);
      return {action: 'deny'};
    }
    const panel = simPanel.handleWindowOpen({url, frameName});
    if (panel) return panel;
    return {action: 'allow'};
  });

  // Microphone permission for CAM assistant dictation ([R264], [C3]): audio-only, prompting macOS.
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    if (permission === 'media') {
      const types = details?.mediaTypes;
      const audioOnly = !Array.isArray(types) || (types.includes('audio') && !types.includes('video'));
      if (!audioOnly) {
        callback(false);
        return;
      }
      if (process.platform === 'darwin' && typeof systemPreferences?.askForMediaAccess === 'function') {
        systemPreferences.askForMediaAccess('microphone').then(ok => callback(ok), () => callback(false));
        return;
      }
      callback(true);
      return;
    }
    // writing text to the clipboard (Flight Log `Copy report`, [R301]); reading it stays denied
    callback(permission === 'fullscreen' || permission === 'clipboard-sanitized-write');
  });

  // Closing first lets the CAM tab save its plan ([R143], [C3]): the renderer answers
  // cam:close-flushed when done; the window closes anyway after CLOSE_FLUSH_TIMEOUT_MS.
  const CLOSE_FLUSH_TIMEOUT_MS = 15_000;
  let closeFlushed = false;
  let closeTimer = undefined;
  const finishClose = () => {
    if (closeFlushed) return;
    closeFlushed = true;
    clearTimeout(closeTimer);
    if (!mainWindow.isDestroyed()) mainWindow.close();
  };
  ipcMain.on('cam:close-flushed', event => {
    if (!mainWindow.isDestroyed() && event.sender === mainWindow.webContents) finishClose();
  });
  mainWindow.on('close', event => {
    if (closeFlushed || mainWindow.webContents.isDestroyed() || mainWindow.webContents.isCrashed?.()) return;
    event.preventDefault();
    if (closeTimer) return;  // already asked
    closeTimer = setTimeout(finishClose, CLOSE_FLUSH_TIMEOUT_MS);
    mainWindow.webContents.send('cam:flush-before-close');
  });

  // Phone holder photo receiver ([R285], [C9]): a LAN-only upload page behind a persistent token
  // (userData/phone-capture.json). Once used, it starts with the app and runs until quit or `Off`.
  // Photos go to the renderer, which accepts or rejects each one (409 to the phone); never to disk.
  const PHOTO_ANSWER_TIMEOUT_MS = 10_000;
  const pendingPhotos = new Map();
  let nextPhotoId = 1;
  const phoneCapture = phoneCaptureServer.createPhoneCaptureService({
    statePath: path.join(app.getPath('userData'), 'phone-capture.json'),
    onPhoto: photo => new Promise(resolve => {
      if (mainWindow.isDestroyed()) {
        resolve({ok: false, status: 503, reason: 'TouchNC is not ready — try again'});
        return;
      }
      const id = nextPhotoId++;
      const timer = setTimeout(() => {
        pendingPhotos.delete(id);
        resolve({ok: false, status: 503, reason: 'TouchNC did not answer — try again'});
      }, PHOTO_ANSWER_TIMEOUT_MS);
      pendingPhotos.set(id, verdict => {
        clearTimeout(timer);
        resolve(verdict);
      });
      mainWindow.webContents.send('phone-capture:photo', {id, photo});
    }),
  });
  ipcMain.on('phone-capture:photo-result', (event, res) => {
    if (!isCamFrame(event) || !res) return;
    const done = pendingPhotos.get(res.id);
    if (!done) return;
    pendingPhotos.delete(res.id);
    done(res.ok === true ? {ok: true} : {
      ok: false, status: 409,
      reason: typeof res.reason == 'string' && res.reason ? res.reason.slice(0, 200) : 'TouchNC cannot take the photo now',
    });
  });
  handleFile('phone-capture:start', () => phoneCapture.start());
  handleFile('phone-capture:rotate', () => phoneCapture.rotate());
  handleFile('phone-capture:stop', () => phoneCapture.stop());
  mainWindow.on('closed', () => void phoneCapture.shutdown());
  app.on('before-quit', () => void phoneCapture.shutdown());
  void phoneCapture.autoStart();

  // const isDev = process.env.NODE_ENV === 'development';
  // if (isDev) {
  //   mainWindow.webContents.openDevTools();
  // }
  mainWindow.loadFile(uiPath);
});

// Handle app close for macOS
app.on('window-all-closed', () => {
  app.quit();
});
