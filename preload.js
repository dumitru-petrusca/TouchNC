const {contextBridge, ipcRenderer, webUtils} = require('electron');

// Expose SERVER_URL only when set; contextBridge globals are read-only.
if (process.env.SERVER_URL) {
  contextBridge.exposeInMainWorld('serverUrl', process.env.SERVER_URL);
}

// Lazy on-demand loader for OpenCascade WASM assets packaged in dist/occt/ ([C3], [D9]).
contextBridge.exposeInMainWorld('touchncOcct', {
  loadAssets: () => ipcRenderer.invoke('occt:load-assets'),
  // The model edit engine, loaded only for STEP files with model edits ([R251]).
  loadEditAssets: () => ipcRenderer.invoke('occt:load-edit-assets'),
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

// CAM session persistence and STEP/plan file bridge ([R120], [R140], [C3]).
contextBridge.exposeInMainWorld('touchncCam', {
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
  // The plan file next to a granted STEP file ([R240], [R243]).
  readPlan: (stepPath) => ipcRenderer.invoke('cam:read-plan', stepPath),
  writePlan: (path, text, expected) => ipcRenderer.invoke('cam:write-plan', {path, text, expected}),
  // The granted STEP file itself, only for its model edit block ([R252]).
  writeStep: (path, bytes, expected) => ipcRenderer.invoke('cam:write-step', {path, bytes, expected}),
  // Move a verified STEP/plan pair ([R267]); the main process owns both native dialogs.
  createLocalJob: (req) => ipcRenderer.invoke('cam:create-local-job', req),
  removeLocalJob: (req) => ipcRenderer.invoke('cam:remove-local-job', req),
  // Convert HEIC/HEIF photos to JPEG via macOS sips for holder photo import ([R269]).
  convertImageToJpeg: (req) => ipcRenderer.invoke('cam:convert-image-jpeg', req),
  onFlushBeforeClose: (handler) => {
    flushBeforeClose = typeof handler == 'function' ? handler : undefined;
  },
});

// Phone holder photo receiver ([R285], [C9]): start the persistent LAN upload page, rotate its
// link, turn it off, and accept or reject received photos (the verdict goes back to the phone).
contextBridge.exposeInMainWorld('touchncPhoneCapture', {
  start: () => ipcRenderer.invoke('phone-capture:start'),
  rotate: () => ipcRenderer.invoke('phone-capture:rotate'),
  stop: () => ipcRenderer.invoke('phone-capture:stop'),
  onPhoto: (callback) => {
    if (typeof callback != 'function') return () => {};
    const listener = async (_event, msg) => {
      let res;
      try {
        res = await callback(msg && msg.photo);
      } catch {
        res = {ok: false, reason: 'TouchNC could not take the photo — try again'};
      }
      ipcRenderer.send('phone-capture:photo-result', {
        id: msg && msg.id,
        ok: !!(res && res.ok),
        reason: res && typeof res.reason == 'string' ? res.reason : undefined,
      });
    };
    ipcRenderer.on('phone-capture:photo', listener);
    return () => ipcRenderer.removeListener('phone-capture:photo', listener);
  },
});

// Sleep computer ([R401], [C3]): suspends the computer (sleep, not hibernate).
contextBridge.exposeInMainWorld('touchncSystem', {
  sleep: () => ipcRenderer.invoke('system:sleep'),
});

// contextBridge.exposeInMainWorld('electron', {
//   downloadFile: (url) => ipcRenderer.invoke('download-file', url),
// });
