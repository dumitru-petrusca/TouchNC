import * as fs from 'fs';
import * as path from 'path';

/** The Electron main process (main.js) and preload bridge (preload.js) ([C3]). */
test('[C3] [R140] [R143] [R240] [R252] [R267] [R269] [R401] Electron exposes only plan files and the edit block of granted STEP files to the TouchNC window and saves before the window closes', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
  // the path comes from the File object in preload (webUtils), never from page code
  expect(preload).toMatch(/webUtils\.getPathForFile\(file\)/);
  expect(preload).toContain("ipcRenderer.invoke('cam:grant-step-file', p)");
  expect(preload).toContain("readPlan: (stepPath) => ipcRenderer.invoke('cam:read-plan', stepPath)");
  expect(preload).toContain("writePlan: (path, text, expected) => ipcRenderer.invoke('cam:write-plan', {path, text, expected})");
  // the STEP file only through the guarded edit block write ([R252])
  expect(preload).toContain("writeStep: (path, bytes, expected) => ipcRenderer.invoke('cam:write-step', {path, bytes, expected})");
  // file IPC answers only the bundled UI's main frame
  expect(main).toMatch(/const isCamFrame = event =>[\s\S]*?event\.senderFrame === mainWindow\.webContents\.mainFrame/);
  expect(main).toMatch(/const handleFile = \(channel, run\) => ipcMain\.handle\(channel, \(event, req\) =>\s*isCamFrame\(event\) \? run\(req\) :/);
  expect(main).toMatch(/handleFile\('cam:write-step', req => stepFiles\.write\(/);
  expect(preload).toContain("loadEditAssets: () => ipcRenderer.invoke('occt:load-edit-assets')");
  expect(main).toMatch(/'replicad_single\.wasm'/);
  expect(main).toMatch(/stepKnown/);
  expect(main).toMatch(/ipcMain\.handle\('cam:grant-step-file', \(event, p\) => isCamFrame\(event\) \? stepFiles\.grant\(p\) : ''\)/);
  expect(main).toMatch(/handleFile\('cam:read-plan', stepPath => planFiles\.read\(stepPath\)\)/);
  expect(main).toMatch(/handleFile\('cam:write-plan', req => planFiles\.write\(/);
  // no other file-writing IPC
  const handlers = [...main.matchAll(/(?:ipcMain\.(?:handle|on)|handleFile)\('([^']+)'/g)].map(m => m[1]).sort();
  expect(handlers).toEqual(['cam:clear-session', 'cam:close-flushed', 'cam:convert-image-jpeg', 'cam:create-local-job',
    'cam:grant-step-file', 'cam:load-session', 'cam:read-plan', 'cam:remove-local-job', 'cam:save-session',
    'cam:write-plan', 'cam:write-step', 'occt:load-assets', 'occt:load-edit-assets', 'phone-capture:photo-result',
    'phone-capture:rotate', 'phone-capture:start', 'phone-capture:stop', 'system:sleep']);
  // Sleep computer ([R401]): TouchNC window only; the suspend command runs in systemSleep.cjs
  expect(main).toMatch(/handleFile\('system:sleep', \(\) => systemSleep\.sleepComputer\(\)\)/);
  expect(preload).toContain("sleep: () => ipcRenderer.invoke('system:sleep')");
  // close handshake: ask the renderer, close on its answer or after 15 s
  expect(main).toMatch(/mainWindow\.on\('close', event => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?send\('cam:flush-before-close'\)/);
  expect(main).toMatch(/CLOSE_FLUSH_TIMEOUT_MS = 15_000/);
  expect(preload).toMatch(/ipcRenderer\.on\('cam:flush-before-close'[\s\S]*?ipcRenderer\.send\('cam:close-flushed'\)/);
  // a restored session re-grants its original path; a session only keeps granted local paths
  expect(main).toMatch(/stepFiles\.grant\(meta\.sourcePath\)/);
  expect(main).toMatch(/stepFiles\.isGranted\(session\.sourcePath\)/);
  expect(main).toMatch(/planFiles\.isAllowedPlan\(session\.planPath\)/);
  // the session keeps the plan file content next to the STEP bytes ([R120])
  expect(main).toMatch(/'last\.touchnc'/);
  // G-code generation runs in the renderer: the desktop app spawns no CAM process; its only child
  // process is macOS sips converting a tool holder photo to JPEG ([R269])
  expect([...main.matchAll(/import \{([^}]*)\} from 'child_process'/g)].map(m => m[1].trim())).toEqual(['execFile']);
  expect(main).not.toMatch(/\bspawn\(|\bfork\(|require\('child_process'\)/);
  expect([...main.matchAll(/execFile\('([^']+)'/g)].map(m => m[1])).toEqual(['/usr/bin/sips']);
  expect(preload).not.toMatch(/generateGCode|cachedResult/);
});

test('[C9] [R285] [R289] Electron runs the persistent phone receiver only for the TouchNC window and closes it with the window and app', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
  expect(main).toContain("import phoneCaptureServer from './phoneCapture.cjs';");
  // start/rotate/stop go through handleFile, which answers only the bundled UI's main frame
  expect(main).toMatch(/handleFile\('phone-capture:start', \(\) => phoneCapture\.start\(\)\)/);
  expect(main).toMatch(/handleFile\('phone-capture:rotate', \(\) => phoneCapture\.rotate\(\)\)/);
  expect(main).toMatch(/handleFile\('phone-capture:stop', \(\) => phoneCapture\.stop\(\)\)/);
  expect(main).toContain("statePath: path.join(app.getPath('userData'), 'phone-capture.json')");
  expect(main).toMatch(/mainWindow\.webContents\.send\('phone-capture:photo', \{id, photo\}\)/);
  // verdicts are taken only from the TouchNC main frame
  expect(main).toMatch(/ipcMain\.on\('phone-capture:photo-result', \(event, res\) => \{\s*if \(!isCamFrame\(event\)/);
  expect(main).toMatch(/mainWindow\.on\('closed', \(\) => void phoneCapture\.shutdown\(\)\)/);
  expect(main).toMatch(/app\.on\('before-quit', \(\) => void phoneCapture\.shutdown\(\)\)/);
  expect(main).toContain('void phoneCapture.autoStart();');
  expect(preload).toContain("contextBridge.exposeInMainWorld('touchncPhoneCapture', {");
  expect(preload).toContain("start: () => ipcRenderer.invoke('phone-capture:start')");
  expect(preload).toContain("rotate: () => ipcRenderer.invoke('phone-capture:rotate')");
  expect(preload).toContain("stop: () => ipcRenderer.invoke('phone-capture:stop')");
  expect(preload).toContain("ipcRenderer.send('phone-capture:photo-result', {");
  expect(preload).toMatch(/ipcRenderer\.on\('phone-capture:photo', listener\);\s*return \(\) => ipcRenderer\.removeListener\('phone-capture:photo', listener\);/);
  // the receiver touches only its state file and runs only scutil
  const receiver = fs.readFileSync(path.join(__dirname, '../../phoneCapture.cjs'), 'utf8');
  expect(receiver).not.toMatch(/require\('fs'\)/);
  const fsCalls = [...receiver.matchAll(/fsp\.(\w+)\(([^,)]*)/g)].map(m => `${m[1]}:${m[2]}`);
  expect(fsCalls).toEqual(['readFile:statePath', 'mkdir:dir', 'writeFile:tmp', 'rename:tmp', 'rm:tmp']);
  expect([...receiver.matchAll(/run\('([^']+)'/g)].map(m => m[1])).toEqual(['/usr/bin/defaults', '/usr/sbin/scutil']);
  expect([...receiver.matchAll(/execFile\(/g)]).toHaveLength(1);
});
