import * as fs from 'fs';
import * as path from 'path';

/**
 * The Electron main process (main.js) builds the JSON request for scripts/touchnc_cam.py. Unit tests
 * use their own bridges, so this guards that the real IPC handler forwards every check flag ([C6]).
 */
test('[C6] [R126] [R124] [R130] Electron main.js forwards gougeCheck, deviationCheck and planCheck to touchnc_cam.py', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  expect(src).toMatch(/gougeCheck:\s*req\.gougeCheck\s*===\s*true/);
  expect(src).toMatch(/deviationCheck:\s*req\.deviationCheck\s*===\s*true/);
  expect(src).toMatch(/planCheck:\s*req\.planCheck\s*===\s*true/);
  // operations are forwarded whole, so per-op contextOnly / toleranceMm reach FreeCAD too
  expect(src).toMatch(/operations:\s*req\.operations/);
});
