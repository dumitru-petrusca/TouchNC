import {app, BrowserWindow, ipcMain} from 'electron';
import {spawn} from 'child_process';
import fs from 'fs/promises';
import {constants as fsConstants} from 'fs';
import os from 'os';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_WIDTH = 1366;
const DEFAULT_HEIGHT = 768;
const FREECAD_TIMEOUT_MS = 60_000;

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

function runFreeCad(cmd, scriptPath, inPath, outPath) {
  return new Promise((resolve) => {
    const child = spawn(cmd, [scriptPath], {
      env: {...process.env, TOUCHNC_CAM_IN: inPath, TOUCHNC_CAM_OUT: outPath},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let timedOut = false;
    child.stderr.on('data', chunk => {
      if (stderr.length < 16_000) stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, FREECAD_TIMEOUT_MS);
    child.on('error', err => {
      clearTimeout(timer);
      resolve({code: -1, stderr: String(err), timedOut: false});
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({code: code ?? -1, stderr, timedOut});
    });
  });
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

  // Generate contour G-code (and the optional gouge check) via FreeCAD headless CLI ([R116], [R124], [C6]).
  ipcMain.handle('cam:generate-gcode', async (_event, req) => {
    const cmd = await findFreeCadCmd();
    if (!cmd) {
      return {
        ok: false,
        gcode: '',
        operations: [],
        error: 'FreeCAD (freecadcmd) not found. Install FreeCAD 1.0+ or set FREECAD_CMD.',
      };
    }
    if (!req || !req.stepBytes || !req.setup || !Array.isArray(req.operations)) {
      return {ok: false, gcode: '', operations: [], error: 'Invalid CAM generation request.'};
    }
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'touchnc-cam-'));
    try {
      const stepPath = path.join(tmpDir, 'part.step');
      const inPath = path.join(tmpDir, 'plan.json');
      const outPath = path.join(tmpDir, 'result.json');
      await fs.writeFile(stepPath, Buffer.from(req.stepBytes));
      await fs.writeFile(inPath, JSON.stringify({
        step: stepPath,
        setup: req.setup,
        tools: req.tools || [],
        operations: req.operations,
        gougeCheck: req.gougeCheck === true,
        deviationCheck: req.deviationCheck === true,
        planCheck: req.planCheck === true,
      }), 'utf8');

      const scriptPath = path.join(__dirname, 'scripts', 'touchnc_cam.py');
      const run = await runFreeCad(cmd, scriptPath, inPath, outPath);
      if (run.timedOut) {
        return {ok: false, gcode: '', operations: [], error: 'FreeCAD timed out after 60 s.'};
      }
      try {
        const text = await fs.readFile(outPath, 'utf8');
        return JSON.parse(text);
      } catch {
        const detail = run.stderr.trim().split('\n').slice(-4).join(' | ');
        return {
          ok: false,
          gcode: '',
          operations: [],
          error: `FreeCAD exited with code ${run.code}${detail ? `: ${detail}` : ''}`,
        };
      }
    } finally {
      await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
    }
  });

  // Persist last CAM STEP session in Electron userData so restarts restore model + plan ([R120]).
  const camSessionDir = () => path.join(app.getPath('userData'), 'cam-session');
  const MAX_SESSION_BYTES = 50 * 1024 * 1024;
  ipcMain.handle('cam:save-session', async (_event, session) => {
    if (!session || typeof session.fileName != 'string' || !session.bytes) return false;
    const buf = Buffer.from(session.bytes);
    if (buf.byteLength == 0 || buf.byteLength > MAX_SESSION_BYTES) return false;
    const dir = camSessionDir();
    await fs.mkdir(dir, {recursive: true});
    const meta = {
      fileName: session.fileName,
      source: session.source == 'sd' ? 'sd' : 'local',
      ...(typeof session.sourcePath == 'string' ? {sourcePath: session.sourcePath} : {}),
    };
    await fs.writeFile(path.join(dir, 'last.step'), buf);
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
      return {
        fileName: meta.fileName,
        source: meta.source == 'sd' ? 'sd' : 'local',
        sourcePath: typeof meta.sourcePath == 'string' ? meta.sourcePath : undefined,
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
