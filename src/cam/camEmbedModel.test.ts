// stock simulation (manifold-3d WASM) is not needed to generate toolpaths
jest.mock('../toolpath/stockSim', () => ({simulateStock: jest.fn()}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {spawnSync} from 'child_process';
import {buildStepModel, OcctResult} from '../step/stepModel';
import {emptyPlan, PlanEnvironment, setPlan} from './machiningPlan';
import {buildContourRequests, generateContourGCode, TouchNcCamBridge} from './camGenerator';
import {embedCamBlock, encodeCamJson} from './stepCamBlock';
import {stepFingerprint} from './camStorage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const camCache = require('../../camCache.cjs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
const SCRIPTS = path.join(__dirname, '../../scripts');

/** The rounded cube with a ~100 KB CAM block. */
function withBigBlock(): Uint8Array {
  const notes = Array.from({length: 2000}, (_, i) => `op ${i}: *pocket* /* not a comment */ Ø6 \u00e9`);
  const json = encodeCamJson({format: 'touchnc-cam', version: 1, plan: {name: 'big', notes}, tools: []});
  expect(json.length).toBeGreaterThan(100_000);
  return embedCamBlock(ROUNDED, json);
}

function findFreeCad(): string | undefined {
  for (const p of [process.env.FREECAD_CMD, '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd']) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

const request = (stepBytes: Uint8Array) => ({
  stepBytes,
  setup: {name: 'Setup 1', wcs: 'G54', basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], originOriented: [0, 0, 0], stockShape: 'box',
    workStockBounds: {min: [0, 0, -10], max: [10, 10, 0]}, workModelBounds: {min: [0, 0, -10], max: [10, 10, 0]}},
  tools: [{number: 1, name: '3mm flat', type: 'FLAT', diameterMm: 3}],
  operations: [{id: 1, name: 'Contour', type: 'contour', toolNumber: 1, faceIds: [6], edgeFaces: [], side: 'outside', cutDirection: 'climb'}],
});

describe('[R137] the CAM block does not change the model (occt-import-js, FreeCAD, toolpath cache)', () => {
  test('[E73] [R137] occt-import-js loads a STEP file with a 100 KB CAM block exactly like the file without it', async () => {
    const occt = await occtImportJs();
    const big = withBigBlock();
    const a = occt.ReadStepFile(ROUNDED, {linearUnit: 'millimeter'});
    const b = occt.ReadStepFile(big, {linearUnit: 'millimeter'});
    expect(b.success).toBe(true);
    expect(JSON.stringify(b.meshes)).toBe(JSON.stringify(a.meshes));
    const ma = buildStepModel(a, 'a.step', 'local');
    const mb = buildStepModel(b, 'a.step', 'local');
    expect(mb.faces.length).toBe(ma.faces.length);
    expect(mb.size).toEqual(ma.size);
    expect(stepFingerprint(big)).toBe(stepFingerprint(ROUNDED));
  });

  test('[E73] [R137] [R133] [C6] the toolpath cache keys and the STEP file FreeCAD reads ignore the CAM block', async () => {
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-camkeys-'));
    const rec = path.join(td, 'rec');
    fs.mkdirSync(rec);
    // a stand-in freecadcmd recording the request's cache keys and STEP file
    const fake = path.join(td, 'freecadcmd');
    fs.writeFileSync(fake, [
      '#!/bin/sh',
      'exec python3 -c \'',
      'import json, os, shutil',
      'p = json.load(open(os.environ["TOUCHNC_CAM_IN"]))',
      'rec = os.environ["TOUCHNC_REC"]',
      'n = len(os.listdir(rec)) // 2',
      'shutil.copy(p["step"], os.path.join(rec, "%d.step" % n))',
      'json.dump(p.get("cache"), open(os.path.join(rec, "%d.json" % n), "w"))',
      'json.dump({"ok": False, "gcode": "", "operations": [], "error": "fake"}, open(os.environ["TOUCHNC_CAM_OUT"], "w"))',
      '\'',
    ].join('\n'));
    fs.chmodSync(fake, 0o755);
    const prev = process.env.TOUCHNC_REC;
    process.env.TOUCHNC_REC = rec;
    try {
      const svc = camCache.createCamService({cacheDir: path.join(td, 'cache'), scriptDir: SCRIPTS, findFreeCadCmd: async () => fake});
      await svc.generate(request(ROUNDED));
      await svc.generate(request(withBigBlock()));
      const k0 = JSON.parse(fs.readFileSync(path.join(rec, '0.json'), 'utf8'));
      const k1 = JSON.parse(fs.readFileSync(path.join(rec, '1.json'), 'utf8'));
      expect(k1.ops).toEqual(k0.ops);
      expect(k1.gouge).toEqual(k0.gouge);
      expect(k1.leftover).toEqual(k0.leftover);
      expect(fs.readFileSync(path.join(rec, '1.step')).equals(Buffer.from(ROUNDED))).toBe(true);
    } finally {
      if (prev == undefined) delete process.env.TOUCHNC_REC; else process.env.TOUCHNC_REC = prev;
      fs.rmSync(td, {recursive: true, force: true});
    }
  });

  test('[E73] [R137] [R133] FreeCAD reads the file with a CAM block identically, and a plan generated before embedding is fully cached after', async () => {
    const cmd = findFreeCad();
    if (!cmd) return;
    const td = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-camembed-'));
    try {
      const plain = path.join(td, 'plain.step');
      const embedded = path.join(td, 'embedded.step');
      fs.writeFileSync(plain, ROUNDED);
      const big = withBigBlock();
      fs.writeFileSync(embedded, big);
      const out = path.join(td, 'out.json');
      const probe = path.join(td, 'probe.py');
      fs.writeFileSync(probe, [
        'import json, Part',
        'res = {}',
        `for name, p in [("plain", ${JSON.stringify(plain)}), ("embedded", ${JSON.stringify(embedded)})]:`,
        '    s = Part.read(p)',
        '    res[name] = {"faces": len(s.Faces), "volume": round(s.Volume, 6), "area": round(s.Area, 6)}',
        `json.dump(res, open(${JSON.stringify(out)}, "w"))`,
      ].join('\n'));
      expect(spawnSync(cmd, [probe], {timeout: 60_000}).status).toBe(0);
      const res = JSON.parse(fs.readFileSync(out, 'utf8'));
      expect(res.embedded).toEqual(res.plain);
      expect(res.plain.faces).toBe(7);

      // generate from the plain file, then from the file with the plan: every op comes from the cache
      const occt = await occtImportJs();
      const model = buildStepModel(occt.ReadStepFile(ROUNDED, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
      const env: PlanEnvironment = {model, toolName: n => (n == 1 ? '3mm flat 2FL' : undefined), toolType: () => 'FLAT'};
      const p = setPlan(emptyPlan(model), {name: 'Embed', operations: [
        {type: 'contour', name: 'Outer', toolNumber: 1, faceIds: [6], side: 'outside', stepdownMm: 2},
      ]}, env);
      if (!p.ok) throw new Error(p.error);
      const svc = camCache.createCamService({cacheDir: path.join(td, 'cache'), scriptDir: SCRIPTS, findFreeCadCmd: async () => cmd});
      const responses: any[] = [];
      const bridge: TouchNcCamBridge = {generateGCode: async req => {
        const r = await svc.generate(req);
        responses.push(r);
        return r;
      }};
      const g0 = await generateContourGCode(p.plan, model, ROUNDED, bridge);
      expect(g0.ok).toBe(true);
      const g1 = await generateContourGCode(p.plan, model, big, bridge);
      expect(g1.ok).toBe(true);
      expect(responses[1].cached).toBe(true);
      expect(g1.gcode).toBe(g0.gcode);
      const built = buildContourRequests(p.plan, model, big);
      expect(built.ok).toBe(true);
    } finally {
      fs.rmSync(td, {recursive: true, force: true});
    }
  }, 180_000);
});
