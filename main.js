import {app, BrowserWindow, ipcMain, shell, systemPreferences} from 'electron';
import fs from 'fs/promises';
import path from 'path';
import {fileURLToPath} from 'url';
import stepFile from './stepFile.cjs';
import planFile from './planFile.cjs';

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
  const match = /^(\d+)[xX](\d+)$/.exec(raw.trim());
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
  ipcMain.handle('cam:grant-step-file', (_event, p) => stepFiles.grant(p));
  ipcMain.handle('cam:read-plan', (_event, stepPath) => planFiles.read(stepPath));
  ipcMain.handle('cam:write-plan', (_event, req) =>
    planFiles.write(req && req.path, req && req.text, req && req.expected));
  ipcMain.handle('cam:write-step', (_event, req) =>
    stepFiles.write(req && req.path, req && req.bytes, req && req.expected));

  // Persist last CAM STEP session (last.step, last.touchnc, last.json) in Electron userData so restarts
  // restore model + plan ([R120], [R143]).
  const camSessionDir = () => path.join(app.getPath('userData'), 'cam-session');
  const sessionSource = s => (s == 'sd' || s == 'dropbox' ? s : 'local');
  const MAX_SESSION_BYTES = 50 * 1024 * 1024;
  ipcMain.handle('cam:save-session', async (_event, session) => {
    if (!session || typeof session.fileName != 'string' || !session.bytes) return false;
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

  ipcMain.handle('cam:load-session', async () => {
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

  ipcMain.handle('cam:clear-session', async () => {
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
  // app window (which would get the preload bridges); other window.open calls are unchanged.
  mainWindow.webContents.setWindowOpenHandler(({url}) => {
    if (url.startsWith('https://www.dropbox.com/oauth2/authorize?')) {
      void shell.openExternal(url);
      return {action: 'deny'};
    }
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
    callback(permission === 'fullscreen');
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

  // const isDev = process.env.NODE_ENV === 'development';
  // if (isDev) {
  //   mainWindow.webContents.openDevTools();
  // }
  mainWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
});

// Handle app close for macOS
app.on('window-all-closed', () => {
  app.quit();
});
