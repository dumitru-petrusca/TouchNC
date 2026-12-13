import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const camCache = require('../../camCache.cjs');

/**
 * The Electron main process (main.js -> camCache.cjs) builds the JSON request for
 * scripts/touchnc_cam.py. Unit tests use their own bridges, so this guards that the real IPC handler
 * forwards every check flag ([C6]) and the cache keys ([R133]).
 */
test('[C6] [R126] [R124] [R130] Electron main.js forwards gougeCheck, deviationCheck and planCheck to touchnc_cam.py', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../camCache.cjs'), 'utf8');
  expect(src).toMatch(/gougeCheck:\s*req\.gougeCheck\s*===\s*true/);
  expect(src).toMatch(/deviationCheck:\s*req\.deviationCheck\s*===\s*true/);
  expect(src).toMatch(/planCheck:\s*req\.planCheck\s*===\s*true/);
  // operations are forwarded whole, so per-op contextOnly / toleranceMm reach FreeCAD too
  expect(src).toMatch(/operations:\s*req\.operations/);
  const req = {setup: {name: 'S'}, tools: [{number: 1}], operations: [{id: 1, contextOnly: true, toleranceMm: 0.05}],
    gougeCheck: true, deviationCheck: true, planCheck: true};
  const plan = camCache.buildPlanJson(req, '/tmp/p.step', {dir: '/c', ops: {1: 'k'}});
  expect(plan).toMatchObject({step: '/tmp/p.step', gougeCheck: true, deviationCheck: true, planCheck: true,
    operations: req.operations, cache: {dir: '/c', ops: {1: 'k'}}});

  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  expect(main).toMatch(/ipcMain\.handle\('cam:generate-gcode',[^\n]*camService\.generate\(req\)\)/);
  expect(main).toMatch(/ipcMain\.handle\('cam:cached-result',[^\n]*camService\.generate\(req, \{cacheOnly: true\}\)\)/);
  expect(main).toMatch(/getPath\('userData'\), 'cam-cache'\)/);
  const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
  expect(preload).toContain("cachedResult: (req) => ipcRenderer.invoke('cam:cached-result', req)");
});

describe('[R133] toolpath cache keys (camCache.cjs)', () => {
  const ctx = {scriptHash: 's', freecadId: 'f', stepHash: 'h'};
  const base = () => ({
    setup: {name: 'Setup 1', wcs: 'G54', basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], originOriented: [0, 0, 0], stockShape: 'box',
      workStockBounds: {min: [0, 0, -10], max: [10, 10, 0]}, workModelBounds: {min: [0, 0, -10], max: [10, 10, 0]}},
    tools: [{number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6}, {number: 2, name: '12mm chamfer', type: 'CHAMFER', diameterMm: 12}],
    operations: [
      {id: 1, name: 'Pocket', type: 'pocket', toolNumber: 1, faceIds: [3], edgeFaces: [], side: 'outside', cutDirection: 'climb', depthMm: 2},
      {id: 2, name: 'Contour', type: 'contour', toolNumber: 1, faceIds: [4], edgeFaces: [], side: 'outside', cutDirection: 'climb'},
      {id: 3, name: 'Chamfer', type: 'chamfer', toolNumber: 2, faceIds: [5], edgeFaces: [], side: 'outside', cutDirection: 'climb', chamferWidthMm: 0.5},
    ],
  }) as any;

  test('[R133] changing one operation changes only its key; contextOnly and the setup name do not count', () => {
    const a = camCache.cacheKeys(base(), ctx);
    const r = base();
    r.operations[1].depthMm = 3;
    r.operations[0].contextOnly = true;
    r.setup.name = 'Renamed';
    const b = camCache.cacheKeys(r, ctx);
    expect(b.ops[1]).toBe(a.ops[1]);
    expect(b.ops[2]).not.toBe(a.ops[2]);
    expect(b.ops[3]).toBe(a.ops[3]);
    // the leftover verdicts of the setup depend on every op of it
    expect(b.leftover).not.toBe(a.leftover);
    // gouge results depend on the op and on the chamfer ops (the design part)
    expect(b.gouge[1]).toBe(a.gouge[1]);
    expect(b.gouge[2]).not.toBe(a.gouge[2]);
  });

  test('[R133] tool geometry, setup, STEP, script and FreeCAD changes invalidate; a chamfer edit invalidates every gouge result', () => {
    const a = camCache.cacheKeys(base(), ctx);
    const tool = base();
    tool.tools[0].fluteLengthMm = 15;
    const t = camCache.cacheKeys(tool, ctx);
    expect([t.ops[1], t.ops[2], t.ops[3]]).toEqual([expect.not.stringMatching(a.ops[1]), expect.not.stringMatching(a.ops[2]), a.ops[3]]);
    const stock = base();
    stock.setup.workStockBounds.max[2] = 1;
    expect(camCache.cacheKeys(stock, ctx).ops[3]).not.toBe(a.ops[3]);
    for (const k of ['scriptHash', 'freecadId', 'stepHash']) {
      expect(camCache.cacheKeys(base(), {...ctx, [k]: 'other'}).ops[1]).not.toBe(a.ops[1]);
    }
    const ch = base();
    ch.operations[2].chamferWidthMm = 0.6;
    const c = camCache.cacheKeys(ch, ctx);
    expect(c.ops[1]).toBe(a.ops[1]);
    expect(c.gouge[1]).not.toBe(a.gouge[1]);
    // plan order matters for the leftover verdicts; planCheck too
    const order = base();
    order.operations.reverse();
    expect(camCache.cacheKeys(order, ctx).leftover).not.toBe(a.leftover);
    expect(camCache.cacheKeys({...base(), planCheck: true}, ctx).leftover).not.toBe(a.leftover);
  });

  test('[R133] stableStringify sorts keys and drops undefined members', () => {
    expect(camCache.stableStringify({b: 1, a: [2, {d: undefined, c: 3}]})).toBe('{"a":[2,{"c":3}],"b":1}');
  });
});

