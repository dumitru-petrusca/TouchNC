import * as fs from 'fs';
import * as path from 'path';

/** The Electron main process (main.js) and preload bridge (preload.js) ([C3]). */
test('[C3] [R140] [R143] [R240] [R252] Electron exposes only plan files and the edit block of granted STEP files and saves before the window closes', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
  // the path comes from the File object in preload (webUtils), never from page code
  expect(preload).toMatch(/webUtils\.getPathForFile\(file\)/);
  expect(preload).toContain("ipcRenderer.invoke('cam:grant-step-file', p)");
  expect(preload).toContain("readPlan: (stepPath) => ipcRenderer.invoke('cam:read-plan', stepPath)");
  expect(preload).toContain("writePlan: (path, text, expected) => ipcRenderer.invoke('cam:write-plan', {path, text, expected})");
  // the STEP file only through the guarded edit block write ([R252])
  expect(preload).toContain("writeStep: (path, bytes, expected) => ipcRenderer.invoke('cam:write-step', {path, bytes, expected})");
  expect(main).toMatch(/ipcMain\.handle\('cam:write-step',[\s\S]*?stepFiles\.write\(/);
  expect(preload).toContain("loadEditAssets: () => ipcRenderer.invoke('occt:load-edit-assets')");
  expect(main).toMatch(/'replicad_single\.wasm'/);
  expect(main).toMatch(/stepKnown/);
  expect(main).toMatch(/ipcMain\.handle\('cam:grant-step-file', \(_event, p\) => stepFiles\.grant\(p\)\)/);
  expect(main).toMatch(/ipcMain\.handle\('cam:read-plan', \(_event, stepPath\) => planFiles\.read\(stepPath\)\)/);
  expect(main).toMatch(/ipcMain\.handle\('cam:write-plan',[\s\S]*?planFiles\.write\(/);
  // no other file-writing IPC
  const handlers = [...main.matchAll(/ipcMain\.(?:handle|on)\('([^']+)'/g)].map(m => m[1]).sort();
  expect(handlers).toEqual(['cam:clear-session', 'cam:close-flushed', 'cam:grant-step-file', 'cam:load-session',
    'cam:read-plan', 'cam:save-session', 'cam:write-plan', 'cam:write-step', 'occt:load-assets', 'occt:load-edit-assets']);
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
  // G-code generation runs in the renderer: the desktop app spawns no CAM process
  expect(main).not.toMatch(/child_process|spawn\(/);
  expect(preload).not.toMatch(/generateGCode|cachedResult/);
});
