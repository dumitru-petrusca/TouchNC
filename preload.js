const {contextBridge, ipcRenderer} = require('electron');

// Expose SERVER_URL only when set; contextBridge globals are read-only.
if (process.env.SERVER_URL) {
  contextBridge.exposeInMainWorld('serverUrl', process.env.SERVER_URL);
}

// contextBridge.exposeInMainWorld('electron', {
//   downloadFile: (url) => ipcRenderer.invoke('download-file', url),
// });
