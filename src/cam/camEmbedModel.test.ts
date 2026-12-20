jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fs = require('fs');
  const path = require('path');
  const url = require('url');
  const file = path.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fs.readFileSync(file, 'utf8') as string)
      .split('import.meta.url').join(JSON.stringify(url.pathToFileURL(file).href))
      .replace('await import("module")', '({createRequire: () => __require})')
      .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult} from '../step/stepModel';
import {emptyPlan, PlanEnvironment, setPlan} from './machiningPlan';
import {generateContourGCode} from './camGenerator';
import {embedCamBlock, encodeCamJson} from './stepCamBlock';
import {stepFingerprint} from './camStorage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));

/** The rounded cube with a ~100 KB CAM block. */
function withBigBlock(): Uint8Array {
  const notes = Array.from({length: 2000}, (_, i) => `op ${i}: *pocket* /* not a comment */ Ø6 \u00e9`);
  const json = encodeCamJson({format: 'touchnc-cam', version: 1, plan: {name: 'big', notes}, tools: []});
  expect(json.length).toBeGreaterThan(100_000);
  return embedCamBlock(ROUNDED, json);
}

describe('[R137] the CAM block does not change the model (occt-import-js, generated G-code)', () => {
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

  test('[E73] [R137] a plan generated from the file with a CAM block gives the same program as from the file without it', async () => {
    const occt = await occtImportJs();
    const big = withBigBlock();
    const program = async (bytes: Uint8Array) => {
      const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
      const env: PlanEnvironment = {model, toolName: n => (n == 1 ? '3mm flat 2FL' : undefined), toolType: () => 'FLAT'};
      const p = setPlan(emptyPlan(model), {name: 'Embed', operations: [
        {type: 'contour', name: 'Outer', toolNumber: 1, faceIds: [6], side: 'outside', stepdownMm: 2},
      ]}, env);
      if (!p.ok) throw new Error(p.error);
      return generateContourGCode(p.plan, model, bytes);
    };
    const g0 = await program(ROUNDED);
    const g1 = await program(big);
    expect(g0.ok).toBe(true);
    expect(g1.ok).toBe(true);
    expect(g1.gcode).toBe(g0.gcode);
  }, 60_000);
});
