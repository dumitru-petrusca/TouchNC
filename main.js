import {app, BrowserWindow} from 'electron';
import path from 'path';
import {fileURLToPath} from 'url';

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
