const {contextBridge, ipcRenderer, webUtils} = require('electron');

// Expose SERVER_URL only when set; contextBridge globals are read-only.
if (process.env.SERVER_URL) {
  contextBridge.exposeInMainWorld('serverUrl', process.env.SERVER_URL);
}

// Lazy on-demand loader for OpenCascade WASM assets packaged in dist/occt/ ([C3], [D9]).
contextBridge.exposeInMainWorld('touchncOcct', {
  loadAssets: () => ipcRenderer.invoke('occt:load-assets'),
});

// The CAM tab's save-before-close handler ([R143]); without one, closing proceeds at once.
let flushBeforeClose = undefined;
ipcRenderer.on('cam:flush-before-close', async () => {
  try {
    if (flushBeforeClose) await flushBeforeClose();
  } catch {
    // close anyway
  }
  ipcRenderer.send('cam:close-flushed');
});

// Headless FreeCAD CAM toolpath generator, session persistence and STEP file bridge ([R116],
// [R120], [R140], [C3]).
contextBridge.exposeInMainWorld('touchncCam', {
  generateGCode: (req) => ipcRenderer.invoke('cam:generate-gcode', req),
  cachedResult: (req) => ipcRenderer.invoke('cam:cached-result', req),
  saveSession: (session) => ipcRenderer.invoke('cam:save-session', session),
  loadSession: () => ipcRenderer.invoke('cam:load-session'),
  clearSession: () => ipcRenderer.invoke('cam:clear-session'),
  // The path is read here from the File itself, so the page can only unlock files the user picked.
  grantFile: (file) => {
    let p = '';
    try {
      p = webUtils.getPathForFile(file) || '';
    } catch {
      p = '';
    }
    return p ? ipcRenderer.invoke('cam:grant-step-file', p) : Promise.resolve('');
  },
  writeStep: (path, bytes) => ipcRenderer.invoke('cam:write-step', {path, bytes}),
  onFlushBeforeClose: (handler) => {
    flushBeforeClose = typeof handler == 'function' ? handler : undefined;
  },
});

// contextBridge.exposeInMainWorld('electron', {
//   downloadFile: (url) => ipcRenderer.invoke('download-file', url),
// });
