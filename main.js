import {app, BrowserWindow, ipcMain} from 'electron';
import fs from 'fs/promises';
import {constants as fsConstants} from 'fs';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';
import camCache from './camCache.cjs';
import stepFile from './stepFile.cjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 768;

async function isExecutable(p) {
  try {
    await fs.access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findFreeCadCmd() {
  const candidates = [
    process.env.FREECAD_CMD,
    '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd',
    '/Applications/FreeCAD.app/Contents/MacOS/FreeCADCmd',
    '/usr/bin/freecadcmd',
    '/usr/local/bin/freecadcmd',
    '/opt/homebrew/bin/freecadcmd',
  ].filter(Boolean);
  for (const c of candidates) {
    if (await isExecutable(c)) return c;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const bin of ['freecadcmd', 'FreeCADCmd', 'freecadcmd.exe', 'FreeCADCmd.exe']) {
      const full = path.join(dir, bin);
      if (await isExecutable(full)) return full;
    }
  }
  return undefined;
}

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

  // Generate G-code (and the optional checks) via FreeCAD headless CLI with the per-operation
  // toolpath cache in userData/cam-cache ([R116], [R124], [R133], [C6]); camCache.cjs builds the
  // touchnc_cam.py request and runs FreeCAD only for what is not cached.
  const camService = camCache.createCamService({
    cacheDir: path.join(app.getPath('userData'), 'cam-cache'),
    scriptDir: path.join(__dirname, 'scripts'),
    findFreeCadCmd,
  });
  ipcMain.handle('cam:generate-gcode', (_event, req) => camService.generate(req));
  // The same response only when everything is cached (no FreeCAD), else null ([R133]).
  ipcMain.handle('cam:cached-result', (_event, req) => camService.generate(req, {cacheOnly: true}));

  // Plans saved back into the STEP files the user opened ([R140], [R142], [C3]): only paths read
  // from picked/dropped files in preload.js (webUtils.getPathForFile) or a restored session, and
  // their .cam.step siblings, can be written; writes are atomic.
  const stepFiles = stepFile.createStepFileService();
  ipcMain.handle('cam:grant-step-file', (_event, p) => stepFiles.grant(p));
  ipcMain.handle('cam:write-step', (_event, req) =>
    stepFiles.write(req && req.path, req && req.bytes ? req.bytes : new Uint8Array(0)));

  // Persist last CAM STEP session in Electron userData so restarts restore model + plan ([R120], [R143]).
  const camSessionDir = () => path.join(app.getPath('userData'), 'cam-session');
  const MAX_SESSION_BYTES = 50 * 1024 * 1024;
  ipcMain.handle('cam:save-session', async (_event, session) => {
    if (!session || typeof session.fileName != 'string' || !session.bytes) return false;
    const buf = Buffer.from(session.bytes);
    if (buf.byteLength == 0 || buf.byteLength > MAX_SESSION_BYTES) return false;
    const dir = camSessionDir();
    await fs.mkdir(dir, {recursive: true});
    const source = session.source == 'sd' ? 'sd' : 'local';
    // a local path is kept only when it was granted, so a session cannot unlock other files
    const keepPath = typeof session.sourcePath == 'string'
        && (source == 'sd' || stepFiles.isAllowed(session.sourcePath));
    const meta = {
      fileName: session.fileName,
      source,
      ...(keepPath ? {sourcePath: session.sourcePath} : {}),
      ...(session.pendingSave === true ? {pendingSave: true} : {}),
    };
    const tmp = path.join(dir, 'last.step.tmp');
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, path.join(dir, 'last.step'));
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
      const source = meta.source == 'sd' ? 'sd' : 'local';
      if (source == 'local' && typeof meta.sourcePath == 'string') {
        stepFiles.grant(meta.sourcePath);  // the restored session saves to the original file ([R143])
      }
      return {
        fileName: meta.fileName,
        source,
        sourcePath: typeof meta.sourcePath == 'string' ? meta.sourcePath : undefined,
        pendingSave: meta.pendingSave === true,
        bytes: new Uint8Array(stepBuf.buffer, stepBuf.byteOffset, stepBuf.byteLength),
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