test('[C3] [R140] [R143] Electron exposes only granted STEP writes and saves before the window closes', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
  // the path comes from the File object in preload (webUtils), never from page code
  expect(preload).toMatch(/webUtils\.getPathForFile\(file\)/);
  expect(preload).toContain("ipcRenderer.invoke('cam:grant-step-file', p)");
  expect(preload).toContain("writeStep: (path, bytes) => ipcRenderer.invoke('cam:write-step', {path, bytes})");
  expect(main).toMatch(/ipcMain\.handle\('cam:grant-step-file', \(_event, p\) => stepFiles\.grant\(p\)\)/);
  expect(main).toMatch(/ipcMain\.handle\('cam:write-step',[\s\S]*?stepFiles\.write\(/);
  // no other file-writing IPC
  const handlers = [...main.matchAll(/ipcMain\.(?:handle|on)\('([^']+)'/g)].map(m => m[1]).sort();
  expect(handlers).toEqual(['cam:cached-result', 'cam:clear-session', 'cam:close-flushed', 'cam:generate-gcode',
    'cam:grant-step-file', 'cam:load-session', 'cam:save-session', 'cam:write-step', 'occt:load-assets']);
  // close handshake: ask the renderer, close on its answer or after 15 s
  expect(main).toMatch(/mainWindow\.on\('close', event => \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?send\('cam:flush-before-close'\)/);
  expect(main).toMatch(/CLOSE_FLUSH_TIMEOUT_MS = 15_000/);
  expect(preload).toMatch(/ipcRenderer\.on\('cam:flush-before-close'[\s\S]*?ipcRenderer\.send\('cam:close-flushed'\)/);
  // a restored session re-grants its original path; a session only keeps granted local paths
  expect(main).toMatch(/stepFiles\.grant\(meta\.sourcePath\)/);
  expect(main).toMatch(/stepFiles\.isAllowed\(session\.sourcePath\)/);
  // cache keys and FreeCAD use the STEP bytes without the CAM block ([R137])
  const cache = fs.readFileSync(path.join(__dirname, '../../camCache.cjs'), 'utf8');
  expect(cache).toMatch(/const stepBytes = stripCamBlock\(Buffer\.from\(req\.stepBytes\)\)/);
});

describe('[C6] findFreeCadCmd locates FreeCADCmd across platforms', () => {
  test('[C6] finds the newest FreeCAD install under Windows Program Files and LOCALAPPDATA\\Programs', async () => {
    const dirs: Record<string, string[]> = {
      'C:\\Program Files': ['Common Files', 'FreeCAD 1.0', 'FreeCAD 26.3', 'Git'],
      'C:\\Users\\cnc\\AppData\\Local\\Programs': ['FreeCAD 1.1'],
    };
    const existing = new Set([
      'C:\\Program Files\\FreeCAD 1.0\\bin\\FreeCADCmd.exe',
      'C:\\Program Files\\FreeCAD 26.3\\bin\\FreeCADCmd.exe',
      'C:\\Users\\cnc\\AppData\\Local\\Programs\\FreeCAD 1.1\\bin\\FreeCADCmd.exe',
    ]);
    const cmd = await camCache.findFreeCadCmd({
      platform: 'win32',
      env: {ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\cnc\\AppData\\Local', Path: ''},
      readdir: async (d: string) => dirs[d] ?? [],
      isExec: async (p: string) => existing.has(p),
    });
    expect(cmd).toBe('C:\\Program Files\\FreeCAD 26.3\\bin\\FreeCADCmd.exe');

    // Falls back to per-user LOCALAPPDATA\Programs when Program Files has no FreeCAD
    const userCmd = await camCache.findFreeCadCmd({
      platform: 'win32',
      env: {ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\cnc\\AppData\\Local', Path: ''},
      readdir: async (d: string) => (d == 'C:\\Program Files' ? ['Git'] : dirs[d] ?? []),
      isExec: async (p: string) => existing.has(p),
    });
    expect(userCmd).toBe('C:\\Users\\cnc\\AppData\\Local\\Programs\\FreeCAD 1.1\\bin\\FreeCADCmd.exe');

    // Explicit FREECAD_CMD overrides everything
    const custom = 'D:\\Tools\\FreeCAD\\bin\\FreeCADCmd.exe';
    const overrideCmd = await camCache.findFreeCadCmd({
      platform: 'win32',
      env: {FREECAD_CMD: custom, ProgramFiles: 'C:\\Program Files'},
      readdir: async (d: string) => dirs[d] ?? [],
      isExec: async (p: string) => p == custom || existing.has(p),
    });
    expect(overrideCmd).toBe(custom);
  });
});
