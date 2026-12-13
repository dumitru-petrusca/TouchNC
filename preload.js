const {contextBridge, ipcRenderer} = require('electron');

// Expose SERVER_URL only when set; contextBridge globals are read-only.
if (process.env.SERVER_URL) {
  contextBridge.exposeInMainWorld('serverUrl', process.env.SERVER_URL);
}

// Lazy on-demand loader for OpenCascade WASM assets packaged in dist/occt/ ([C3], [D9]).
contextBridge.exposeInMainWorld('touchncOcct', {
  loadAssets: () => ipcRenderer.invoke('occt:load-assets'),
});

// Headless FreeCAD CAM toolpath generator & session persistence bridge ([R116], [R120]).
contextBridge.exposeInMainWorld('touchncCam', {
  generateGCode: (req) => ipcRenderer.invoke('cam:generate-gcode', req),
  saveSession: (session) => ipcRenderer.invoke('cam:save-session', session),
  loadSession: () => ipcRenderer.invoke('cam:load-session'),
  clearSession: () => ipcRenderer.invoke('cam:clear-session'),
});

// contextBridge.exposeInMainWorld('electron', {
//   downloadFile: (url) => ipcRenderer.invoke('download-file', url),
// });
