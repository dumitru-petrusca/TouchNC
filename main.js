import {app, BrowserWindow} from 'electron';
import path from 'path';
import {fileURLToPath} from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.whenReady().then(() => {
  const icon = path.join(__dirname, 'build', 'icon.png');
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(icon);  // when run with "electron ." (the packaged app takes its icon from build/)
  }
  let mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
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
